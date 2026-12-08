import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb, type Db } from '../../core/db.ts';
import { PointAlarmService } from '../../core/alarms/service.ts';
import { AuthService } from '../../core/auth/service.ts';
import { deriveKey } from '../../core/auth/crypto.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { FieldRegistry } from '../../core/edge/registry.ts';
import { ValueHistory } from '../../core/edge/history.ts';
import { AgentRateLimiter, AgentTokenStore } from '../../core/agent/tokens.ts';
import type { McpToolDeps } from '../../core/agent/mcp-tools.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { mcpEndpoint, registerAgentTokens } from './tokens.ts';
import { decodeHeaderValue, registerMcp } from './mcp.ts';
import { registerEditorOriginGate } from '../editor-origin-server.ts';

const password = 'agent-test-password';

async function fixture(tools: Partial<McpToolDeps> | ((db: Db) => Partial<McpToolDeps>) = {}) {
  const db = openDb(':memory:'); const auth = new AuthService(db, deriveKey('test-key', 'test-salt'));
  auth.createFirstAdmin('admin', password);
  const session = auth.login('admin', password); assert.ok('sid' in session);
  for (const id of ['a', 'b']) {
    db.prepare(`INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,'test',512,0.5,?,'test')`)
      .run(id, `Line ${id.toUpperCase()}`, `/red/${id}/`);
  }
  const history = new ValueHistory(db, { maxRows: 100, minGapSec: 0 });
  const registry = new FieldRegistry(db, history);
  for (const id of ['a', 'b']) {
    registry.upsertDevice(id, { nodeId: 'pump-1', name: 'Pump 1', protocol: 'modbus-tcp', address: '10.0.0.9:502' });
    registry.upsertTag(id, { nodeId: 'pump-1', serviceCode: 'main', tagId: 'pressure', unit: 'bar' });
    registry.recordValues(id, [{ nodeId: 'pump-1', serviceCode: 'main', tagId: 'pressure', value: 1.5, at: '2026-12-08T08:00:00Z' }]);
    registry.recordValues(id, [{ nodeId: 'pump-1', serviceCode: 'main', tagId: 'pressure', value: 1.7, at: '2026-12-08T08:05:00Z' }]);
  }

  const app = Fastify(); await app.register(cookie);
  const ctx = createContext({ config: { basePath: '', cookieSecure: false, externalUrl: 'http://localhost:19100/',
    allowedOrigins: ['http://localhost:19100'], editorPortRange: { min: 40100, max: 40101 } }, db, auth,
    proxySessions: new ProxySessionRegistry(), repo: {} } as unknown as ServerDeps);
  const tokens = new AgentTokenStore(db, Buffer.alloc(32, 7));
  const health = async (id: string) => ({
    verdict: 'ok', container: { state: 'running' }, app: { ok: true, status: 200, latencyMs: 4, error: 'secret detail' },
    flow: { started: true, recentErrors: 0, lastError: 'secret detail' }, id,
  });
  registerEditorOriginGate(app, ctx);
  registerAgentTokens(app, ctx, tokens);
  registerMcp(app, ctx, {
    tokens,
    limiter: new AgentRateLimiter(),
    tools: {
      db, history, listInstances: async () => [{ id: 'a', state: 'running', running: true }] as never,
      health: health as never, ...(typeof tools === 'function' ? tools(db) : tools),
    },
  });
  const headers = { cookie: `tle_sid=${session.sid}; tle_csrf=test-csrf`, 'x-csrf-token': 'test-csrf' };
  const issue = (input: Record<string, unknown>, by = 'admin') => tokens.issue(input, by, new Set(['a', 'b']));
  let next = 1;
  const rpc = (token: string, method: string, params?: unknown, extra: Record<string, string> = {}) => app.inject({
    method: 'POST', url: '/api/mcp',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...extra },
    payload: { jsonrpc: '2.0', id: next++, method, ...(params === undefined ? {} : { params }) },
  });
  /** 2026-07-28：版本与客户端信息放在 _meta，HTTP 头镜像 method / name；override 用来故意弄错某个头 */
  const modern = (token: string, method: string, params: Record<string, unknown> = {}, override: Record<string, string | undefined> = {}, version = '2026-07-28') => {
    const name = method === 'tools/call' ? params['name'] : method === 'resources/read' ? params['uri'] : undefined;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': version, 'mcp-method': method, ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
    };
    for (const [key, value] of Object.entries(override)) { if (value === undefined) delete headers[key]; else headers[key] = value; }
    return app.inject({ method: 'POST', url: '/api/mcp', headers, payload: {
      jsonrpc: '2.0', id: next++, method,
      params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'modern-client', version: '2.0' }, 'io.modelcontextprotocol/clientCapabilities': {} } },
    } });
  };
  const agentAudit = () => db.prepare(`SELECT actor, action, target, result, source, ip, instance_id AS instanceId, module, detail
    FROM audit WHERE source = 'agent' ORDER BY id`).all() as Array<Record<string, string>>;
  return { app, ctx, db, auth, tokens, headers, issue, rpc, modern, agentAudit, close: async () => { await app.close(); db.close(); } };
}

test('token management is admin-only, CSRF-protected and never lists the secret', async t => {
  const f = await fixture(); t.after(f.close);
  const users = new UserRepo(f.db);
  f.auth.changePassword('viewer', users.create('viewer', 'viewer', 'admin'), 'viewer-ready-password');
  const viewer = f.auth.login('viewer', 'viewer-ready-password'); assert.ok('sid' in viewer);

  assert.equal((await f.app.inject({ url: '/api/agents/tokens' })).statusCode, 401);
  assert.equal((await f.app.inject({ url: '/api/agents/tokens', headers: { cookie: `tle_sid=${viewer.sid}` } })).statusCode, 403);

  const body = { name: 'Plant assistant', scopes: ['field:read'], instanceIds: ['a'] };
  const noCsrf = await f.app.inject({ method: 'POST', url: '/api/agents/tokens', headers: { cookie: f.headers.cookie }, payload: body });
  assert.equal(noCsrf.statusCode, 403);
  const bad = (payload: object) => f.app.inject({ method: 'POST', url: '/api/agents/tokens', headers: f.headers, payload });
  assert.equal((await bad({ ...body, createdBy: 'someone' })).statusCode, 400);
  assert.equal((await bad({ ...body, instanceIds: ['missing'] })).statusCode, 400);
  assert.equal((await bad({ ...body, scopes: ['write'] })).statusCode, 400);

  const created = await bad(body);
  assert.equal(created.statusCode, 201);
  assert.equal(created.headers['cache-control'], 'no-store');
  const { token, record } = created.json();
  assert.match(token, /^tle_[0-9a-f]{16}_/);
  assert.equal((await bad(body)).statusCode, 409);

  const listed = await f.app.inject({ url: '/api/agents/tokens', headers: f.headers });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.json().endpoint, 'http://localhost:19100/api/mcp');
  assert.deepEqual(listed.json().scopes, ['field:read', 'health:read', 'alerts:read']);
  const text = listed.body;
  assert.ok(!text.includes(token.split('_')[2]), 'list must not contain the secret');
  assert.ok(!/secret_hash|secretHash/.test(text));

  assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/agents/tokens/nothex', headers: f.headers })).statusCode, 404);
  assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/agents/tokens/${record.id}`, headers: { cookie: f.headers.cookie } })).statusCode, 403);
  for (let i = 0; i < 2; i++) {
    const revoked = await f.app.inject({ method: 'DELETE', url: `/api/agents/tokens/${record.id}`, headers: f.headers });
    assert.equal(revoked.statusCode, 200); assert.ok(revoked.json().revokedAt);
  }
  const actions = (f.db.prepare(`SELECT action FROM audit WHERE action LIKE 'agent-token-%' ORDER BY id`).all() as Array<{ action: string }>).map(r => r.action);
  assert.deepEqual(actions, ['agent-token-create', 'agent-token-revoke']);
  // The plain token never reaches the audit trail.
  assert.equal(f.db.prepare(`SELECT count(*) AS n FROM audit WHERE detail LIKE ?`).get(`%${token}%`)!['n' as never], 0);
});

test('MCP rejects missing, unknown, revoked and orphaned tokens and audits the known ones', async t => {
  const f = await fixture(); t.after(f.close);
  const missing = await f.app.inject({ method: 'POST', url: '/api/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'ping' } });
  assert.equal(missing.statusCode, 401);
  assert.match(String(missing.headers['www-authenticate']), /^Bearer realm=/);
  assert.equal((await f.rpc('tle_0123456789abcdef_nope', 'ping')).statusCode, 401);
  assert.equal((await f.rpc('not-a-token', 'ping')).statusCode, 401);

  const { token, record } = f.issue({ name: 'revoked', scopes: ['field:read'], instanceIds: ['a'] });
  assert.equal((await f.rpc(token, 'ping')).statusCode, 200);
  f.tokens.revoke(record.id, 'admin');
  assert.equal((await f.rpc(token, 'ping')).statusCode, 401);

  // A token outlives its creator's account only as long as the account is enabled.
  const users = new UserRepo(f.db);
  users.create('ops', 'admin', 'admin');
  const orphan = f.issue({ name: 'orphan', scopes: ['field:read'], instanceIds: ['a'] }, 'ops');
  users.setDisabled('ops', true);
  assert.equal((await f.rpc(orphan.token, 'ping')).statusCode, 403);

  const rows = f.agentAudit();
  assert.deepEqual(rows.map(r => [r.actor, r.action, r.result, r.module]), [
    ['agent:revoked', 'mcp.auth-rejected', 'fail', 'agents'],
    ['agent:orphan', 'mcp.auth-rejected', 'fail', 'agents'],
  ]);
  assert.ok(rows.every(r => r.ip === '127.0.0.1'), 'agent rows carry the caller address');
});

test('MCP rate limits per token with Retry-After', async t => {
  const f = await fixture(); t.after(f.close);
  const { token } = f.issue({ name: 'slow', scopes: ['field:read'], instanceIds: ['a'], ratePerMinute: 2 });
  assert.equal((await f.rpc(token, 'ping')).statusCode, 200);
  assert.equal((await f.rpc(token, 'ping')).statusCode, 200);
  const limited = await f.rpc(token, 'ping');
  assert.equal(limited.statusCode, 429);
  assert.ok(Number(limited.headers['retry-after']) >= 1);
});

test('MCP protocol envelope: negotiation, notifications, batches, versions and methods', async t => {
  const f = await fixture(); t.after(f.close);
  const { token } = f.issue({ name: 'proto', scopes: ['field:read'], instanceIds: ['a'] });

  const init = await f.rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0' } });
  assert.equal(init.statusCode, 200);
  const result = init.json().result;
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.equal(result.serverInfo.name, 'thinglinks-edge');
  assert.deepEqual(Object.keys(result.capabilities).sort(), ['resources', 'tools']);
  const future = await f.rpc(token, 'initialize', { protocolVersion: '2099-01-01', capabilities: {}, clientInfo: { name: 'x' } });
  assert.equal(future.json().result.protocolVersion, '2025-11-25');

  const notify = await f.app.inject({ method: 'POST', url: '/api/mcp', headers: { authorization: `Bearer ${token}` },
    payload: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(notify.statusCode, 202); assert.equal(notify.body, '');
  const batch = await f.app.inject({ method: 'POST', url: '/api/mcp', headers: { authorization: `Bearer ${token}` },
    payload: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.equal(batch.statusCode, 400); assert.equal(batch.json().error.code, -32600);
  const notRpc = await f.app.inject({ method: 'POST', url: '/api/mcp', headers: { authorization: `Bearer ${token}` }, payload: { id: 1, method: 'ping' } });
  assert.equal(notRpc.statusCode, 400);
  const oldHeader = await f.rpc(token, 'ping', undefined, { 'mcp-protocol-version': '1999-01-01' });
  assert.equal(oldHeader.statusCode, 400);
  assert.deepEqual(oldHeader.json().error.data, { supported: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26'], requested: '1999-01-01' });
  assert.equal((await f.rpc(token, 'ping', undefined, { 'mcp-protocol-version': '2025-03-26' })).statusCode, 200);
  assert.equal((await f.rpc(token, 'sampling/createMessage', {})).json().error.code, -32601);

  // DNS rebinding: a browser page on another origin cannot drive the endpoint even with a stolen token.
  assert.equal((await f.rpc(token, 'ping', undefined, { origin: 'http://evil.example' })).statusCode, 403);
  assert.equal((await f.rpc(token, 'ping', undefined, { origin: 'http://localhost:19100' })).statusCode, 200);
  for (const method of ['GET', 'DELETE'] as const) {
    const res = await f.app.inject({ method, url: '/api/mcp', headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 405); assert.equal(res.headers['allow'], 'POST');
  }
  const initRow = f.agentAudit().find(r => r.action === 'mcp.initialize')!;
  assert.equal(initRow.target, 'test-client');
});

test('MCP tools follow token scopes and instances, and every call is audited as the agent', async t => {
  const f = await fixture(); t.after(f.close);
  const { token } = f.issue({ name: 'field-only', scopes: ['field:read'], instanceIds: ['a'] });

  const names = (await f.rpc(token, 'tools/list')).json().result.tools.map((tool: { name: string }) => tool.name);
  assert.deepEqual(names, ['list_instances', 'list_devices', 'list_points', 'read_points', 'query_history']);
  const listed = (await f.rpc(token, 'tools/list')).json().result.tools[0];
  assert.equal(listed.annotations.readOnlyHint, true);

  const instances = (await f.rpc(token, 'tools/call', { name: 'list_instances', arguments: {} })).json().result.structuredContent;
  assert.deepEqual(instances.instances, [{ id: 'a', name: 'Line A', state: 'running', running: true }]);

  const devices = (await f.rpc(token, 'tools/call', { name: 'list_devices', arguments: {} })).json().result.structuredContent;
  assert.equal(devices.devices.length, 1);
  assert.equal(devices.devices[0].address, undefined, 'device addresses stay on the edge');

  const read = (await f.rpc(token, 'tools/call', { name: 'read_points', arguments: { points: [
    { instanceId: 'a', nodeId: 'pump-1', tagId: 'pressure' },
    { instanceId: 'a', nodeId: 'pump-1', tagId: 'missing' },
  ] } })).json().result;
  assert.equal(read.isError, undefined);
  assert.equal(read.structuredContent.points[0].value, 1.7);
  assert.equal(read.structuredContent.points[1].found, false);
  assert.deepEqual(JSON.parse(read.content[0].text), read.structuredContent);

  const series = (await f.rpc(token, 'tools/call', { name: 'query_history', arguments: {
    instanceId: 'a', nodeId: 'pump-1', tagId: 'pressure', since: '2026-12-08T16:01:00+08:00',
  } })).json().result.structuredContent;
  assert.equal(series.enabled, true);
  assert.deepEqual(series.points.map((p: { value: unknown }) => p.value), [1.7]);

  const outside = (await f.rpc(token, 'tools/call', { name: 'list_points', arguments: { instanceId: 'b', nodeId: 'pump-1' } })).json().result;
  assert.equal(outside.isError, true);
  const noScope = (await f.rpc(token, 'tools/call', { name: 'get_instance_health', arguments: { instanceId: 'a' } })).json().result;
  assert.equal(noScope.isError, true);
  const badInput = (await f.rpc(token, 'tools/call', { name: 'query_history', arguments: { instanceId: 'a', nodeId: 'pump-1', tagId: 'pressure', limit: 0 } })).json().result;
  assert.equal(badInput.isError, true);
  assert.equal((await f.rpc(token, 'tools/call', { name: 'write_point', arguments: {} })).json().error.code, -32602);

  const calls = f.agentAudit().filter(r => r.action === 'mcp.tools/call');
  assert.deepEqual(calls.map(r => [r.target, r.result, r.instanceId]), [
    ['list_instances', 'ok', ''],
    ['list_devices', 'ok', ''],
    ['read_points', 'ok', 'a'],
    ['query_history', 'ok', 'a'],
    ['list_points', 'rejected', 'b'],
    ['get_instance_health', 'rejected', ''],
    ['query_history', 'fail', ''],
  ]);
  assert.ok(calls.every(r => r.actor === 'agent:field-only' && r.source === 'agent' && r.module === 'agents' && r.ip === '127.0.0.1'));
  const detail = JSON.parse(calls[2]!.detail!);
  assert.deepEqual(detail.agent.name, 'field-only');
  assert.deepEqual(detail.output, { requested: 2, found: 1 });
  assert.match(detail.call, /^[0-9a-f-]{36}$/);
});

test('health tool hides raw error text; topology resource honours scope', async t => {
  const f = await fixture(); t.after(f.close);
  const both = f.issue({ name: 'both', scopes: ['field:read', 'health:read'], instanceIds: ['a', 'b'] });
  const healthy = (await f.rpc(both.token, 'tools/call', { name: 'get_instance_health', arguments: { instanceId: 'b' } })).json().result;
  assert.equal(healthy.structuredContent.verdict, 'ok');
  assert.ok(!JSON.stringify(healthy).includes('secret detail'));

  const resources = (await f.rpc(both.token, 'resources/list')).json().result.resources;
  assert.deepEqual(resources.map((r: { uri: string }) => r.uri), ['thinglinks://site/topology']);
  const topology = (await f.rpc(both.token, 'resources/read', { uri: 'thinglinks://site/topology' })).json().result.contents[0];
  const data = JSON.parse(topology.text);
  assert.deepEqual(data.instances.map((i: { id: string }) => i.id), ['a', 'b']);
  assert.deepEqual(data.instances[0].devices[0].services[0].points[0].tagId, 'pressure');
  assert.equal(data.truncated, false);

  const health = f.issue({ name: 'health-only', scopes: ['health:read'], instanceIds: ['a'] });
  assert.deepEqual((await f.rpc(health.token, 'resources/list')).json().result.resources, []);
  assert.equal((await f.rpc(health.token, 'resources/read', { uri: 'thinglinks://site/topology' })).json().error.code, -32002);
  assert.equal((await f.rpc(health.token, 'resources/read', { uri: 'thinglinks://nope' })).json().error.code, -32002);
});

test('list_alerts includes point alarms only for the token instances', async t => {
  let alarms: PointAlarmService | undefined;
  const f = await fixture((db) => { alarms = new PointAlarmService({ db, key: Buffer.alloc(32, 1), policy: () => null }); return { pointAlarms: alarms }; });
  t.after(f.close);
  const registry = new FieldRegistry(f.db, undefined, (id, values) => alarms!.observe(id, values));
  for (const id of ['a', 'b']) {
    alarms!.createRule({ name: `High ${id}`, enabled: true, instanceId: id, nodeId: 'pump-1', serviceCode: 'main', tagId: 'pressure', kind: 'threshold', operator: '>', threshold: 1.6, severity: 'warning' }, 'admin');
    registry.recordValues(id, [{ nodeId: 'pump-1', serviceCode: 'main', tagId: 'pressure', value: 1.9 }]);
  }
  const { token } = f.issue({ name: 'alarms-a', scopes: ['alerts:read'], instanceIds: ['a'] });
  const result = (await f.rpc(token, 'tools/call', { name: 'list_alerts', arguments: { limit: 10 } })).json().result.structuredContent;
  assert.deepEqual(result.pointAlarms.active.map((a: { instanceId: string; lastValue: number }) => [a.instanceId, a.lastValue]), [['a', 1.9]]);
  assert.deepEqual(result.pointAlarms.events.map((e: { instanceId: string; phase: string }) => [e.instanceId, e.phase]), [['a', 'triggered']]);
  assert.ok(!JSON.stringify(result).includes('High b'));
});

test('the advertised endpoint keeps a sub-path mount exactly once', () => {
  assert.equal(mcpEndpoint({ externalUrl: 'http://localhost:19100/', basePath: '' }), 'http://localhost:19100/api/mcp');
  assert.equal(mcpEndpoint({ externalUrl: 'https://gw.example.com/edge', basePath: '/edge' }), 'https://gw.example.com/edge/api/mcp');
  assert.equal(mcpEndpoint({ externalUrl: 'https://gw.example.com/edge/', basePath: '/edge' }), 'https://gw.example.com/edge/api/mcp');
});

test('MCP 2026-07-28: stateless discover, per-request metadata, result envelope and cache hints', async t => {
  const f = await fixture(); t.after(f.close);
  const { token } = f.issue({ name: 'modern', scopes: ['field:read'], instanceIds: ['a'] });

  const discover = await f.modern(token, 'server/discover');
  assert.equal(discover.statusCode, 200);
  const found = discover.json().result;
  assert.equal(found.resultType, 'complete');
  assert.deepEqual(found.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
  assert.deepEqual(Object.keys(found.capabilities).sort(), ['resources', 'tools']);
  assert.equal(found.cacheScope, 'private'); assert.ok(found.ttlMs > 0);
  assert.equal(found._meta['io.modelcontextprotocol/serverInfo'].name, 'thinglinks-edge');

  // No initialize: the first real call works directly.
  const list = (await f.modern(token, 'tools/list')).json().result;
  assert.equal(list.resultType, 'complete'); assert.equal(list.cacheScope, 'private');
  assert.equal(list.tools.length, 5);
  const read = (await f.modern(token, 'tools/call', { name: 'read_points', arguments: { points: [{ instanceId: 'a', nodeId: 'pump-1', tagId: 'pressure' }] } })).json().result;
  assert.equal(read.resultType, 'complete');
  assert.equal(read.structuredContent.points[0].value, 1.7);
  const topology = (await f.modern(token, 'resources/read', { uri: 'thinglinks://site/topology' })).json().result;
  assert.equal(topology.resultType, 'complete'); assert.equal(topology.cacheScope, 'private');

  const rows = f.agentAudit();
  assert.deepEqual(rows.map(r => r.action), ['mcp.discover', 'mcp.tools/call', 'mcp.resources/read']);
  const detail = JSON.parse(rows[1]!.detail!);
  assert.equal(detail.protocolVersion, '2026-07-28');
  assert.deepEqual(detail.client, { name: 'modern-client', version: '2.0' });
  assert.equal(rows[0]!.target, 'modern-client');
});

test('MCP 2026-07-28: headers must mirror the body; unknown versions and removed methods are explicit errors', async t => {
  const f = await fixture(); t.after(f.close);
  const { token } = f.issue({ name: 'strict', scopes: ['field:read'], instanceIds: ['a'] });
  const code = async (res: Awaited<ReturnType<typeof f.modern>>) => [res.statusCode, res.json().error?.code];

  assert.deepEqual(await code(await f.modern(token, 'tools/list', {}, { 'mcp-method': undefined })), [400, -32020]);
  assert.deepEqual(await code(await f.modern(token, 'tools/list', {}, { 'mcp-method': 'tools/call' })), [400, -32020]);
  assert.deepEqual(await code(await f.modern(token, 'tools/list', {}, { 'mcp-protocol-version': undefined })), [400, -32020]);
  assert.deepEqual(await code(await f.modern(token, 'tools/list', {}, { 'mcp-protocol-version': '2025-11-25' })), [400, -32020]);
  const call = { name: 'list_devices', arguments: {} };
  assert.deepEqual(await code(await f.modern(token, 'tools/call', call, { 'mcp-name': undefined })), [400, -32020]);
  assert.deepEqual(await code(await f.modern(token, 'tools/call', call, { 'mcp-name': 'list_points' })), [400, -32020]);
  // Base64 sentinel form is decoded before comparing.
  const encoded = `=?base64?${Buffer.from('list_devices').toString('base64')}?=`;
  assert.equal((await f.modern(token, 'tools/call', call, { 'mcp-name': encoded })).statusCode, 200);

  const future = await f.modern(token, 'tools/list', {}, {}, '2099-01-01');
  assert.equal(future.statusCode, 400);
  assert.equal(future.json().error.code, -32022);
  assert.deepEqual(future.json().error.data.requested, '2099-01-01');
  assert.ok(future.json().error.data.supported.includes('2026-07-28'));

  // A modern header without the body metadata is a mismatch, not a silent legacy fallback.
  const bare = await f.app.inject({ method: 'POST', url: '/api/mcp',
    headers: { authorization: `Bearer ${token}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.deepEqual([bare.statusCode, bare.json().error.code], [400, -32020]);

  assert.deepEqual(await code(await f.modern(token, 'ping')), [404, -32601]);
  assert.deepEqual(await code(await f.modern(token, 'initialize', { protocolVersion: '2026-07-28' })), [404, -32601]);
  assert.deepEqual(await code(await f.modern(token, 'subscriptions/listen', {})), [404, -32601]);
  const missing = await f.modern(token, 'resources/read', { uri: 'thinglinks://nope' });
  assert.deepEqual([missing.statusCode, missing.json().error.code], [200, -32602]);
  // Legacy clients keep the handshake and the old resource-not-found code.
  assert.equal((await f.rpc(token, 'initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'old' } })).json().result.protocolVersion, '2025-11-25');
  assert.equal((await f.rpc(token, 'resources/read', { uri: 'thinglinks://nope' })).json().error.code, -32002);
});

test('header values outside printable ASCII must use the base64 sentinel', () => {
  assert.equal(decodeHeaderValue('list_devices'), 'list_devices');
  assert.equal(decodeHeaderValue(`=?base64?${Buffer.from('温度').toString('base64')}?=`), '温度');
  assert.equal(decodeHeaderValue('bad\u0001value'), undefined);
});
