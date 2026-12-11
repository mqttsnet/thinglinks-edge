/**
 * 告警 Webhook：签名、地址防护、投递。
 *
 * 地址防护（防 SSRF）：Webhook 地址由管理员填写，但请求是 Manager 发出的 ——
 * 它站在容器内网里，能直连各实例的 Node-RED、Docker 网关和自身端口。
 * 所以本机回环、链路本地（含云主机元数据 169.254.169.254）、组播、Manager 自身地址，
 * 以及在容器里运行时 Manager 所在的各个容器网段，一律不发。现场局域网地址照常允许 ——
 * 本地短信猫、声光报警网关、值班系统才是这个功能的主要接收方。
 *
 * 校验发生在**解析之后、连接之前**（http 的 lookup 钩子），域名指向什么就校验什么，
 * 防止「填一个域名、解析到 127.0.0.1」或解析结果在两次请求之间被换掉。
 *
 * 签名：`X-ThingLinks-Signature: sha256=<hex>`，HMAC-SHA256(密钥, `${时间戳}.${请求体}`)；
 * 时间戳在 `X-ThingLinks-Timestamp`（Unix 秒），接收方据此拒绝重放。
 */
import { createHmac } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { PointAlarmError } from './types.ts';

/** 返回拒绝原因；允许时返回 null */
export type AddressPolicy = (address: string) => string | null;

const BLOCKED_REASON = '目标地址不允许：本机、链路本地、组播或 Manager 所在的容器内网';

function family(address: string): 'ipv4' | 'ipv6' { return isIP(address) === 6 ? 'ipv6' : 'ipv4'; }

type Interfaces = ReturnType<typeof networkInterfaces>;

export function defaultAddressPolicy(options: { inContainer?: boolean; interfaces?: Interfaces | (() => Interfaces) } = {}): AddressPolicy {
  const fixed = new BlockList();
  fixed.addSubnet('0.0.0.0', 8, 'ipv4');
  fixed.addSubnet('127.0.0.0', 8, 'ipv4');
  fixed.addSubnet('169.254.0.0', 16, 'ipv4');
  fixed.addSubnet('224.0.0.0', 4, 'ipv4');
  fixed.addAddress('255.255.255.255', 'ipv4');
  fixed.addAddress('::', 'ipv6');
  fixed.addAddress('::1', 'ipv6');
  fixed.addSubnet('fe80::', 10, 'ipv6');
  fixed.addSubnet('ff00::', 8, 'ipv6');
  const inContainer = options.inContainer ?? existsSync('/.dockerenv');
  const given = options.interfaces;
  const current: () => Interfaces = typeof given === 'function' ? given : given ? () => given : networkInterfaces;
  return (address) => {
    const type = family(address);
    if (fixed.check(address, type)) return BLOCKED_REASON;
    // 网卡每次现查：实例网是 Manager 启动之后才接上的（新建实例、重启后对账），
    // 启动时拍的快照里没有它，按快照判断就会放行发往实例 Node-RED 的请求
    const own = new BlockList();
    for (const entries of Object.values(current())) {
      for (const entry of entries ?? []) {
        const entryType = entry.family === 'IPv6' ? 'ipv6' : 'ipv4';
        own.addAddress(entry.address, entryType);
        // 在容器里，Manager 的每块网卡都是一个 Docker 网段（Compose 默认网、实例网）；
        // 直接跑在宿主上时网卡是现场局域网，那就只挡自身地址，不能把整段局域网挡掉
        const prefix = Number(entry.cidr?.split('/')[1]);
        if (inContainer && !entry.internal && Number.isInteger(prefix)) own.addSubnet(entry.address, prefix, entryType);
      }
    }
    return own.check(address, type) ? BLOCKED_REASON : null;
  };
}

export function validateWebhookUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 512) throw new PointAlarmError('Webhook 地址不能为空，且不超过 512 个字符');
  let url: URL;
  try { url = new URL(raw); } catch { throw new PointAlarmError('Webhook 地址格式无效'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new PointAlarmError('Webhook 地址只支持 http 或 https');
  // 地址里的账号口令会原样出现在设置页和审计里；要鉴权请用签名密钥
  if (url.username || url.password) throw new PointAlarmError('Webhook 地址不能包含账号或口令');
  if (!url.hostname) throw new PointAlarmError('Webhook 地址缺少主机名');
  if (url.hash) throw new PointAlarmError('Webhook 地址不能包含 # 片段');
  return url;
}

/** 审计和日志里用：去掉查询串（常见的机器人地址把 access_token 放在这里） */
export function redactUrl(raw: string): string {
  try { const url = new URL(raw); return `${url.origin}${url.pathname}${url.search ? '?…' : ''}`; } catch { return ''; }
}

export function sign(secret: string, timestamp: number, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export interface DeliveryResult { ok: boolean; status?: number; error?: string }
export interface DeliveryOptions { policy: AddressPolicy; timeoutMs?: number; now?: () => number; userAgent?: string; eventId: string }

function hostAddress(url: URL): string { return url.hostname.replace(/^\[|\]$/g, ''); }

/**
 * 发一次。不跟随重定向（3xx 算失败）、不读响应体内容、出错只回固定文案 ——
 * 底层错误串可能带着地址、证书主题之类，不该原样进库。
 */
export function deliver(rawUrl: string, secret: string, payload: unknown, options: DeliveryOptions): Promise<DeliveryResult> {
  let url: URL;
  try { url = validateWebhookUrl(rawUrl); } catch (error) { return Promise.resolve({ ok: false, error: (error as Error).message }); }
  const literal = hostAddress(url);
  if (isIP(literal)) {
    const reason = options.policy(literal);
    if (reason) return Promise.resolve({ ok: false, error: reason });
  }
  const body = JSON.stringify(payload);
  const timestamp = Math.floor((options.now?.() ?? Date.now()) / 1000);
  const lookup = (hostname: string, lookupOptions: object, callback: (...args: unknown[]) => void) => {
    dnsLookup(hostname, lookupOptions, (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], addressFamily?: number) => {
      if (error) return callback(error);
      const all = Array.isArray(address) ? address : [{ address, family: addressFamily ?? 4 }];
      const blocked = all.map((entry) => options.policy(entry.address)).find(Boolean);
      if (blocked) return callback(Object.assign(new Error(blocked), { code: 'ETLEBLOCKED' }));
      return callback(null, address, addressFamily);
    });
  };
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: DeliveryResult) => { if (!settled) { settled = true; resolve(result); } };
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST', agent: false, lookup: lookup as never, timeout: options.timeoutMs ?? 5000,
      headers: {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        'user-agent': options.userAgent ?? 'ThingLinks-Edge',
        'x-thinglinks-event': options.eventId,
        'x-thinglinks-timestamp': String(timestamp),
        'x-thinglinks-signature': sign(secret, timestamp, body),
      },
    }, (response) => {
      const status = response.statusCode ?? 0;
      response.resume();
      finish(status >= 200 && status < 300 ? { ok: true, status } : { ok: false, status, error: `接收方返回 HTTP ${status}` });
    });
    request.on('timeout', () => { request.destroy(); finish({ ok: false, error: '接收方未在限定时间内响应' }); });
    request.on('error', (error: NodeJS.ErrnoException) => {
      finish({ ok: false, error: error.code === 'ETLEBLOCKED' ? BLOCKED_REASON : `无法连接接收方${error.code && /^[A-Z_]+$/.test(error.code) ? `（${error.code}）` : ''}` });
    });
    request.end(body);
  });
}
