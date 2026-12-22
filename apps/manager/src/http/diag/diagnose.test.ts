import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { deriveKey } from '../../core/auth/crypto.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { PresenceObservers } from '../../core/edge/presence-observers/index.ts';
import { FieldRegistry } from '../../core/edge/registry.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerDiagnose } from './diagnose.ts';

const password = 'diagnose-test-password';
const SECRET = 'cred-secret-value-0001';
const view = (id: string, running: boolean) => ({ id, name: id, imageTag: '5.0.7', memLimit: 256, cpuLimit: 1, adminRoot: '/', ports: [], state: running ? 'running' : 'exited', running });
const container = (running: boolean) => ({ state: running ? 'running' : 'exited', running, restartCount: 0, startedAt: '2026-12-01T00:00:00Z', cpuPercent: null, memUsedMb: null, memLimitMb: 256,
  ...(running ? {} : { exitCode: 137, oomKilled: true }) });

/** 本机开发环境可能配了代理；这里测的不是代理规则 */
const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NTP_SERVER'];

async function fixture() {
  const saved = Object.fromEntries(PROXY_VARS.map((k) => [k, process.env[k]]));
  for (const k of PROXY_VARS) delete process.env[k];
  const db = openDb(':memory:'); const auth = new AuthService(db, deriveKey('test-key', 'test-salt'));
  auth.createFirstAdmin('admin', password);
  for (const id of ['a', 'b']) {
    db.prepare(`INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,'test',256,0.5,?,'test')`).run(id, id, `/red/${id}/`);
  }
  const service = {
    list: async () => [view('a', true), view('b', false)],
    health: async (id: string) => ({ id, container: container(id === 'a'), app: id === 'a' ? { ok: true, status: 200, latencyMs: 3 } : { ok: false, status: null, latencyMs: null },
      flow: { started: id === 'a', recentErrors: 0, lastError: null }, verdict: id === 'a' ? 'healthy' : 'down' }),
    logs: async (id: string) => (id === 'b' ? `10 Dec 07:00:00 - [info] Starting flows\nFATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory (token ${SECRET})\n` : '10 Dec 07:00:00 - [info] Starting flows\n10 Dec 07:00:00 - [info] Started flows\n'),
    hostStats: async () => ({ cpuCount: 4, loadPercent: 1, memTotalMb: 8000, memUsedMb: 1000, memPercent: 12, memReliable: true, diskTotalGb: 100, diskUsedGb: 20, diskPercent: 20, uptimeSec: 9 }),
  };
  const repo = { get: (id: string) => (['a', 'b'].includes(id) ? { id } : undefined), list: () => [{ id: 'a' }, { id: 'b' }], ingestToken: () => undefined, credentials: (id: string) => (id === 'b' ? [{ password: SECRET }] : []) };
  const app = Fastify(); await app.register(cookie);
  const ctx = createContext({ config: { basePath: '', cookieSecure: false, externalUrl: 'http://localhost:19100/', allowedOrigins: ['http://localhost:19100'],
    editorPortRange: { min: 40100, max: 40101 } }, db, auth, proxySessions: new ProxySessionRegistry(), repo, service } as unknown as ServerDeps);
  registerDiagnose(app, ctx);
  const users = new UserRepo(db);
  const login = async (username: string, role: 'operator' | 'viewer') => {
    auth.changePassword(username, users.create(username, role, 'admin'), `${username}-ready-password`);
    const session = await auth.login(username, `${username}-ready-password`); assert.ok('sid' in session);
    return { cookie: `tle_sid=${session.sid}; tle_csrf=c`, 'x-csrf-token': 'c' };
  };
  const adminSession = await auth.login('admin', password); assert.ok('sid' in adminSession);
  const admin = { cookie: `tle_sid=${adminSession.sid}; tle_csrf=c`, 'x-csrf-token': 'c' };
  const operator = await login('oper', 'operator');
  const viewer = await login('viewer', 'viewer');
  users.grant('oper', 'a', 'operate', 'admin');
  users.grant('viewer', 'a', 'view', 'admin');
  const post = (headers: Record<string, string>, payload: unknown = {}) => app.inject({ method: 'POST', url: '/api/diag/diagnose', headers, payload: payload as object });
  return { db, admin, operator, viewer, post, close: async () => {
    await app.close(); db.close();
    for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
  } };
}

test('diagnose needs diag:run and CSRF, and is audited', async (t) => {
  const f = await fixture(); t.after(f.close);
  assert.equal((await f.post({})).statusCode, 401);
  assert.equal((await f.post(f.viewer)).statusCode, 403);
  assert.equal((await f.post({ cookie: f.admin.cookie })).statusCode, 403, '缺 CSRF 头');
  const res = await f.post(f.admin);
  assert.equal(res.statusCode, 200);
  const audit = f.db.prepare("SELECT actor, target, detail FROM audit WHERE action = 'diag-diagnose'").all() as Array<{ actor: string; target: string; detail: string }>;
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.target, 'all');
  assert.match(audit[0]!.detail, /首条 instance-oom/);
  assert.doesNotMatch(audit[0]!.detail, new RegExp(SECRET));
});

test('the report is cut to the caller’s instances, localised, and its log excerpts are redacted', async (t) => {
  const f = await fixture(); t.after(f.close);
  const admin = (await f.post(f.admin, { locale: 'en-US' })).json();
  assert.equal(admin.locale, 'en-US');
  assert.equal(admin.checked.instances, 2);
  const oom = admin.findings[0];
  assert.equal(oom.ruleId, 'instance-oom');
  assert.deepEqual(oom.scope, { kind: 'instance', instanceId: 'b' });
  assert.equal(oom.title, 'The instance ran out of memory and was killed');
  const excerpt = oom.evidence.map((e: { excerpt?: string }) => e.excerpt ?? '').join('\n');
  assert.match(excerpt, /heap out of memory/);
  assert.doesNotMatch(JSON.stringify(admin), new RegExp(SECRET), '日志里的凭据被脱敏');
  assert.ok(admin.gaps.some((g: { item: string }) => g.item === 'clock'), '没配时钟源要如实说');

  const oper = (await f.post(f.operator)).json();
  assert.equal(oper.checked.instances, 1);
  assert.ok(!JSON.stringify(oper.findings).includes('"b"'), '看不到未授权实例的结论');
  assert.equal((await f.post(f.operator, { instanceId: 'b' })).statusCode, 404);
  assert.equal((await f.post(f.admin, { instanceId: 'zz' })).statusCode, 404);
  const one = (await f.post(f.admin, { instanceId: 'a' })).json();
  assert.equal(one.checked.instances, 1);
});

test('an offline device whose collector still runs is not reported as a missing flow', async (t) => {
  const f = await fixture(); t.after(f.close);
  const registry = new FieldRegistry(f.db); const observers = new PresenceObservers(f.db);
  for (const nodeId of ['failing', 'removed']) {
    const scope = { instanceId: 'a', nodeId, observerId: `presence-${nodeId}` };
    // UDP 协议：测试里不对外发起连接
    registry.upsertDevice('a', { nodeId, name: nodeId, protocol: 'snmp', address: '192.0.2.10:161' });
    const run = observers.activate(scope, { runNonce: 'run', ticket: observers.challenge(scope, 'run').ticket });
    observers.accept(scope, { kind: 'status', online: false, runNonce: 'run', generation: run.generation, sequence: 1 });
    if (nodeId === 'removed') observers.retireObserver(scope);
  }
  const report = (await f.post(f.admin, { instanceId: 'a' })).json();
  const field = report.findings.filter((x: { ruleId: string }) => x.ruleId === 'field-devices-unreachable');
  assert.deepEqual(field.map((x: { title: string; evidence: Array<{ text: string }> }) => [x.title, x.evidence[0]!.text]), [
    ['1 台现场设备离线：采集在运行，但读不到数据', '离线设备：failing'],
    ['1 台现场设备离线：采集没有在运行', '离线设备：removed'],
  ]);
});
