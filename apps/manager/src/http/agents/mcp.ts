/**
 * Edge MCP 端点：Model Context Protocol 的 Streamable HTTP 传输，只读、无状态，两代协议都接。
 *
 *   · 新一代（2026-07-28 起）：没有握手，每个请求在 params._meta 里自带协议版本和客户端信息；
 *     HTTP 头 MCP-Protocol-Version / Mcp-Method / Mcp-Name 必须与请求体一致，不一致回 400 + HeaderMismatch。
 *     提供 server/discover；结果带 resultType，列表与读取结果带缓存提示 ttlMs / cacheScope。
 *   · 旧一代（2025-11-25 及更早）：initialize 握手后照常调用。本端本来就不发会话号，握手只是走个形式。
 *   请求带了新一代的 _meta 就按新规则处理，否则按旧规则 —— 规范把这叫「双代服务端」。
 *
 * 只实现规范里本端用得到的子集，不引官方 SDK（它会带进 express、hono 等一串依赖）：
 *   · 单一端点，POST 一条 JSON-RPC 消息，回 application/json；不开 SSE 流，GET / DELETE 回 405
 *   · 通知与客户端回给我们的响应一律 202、无正文
 *   · 不发会话号：每个请求都带令牌，独立认证，Manager 重启也不影响已连上的客户端
 *
 * 认证只认 `Authorization: Bearer tle_…` 的 Agent 令牌，不看 Cookie —— 浏览器会话进不来，
 * 令牌也拿不到任何控制台接口。跨源浏览器请求由根上的 Origin 闸门挡掉（POST 带了不认识的 Origin 即 403），
 * 这也是规范要求的防 DNS 重绑。
 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { HttpContext } from '../context.ts';
import { recordAudit } from '../../core/db.ts';
import { auditContext } from '../../core/audit/context.ts';
import { VERSION } from '../../core/version.ts';
import { AgentRateLimiter, resolveAccess, type AgentAccess, type AgentTokenRecord, type AgentTokenStore } from '../../core/agent/tokens.ts';
import {
  RESOURCES, TOOLS, TOPOLOGY_URI, ToolAccessError, ToolInputError, readTopology, type McpToolDeps,
} from '../../core/agent/mcp-tools.ts';
import { PROMPTS, completePromptArgument, promptAllowed } from '../../core/agent/mcp-prompts.ts';
import { existingInstances } from './tokens.ts';

/** 新一代：每个请求自带版本，无握手 */
export const MCP_MODERN_VERSIONS = ['2026-07-28'] as const;
/** 旧一代：initialize 握手协商 */
export const MCP_LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
/** 对外声明的全部版本，按偏好排序（server/discover 与版本错误里都用它） */
export const MCP_PROTOCOL_VERSIONS = [...MCP_MODERN_VERSIONS, ...MCP_LEGACY_VERSIONS] as const;
const LATEST_LEGACY = MCP_LEGACY_VERSIONS[0];

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CLIENT = 'io.modelcontextprotocol/clientInfo';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

/** 规范保留给协议本身的错误码 */
const HEADER_MISMATCH = -32020;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** 缓存提示：结果随令牌范围而变，只能在同一授权下复用 */
const CACHE_LIST_MS = 300_000;
const CACHE_READ_MS = 30_000;

const SERVER_INFO = { name: 'thinglinks-edge', title: 'ThingLinks Edge', version: VERSION };
const CAPABILITIES = {
  tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false }, completions: {},
};

const INSTRUCTIONS = [
  'ThingLinks Edge 现场网关的只读接口。',
  '先调用 get_site_overview 看全局计数，再用 list_instances、list_devices、find_points 或读取 thinglinks://site/topology 资源定位实例、设备和点位；',
  '用 list_points / read_points 读当前值，用 summarize_history 看一段时间的最小、最大、平均和空档，需要逐条样本时用 query_history；',
  '有告警范围时用 list_alerts 和 list_alarm_rules。提示词模板 site_briefing、diagnose_device、review_alarms 给出了常用的排查步骤。',
  '所有工具都不会向设备发送写操作，数据来自边缘缓存。',
].join('');

interface JsonRpcMessage { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown }

type RpcError = { code: number; message: string; data?: unknown };
const rpcError = (code: number, message: string, data?: unknown): RpcError => (data === undefined ? { code, message } : { code, message, data });
type Outcome = { result: Record<string, unknown> } | { error: RpcError; status?: number };

/** 这一条请求按哪一代协议处理 */
interface CallContext {
  access: AgentAccess;
  era: 'modern' | 'legacy';
  /** 新一代为请求声明的版本；旧一代为头里的版本，缺省按 2025-03-26 */
  version: string;
  client?: { name: string; version: string } | undefined;
}

function bearer(req: FastifyRequest): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function clip(value: unknown, max = 64): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function headerOf(req: FastifyRequest, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Mcp-Name / Mcp-Param-* 的值：非 ASCII 等不安全字符由客户端编成 `=?base64?…?=`，比对前先解开。
 * 解不开或含控制字符的返回 undefined，按头不合法处理。
 */
export function decodeHeaderValue(raw: string): string | undefined {
  const encoded = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(raw);
  if (encoded) return Buffer.from(encoded[1]!, 'base64').toString('utf8');
  return /^[\x20-\x7e\t]*$/.test(raw) ? raw : undefined;
}

function clientOf(meta: Record<string, unknown> | undefined): CallContext['client'] {
  const info = meta?.[META_CLIENT];
  if (!info || typeof info !== 'object' || Array.isArray(info)) return undefined;
  const record = info as Record<string, unknown>;
  return { name: clip(record['name']), version: clip(record['version'], 32) };
}

export interface McpRouteDeps {
  tokens: AgentTokenStore;
  tools: McpToolDeps;
  limiter?: AgentRateLimiter;
}

export function registerMcp(api: FastifyInstance, ctx: HttpContext, deps: McpRouteDeps): void {
  const path = `${ctx.config.basePath}/api/mcp`;
  const limiter = deps.limiter ?? new AgentRateLimiter();

  const audit = (token: AgentTokenRecord, action: string, target: string, result: string, detail: Record<string, unknown>, instanceId?: string) => {
    recordAudit(ctx.db, {
      actor: `agent:${token.name}`, action, target, result, source: 'agent',
      ...(instanceId ? { instanceId } : {}),
      detail: JSON.stringify({ agent: { id: token.id, name: token.name }, feature: 'mcp', ...detail }),
    });
  };
  /** 审计里带上协议版本和（新一代每次都报的）客户端身份，便于回溯是哪个客户端、哪一代协议发的 */
  const callAudit = (call: CallContext, action: string, target: string, result: string, detail: Record<string, unknown>, instanceId?: string) =>
    audit(call.access.token, action, target, result, {
      protocolVersion: call.version, ...(call.client ? { client: call.client } : {}), ...detail,
    }, instanceId);

  const unauthorized = (reply: FastifyReply, message: string, code = 401) => reply.code(code)
    .header('www-authenticate', 'Bearer realm="ThingLinks Edge MCP", error="invalid_token"')
    .send({ error: message });

  const notAllowed = (_req: FastifyRequest, reply: FastifyReply) => reply.code(405).header('allow', 'POST')
    .send({ error: '此端点只接受 POST：本服务不提供 SSE 推送流，也不维护会话' });
  api.get(path, notAllowed);
  api.delete(path, notAllowed);

  // 审计上下文：记下来源 IP，并把本次出示的令牌列为密文，任何审计字段里出现都会被抹掉
  api.post(path, (req, reply) => {
    const presented = bearer(req);
    return auditContext.run({ operationId: '', source: 'agent', ip: req.ip, instanceId: '', secrets: presented ? [presented] : [] },
      () => handle(req, reply, presented));
  });

  async function handle(req: FastifyRequest, reply: FastifyReply, presented: string | undefined) {
    // ── 认证与范围 ─────────────────────────────────────────────
    if (!presented) return unauthorized(reply, '缺少 Agent 令牌：请在 Authorization 头中携带 Bearer 令牌');
    const auth = deps.tokens.authenticate(presented);
    if (!auth.ok) {
      if (auth.reason === 'revoked' || auth.reason === 'expired') {
        audit(auth.record, 'mcp.auth-rejected', auth.record.name, 'fail', { reason: auth.reason });
        return unauthorized(reply, auth.reason === 'revoked' ? '令牌已被吊销' : '令牌已过期');
      }
      return unauthorized(reply, '令牌无效');
    }
    const access = resolveAccess(auth.record, ctx.users, existingInstances(ctx));
    if (!access) {
      audit(auth.record, 'mcp.auth-rejected', auth.record.name, 'fail', { reason: 'creator-unavailable' });
      return unauthorized(reply, '令牌的签发账号已停用或不存在', 403);
    }
    const wait = limiter.take(auth.record.id, auth.record.ratePerMinute);
    if (wait > 0) return reply.code(429).header('retry-after', String(wait)).send({ error: `请求过于频繁，请 ${wait} 秒后再试` });
    deps.tokens.touch(auth.record.id);

    // ── 协议外壳 ───────────────────────────────────────────────
    const message = req.body as JsonRpcMessage | unknown[] | undefined;
    if (Array.isArray(message)) {
      return reply.code(400).send({ jsonrpc: '2.0', id: null, error: rpcError(-32600, '不支持批量请求，请逐条发送') });
    }
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
      return reply.code(400).send({ jsonrpc: '2.0', id: null, error: rpcError(-32600, '不是有效的 JSON-RPC 2.0 消息') });
    }
    const hasId = typeof message.id === 'string' || typeof message.id === 'number';
    const id = hasId ? message.id as string | number : null;
    const unsupported = (requested: string) => reply.code(400).send({
      jsonrpc: '2.0', id,
      error: rpcError(UNSUPPORTED_PROTOCOL_VERSION, `不支持的 MCP 协议版本 ${requested.slice(0, 32)}`, { supported: MCP_PROTOCOL_VERSIONS, requested: requested.slice(0, 32) }),
    });
    const mismatch = (text: string) => reply.code(400).send({ jsonrpc: '2.0', id, error: rpcError(HEADER_MISMATCH, `请求头与请求体不一致：${text}`) });

    const headerVersion = headerOf(req, 'mcp-protocol-version');
    if (headerVersion !== undefined && !(MCP_PROTOCOL_VERSIONS as readonly string[]).includes(headerVersion)) return unsupported(headerVersion);
    // 通知（无 id）与客户端发回的响应（无 method）：收下即可
    if (typeof message.method !== 'string' || !hasId) return reply.code(202).send();

    const method = message.method;
    const params = (message.params && typeof message.params === 'object' && !Array.isArray(message.params) ? message.params : {}) as Record<string, unknown>;
    const meta = params['_meta'] && typeof params['_meta'] === 'object' && !Array.isArray(params['_meta'])
      ? params['_meta'] as Record<string, unknown> : undefined;
    const metaVersion = meta?.[META_VERSION];

    // ── 判定这一条请求属于哪一代 ─────────────────────────────────
    let call: CallContext;
    if (typeof metaVersion === 'string' && (MCP_MODERN_VERSIONS as readonly string[]).includes(metaVersion)) {
      if (headerVersion !== metaVersion) return mismatch(`MCP-Protocol-Version 头${headerVersion ? `（${headerVersion}）` : '缺失'}，请求体为 ${metaVersion}`);
      if (headerOf(req, 'mcp-method') !== method) return mismatch('Mcp-Method 头缺失或与 method 不一致');
      const nameSource = method === 'tools/call' || method === 'prompts/get' ? params['name'] : method === 'resources/read' ? params['uri'] : undefined;
      if (nameSource !== undefined) {
        const raw = headerOf(req, 'mcp-name');
        const decoded = raw === undefined ? undefined : decodeHeaderValue(raw);
        if (decoded === undefined || decoded !== nameSource) return mismatch('Mcp-Name 头缺失、不合法或与请求体不一致');
      }
      call = { access, era: 'modern', version: metaVersion, client: clientOf(meta) };
    } else if (metaVersion !== undefined) {
      if (typeof metaVersion !== 'string' || !(MCP_LEGACY_VERSIONS as readonly string[]).includes(metaVersion)) return unsupported(String(metaVersion));
      call = { access, era: 'legacy', version: metaVersion };
    } else if (headerVersion !== undefined && (MCP_MODERN_VERSIONS as readonly string[]).includes(headerVersion)) {
      return mismatch(`MCP-Protocol-Version 头为 ${headerVersion}，但请求体 _meta 里没有协议版本`);
    } else {
      // 2025-06-18 之前的客户端不发版本头，规范允许按 2025-03-26 处理
      call = { access, era: 'legacy', version: headerVersion ?? '2025-03-26' };
    }

    try {
      const outcome = await dispatch(method, params, call);
      if ('error' in outcome) return reply.code(outcome.status ?? 200).send({ jsonrpc: '2.0', id, error: outcome.error });
      const result = call.era === 'modern'
        ? { ...outcome.result, resultType: 'complete', _meta: { [META_SERVER]: SERVER_INFO } }
        : outcome.result;
      return reply.send({ jsonrpc: '2.0', id, result });
    } catch (error) {
      req.log.error({ err: error }, 'MCP 请求处理失败');
      return reply.send({ jsonrpc: '2.0', id, error: rpcError(-32603, '内部错误') });
    }
  }

  async function dispatch(method: string, params: Record<string, unknown>, call: CallContext): Promise<Outcome> {
    const { access, era } = call;
    const modern = era === 'modern';
    // 新一代：列表与读取结果都要带缓存提示；结果因令牌而异，只能 private
    const cacheable = (ttlMs: number) => (modern ? { ttlMs, cacheScope: 'private' } : {});
    // 新一代对未实现的方法回 404，好让客户端分清「新服务端没有这个方法」和「根本不是新服务端」
    const notFound = (): Outcome => ({ error: rpcError(-32601, `不支持的方法：${method}`), ...(modern ? { status: 404 } : {}) });
    // 资源不存在：新一代改用 -32602（Invalid params），旧一代仍是 -32002
    const noResource = (text: string): Outcome => ({ error: rpcError(modern ? -32602 : -32002, text) });

    switch (method) {
      case 'server/discover':
        callAudit(call, 'mcp.discover', call.client?.name || 'unknown-client', 'ok', {});
        return {
          result: {
            supportedVersions: [...MCP_PROTOCOL_VERSIONS], capabilities: CAPABILITIES, instructions: INSTRUCTIONS,
            ...(modern ? cacheable(CACHE_LIST_MS) : { serverInfo: SERVER_INFO }),
          },
        };
      case 'initialize': {
        if (modern) return notFound();
        const requested = clip(params['protocolVersion'], 32);
        const protocolVersion = (MCP_LEGACY_VERSIONS as readonly string[]).includes(requested) ? requested : LATEST_LEGACY;
        const client = (params['clientInfo'] && typeof params['clientInfo'] === 'object' ? params['clientInfo'] : {}) as Record<string, unknown>;
        audit(access.token, 'mcp.initialize', clip(client['name']) || 'unknown-client', 'ok', {
          client: { name: clip(client['name']), version: clip(client['version'], 32) }, protocolVersion,
        });
        return { result: { protocolVersion, capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS } };
      }
      case 'ping':
        // 2026-07-28 删除了 ping
        return modern ? notFound() : { result: {} };
      case 'tools/list':
        return {
          result: {
            tools: TOOLS.filter((tool) => tool.scope === 'any' || access.scopes.has(tool.scope)).map((tool) => ({
              name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema,
              annotations: { title: tool.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            })),
            ...cacheable(CACHE_LIST_MS),
          },
        };
      case 'tools/call':
        return callTool(params, call);
      case 'resources/list':
        return {
          result: {
            resources: RESOURCES.filter((r) => access.scopes.has(r.scope)).map(({ scope: _scope, ...resource }) => resource),
            ...cacheable(CACHE_LIST_MS),
          },
        };
      case 'resources/templates/list':
        return { result: { resourceTemplates: [], ...cacheable(CACHE_LIST_MS) } };
      case 'prompts/list':
        return {
          result: {
            prompts: PROMPTS.filter((prompt) => promptAllowed(prompt, access)).map((prompt) => ({
              name: prompt.name, title: prompt.title, description: prompt.description,
              arguments: prompt.arguments.map(({ name, description, required }) => ({ name, description, required: required === true })),
            })),
            ...cacheable(CACHE_LIST_MS),
          },
        };
      case 'prompts/get':
        return getPrompt(params, call);
      case 'completion/complete':
        return complete(params, call);
      case 'resources/read': {
        const uri = clip(params['uri'], 256);
        const resource = RESOURCES.find((r) => r.uri === uri);
        if (!resource) return noResource(`资源不存在：${uri}`);
        if (!access.scopes.has(resource.scope)) {
          callAudit(call, 'mcp.resources/read', uri, 'rejected', { reason: 'scope', scope: resource.scope });
          return noResource(`此令牌没有 ${resource.scope} 范围，不能读取 ${uri}`);
        }
        const { data, summary } = uri === TOPOLOGY_URI ? readTopology(access, deps.tools) : { data: {}, summary: {} };
        callAudit(call, 'mcp.resources/read', uri, 'ok', { output: summary });
        return { result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }], ...cacheable(CACHE_READ_MS) } };
      }
      default:
        return notFound();
    }
  }

  /** 提示词参数按规范是字符串到字符串的表；别的类型一律当参数错误 */
  function stringArgs(raw: unknown): Record<string, string> | undefined {
    if (raw === undefined) return {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length > 16 || entries.some(([key, value]) => typeof value !== 'string' || key.length > 64 || value.length > 256)) return undefined;
    return Object.fromEntries(entries) as Record<string, string>;
  }

  async function getPrompt(params: Record<string, unknown>, call: CallContext): Promise<Outcome> {
    const name = clip(params['name'], 64);
    const invalid = (text: string, result: 'fail' | 'rejected', detail: Record<string, unknown> = {}, instanceId?: string): Outcome => {
      callAudit(call, 'mcp.prompts/get', name || 'unknown-prompt', result, { prompt: name, ...detail }, instanceId);
      return { error: rpcError(-32602, text) };
    };
    const prompt = PROMPTS.find((p) => p.name === name);
    if (!prompt) return invalid(`未知提示词：${name}`, 'fail', { reason: 'unknown' });
    if (!promptAllowed(prompt, call.access)) return invalid(`此令牌没有 ${prompt.scope} 范围，不能使用提示词 ${name}`, 'rejected', { reason: 'scope', scope: prompt.scope });
    const args = stringArgs(params['arguments']);
    if (!args) return invalid('arguments 须为字符串到字符串的对象', 'fail', { reason: 'input' });
    const unknown = Object.keys(args).filter((key) => !prompt.arguments.some((a) => a.name === key));
    if (unknown.length) return invalid(`不支持的参数：${unknown.join(', ')}`, 'fail', { reason: 'input', input: args });
    try {
      const { text, instanceId } = prompt.render(args, call.access, deps.tools);
      callAudit(call, 'mcp.prompts/get', name, 'ok', { prompt: name, input: args }, instanceId);
      return { result: { description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text } }] } };
    } catch (error) {
      if (error instanceof ToolAccessError) return invalid(error.message, 'rejected', { reason: 'instance', input: args, instanceId: error.instanceId }, error.instanceId);
      if (error instanceof ToolInputError) return invalid(error.message, 'fail', { reason: 'input', input: args, message: error.message });
      throw error;
    }
  }

  /** 只补全提示词参数；本端没有资源模板，资源引用一律回空列表 */
  async function complete(params: Record<string, unknown>, call: CallContext): Promise<Outcome> {
    const ref = (params['ref'] && typeof params['ref'] === 'object' && !Array.isArray(params['ref']) ? params['ref'] : {}) as Record<string, unknown>;
    const argument = (params['argument'] && typeof params['argument'] === 'object' && !Array.isArray(params['argument']) ? params['argument'] : {}) as Record<string, unknown>;
    const contextRaw = params['context'] && typeof params['context'] === 'object' && !Array.isArray(params['context'])
      ? (params['context'] as Record<string, unknown>)['arguments'] : undefined;
    const context = stringArgs(contextRaw) ?? {};
    const argName = clip(argument['name'], 64);
    const value = clip(argument['value'], 128);
    const target = ref['type'] === 'ref/prompt' ? clip(ref['name'], 64) : clip(ref['uri'], 256);
    const detail = { ref: { type: clip(ref['type'], 16), target }, argument: argName };
    const done = (values: { values: string[]; total: number; hasMore: boolean }): Outcome => {
      callAudit(call, 'mcp.completion/complete', target || 'unknown-ref', 'ok', { ...detail, output: { values: values.values.length } });
      return { result: { completion: values } };
    };
    if (ref['type'] === 'ref/resource') return done({ values: [], total: 0, hasMore: false });
    const prompt = ref['type'] === 'ref/prompt' ? PROMPTS.find((p) => p.name === target) : undefined;
    if (!prompt || !promptAllowed(prompt, call.access) || typeof argument['name'] !== 'string' || typeof argument['value'] !== 'string') {
      callAudit(call, 'mcp.completion/complete', target || 'unknown-ref', prompt ? 'rejected' : 'fail', { ...detail, reason: prompt ? 'scope' : 'input' });
      return { error: rpcError(-32602, prompt ? `此令牌不能使用提示词 ${target}` : '补全引用无效：只支持本端提示词的参数') };
    }
    return done(completePromptArgument(prompt, argName, value, context, call.access, deps.tools));
  }

  async function callTool(params: Record<string, unknown>, call: CallContext): Promise<Outcome> {
    const { access } = call;
    const name = clip(params['name'], 64);
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return { error: rpcError(-32602, `未知工具：${name}`) };
    const rawArgs = params['arguments'] ?? {};
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return { error: rpcError(-32602, 'arguments 须为对象') };
    const args = rawArgs as Record<string, unknown>;
    const failed = (text: string): Outcome => ({ result: { content: [{ type: 'text', text }], isError: true } });
    const operation = { tool: name, input: args, call: randomUUID() };

    if (tool.scope !== 'any' && !access.scopes.has(tool.scope)) {
      callAudit(call, 'mcp.tools/call', name, 'rejected', { ...operation, reason: 'scope', scope: tool.scope });
      return failed(`此令牌没有 ${tool.scope} 范围，不能调用 ${name}`);
    }
    try {
      const out = await tool.run(args, access, deps.tools);
      callAudit(call, 'mcp.tools/call', name, 'ok', { ...operation, output: out.summary }, out.instanceId);
      return { result: { content: [{ type: 'text', text: JSON.stringify(out.data) }], structuredContent: out.data } };
    } catch (error) {
      if (error instanceof ToolAccessError) {
        callAudit(call, 'mcp.tools/call', name, 'rejected', { ...operation, reason: 'instance', instanceId: error.instanceId }, error.instanceId);
        return failed(error.message);
      }
      if (error instanceof ToolInputError) {
        callAudit(call, 'mcp.tools/call', name, 'fail', { ...operation, reason: 'input', message: error.message });
        return failed(error.message);
      }
      callAudit(call, 'mcp.tools/call', name, 'fail', { ...operation, reason: 'error' });
      return failed('读取失败，请稍后重试；问题持续时请联系现场管理员查看日志');
    }
  }
}
