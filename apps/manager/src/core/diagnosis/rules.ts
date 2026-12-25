/**
 * 离线诊断规则库（C3）。
 *
 * 每条规则对应一个已经在仓库文档、代码注释或真实容器验证里记录过的踩坑，
 * 写清楚：它从哪个事实认出来、为什么会这样、现场怎么修。规则只读事实快照，不做 I/O。
 *
 * 顺序有意义：严重度和把握相同时，排在前面的先给出。根因放前面，症状（实例停了、探针不通……）放后面，
 * 症状规则通过 explains 被根因吸收，所以「为什么」总在「是什么」前面。
 *
 * 规则清单与修复说明同步写在 docs/guides/diagnosis.md。
 */
import { text, type Confidence, type Evidence, type Finding, type Rule, type Scope, type Text } from './engine.ts';
import { isPushDevice } from './device-probe.ts';
import type { DiagnosisFacts, InstanceFacts, OfflineDevice } from './facts.ts';

const GUIDE = 'docs/guides/diagnosis.md';
const ISOLATION = 'docs/guides/instance-isolation.md';
const SPOOL_RECOVERY = 'docs/guides/spool-recovery.md';
const UPGRADE = 'docs/guides/upgrade.md';
const PROTOCOLS = 'docs/guides/protocol-components.md';
const SETTINGS = 'docs/guides/system-settings.md';

/** 至少一个系统级根因要能解释的实例级症状 */
const INSTANCE_SYMPTOMS = ['instance-down', 'instance-restart-loop', 'instance-app-unreachable', 'flows-not-started', 'field-devices-unreachable'];

const instanceScope = (i: InstanceFacts): Scope => ({ kind: 'instance', instanceId: i.id });
const MANAGER: Scope = { kind: 'manager' };
const MINUTE = 60_000;

/** 去掉 Node-RED 行首的时间戳，证据里只留有用的部分 */
const strip = (line: string) => line.replace(/^\d{1,2} \w{3} \d{2}:\d{2}:\d{2} - /, '').slice(0, 300);
/** 命中的日志行摘录：最后几行，单行截断 */
export const excerpt = (lines: string[], max = 4) => lines.slice(-max).map(strip).join('\n');
const matching = (log: string[] | null, pattern: RegExp) => (log ?? []).filter((line) => pattern.test(line));
const ageMs = (iso: string | null | undefined, now: number) => {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(at) && at > 0 ? now - at : null;
};
const list = (items: string[], max = 6) => (items.length > max ? `${items.slice(0, max).join(', ')} …(+${items.length - max})` : items.join(', '));

function finding(base: Omit<Finding, 'evidence' | 'steps'> & { evidence?: Finding['evidence']; steps: Text[] }): Finding {
  return { evidence: [], ...base };
}

// ── 日志解析 ──────────────────────────────────────────────────────────

/** Node-RED 流程启动状态：只有看到「启动中却没启动完」或问题行时才说没启动，日志被截断时不下结论 */
export function flowStart(log: string[] | null, complete: boolean): 'started' | 'stuck' | 'unknown' {
  if (log === null) return 'unknown';
  let starting = -1; let started = -1; let problem = -1;
  log.forEach((line, index) => {
    if (/\] Starting flows\s*$/.test(line)) starting = index;
    if (/\] Started flows\s*$/.test(line)) started = index;
    if (/Waiting for missing types to be registered|Error loading flows|Failed to decrypt credentials/.test(line)) problem = index;
  });
  if (started > Math.max(starting, problem)) return 'started';
  if (problem >= 0 || starting >= 0) return 'stuck';
  return complete ? 'stuck' : 'unknown';
}

/** 缺失的节点类型（以及 Node-RED 知道的提供模块） */
export function missingTypes(log: string[] | null): Array<{ type: string; module?: string }> {
  const out = new Map<string, { type: string; module?: string }>();
  const lines = log ?? [];
  for (let i = 0; i < lines.length; i++) {
    if (!/Waiting for missing types to be registered:/.test(lines[i]!)) continue;
    out.clear(); // 只看最近一次启动
    for (let j = i + 1; j < lines.length; j++) {
      // 类型名可以带空格（如 s7 endpoint）
      const m = /\]\s+- (.+?)(?: \(provided by npm module ([^)]+)\))?\s*$/.exec(lines[j]!);
      if (!m) break;
      out.set(m[1]!, { type: m[1]!, ...(m[2] ? { module: m[2] } : {}) });
    }
  }
  return [...out.values()];
}

/** Node-RED 安装节点失败的块：模块名 + npm 的输出 */
export function installFailures(log: string[] | null): Array<{ module: string; output: string[] }> {
  const lines = log ?? [];
  const out: Array<{ module: string; output: string[] }> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /Installation of module (\S+) failed:?\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    const output = m[2] ? [m[2]] : [];
    let separators = 0;
    for (let j = i + 1; j < lines.length && j <= i + 60; j++) {
      if (/\]\s+-{10,}\s*$/.test(lines[j]!)) { separators += 1; if (separators === 2) break; continue; }
      if (separators === 0 && !/\[warn\]/.test(lines[j]!)) break;
      // npm 被直接杀掉时两条分隔线之间是空的
      if (/\]\s*$/.test(lines[j]!)) continue;
      output.push(lines[j]!);
    }
    out.push({ module: m[1]!.replace(/[:.]$/, ''), output });
  }
  return out;
}

const BOOT = /Welcome to Node-RED|Server now running at/;

/*
 * 容器日志跨重启保留，500 行的尾巴里常有上一次运行留下的错误。
 * 只认当前这一次的：凭据在进程启动时读（出在 Starting flows 之前），
 * 监听端口在流程整体启动时绑定（部署后 EADDRINUSE 出在 Started flows 之后）。
 */

/** 最后一次 Node-RED 进程启动之后的日志；没看到启动标志就是全部 */
export function sinceBoot(log: string[] | null): string[] {
  const lines = log ?? [];
  let last = -1;
  lines.forEach((line, idx) => { if (BOOT.test(line)) last = idx; });
  return lines.slice(last + 1);
}

/**
 * 最后一次流程整体启动（进程启动或全量部署）之后的日志：此后仍在监听的节点都重新绑定过端口。
 * 只重启改过的节点（Starting modified nodes）不算 —— 没改的节点没有重新监听，旧冲突仍然有效。
 */
export function sinceFlowsStart(log: string[] | null): string[] {
  const lines = log ?? [];
  let last = -1;
  lines.forEach((line, idx) => { if (BOOT.test(line) || /\] Starting flows\s*$/.test(line)) last = idx; });
  return lines.slice(last + 1);
}

/** 最后一次 Node-RED 启动之后的网络保护日志；还没启动过就是全部 */
export function guardSinceStart(log: string[] | null): string[] {
  return sinceBoot(log).filter((line) => /\[network-guard\]/.test(line));
}

/** 缺的节点类型是不是由一个装失败的包提供：Node-RED 说了来源就按来源，没说就按包名和类型名对得上 */
export function providedByFailedInstall(type: { type: string; module?: string }, failedModules: string[]): boolean {
  if (type.module) return failedModules.includes(type.module);
  const key = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
  const typeKey = key(type.type);
  return failedModules.some((m) => {
    const stem = key(m.replace(/^@[^/]+\//, '').replace(/^node-red-(contrib|node)-/, ''));
    return stem.length >= 2 && typeKey.includes(stem);
  });
}

type InstallCause = 'killed' | 'missing' | 'network' | 'disk' | 'other';

/** npm 没留下输出时如实说，不拿一行空日志当依据 */
function installEvidence(failed: Array<{ module: string; output: string[] }>): Evidence {
  const output = failed.flatMap((x) => x.output);
  return output.length > 0
    ? { text: text('安装失败记录', 'Install failure'), excerpt: excerpt(output) }
    : { text: text(`安装 ${list(failed.map((x) => x.module))} 失败，npm 没有留下输出（进程被直接杀掉时就是这样）`, `Installing ${list(failed.map((x) => x.module))} failed and npm left no output (as happens when the process is killed outright)`) };
}
export function installCause(output: string[], instance: InstanceFacts): InstallCause {
  const all = output.join('\n');
  if (/\bKilled\b|SIGKILL|signal 9\b|code 137\b|ENOMEM|heap out of memory/i.test(all) || instance.health?.container.oomKilled === true) return 'killed';
  if (/ENOSPC/.test(all)) return 'disk';
  if (/module not found|version not found|E404|404 Not Found|ETARGET|No matching version|notarget/i.test(all)) return 'missing';
  if (/ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNRESET|EHOSTUNREACH|ENETUNREACH|socket hang up|network/i.test(all)) return 'network';
  return 'other';
}

/** 采集错误的分类，按出现次数挑主因 */
const FIELD_CLASSES = [
  { key: 's7-access', pattern: /Accessing the object not allowed/ },
  { key: 'opcua-cert', pattern: /BadCertificate|BadSecurity/ },
  { key: 'modbus-address', pattern: /Modbus exception [123]\b/ },
  { key: 'address', pattern: /Invalid address|Object does not exist|BadNodeIdUnknown/ },
  { key: 'refused', pattern: /ECONNREFUSED|_CONNECT_FAILED:/ },
  { key: 'unreachable', pattern: /EHOSTUNREACH|ENETUNREACH/ },
  { key: 'dns', pattern: /ENOTFOUND|EAI_AGAIN/ },
  // http request 节点超时报的是 no response from server
  { key: 'timeout', pattern: /ETIMEDOUT|ESOCKETTIMEDOUT|Timed out|timed out|_TIMEOUT:|RequestTimedOutError|Timeout|no response from server/ },
] as const;
type FieldClass = (typeof FIELD_CLASSES)[number]['key'];
const fieldClass = (value: string): FieldClass | undefined => FIELD_CLASSES.find((c) => c.pattern.test(value))?.key;
const isProblemLine = (line: string) => /\[(error|warn)\]/.test(line);
export function fieldErrors(log: string[] | null): Map<FieldClass, string[]> {
  const out = new Map<FieldClass, string[]>();
  for (const line of log ?? []) {
    if (!isProblemLine(line)) continue;
    const hit = fieldClass(line);
    if (hit) out.set(hit, [...(out.get(hit) ?? []), line]);
  }
  return out;
}

/** 设备回了话才会有的错误：地址连得上时，只有这几类还能说明原因 */
const ANSWERED = new Set<FieldClass>(['s7-access', 'opcua-cert', 'modbus-address', 'address']);
/** Modbus 节点读取失败只写这一行，具体原因在流程的 catch 节点里：说明流程在采集，看不出为什么失败 */
const MODBUS_FAILING = /Modbus Failure On State activated/;

type OfflineKind = 'stopped' | 'refused' | 'unreachable' | 'dns' | 'reachable' | 'log' | 'push' | 'failing' | 'idle' | 'unknown';
/**
 * 一台离线设备属于哪种情况。先看采集节点在不在运行，再看地址通不通，最后才看日志：
 * 模板流程的采集错误不进实例日志，「日志里没有错误」不能说明流程没有采集；流程直接上报的原因属于这台设备，优先于日志。
 */
function offlineKind(device: OfflineDevice, error: FieldClass | undefined, modbusFailing: boolean): OfflineKind {
  if (device.collector === 'stopped') return 'stopped';
  const outcome = device.probe?.outcome;
  if (outcome !== undefined && outcome !== 'reachable') return outcome;
  if (isPushDevice(device.protocol, device.address)) return 'push';
  if (error !== undefined && (outcome === undefined || ANSWERED.has(error))) return 'log';
  const collecting = device.collector === 'running' || device.failure !== null || error !== undefined || (modbusFailing && /^modbus/i.test(device.protocol));
  if (outcome === 'reachable') return collecting ? 'reachable' : 'idle';
  return collecting ? 'failing' : 'unknown';
}

/** 已被其它规则认领的日志行，不再算进「其它错误」 */
const KNOWN_LINE = /Waiting for missing types|Error loading credentials|Failed to decrypt credentials|Installation of module|Error: Install failed|EADDRINUSE|exec format error|network-guard|heap out of memory|ENOSPC/;

const cloudErrorKind = (message: string): 'auth' | 'tls' | 'dns' | 'network' | null => {
  if (/Not authori[sz]ed|Bad user ?name or password|Bad User Name or Password|Identifier rejected|Client Identifier not valid|Connection refused: /i.test(message)) return 'auth';
  if (/certificate|SSL|TLS|self[- ]signed|wrong version number|altnames|EPROTO|CERT_/i.test(message)) return 'tls';
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) return 'dns';
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET|connack timeout|closed before CONNACK|Keepalive timeout|socket hang up/i.test(message)) return 'network';
  return null;
};
const cloudDown = (f: DiagnosisFacts) => f.cloud !== null && f.cloud.configured && f.cloud.state !== 'online';
/** 错误原文放摘录里：没有日志权限的调用方（MCP）拿不到原文，只看到结论 */
const cloudEvidence = (f: DiagnosisFacts) => [{
  text: text(`云链路状态 ${f.cloud!.state}，最后一次错误如下`, `Cloud link is ${f.cloud!.state}; last error below`),
  ...(f.cloud!.lastError ? { excerpt: f.cloud!.lastError } : {}),
}];

/** 健康探针自己的中文错误（core/health/probes.ts、instance/service.ts），英文报告里换掉 */
const PROBE_ERRORS_EN: Record<string, string> = { 探测超时: 'probe timed out', 容器未运行: 'container not running', 实例不存在: 'instance not found' };

// ── 规则 ─────────────────────────────────────────────────────────────

export const RULES: readonly Rule<DiagnosisFacts>[] = [
  {
    id: 'proxy-no-proxy-internal',
    explains: ['instance-app-unreachable', 'npm-registry-unreachable#proxy'],
    evaluate: (f) => (f.proxy.missingNoProxy.length === 0 ? [] : [finding({
      ruleId: 'proxy-no-proxy-internal', category: 'network', severity: 'critical', confidence: 'high', scope: MANAGER,
      title: text('Manager 的 NO_PROXY 缺少内部地址', 'Manager NO_PROXY is missing internal hosts'),
      cause: text(
        `配置了出网代理，但 NO_PROXY 没有包含 ${f.proxy.missingNoProxy.join('、')}。Manager 访问 Docker 端点、反代实例编辑器、探测实例健康时都会被送去企业代理，表现是创建实例失败（ECONNREFUSED <代理地址>）、编辑器 502、健康探测不通。`,
        `An outbound proxy is configured but NO_PROXY does not list ${f.proxy.missingNoProxy.join(', ')}. Calls to the Docker endpoint, the instance editor reverse proxy and instance health probes are all sent to the corporate proxy, so instance creation fails (ECONNREFUSED <proxy address>), the editor returns 502 and health probes fail.`),
      evidence: [{ text: text(`缺少：${f.proxy.missingNoProxy.join('、')}`, `Missing: ${f.proxy.missingNoProxy.join(', ')}`) }],
      steps: [
        text(`在 compose 的 .env 里给 NO_PROXY 补上 ${f.proxy.missingNoProxy.join(',')}（与已有条目用逗号分隔）。`, `Add ${f.proxy.missingNoProxy.join(',')} to NO_PROXY in the compose .env file (comma-separated with existing entries).`),
        text('重启 Manager（docker compose up -d manager）。代理规则在进程启动时就固定了，改了环境变量必须重启。', 'Restart the Manager (docker compose up -d manager). Proxy rules are fixed at process start, so a restart is required.'),
      ],
      docs: GUIDE,
    })]),
  },
  {
    id: 'proxy-unreachable',
    evaluate: (f) => {
      const probe = f.proxy.probe;
      if (!f.proxy.configured || !probe || probe.error === null) return [];
      // 容器里的回环指向 Manager 容器自己：现场最常见的是把宿主上的代理（127.0.0.1:7890）原样填进来
      const loopback = /^(127\.|localhost:|\[::1\]:)/i.test(probe.endpoint);
      return [finding({
        ruleId: 'proxy-unreachable', category: 'network', severity: 'warning', confidence: 'high', scope: MANAGER,
        title: text('出网代理连不上', 'The outbound proxy is unreachable'),
        cause: text(
          `${loopback ? '代理填的是回环地址，容器里的回环指向 Manager 容器自己，不是宿主。' : ''}配置的出网代理 ${probe.endpoint} 连不上。经代理出网的功能都会失败：节点商店搜索和从公共源安装节点、升级检查、经代理发送的告警 Webhook，报错多是 fetch failed 或超时。实例运行、编辑器和本地采集不受影响（Manager 访问实例一律直连）；云连接是 MQTT，也不经 HTTP 代理。`,
          `${loopback ? 'The proxy is a loopback address, which inside the container points at the Manager container itself, not the host. ' : ''}The configured outbound proxy ${probe.endpoint} cannot be reached. Everything that goes out through it fails: node store search and installs from public sources, update checks and alarm webhooks sent through the proxy, usually as "fetch failed" or a timeout. Running instances, the editor and local collection are not affected (the Manager reaches instances directly); the cloud link is MQTT and does not use the HTTP proxy either.`),
        evidence: [{ text: text(`连接 ${probe.endpoint}：${probe.error}`, `Connecting to ${probe.endpoint}: ${probe.error}`) }],
        steps: [
          loopback
            ? text('把 .env 里的 EDGE_HTTP_PROXY 改成宿主的内网 IP 或 host.docker.internal，并让宿主上的代理监听在这个地址上。', 'Change EDGE_HTTP_PROXY in .env to the host LAN IP or host.docker.internal, and make the proxy on the host listen on that address.')
            : text('核对 .env 里 EDGE_HTTP_PROXY / EDGE_HTTPS_PROXY 的地址和端口，在宿主上用 curl -x <代理地址> -I https://registry.npmjs.org 试一次。', 'Check the address and port of EDGE_HTTP_PROXY / EDGE_HTTPS_PROXY in .env, and try curl -x <proxy address> -I https://registry.npmjs.org from the host.'),
          text('改完重启 Manager（docker compose up -d manager）。代理规则在进程启动时就固定了。', 'Restart the Manager (docker compose up -d manager) after the change. Proxy rules are fixed at process start.'),
        ],
        docs: GUIDE,
      })];
    },
  },
  {
    id: 'disk-full',
    explains: ['spool-write-failed#enospc', 'npm-install-failed#enospc', 'instance-down#enospc', 'flow-errors#enospc'],
    evaluate: (f) => {
      const h = f.host;
      if (!h || h.diskPercent === null) return [];
      const low = h.diskFreeGb !== null && h.diskFreeGb < 5;
      if (h.diskPercent < 90 && !low) return [];
      return [finding({
        ruleId: 'disk-full', category: 'storage', severity: h.diskPercent >= 95 || low ? 'critical' : 'warning', confidence: 'high', scope: MANAGER,
        title: text('数据目录所在磁盘快满了', 'The data disk is nearly full'),
        cause: text(
          `数据目录所在磁盘已用 ${h.diskPercent}%${h.diskFreeGb !== null ? `，剩余 ${h.diskFreeGb} GB` : ''}。写满后断网缓存会写不进、节点装不上、数据库升级前快照会失败。`,
          `The data disk is ${h.diskPercent}% used${h.diskFreeGb !== null ? ` with ${h.diskFreeGb} GB free` : ''}. Once full, the offline buffer cannot write, nodes cannot install and the pre-upgrade database snapshot fails.`),
        evidence: [{ text: text(`磁盘占用 ${h.diskPercent}%`, `Disk usage ${h.diskPercent}%`) }],
        steps: [
          text('看看数据目录里什么占得多：点位历史、断网缓存、备份文件、manager/pre-upgrade 下的升级前快照。', 'Check what is large in the data directory: point history, the offline buffer, backup files, and pre-upgrade snapshots under manager/pre-upgrade.'),
          text('在「系统设置 → 数据与空间」缩短点位历史保留期或减小缓存上限；清理不用的 Docker 镜像（docker image prune）。', 'Shorten point history retention or lower the buffer limit in Settings → Data and storage; remove unused Docker images (docker image prune).'),
          text('长期不够就扩容磁盘。不要手工删断网缓存的段文件或 index.db。', 'If it stays tight, enlarge the disk. Never delete offline buffer segments or index.db by hand.'),
        ],
        docs: SETTINGS,
      })];
    },
  },
  {
    id: 'clock-skew',
    explains: ['cloud-auth-rejected', 'cloud-tls-failed#time'],
    evaluate: (f) => {
      if (!f.clock || Math.abs(f.clock.offsetMs) < 30_000) return [];
      const seconds = Math.round(f.clock.offsetMs / 1000);
      return [finding({
        ruleId: 'clock-skew', category: 'host', severity: f.cloud?.configured ? 'critical' : 'warning', confidence: 'high', scope: MANAGER,
        title: text('本机时钟偏差过大', 'The gateway clock is far off'),
        cause: text(
          `本机时钟比 ${f.clock.server || '时钟源'} ${seconds > 0 ? '慢' : '快'} ${Math.abs(seconds)} 秒。云侧按时间戳验签，偏差大时表现与签名密钥填错完全一样：连接正常但数据不进库；证书也可能被判为未生效或已过期。`,
          `The local clock is ${Math.abs(seconds)} s ${seconds > 0 ? 'behind' : 'ahead of'} ${f.clock.server || 'the time source'}. The cloud verifies timestamped signatures, so a large drift looks exactly like a wrong signing key: connected but no data stored; certificates may also be treated as not yet valid or expired.`),
        evidence: [{ text: text(`与 ${f.clock.server || '时钟源'} 的偏差 ${f.clock.offsetMs} ms`, `Offset from ${f.clock.server || 'the time source'}: ${f.clock.offsetMs} ms`) }],
        steps: [
          text('在宿主机上启用时间同步（chrony 或 systemd-timesyncd），指向现场可达的 NTP 服务器。', 'Enable time sync on the host (chrony or systemd-timesyncd) against an NTP server reachable on site.'),
          text('同步后在本页重新诊断，确认偏差在几秒以内。', 'After syncing, run the diagnosis again and confirm the offset is within a few seconds.'),
        ],
        docs: GUIDE,
      })];
    },
  },
  {
    id: 'cloud-auth-rejected',
    explains: ['spool-dropping'],
    evaluate: (f) => (!cloudDown(f) || cloudErrorKind(f.cloud!.lastError) !== 'auth' ? [] : [finding({
      ruleId: 'cloud-auth-rejected', category: 'cloud', severity: 'critical', confidence: 'high', scope: MANAGER,
      title: text('云平台拒绝了网关的登录', 'The cloud broker rejected the gateway login'),
      cause: text('MQTT broker 回了拒绝连接（用户名口令、客户端标识或授权不对）。网络是通的，问题在接入参数或云端设备状态。',
        'The MQTT broker refused the connection (credentials, client identifier or authorisation). The network is fine; the access parameters or the device state in the cloud are wrong.'),
      evidence: cloudEvidence(f),
      steps: [
        text('在「云平台对接」页核对设备标识、密钥和客户端 ID，与云端网关设备的信息逐字比对。', 'On the Cloud page, compare the device identifier, secret and client ID character by character with the gateway device in the cloud.'),
        text('确认云端这台网关设备已创建、已启用、没有被禁用或删除。', 'Make sure the gateway device exists in the cloud and is enabled.'),
        text('如果参数确认无误，再看本页的时钟偏差：时钟不准会让签名校验失败。', 'If the parameters are right, check the clock offset on this page: a wrong clock breaks signature checks.'),
      ],
      docs: 'docs/guides/cloud-tenant.md',
    })]),
  },
  {
    id: 'cloud-tls-failed',
    explains: ['spool-dropping'],
    evaluate: (f) => {
      if (!cloudDown(f) || cloudErrorKind(f.cloud!.lastError) !== 'tls') return [];
      const message = f.cloud!.lastError;
      const plainPort = /wrong version number/i.test(message);
      const time = /expired|not yet valid/i.test(message);
      return [finding({
        ruleId: 'cloud-tls-failed', category: 'cloud', severity: 'critical', confidence: 'high', scope: MANAGER, tags: time ? ['time'] : [],
        title: text('云连接的 TLS 握手失败', 'TLS handshake with the cloud failed'),
        cause: plainPort
          ? text('用 TLS 去连了一个明文端口（或反过来）：地址里的协议和端口不匹配。', 'TLS was used against a plain-text port (or the other way round): the scheme and port in the address do not match.')
          : text('证书校验没过：CA 不对、客户端证书和私钥不是一对、证书过期，或者证书上的域名和连接地址不一致。',
            'Certificate validation failed: wrong CA, client certificate and key do not match, an expired certificate, or the certificate name does not match the address.'),
        evidence: cloudEvidence(f),
        steps: plainPort ? [
          text('核对 broker 地址：mqtts:// 通常是 8883，mqtt:// 通常是 1883，不要混用。', 'Check the broker address: mqtts:// is usually 8883 and mqtt:// usually 1883; do not mix them.'),
        ] : [
          text('在「云平台对接」页确认 CA 证书来自云平台，客户端证书与私钥成对。', 'On the Cloud page, confirm the CA comes from the cloud platform and that the client certificate and key are a pair.'),
          text('证书过期就向云平台换新证书；如果证书「未生效」或「已过期」但日期没问题，先检查本机时钟。', 'Renew an expired certificate; if it is "not yet valid" or "expired" although the dates look right, check the gateway clock first.'),
          text('不要为了连上而关闭证书校验，那会让链路只加密不认人。', 'Do not switch off certificate verification to get connected: the link would be encrypted but unauthenticated.'),
        ],
        docs: 'docs/guides/cloud-tenant.md',
      })];
    },
  },
  {
    id: 'cloud-dns-failed',
    explains: ['spool-dropping'],
    evaluate: (f) => (!cloudDown(f) || cloudErrorKind(f.cloud!.lastError) !== 'dns' ? [] : [finding({
      ruleId: 'cloud-dns-failed', category: 'cloud', severity: 'critical', confidence: 'high', scope: MANAGER,
      title: text('解析不出云平台的域名', 'The cloud broker name does not resolve'),
      cause: text('Manager 容器里解析不出 broker 的域名，连接根本没有发出去。常见于现场没有 DNS、只有内网 DNS，或 Docker 的 DNS 配置不对。',
        'The broker host name does not resolve inside the Manager container, so no connection is attempted. Typical when the site has no DNS or only internal DNS, or Docker DNS is misconfigured.'),
      evidence: cloudEvidence(f),
      steps: [
        text('在本页「连通性探测」里探一下 broker 地址，确认是解析失败而不是连不通。', 'Probe the broker address in Connectivity probe on this page to confirm it is a resolution failure.'),
        text('给 Docker 配可用的 DNS（daemon.json 的 dns，或 compose 的 dns），或者改用 IP 地址并在证书允许的前提下连接。', 'Give Docker a working DNS server (dns in daemon.json or compose), or use an IP address if the certificate allows it.'),
      ],
      docs: GUIDE,
    })]),
  },
  {
    id: 'cloud-unreachable',
    explains: ['spool-dropping'],
    evaluate: (f) => {
      if (!cloudDown(f) || cloudErrorKind(f.cloud!.lastError) !== 'network') return [];
      return [finding({
        ruleId: 'cloud-unreachable', category: 'cloud', severity: 'critical', confidence: 'medium', scope: MANAGER,
        title: text('连不上云平台', 'Cannot reach the cloud broker'),
        // TCP 连上了却等不到 MQTT 应答，与连不上是两种排查方向
        cause: /connack timeout|closed before CONNACK/i.test(f.cloud!.lastError)
          ? text('TCP 能连上，但等不到 broker 的 MQTT 应答（CONNACK）：这个端口上不是 MQTT broker（例如填成了 HTTP 端口），链路上的代理或防火墙截断了连接，或者 broker 过载。',
            'TCP connects but the broker never answers the MQTT handshake (CONNACK): the port is not an MQTT broker (an HTTP port, say), a proxy or firewall on the path cuts the connection, or the broker is overloaded.')
          : f.proxy.configured
          ? text('到 broker 的 TCP 连接被拒绝或超时。注意：云连接是 MQTT，不走配置的 HTTP 代理，防火墙必须直接放行 broker 端口。',
            'TCP connections to the broker are refused or time out. Note that the cloud link is MQTT and does not use the configured HTTP proxy: the firewall must allow the broker port directly.')
          : text('到 broker 的 TCP 连接被拒绝或超时：地址或端口不对，或者防火墙没有放行。', 'TCP connections to the broker are refused or time out: wrong address or port, or the firewall blocks it.'),
        evidence: cloudEvidence(f),
        steps: [
          text('在本页「连通性探测」里探一下 broker 地址和端口。', 'Probe the broker address and port in Connectivity probe on this page.'),
          text('请网络管理员确认出口防火墙放行了 broker 的端口（MQTT 不经 HTTP 代理）。', 'Ask the network administrator to open the broker port on the outbound firewall (MQTT does not go through the HTTP proxy).'),
          text('断网期间数据会进断网缓存，恢复后自动补传；留意缓存占用。', 'While offline, data goes to the offline buffer and is resent automatically; keep an eye on buffer usage.'),
        ],
        docs: GUIDE,
      })];
    },
  },
  {
    id: 'cloud-offline',
    explains: ['spool-dropping'],
    evaluate: (f) => {
      if (!cloudDown(f) || cloudErrorKind(f.cloud!.lastError) !== null) return [];
      if (f.cloud!.state === 'disabled' || f.cloud!.state === 'unconfigured') return [];
      return [finding({
        ruleId: 'cloud-offline', category: 'cloud', severity: 'warning', confidence: 'low', scope: MANAGER,
        title: text('云链路未连通', 'The cloud link is down'),
        cause: text('云链路当前不在线，错误信息不属于已知的几类（认证、TLS、域名、网络）。', 'The cloud link is not online and the error does not match a known category (authentication, TLS, DNS, network).'),
        evidence: cloudEvidence(f),
        steps: [
          text('在本页「连通性探测」里探一下 broker 地址。', 'Probe the broker address in Connectivity probe on this page.'),
          text('到「云平台对接」页看链路状态和最近错误；仍不明白就导出诊断包交给支持人员。', 'Check link status and recent errors on the Cloud page; if still unclear, export a diagnostic bundle for support.'),
        ],
        docs: GUIDE,
      })];
    },
  },
  {
    id: 'spool-corrupt',
    evaluate: (f) => (f.spool?.corrupt ? [finding({
      ruleId: 'spool-corrupt', category: 'storage', severity: 'critical', confidence: 'high', scope: MANAGER,
      title: text('断网缓存文件损坏', 'The offline buffer is corrupted'),
      cause: text('断网缓存发现了损坏的记录。为了不丢数据，所有满载策略都会拒绝新写入，直到修复。',
        'The offline buffer found a damaged record. To avoid losing data, every full-buffer policy now rejects new writes until it is repaired.'),
      evidence: [{ text: text('损坏位置', 'Damaged record'), excerpt: f.spool.corrupt }],
      steps: [
        text('按「断网缓存修复」文档操作：先停服务，离线备份整个缓存目录。', 'Follow the offline buffer recovery guide: stop the service and back up the whole buffer directory first.'),
        text('恢复原始字节后重启。不要删 index.db 或段文件。', 'Restore the original bytes and restart. Never delete index.db or segment files.'),
      ],
      docs: SPOOL_RECOVERY,
    })] : []),
  },
  {
    id: 'spool-write-failed',
    evaluate: (f) => {
      if (!f.spool?.writeError) return [];
      const e = f.spool.writeError;
      const kind = /ENOSPC/.test(e) ? 'enospc' : /EROFS/.test(e) ? 'readonly' : /EACCES|EPERM/.test(e) ? 'permission' : 'io';
      return [finding({
        ruleId: 'spool-write-failed', category: 'storage', severity: 'critical', confidence: 'high', scope: MANAGER, tags: [kind],
        title: text('断网缓存写不进磁盘', 'The offline buffer cannot write to disk'),
        cause: kind === 'enospc' ? text('磁盘已满，缓存写入失败，断网期间的数据会丢。', 'The disk is full, so buffer writes fail and offline data is lost.')
          : kind === 'readonly' ? text('文件系统变成了只读（通常是存储出错后被内核重新挂载为只读）。', 'The file system became read-only (usually remounted read-only by the kernel after a storage error).')
            : kind === 'permission' ? text('Manager 对缓存目录没有写权限（目录属主或挂载方式不对）。', 'The Manager cannot write to the buffer directory (wrong owner or mount options).')
              : text('写缓存时遇到 I/O 错误，存储设备可能有问题。', 'An I/O error occurred while writing the buffer; the storage device may be failing.'),
        evidence: [{ text: text('最近一次写入错误', 'Last write error'), excerpt: e }],
        steps: kind === 'enospc'
          ? [text('先释放磁盘空间（见「数据目录所在磁盘快满了」），写入会自动恢复。', 'Free disk space first (see the disk-full finding); writes recover automatically.')]
          : [
            text('检查数据目录的挂载、属主和存储健康（dmesg、SMART）。', 'Check the data directory mount, owner and storage health (dmesg, SMART).'),
            text('修好后重启 Manager，确认缓存写入恢复正常。', 'Restart the Manager after fixing and confirm buffer writes are healthy again.'),
          ],
        docs: SETTINGS,
      })];
    },
  },
  {
    id: 'spool-dropping',
    evaluate: (f) => {
      const s = f.spool;
      if (!s || (!s.full && s.dropped === 0 && s.rejected === 0)) return [];
      return [finding({
        ruleId: 'spool-dropping', category: 'storage', severity: s.full ? 'critical' : 'warning', confidence: 'high', scope: MANAGER,
        title: text('断网缓存已满，正在丢数据', 'The offline buffer is full and data is being dropped'),
        cause: text(`断网缓存${s.full ? '已写满' : '曾经写满'}，按「${s.policy}」策略处置：已丢弃 ${s.dropped} 条，拒收 ${s.rejected} 条。根本原因通常是云链路长时间不通。`,
          `The offline buffer ${s.full ? 'is full' : 'was full'} and follows the "${s.policy}" policy: ${s.dropped} records dropped, ${s.rejected} rejected. The usual root cause is a long cloud outage.`),
        evidence: [{ text: text(`占用 ${s.usagePercent}%`, `Usage ${s.usagePercent}%`) }],
        steps: [
          text('先恢复云链路，缓存会自动补传并释放空间。', 'Restore the cloud link first; the buffer resends automatically and frees space.'),
          text('断网时间长的现场，在「系统设置 → 数据与空间」调大缓存上限或改满载策略。', 'For long outages, raise the buffer limit or change the full-buffer policy in Settings → Data and storage.'),
        ],
        docs: SETTINGS,
      })];
    },
  },
  {
    id: 'device-id-not-granted',
    evaluate: (f) => {
      const byInstance = new Map<string, typeof f.identityConflicts>();
      for (const c of f.identityConflicts) byInstance.set(c.instanceId, [...(byInstance.get(c.instanceId) ?? []), c]);
      return [...byInstance].map(([instanceId, conflicts]) => finding({
        ruleId: 'device-id-not-granted', category: 'cloud', severity: 'warning', confidence: 'high', scope: { kind: 'instance', instanceId },
        title: text('设备编码属于其他实例，数据没有上云', 'Device IDs belong to another instance, data not sent to the cloud'),
        cause: text(`实例 ${instanceId} 上报了 ${conflicts.length} 个已归属其他实例的设备编码（${list(conflicts.map((c) => c.nodeId))}）。为防止实例间冒用身份，这些数据只记在本地，没有上云。`,
          `Instance ${instanceId} reported ${conflicts.length} device IDs already owned by another instance (${list(conflicts.map((c) => c.nodeId))}). To stop instances impersonating each other, this data is kept locally and not sent to the cloud.`),
        evidence: conflicts.slice(0, 5).map((c) => ({ text: text(`${c.nodeId}：已归属 ${c.owners.join('、') || '其他实例'}，被拒 ${c.count} 次`, `${c.nodeId}: owned by ${c.owners.join(', ') || 'another instance'}, rejected ${c.count} times`) })),
        steps: [
          text('如果两个实例确实采同一台设备，在「云平台对接 → 设备编码归属」里给这个实例授权。', 'If both instances really collect the same device, grant this instance on Cloud → Device ID ownership.'),
          text('如果是复制流程时编码没改，改掉这个实例流程里的设备编码。', 'If the ID was copied with a flow by mistake, change the device ID in this instance flow.'),
        ],
        docs: ISOLATION,
      }));
    },
  },
  {
    id: 'host-memory-high',
    evaluate: (f) => (!f.host || f.host.memPercent === null || f.host.memPercent < 90 ? [] : [finding({
      ruleId: 'host-memory-high', category: 'host', severity: 'warning', confidence: 'medium', scope: MANAGER,
      title: text('宿主内存紧张', 'Host memory is tight'),
      cause: text(`宿主内存已用 ${f.host.memPercent}%。达到 90% 后不能再创建实例，实例也更容易被内核按内存杀掉。`,
        `Host memory is ${f.host.memPercent}% used. At 90% no new instance can be created and instances are more likely to be killed for memory.`),
      evidence: [{ text: text(`内存占用 ${f.host.memPercent}%`, `Memory usage ${f.host.memPercent}%`) }],
      steps: [
        text('删除不用的实例（停止的实例仍占预算），或调低各实例的内存上限。', 'Delete unused instances (stopped ones still reserve budget) or lower instance memory limits.'),
        text('检查宿主上 ThingLinks 以外的进程。', 'Check processes on the host outside ThingLinks.'),
      ],
      docs: ISOLATION,
    })]),
  },
  // ── 实例根因 ──
  {
    id: 'instance-oom',
    explains: INSTANCE_SYMPTOMS,
    evaluate: (f) => f.instances.flatMap((i) => {
      const c = i.health?.container;
      const heap = matching(i.log, /heap out of memory|Reached heap limit|Allocation failed/);
      const killed = c?.oomKilled === true || (c !== undefined && !c.running && c.exitCode === 137);
      if (!killed && heap.length === 0) return [];
      return [finding({
        ruleId: 'instance-oom', category: 'instance', severity: 'critical', confidence: c?.oomKilled || heap.length > 0 ? 'high' : 'medium', scope: instanceScope(i),
        title: text('实例内存不够，被杀掉了', 'The instance ran out of memory and was killed'),
        cause: heap.length > 0
          ? text(`Node-RED 进程堆内存耗尽。实例内存上限 ${i.memLimitMb} MiB。`, `The Node-RED process ran out of heap. The instance memory limit is ${i.memLimitMb} MiB.`)
          : text(`容器超过内存上限 ${i.memLimitMb} MiB，被内核杀掉（退出码 137）。安装大的节点包时 npm 峰值也会超过 300 MiB。`,
            `The container exceeded its ${i.memLimitMb} MiB memory limit and was killed by the kernel (exit code 137). npm can also peak above 300 MiB when installing large node packages.`),
        evidence: [
          ...(c?.oomKilled ? [{ text: text('Docker 标记 OOMKilled = true', 'Docker reports OOMKilled = true') }] : []),
          ...(c?.exitCode !== undefined && !c.running ? [{ text: text(`退出码 ${c.exitCode}`, `Exit code ${c.exitCode}`) }] : []),
          ...(heap.length > 0 ? [{ text: text('日志里的内存耗尽记录', 'Out-of-memory lines in the log'), excerpt: excerpt(heap) }] : []),
        ],
        steps: [
          text(`在实例设置里调高内存上限（当前 ${i.memLimitMb} MiB；要装 OPC UA 等大包至少 512 MiB），然后启动实例。`, `Raise the memory limit in the instance settings (now ${i.memLimitMb} MiB; at least 512 MiB to install large packages such as OPC UA), then start the instance.`),
          text('如果是运行中慢慢涨上去的，检查流程里有没有无限累积的缓存、上下文变量或调试输出。', 'If memory grows during operation, look for flows that accumulate buffers, context variables or debug output without bound.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'network-guard-blocked',
    explains: INSTANCE_SYMPTOMS,
    evaluate: (f) => f.instances.flatMap((i) => {
      const lines = guardSinceStart(i.log);
      const exited78 = i.health?.container.running === false && i.health.container.exitCode === 78;
      // 每次正常启动都会先打印 waiting for verified…，只有失败那两句才算
      if (!exited78 && !lines.some((l) => /isolation unavailable|startup failed/.test(l))) return [];
      return [finding({
        ruleId: 'network-guard-blocked', category: 'network', severity: 'critical', confidence: 'high', scope: instanceScope(i),
        title: text('实例网络隔离未就绪，Node-RED 没有启动', 'Network isolation is not ready, Node-RED was not started'),
        cause: text('实例启动时等待网络保护组件确认隔离规则，超时后为安全起见不启动 Node-RED（退出码 78）。',
          'At start-up the instance waits for the network protection service to confirm its isolation rules; after the timeout it refuses to start Node-RED for safety (exit code 78).'),
        evidence: [...(exited78 ? [{ text: text('退出码 78', 'Exit code 78') }] : []), ...(lines.length ? [{ text: text('网络保护日志', 'Network guard log'), excerpt: excerpt(lines) }] : [])],
        steps: [
          text('docker compose ps 查看网络保护组件是否在运行且健康，并查看它的日志。', 'Run docker compose ps to check that the network protection service is running and healthy, and read its log.'),
          text('组件恢复后再启动实例。不要绕过网络保护直接启动。', 'Start the instance once the service has recovered. Do not bypass network protection.'),
        ],
        docs: ISOLATION,
      })];
    }),
  },
  {
    id: 'image-arch-mismatch',
    explains: INSTANCE_SYMPTOMS,
    evaluate: (f) => f.instances.flatMap((i) => {
      const lines = matching(i.log, /exec format error/);
      return lines.length === 0 ? [] : [finding({
        ruleId: 'image-arch-mismatch', category: 'instance', severity: 'critical', confidence: 'high', scope: instanceScope(i),
        title: text('实例镜像的 CPU 架构不对', 'The instance image is built for another CPU architecture'),
        cause: text(`镜像 ${i.imageTag} 与本机 CPU 架构不一致（例如在 ARM 网关上装了 x86 的离线包）。`, `Image ${i.imageTag} does not match this CPU architecture (for example an x86 offline package on an ARM gateway).`),
        evidence: [{ text: text('启动日志', 'Start-up log'), excerpt: excerpt(lines) }],
        steps: [
          text('用与本机架构一致的离线包重新 docker load 镜像（uname -m 查看架构）。', 'Reload the image from an offline package for this architecture (check with uname -m).'),
          text('然后在实例页重建实例。', 'Then recreate the instance from the instance page.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'node-migration-manual',
    explains: INSTANCE_SYMPTOMS,
    evaluate: (f) => f.instances.flatMap((i) => (i.migration === null ? [] : [finding({
      ruleId: 'node-migration-manual', category: 'nodes', severity: 'critical', confidence: 'high', scope: instanceScope(i),
      title: text('节点迁移需要人工处理', 'The node migration needs manual handling'),
      cause: text(`这个实例的平台节点迁移停在「${i.migration.phase}」（出错阶段：${i.migration.error}），系统没法自动安全地继续或回滚。`,
        `The platform node migration of this instance stopped at "${i.migration.phase}" (failed step: ${i.migration.error}); it cannot safely continue or roll back automatically.`),
      evidence: [{ text: text(`迁移阶段 ${i.migration.phase}，错误 ${i.migration.error}`, `Migration phase ${i.migration.phase}, error ${i.migration.error}`) }],
      steps: [
        text('先备份实例数据目录，不要直接删实例。', 'Back up the instance data directory first; do not delete the instance.'),
        text('按升级文档里「节点迁移需人工处理」的步骤处理。', 'Follow the "node migration needs manual handling" steps in the upgrade guide.'),
      ],
      docs: UPGRADE,
    })])),
  },
  {
    id: 'missing-node-types',
    explains: ['flows-not-started', 'field-devices-unreachable', 'flow-errors'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const missing = missingTypes(i.log);
      if (missing.length === 0 || flowStart(i.log, i.logComplete) === 'started') return [];
      const modules = [...new Set(missing.flatMap((m) => (m.module ? [m.module] : [])))];
      const failedModules = installFailures(i.log).map((x) => x.module);
      const fromFailed = missing.filter((m) => providedByFailedInstall(m, failedModules));
      return [finding({
        ruleId: 'missing-node-types', category: 'nodes', severity: 'critical', confidence: 'high', scope: instanceScope(i),
        ...(fromFailed.length > 0 ? { tags: ['install-failed'] } : {}),
        title: text('流程用到的节点没有安装，流程没有启动', 'Flows use nodes that are not installed, so they did not start'),
        cause: text(`流程里有 ${missing.length} 种节点类型在实例里找不到（${list(missing.map((m) => m.type))}），Node-RED 会一直等它们注册，整个流程都不运行。`,
          `The flows use ${missing.length} node types the instance does not have (${list(missing.map((m) => m.type))}); Node-RED waits for them to register and runs no flows at all.`),
        evidence: [
          { text: text('缺失的节点类型', 'Missing node types'), excerpt: missing.map((m) => (m.module ? `${m.type} ← ${m.module}` : m.type)).join('\n') },
          ...(fromFailed.length > 0 ? [{ text: text(`${list(fromFailed.map((m) => m.type))} 看起来来自安装失败的 ${list(failedModules)}`, `${list(fromFailed.map((m) => m.type))} appear to come from ${list(failedModules)}, whose installation failed`) }] : []),
        ],
        steps: [
          modules.length > 0
            ? text(`在「节点管理」里批准并下发 ${modules.join('、')} 到这个实例（离线现场要先把包导入私有源）。`, `Approve and deploy ${modules.join(', ')} to this instance in Nodes (offline sites must import the package into the private source first).`)
            : text('在「节点管理」里找到提供这些类型的包，批准并下发到这个实例。', 'Find the package providing these types in Nodes, approve it and deploy it to this instance.'),
          text('如果这些节点不需要了，在编辑器里删掉它们再部署。', 'If those nodes are no longer needed, delete them in the editor and deploy.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'credentials-decrypt-failed',
    explains: ['flows-not-started', 'field-devices-unreachable', 'flow-errors'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const lines = matching(sinceBoot(i.log), /Error loading credentials:|Failed to decrypt credentials/);
      return lines.length === 0 ? [] : [finding({
        ruleId: 'credentials-decrypt-failed', category: 'instance', severity: 'critical', confidence: 'high', scope: instanceScope(i),
        title: text('流程凭据解不开', 'Flow credentials cannot be decrypted'),
        cause: text('flows_cred.json 是用另一把 credentialSecret 加密的：通常是把别的实例的数据目录拷了过来，或恢复数据时没带上对应的设置。带凭据的节点（设备口令、证书）都会失效。',
          'flows_cred.json was encrypted with a different credentialSecret, usually because another instance data directory was copied in or data was restored without its settings. Every node with credentials (device passwords, certificates) stops working.'),
        evidence: [{ text: text('Node-RED 日志', 'Node-RED log'), excerpt: excerpt(lines) }],
        steps: [
          text('优先用同一个实例的完整备份恢复（备份里带着对应的密钥）。', 'Prefer restoring from a full backup of this same instance (it carries the matching key).'),
          text('没有备份就在编辑器里重新填写各节点的口令和证书再部署；会丢掉旧凭据。', 'Without a backup, re-enter the passwords and certificates of each node in the editor and deploy; the old credentials are lost.'),
        ],
        docs: 'docs/guides/backup-restore.md',
      })];
    }),
  },
  {
    id: 'npm-install-killed',
    /* 装节点时被杀，比泛泛的「内存不够」更具体：同一实例上两条都命中时以它为准 */
    explains: ['instance-oom', 'missing-node-types#install-failed', ...INSTANCE_SYMPTOMS],
    evaluate: (f) => f.instances.flatMap((i) => {
      const failed = installFailures(i.log).filter((x) => installCause(x.output, i) === 'killed');
      return failed.length === 0 ? [] : [finding({
        ruleId: 'npm-install-killed', category: 'nodes', severity: 'critical', confidence: 'high', scope: instanceScope(i),
        title: text('装节点时内存不够，npm 被杀掉', 'npm was killed for memory while installing nodes'),
        cause: text(`安装 ${list(failed.map((x) => x.module))} 时 npm 超过了实例内存上限 ${i.memLimitMb} MiB。像 node-red-contrib-opcua 这样的大包，npm 峰值超过 300 MiB。`,
          `npm exceeded the ${i.memLimitMb} MiB instance memory limit while installing ${list(failed.map((x) => x.module))}. Large packages such as node-red-contrib-opcua peak above 300 MiB.`),
        evidence: [
          installEvidence(failed),
          ...(i.health?.container.oomKilled ? [{ text: text('容器记录了内存超限（OOMKilled），进程被内核杀掉', 'The container recorded an out-of-memory kill (OOMKilled)') }] : []),
        ],
        steps: [
          text('把实例内存上限调到至少 512 MiB，再重新下发节点。', 'Raise the instance memory limit to at least 512 MiB and deploy the node again.'),
          text('装完后可以按实际运行占用再调回去。', 'You can lower it again afterwards based on actual runtime usage.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'npm-package-missing',
    explains: ['missing-node-types#install-failed'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const failed = installFailures(i.log).filter((x) => installCause(x.output, i) === 'missing');
      return failed.length === 0 ? [] : [finding({
        ruleId: 'npm-package-missing', category: 'nodes', severity: 'warning', confidence: 'high', scope: instanceScope(i),
        title: text('私有源里没有要装的节点包', 'The node package is not in the private source'),
        cause: text(`安装 ${list(failed.map((x) => x.module))} 时私有源回 404：包或这个版本还没导入，且没有配置可用的上游源（离线现场是常态）。`,
          `The private source returned 404 for ${list(failed.map((x) => x.module))}: the package or this version has not been imported and no upstream source is available (normal on offline sites).`),
        evidence: [installEvidence(failed)],
        steps: [
          text('在「节点管理」里导入该包的离线包（版本要一致），或者配置一个可达的上游源。', 'Import the offline package (same version) in Nodes, or configure a reachable upstream source.'),
          text('导入并批准后再下发到实例。', 'Approve it and deploy it to the instance again.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'npm-registry-unreachable',
    explains: ['missing-node-types#install-failed'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const failed = installFailures(i.log).filter((x) => installCause(x.output, i) === 'network');
      return failed.length === 0 ? [] : [finding({
        ruleId: 'npm-registry-unreachable', category: 'nodes', severity: 'warning', confidence: 'medium', scope: instanceScope(i), tags: f.proxy.configured ? ['proxy'] : [],
        title: text('实例连不上节点源', 'The instance cannot reach the node source'),
        cause: text('npm 访问节点源时连接被拒、超时或域名解析失败。实例只能访问 Manager 的私有源（容器内地址），不能直接访问外网。',
          'npm could not reach the node source (refused, timed out or did not resolve). Instances may only use the Manager private source (its container-internal address), not the internet.'),
        evidence: [installEvidence(failed)],
        steps: [
          text('确认实例的 npm 源是 Manager 的容器内地址，而不是浏览器访问用的地址。', 'Make sure the instance npm registry is the Manager container-internal address, not the browser-facing one.'),
          text('配置了代理时，确认 NO_PROXY 覆盖了 Manager 容器名。', 'With a proxy configured, make sure NO_PROXY covers the Manager container name.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'npm-install-failed',
    explains: ['missing-node-types#install-failed'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const failed = installFailures(i.log).filter((x) => ['other', 'disk'].includes(installCause(x.output, i)));
      if (failed.length === 0) return [];
      const disk = failed.some((x) => installCause(x.output, i) === 'disk');
      return [finding({
        ruleId: 'npm-install-failed', category: 'nodes', severity: 'warning', confidence: 'low', scope: instanceScope(i), tags: disk ? ['enospc'] : [],
        title: text('节点安装失败', 'Node installation failed'),
        cause: disk ? text('安装时磁盘写满了。', 'The disk filled up during installation.')
          : text(`安装 ${list(failed.map((x) => x.module))} 失败，原因不属于已知的几类（内存、缺包、网络）。`, `Installing ${list(failed.map((x) => x.module))} failed for a reason outside the known categories (memory, missing package, network).`),
        evidence: [{ text: text('安装失败记录', 'Install failure'), excerpt: excerpt(failed.flatMap((x) => x.output), 8) }],
        steps: [
          text('看证据里 npm 的错误码（npm error code …），常见的是需要编译的原生依赖：离线包要与网关 CPU 架构和系统库一致。', 'Read the npm error code in the evidence; a common cause is a native dependency that needs building: offline packages must match the gateway CPU architecture and libc.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'port-in-use',
    evaluate: (f) => f.instances.flatMap((i) => {
      const lines = matching(sinceFlowsStart(i.log), /EADDRINUSE/);
      if (lines.length === 0) return [];
      const ports = [...new Set(lines.flatMap((l) => { const m = /EADDRINUSE[^\n]*?:(\d{1,5})\b/.exec(l); return m ? [m[1]!] : []; }))];
      return [finding({
        ruleId: 'port-in-use', category: 'instance', severity: 'warning', confidence: 'high', scope: instanceScope(i),
        title: text('流程里有节点监听的端口被占用', 'A node in the flows listens on a port that is already in use'),
        cause: text(`有节点要监听端口${ports.length ? ` ${ports.join('、')}` : ''}，但端口已被占用，这个节点不工作。常见于两个节点配了同一端口，或与 Node-RED 自己的 1880 冲突。`,
          `A node tried to listen on port${ports.length ? ` ${ports.join(', ')}` : ''}, which is already in use, so that node does not work. Usually two nodes share a port or one clashes with Node-RED's own 1880.`),
        evidence: [{ text: text('Node-RED 日志', 'Node-RED log'), excerpt: excerpt(lines) }],
        steps: [
          text('在编辑器里找到监听该端口的节点（TCP 输入、UDP、HTTP 服务、Modbus 服务端等），改成不冲突的端口并部署。', 'In the editor, find the node listening on that port (TCP in, UDP, HTTP server, Modbus server, …), change the port and deploy.'),
          text('需要从宿主访问的端口，还要在实例的端口映射里同步修改。', 'If the port must be reachable from the host, update the instance port mapping too.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  // ── 实例症状 ──
  {
    id: 'instance-restart-loop',
    explains: ['instance-down', 'instance-app-unreachable', 'flows-not-started', 'field-devices-unreachable'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const c = i.health?.container;
      if (!c) return [];
      const alert = f.activeAlerts.includes(`instance:${i.id}`);
      const recent = (ageMs(c.startedAt, f.now) ?? Number.POSITIVE_INFINITY) < 15 * MINUTE;
      if (!alert && !(c.restartCount >= 3 && recent)) return [];
      const errors = matching(i.log, /\[error\]|Error:|FATAL/);
      return [finding({
        ruleId: 'instance-restart-loop', category: 'instance', severity: 'critical', confidence: 'medium', scope: instanceScope(i),
        title: text('实例反复重启', 'The instance keeps restarting'),
        cause: text(`容器已重启 ${c.restartCount} 次，没有找到已知的原因（内存、网络保护、镜像架构）。`, `The container has restarted ${c.restartCount} times and no known cause (memory, network protection, image architecture) was found.`),
        evidence: [
          { text: text(`重启次数 ${c.restartCount}`, `Restart count ${c.restartCount}`) },
          ...(errors.length ? [{ text: text('最近的错误', 'Recent errors'), excerpt: excerpt(errors) }] : []),
        ],
        steps: [
          text('在实例页看完整日志，找每次退出前的最后几行。', 'Read the full log on the instance page and look at the last lines before each exit.'),
          text('最近改过流程或装过节点，先回退那次改动。', 'If flows or nodes changed recently, roll that change back first.'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'instance-container-missing',
    explains: ['field-devices-unreachable'],
    evaluate: (f) => f.instances.filter((i) => i.state === 'missing').map((i) => finding({
      ruleId: 'instance-container-missing', category: 'instance', severity: 'critical', confidence: 'high', scope: instanceScope(i),
      title: text('实例的容器不存在', 'The instance container does not exist'),
      cause: text('容器被手工删除，或者刚从备份恢复。流程和数据目录还在，它的设备都没有在采集。', 'The container was removed manually, or the gateway was just restored from a backup. Flows and data are still there, but none of its devices are collected.'),
      evidence: [{ text: text('Docker 里没有这个实例的容器', 'Docker has no container for this instance') }],
      steps: [text('在实例页点“启动”，会按记录重新创建容器。', 'Select Start on the instance page; the container is recreated from the instance record.')],
      docs: GUIDE,
    })),
  },
  {
    id: 'instance-down',
    explains: ['field-devices-unreachable'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const c = i.health?.container;
      if (!c || c.running || c.state === 'unknown') return [];
      const clean = c.exitCode === 0 || c.exitCode === undefined;
      const tail = (i.log ?? []).slice(-4);
      const enospc = matching(i.log, /ENOSPC/).length > 0;
      return [finding({
        ruleId: 'instance-down', category: 'instance', severity: clean ? 'info' : 'critical', confidence: clean ? 'high' : 'low', scope: instanceScope(i), tags: enospc ? ['enospc'] : [],
        title: clean ? text('实例已停止', 'The instance is stopped') : text(`实例异常退出（退出码 ${c.exitCode}）`, `The instance exited abnormally (exit code ${c.exitCode})`),
        cause: clean ? text('容器正常退出，通常是有人停止了实例。它的设备都不会采集。', 'The container exited normally, usually because someone stopped it. None of its devices are collected.')
          : text('容器以非零退出码退出，没有匹配到已知原因。', 'The container exited with a non-zero code and no known cause was matched.'),
        evidence: [
          { text: text(`容器状态 ${c.state}${c.finishedAt ? `，退出于 ${c.finishedAt}` : ''}`, `Container state ${c.state}${c.finishedAt ? `, exited at ${c.finishedAt}` : ''}`) },
          ...(tail.length && !clean ? [{ text: text('最后几行日志', 'Last log lines'), excerpt: excerpt(tail) }] : []),
        ],
        steps: clean
          ? [text('如果需要它运行，在实例页启动。', 'Start it from the instance page if it should be running.')]
          : [text('在实例页看完整日志，找退出前的错误；修好后启动实例。', 'Read the full log on the instance page for the error before the exit, fix it and start the instance.')],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'instance-app-unreachable',
    explains: ['flows-not-started', 'field-devices-unreachable'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const h = i.health;
      if (!h || !h.container.running || h.app.ok) return [];
      if ((ageMs(h.container.startedAt, f.now) ?? Number.POSITIVE_INFINITY) < MINUTE) return [];
      return [finding({
        ruleId: 'instance-app-unreachable', category: 'instance', severity: 'critical', confidence: 'medium', scope: instanceScope(i),
        title: text('容器在跑，但 Node-RED 不应答', 'The container runs but Node-RED does not answer'),
        cause: text('Manager 访问实例编辑器入口失败：Node-RED 进程卡住、还在启动，或者 Manager 的请求被送去了代理。',
          'The Manager cannot reach the instance editor: Node-RED is hung or still starting, or the Manager request is being sent to a proxy.'),
        evidence: [h.app.status !== null
          ? { text: text(`应用探测回 HTTP ${h.app.status}`, `App probe returned HTTP ${h.app.status}`) }
          : { text: text('应用探测失败', 'App probe failed'), ...(h.app.error ? { excerpt: PROBE_ERRORS_EN[h.app.error] ?? h.app.error } : {}) }],
        steps: [
          text('等一分钟再诊断一次；仍不通就在实例页重启实例。', 'Wait a minute and diagnose again; if it still fails, restart the instance from the instance page.'),
          text('配置了代理时，确认 NO_PROXY 包含 tle-nr-（实例容器名前缀）。', 'With a proxy configured, make sure NO_PROXY includes tle-nr- (the instance container prefix).'),
        ],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'flows-not-started',
    explains: ['field-devices-unreachable'],
    evaluate: (f) => f.instances.flatMap((i) => {
      const h = i.health;
      if (!h || !h.container.running || !h.app.ok || flowStart(i.log, i.logComplete) !== 'stuck') return [];
      if ((ageMs(h.container.startedAt, f.now) ?? Number.POSITIVE_INFINITY) < 2 * MINUTE) return [];
      const problems = matching(i.log, /Error loading flows|\[error\]/);
      return [finding({
        ruleId: 'flows-not-started', category: 'instance', severity: 'warning', confidence: 'low', scope: instanceScope(i),
        title: text('Node-RED 在跑，但流程没有启动', 'Node-RED is running but the flows did not start'),
        cause: text('日志里看不到「Started flows」，也没有匹配到已知原因（缺节点、凭据）。', 'The log has no "Started flows" line and no known cause (missing nodes, credentials) was matched.'),
        evidence: problems.length ? [{ text: text('相关日志', 'Related log lines'), excerpt: excerpt(problems) }] : [],
        steps: [text('打开实例编辑器看顶部提示，或在实例页看完整日志。', 'Open the instance editor and read the banner, or read the full log on the instance page.')],
        docs: GUIDE,
      })];
    }),
  },
  {
    id: 'field-devices-unreachable',
    evaluate: (f) => f.instances.flatMap((i) => {
      if (i.devices.offline.length === 0) return [];
      const errors = fieldErrors(i.log);
      const ranked = [...errors].sort((a, b) => b[1].length - a[1].length);
      const top = ranked[0]?.[0];
      const causes: Record<FieldClass, [Text, Text[]]> = {
        timeout: [text('设备不应答（超时）：IP、端口、站号/单元号不对，或者 Modbus 串口服务器的帧格式（TCP / RTU over TCP）选错了。', 'Devices do not answer (timeouts): wrong IP, port or unit ID, or the wrong framing for a Modbus serial server (TCP vs RTU over TCP).'),
          [text('用「协议试读」对一台离线设备做单点读取，确认地址、端口和站号。', 'Use the protocol trial read on one offline device to confirm address, port and unit ID.'),
            text('串口服务器透传要选 RTU over TCP，站号 1–247。', 'Serial servers in transparent mode need RTU over TCP with unit IDs 1–247.')]],
        refused: [text('设备拒绝连接：端口不对，或者设备上没有开启这个协议服务。', 'Devices refuse the connection: wrong port, or the protocol service is not enabled on the device.'),
          [text('核对设备的协议端口（Modbus 502、S7 102、OPC UA 4840 等），确认设备上服务已开启。', 'Check the protocol port (Modbus 502, S7 102, OPC UA 4840, …) and that the service is enabled on the device.')]],
        unreachable: [text('网络不可达：实例到设备之间没有路由（网段、网关或 VLAN 不通）。', 'Network unreachable: there is no route from the instance to the devices (subnet, gateway or VLAN).'),
          [text('确认网关的现场网卡与设备在同一网段或有路由；在本页「连通性探测」里探设备地址。', 'Make sure the gateway field interface shares a subnet or has a route to the devices; probe a device address in Connectivity probe.')]],
        dns: [text('设备地址用了解析不出的主机名。', 'The device address uses a host name that does not resolve.'),
          [text('改用 IP 地址，或给 Docker 配置能解析该名字的 DNS。', 'Use an IP address, or give Docker a DNS server that resolves the name.')]],
        'modbus-address': [text('设备回了 Modbus 异常 1–3：设备是通的，但功能码、寄存器地址或数量不对。', 'Devices return Modbus exceptions 1–3: they are reachable but the function code, register address or count is wrong.'),
          [text('对照设备手册核对点表的功能码和地址（注意 0 基 / 1 基、40001 写法）。', 'Check function codes and addresses against the device manual (0- vs 1-based, 40001 notation).')]],
        address: [text('设备是通的，但点位地址不存在。', 'Devices are reachable but some point addresses do not exist.'),
          [text('用「读取全部点位」找出被拒的点位并修正地址。', 'Use read-all-points to find the rejected points and fix their addresses.')]],
        's7-access': [text('PLC 拒绝访问：S7-1200/1500 没有开启 PUT/GET 访问，或数据块是优化访问。', 'The PLC denies access: PUT/GET is not enabled on the S7-1200/1500, or the data block uses optimised access.'),
          [text('在 TIA Portal 里开启「允许来自远程对象的 PUT/GET 通信」，并取消数据块的「优化的块访问」，重新下载到 PLC。', 'In TIA Portal enable "Permit access with PUT/GET communication" and disable "Optimized block access" on the data blocks, then download to the PLC.')]],
        'opcua-cert': [text('OPC UA 服务器不信任网关的证书，或安全策略不匹配。', 'The OPC UA server does not trust the gateway certificate, or the security policy does not match.'),
          [text('在 OPC UA 服务器上把网关证书移到受信任列表，并核对安全策略和模式。', 'Move the gateway certificate to the trusted list on the OPC UA server and check the security policy and mode.')]],
      };
      const modbusLines = matching(i.log, MODBUS_FAILING).filter(isProblemLine);
      const groups = new Map<string, { kind: OfflineKind; error: FieldClass | undefined; reported: boolean; devices: OfflineDevice[] }>();
      for (const device of i.devices.offline) {
        const own = device.failure === null ? undefined : fieldClass(device.failure);
        const error = own ?? top;
        const kind = offlineKind(device, error, modbusLines.length > 0);
        const reported = own !== undefined;
        const key = kind === 'log' ? `log ${error} ${reported}` : kind;
        const group = groups.get(key) ?? { kind, error, reported, devices: [] };
        group.devices.push(device);
        groups.set(key, group);
      }
      const checkFlow = text('在编辑器里确认这些设备的采集流程和节点已启用，改动已部署。', 'Make sure the collecting flows and nodes for these devices are enabled and the changes are deployed in the editor.');
      const trialRead = text('用「协议试读」对一台离线设备做单点读取，会直接给出失败原因。', 'Use the protocol trial read on one offline device; it shows the reason for the failure.');
      interface Verdict { confidence: Confidence; suffix?: Text; cause: Text; steps: Text[] }
      const verdicts: Record<Exclude<OfflineKind, 'log'>, Verdict> = {
        stopped: {
          confidence: 'medium', suffix: text('采集没有在运行', 'collection is not running'),
          cause: text('没有运行中的采集节点在上报这些设备：流程或采集节点被停用、删除，或者改完后没有部署。', 'No running collector reports these devices: the flow or its collecting nodes were disabled, deleted, or not deployed after a change.'),
          steps: [checkFlow, text('流程已启用却仍然这样时，查看实例日志里有没有访问 Manager 失败的错误。', 'If the flow is enabled and this remains, look in the instance log for failed requests to the Manager.')],
        },
        unreachable: {
          confidence: 'high', suffix: text('设备地址连不上', 'device address unreachable'),
          cause: text('设备的地址没有应答：设备断电或断网，网关到设备的网络不通，或者 IP 地址不对。', 'The device address does not answer: the device is powered off or disconnected, the network between gateway and device is down, or the IP address is wrong.'),
          steps: [text('先检查设备电源、网线和交换机。', 'Check the device power, network cable and switch first.'),
            text('核对流程里填的 IP 和端口与设备实际设置一致。', 'Check that the IP and port in the flow match the device settings.'),
            text('设备正常时，确认网关的现场网卡与设备在同一网段或有路由；处理后可用本页「连通性探测」复查。', 'If the device is fine, make sure the gateway field interface shares a subnet or has a route to it; then check again with Connectivity probe on this page.')],
        },
        refused: {
          confidence: 'high', suffix: text('端口拒绝连接', 'connection refused'),
          cause: text('设备的 IP 有应答，但端口拒绝连接：协议服务没有开启或正在重启，端口不对，或者这个 IP 现在属于另一台设备。', 'The IP answers but refuses the port: the protocol service is off or restarting, the port is wrong, or the IP now belongs to another device.'),
          steps: [...causes.refused[1], text('设备设置没有问题时，确认这个 IP 没有被另一台设备占用。', 'If the device settings are correct, make sure no other device is using this IP.')],
        },
        dns: { confidence: 'medium', suffix: text('主机名解析不出', 'host name does not resolve'), cause: causes.dns[0], steps: causes.dns[1] },
        reachable: {
          confidence: 'medium', suffix: text('地址连得上，但读不到数据', 'reachable but not readable'),
          cause: text('流程在采集，设备的地址和端口也连得上，但读不到数据：站号、协议或帧格式不对，设备的连接数已占满，或者设备刚刚恢复。', 'The flow is collecting and the address accepts connections, but no data comes back: wrong unit ID, protocol or framing, all device connections in use, or the device has only just recovered.'),
          steps: [text('设备刚恢复时，等一个采集周期后再运行一次诊断。', 'If the device has just recovered, wait one collection cycle and run the diagnosis again.'), trialRead,
            text('关掉同时连接这台设备的其他软件（如调试工具、上位机）：不少设备只允许少量连接。', 'Close other software connected to the device, such as test tools or SCADA: many devices allow only a few connections.')],
        },
        push: {
          confidence: 'medium', suffix: text('没有收到设备上报', 'no reports received'),
          cause: text('这些设备主动上报数据，网关没有收到新数据：设备断电或断网，设备里填的上报地址、端口或主题不对，或者端口没有对外开放。', 'These devices report on their own and the gateway received nothing new: they are off or disconnected, their target address, port or topic is wrong, or the port is not open.'),
          steps: [text('检查设备电源和网络，核对设备里填的上报地址、端口、路径或主题。', 'Check the device power and network, and the target address, port, path or topic set on the device.'),
            text('设备直接连实例端口时，确认实例的端口映射和宿主防火墙已放行；经 MQTT 上报时，确认 Broker 在运行。', 'For devices that connect to an instance port, make sure the port mapping and host firewall allow it; for MQTT, make sure the broker is running.'), checkFlow],
        },
        failing: {
          confidence: 'medium', suffix: text('采集在运行，但读不到数据', 'collection runs but reads nothing'),
          cause: text('流程在采集，但读不到这些设备：设备断电或断网，或者地址、站号等参数不对。这些地址没有做 TCP 探测（UDP 协议、本机地址或经代理访问的地址不适用，或离线地址太多）。', 'The flow is collecting but cannot read these devices: they are off or disconnected, or the address, unit ID or other parameters are wrong. These addresses were not probed over TCP (not applicable to UDP protocols, local or proxied addresses, or too many are offline).'),
          steps: [text('先检查设备电源和网络。', 'Check the device power and network first.'), trialRead],
        },
        idle: {
          confidence: 'low', suffix: text('地址连得上，但没有新数据', 'reachable but no new data'),
          cause: text('设备的地址和端口连得上，日志里也没有采集错误：流程可能没有采集它们，或者错误只显示在编辑器的调试栏里。', 'The address accepts connections and the log shows no collection errors: the flows may not collect these devices, or the errors only appear in the editor debug sidebar.'),
          steps: [checkFlow, text('打开编辑器右侧的调试栏，看有没有读取失败的消息。', 'Open the debug sidebar in the editor and look for failed reads.'), trialRead],
        },
        unknown: {
          confidence: 'low',
          cause: text('这些设备没有新数据，现有信息不足以判断原因：设备可能断电或断网，地址参数可能不对，流程也可能没有采集它们。', 'These devices have no new data and there is not enough information to tell why: they may be off or disconnected, the address may be wrong, or the flows may not collect them.'),
          steps: [text('先检查设备电源和网络，再用本页「连通性探测」或「协议试读」确认设备能不能连上。', 'Check the device power and network first, then use Connectivity probe on this page or the protocol trial read to see whether the device can be reached.'), checkFlow],
        },
      };
      return [...groups.values()].map(({ kind, error, reported, devices }) => {
        const verdict: Verdict = kind === 'log' ? { confidence: reported ? 'high' : 'medium', cause: causes[error!][0], steps: causes[error!][1] } : verdicts[kind];
        const { confidence, suffix, cause, steps } = verdict;
        const n = devices.length;
        const probed = devices.filter((d) => d.probe !== null);
        const failed = kind === 'stopped' ? [] : devices.filter((d) => d.failure !== null);
        const modbus = modbusLines.length > 0 && kind !== 'stopped' && kind !== 'push' && devices.some((d) => /^modbus/i.test(d.protocol));
        return finding({
          ruleId: 'field-devices-unreachable', category: 'field', severity: 'warning', confidence, scope: instanceScope(i),
          title: text(`${n} 台现场设备离线${suffix ? `：${suffix.zh}` : ''}`, `${n === 1 ? '1 field device is' : `${n} field devices are`} offline${suffix ? `: ${suffix.en}` : ''}`),
          cause,
          evidence: [
            { text: text(`离线设备：${list(devices.map((d) => d.nodeId))}`, `Offline devices: ${list(devices.map((d) => d.nodeId))}`) },
            // 地址放摘录里：只有健康读取范围的调用方（MCP）看不到设备地址
            ...(probed.length ? [{
              text: text(`从 Manager 连接了 ${probed.length} 台设备的地址，结果如下`, `Connections from the Manager to device addresses (${probed.length}), with these results`),
              excerpt: probed.slice(0, 6).map((d) => `${d.nodeId} ${d.probe!.target} ${d.probe!.error ?? 'OK'}`).join('\n'),
            }] : []),
            ...(kind !== 'push' && kind !== 'stopped' && devices.every((d) => d.collector === 'running')
              ? [{ text: text('采集流程在运行，上报的状态是离线', 'The collecting flow is running and reports the devices as offline') }] : []),
            ...(failed.length ? [{
              text: text(`流程上报的最近一次采集错误（${failed.length} 台设备）`, `Latest collection error reported by the flow (devices: ${failed.length})`),
              excerpt: failed.slice(0, 6).map((d) => `${d.nodeId} ${d.failure}`).join('\n'),
            }] : []),
            ...(kind === 'log' && !reported ? ranked.slice(0, 2).map(([key, lines]) => ({ text: text(`${lines.length} 条采集错误（${key}）`, `${lines.length} collection errors (${key})`), excerpt: excerpt(lines, 2) })) : []),
            ...(modbus ? [{ text: text(`${modbusLines.length} 条 Modbus 读取失败记录`, `Modbus read failures in the log: ${modbusLines.length}`), excerpt: excerpt(modbusLines, 1) }] : []),
          ],
          steps,
          docs: PROTOCOLS,
        });
      });
    }),
  },
  {
    id: 'flow-errors',
    evaluate: (f) => f.instances.flatMap((i) => {
      const lines = (i.log ?? []).filter((l) => /\[error\]/.test(l) && !KNOWN_LINE.test(l) && !FIELD_CLASSES.some((c) => c.pattern.test(l)));
      if (lines.length === 0) return [];
      const groups = new Map<string, string[]>();
      for (const line of lines) {
        const key = strip(line).replace(/\d+/g, '#').slice(0, 120);
        groups.set(key, [...(groups.get(key) ?? []), line]);
      }
      const top = [...groups.values()].sort((a, b) => b.length - a.length).slice(0, 3);
      return [finding({
        ruleId: 'flow-errors', category: 'instance', severity: 'info', confidence: 'low', scope: instanceScope(i), tags: matching(lines, /ENOSPC/).length ? ['enospc'] : [],
        title: text(`流程报了 ${lines.length} 条错误`, `Flows logged ${lines.length} errors`),
        cause: text('这些错误不属于规则库认识的问题，列出最常见的几类供排查。', 'These errors are not ones the rule library recognises; the most frequent kinds are listed for follow-up.'),
        evidence: top.map((group) => ({ text: text(`出现 ${group.length} 次`, `${group.length} occurrences`), excerpt: excerpt(group, 1) })),
        steps: [text('在编辑器里打开报错的节点，或在实例页看完整日志。', 'Open the failing node in the editor, or read the full log on the instance page.')],
        docs: GUIDE,
      })];
    }),
  },
];
