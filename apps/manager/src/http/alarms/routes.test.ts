import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { deriveKey } from '../../core/auth/crypto.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { FieldRegistry } from '../../core/edge/registry.ts';
import { PointAlarmService } from '../../core/alarms/service.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerPointAlarms } from './routes.ts';

const password = 'alarm-test-password';
const rule = { name: 'Pressure high', enabled: true, instanceId: 'a', nodeId: 'pump-1', serviceCode: 'main', tagId: 'pressure', kind: 'threshold', operator: '>', threshold: 1.6, severity: 'critical' };

async function fixture() {
  const db = openDb(':memory:'); const auth = new AuthService(db, deriveKey('test-key', 'test-salt'));
  auth.createFirstAdmin('admin', password);
  for (const id of ['a', 'b']) {
    db.prepare(`INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,'test',512,0.5,?,'test')`).run(id, `Line ${id}`, `/red/${id}/`);
  }
  const alarms = new PointAlarmService({ db, key: Buffer.alloc(32, 3), policy: () => null, send: async () => ({ ok: true, status: 204 }) });
  const registry = new FieldRegistry(db, undefined, (id, values) => alarms.observe(id, values));
  const app = Fastify(); await app.register(cookie);
  const ctx = createContext({ config: { basePath: '', cookieSecure: false, externalUrl: 'http://localhost:19100/', allowedOrigins: ['http://localhost:19100'],
    editorPortRange: { min: 40100, max: 40101 } }, db, auth, proxySessions: new ProxySessionRegistry(), repo: {}, pointAlarms: alarms } as unknown as ServerDeps);
  registerPointAlarms(app, ctx, alarms);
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
  users.grant('oper', 'b', 'view', 'admin');
  users.grant('viewer', 'a', 'view', 'admin');
  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, payload?: unknown) =>
    app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { app, db, alarms, registry, admin, operator, viewer, call, close: async () => { await app.close(); db.close(); } };
}

test('rules and webhook settings are admin-only and CSRF-protected', async (t) => {
  const f = await fixture(); t.after(f.close);
  assert.equal((await f.call('GET', '/api/alarms/rules', {})).statusCode, 401);
  assert.equal((await f.call('POST', '/api/alarms/rules', f.operator, rule)).statusCode, 403);
  assert.equal((await f.call('POST', '/api/alarms/rules', { cookie: f.admin.cookie }, rule)).statusCode, 403, 'missing CSRF header');
  const created = await f.call('POST', '/api/alarms/rules', f.admin, rule);
  assert.equal(created.statusCode, 201);
  const id = created.json().id as string;
  assert.equal((await f.call('POST', '/api/alarms/rules', f.admin, { ...rule, threshold: 'x' })).statusCode, 400);
  assert.equal((await f.call('POST', '/api/alarms/rules', f.admin, { ...rule, instanceId: 'zz' })).statusCode, 404);
  assert.equal((await f.call('PUT', `/api/alarms/rules/${id}`, f.admin, { ...rule, revision: 7 })).statusCode, 409);
  assert.equal((await f.call('PUT', `/api/alarms/rules/${id}`, f.admin, { ...rule, threshold: 2, revision: 1 })).json().revision, 2);
  assert.equal((await f.call('GET', '/api/alarms/webhook', f.operator)).statusCode, 403);
  const saved = await f.call('PUT', '/api/alarms/webhook', f.admin, { revision: 0, enabled: true, url: 'https://hooks.example/x', secret: 'whsec-0123456789abcdef0123456789' });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().secretSet, true);
  assert.ok(!saved.body.includes('whsec-'));
  assert.deepEqual((await f.call('POST', '/api/alarms/webhook/test', f.admin, {})).json(), { ok: true, status: 204 });
  assert.equal((await f.call('DELETE', `/api/alarms/rules/${id}`, f.operator)).statusCode, 403);
  assert.equal((await f.call('DELETE', `/api/alarms/rules/${id}`, f.admin)).statusCode, 204);
  assert.equal((await f.call('DELETE', `/api/alarms/rules/${id}`, f.admin)).statusCode, 404);
});

test('alarm views follow instance grants and operating needs an operate grant on that instance', async (t) => {
  const f = await fixture(); t.after(f.close);
  const a = f.alarms.createRule(rule, 'admin');
  const b = f.alarms.createRule({ ...rule, instanceId: 'b' }, 'admin');
  for (const id of ['a', 'b']) f.registry.recordValues(id, [{ nodeId: 'pump-1', serviceCode: 'main', tagId: 'pressure', value: 2 }]);

  const viewerList = (await f.call('GET', '/api/alarms', f.viewer)).json();
  assert.deepEqual(viewerList.items.map((i: { instanceId: string }) => i.instanceId), ['a']);
  assert.equal(viewerList.items[0].operable, false);
  assert.equal(viewerList.active, 1);
  assert.deepEqual((await f.call('GET', '/api/alarms/summary', f.viewer)).json(), { active: 1, unacknowledged: 1 });
  assert.deepEqual((await f.call('GET', '/api/alarms/summary', f.admin)).json(), { active: 2, unacknowledged: 2 });
  const opList = (await f.call('GET', '/api/alarms', f.operator)).json();
  assert.deepEqual(opList.items.map((i: { instanceId: string; operable: boolean }) => [i.instanceId, i.operable]).sort(), [['a', true], ['b', false]]);
  assert.deepEqual((await f.call('GET', '/api/alarms/rules', f.viewer)).json().items.map((r: { id: string }) => r.id), [a.id]);
  assert.equal((await f.call('GET', '/api/alarms/events', f.viewer)).json().items.length, 1);
  assert.equal((await f.call('GET', '/api/alarms/events?instanceId=b', f.viewer)).statusCode, 403);
  assert.equal((await f.call('GET', '/api/alarms/events?limit=abc', f.viewer)).statusCode, 400);
  assert.equal((await f.call('GET', '/api/alarms/events?since=1', f.viewer)).statusCode, 400);

  assert.equal((await f.call('POST', `/api/alarms/${a.id}/ack`, f.viewer, {})).statusCode, 403);
  assert.equal((await f.call('POST', `/api/alarms/${b.id}/ack`, f.operator, {})).statusCode, 403, 'view grant is not enough');
  assert.equal((await f.call('POST', `/api/alarms/${a.id}/ack`, { cookie: f.operator.cookie }, {})).statusCode, 403, 'missing CSRF header');
  assert.equal((await f.call('POST', `/api/alarms/${a.id}/ack`, f.operator, { note: 'on it', extra: 1 })).statusCode, 400);
  const ack = await f.call('POST', `/api/alarms/${a.id}/ack`, f.operator, { note: 'on it' });
  assert.equal(ack.statusCode, 200);
  assert.equal(ack.json().actor, 'oper');
  assert.equal((await f.call('POST', `/api/alarms/${a.id}/ack`, f.operator, {})).statusCode, 409);
  assert.equal((await f.call('POST', `/api/alarms/${a.id}/suppress`, f.operator, { minutes: 'ten' })).statusCode, 400);
  assert.equal((await f.call('POST', `/api/alarms/${a.id}/suppress`, f.operator, { minutes: 30 })).json().phase, 'suppressed');
  assert.equal((await f.call('POST', '/api/alarms/0000000000000000/ack', f.operator, {})).statusCode, 404);
  assert.equal((await f.call('POST', '/api/alarms/0000000000000000/ack', {}, {})).statusCode, 401);
  const audit = f.db.prepare("SELECT actor, action, module FROM audit WHERE action LIKE 'point-alarm-%' ORDER BY id").all();
  assert.deepEqual(audit, [{ actor: 'oper', action: 'point-alarm-ack', module: 'alarms' }, { actor: 'oper', action: 'point-alarm-suppress', module: 'alarms' }]);
});

test('anomaly rules: bulk enable and relearn are admin actions, the learned baseline follows instance grants', async (t) => {
  const f = await fixture(); t.after(f.close);
  for (const id of ['a', 'b']) f.registry.recordValues(id, [{ nodeId: 'ahu-1', serviceCode: 'main', tagId: 'temp', value: 21.5 }, { nodeId: 'ahu-1', serviceCode: 'main', tagId: 'mode', value: 'auto' }]);
  const enable = { instanceId: 'a', nodeId: 'ahu-1', sensitivity: 'low' };
  assert.equal((await f.call('POST', '/api/alarms/anomaly/enable', f.operator, enable)).statusCode, 403);
  assert.equal((await f.call('POST', '/api/alarms/anomaly/enable', { cookie: f.admin.cookie }, enable)).statusCode, 403, 'missing CSRF header');
  assert.equal((await f.call('POST', '/api/alarms/anomaly/enable', f.admin, { ...enable, extra: 1 })).statusCode, 400);
  const enabled = await f.call('POST', '/api/alarms/anomaly/enable', f.admin, enable);
  assert.equal(enabled.statusCode, 201);
  assert.deepEqual(enabled.json().created.map((r: { tagId: string; sensitivity: string }) => [r.tagId, r.sensitivity]), [['temp', 'low']]);
  assert.deepEqual(enabled.json().skipped, [{ tagId: 'mode', serviceCode: 'main', reason: '不是数值点位' }]);
  const id = enabled.json().created[0].id as string;
  const other = f.alarms.createRule({ ...rule, name: 'B temp', instanceId: 'b', nodeId: 'ahu-1', tagId: 'temp', kind: 'anomaly', operator: undefined, threshold: undefined }, 'admin');

  f.registry.recordValues('a', [{ nodeId: 'ahu-1', serviceCode: 'main', tagId: 'temp', value: 21.6 }]);
  const listed = (await f.call('GET', '/api/alarms', f.viewer)).json().items;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].anomaly.pointClass, 'learning');
  const baseline = await f.call('GET', `/api/alarms/rules/${id}/baseline`, f.viewer);
  assert.equal(baseline.statusCode, 200);
  assert.equal(baseline.json().baseline.samples, 1);
  assert.equal(baseline.json().baseline.hours.length, 24);
  assert.equal((await f.call('GET', `/api/alarms/rules/${other.id}/baseline`, f.viewer)).statusCode, 403);
  assert.equal((await f.call('GET', '/api/alarms/rules/0000000000000000/baseline', f.viewer)).statusCode, 404);
  assert.equal((await f.call('GET', '/api/alarms/rules/0000000000000000/baseline', {})).statusCode, 401);
  const plain = f.alarms.createRule(rule, 'admin');
  assert.equal((await f.call('GET', `/api/alarms/rules/${plain.id}/baseline`, f.admin)).statusCode, 409);

  assert.equal((await f.call('POST', `/api/alarms/rules/${id}/relearn`, f.operator, {})).statusCode, 403);
  assert.equal((await f.call('POST', `/api/alarms/rules/${plain.id}/relearn`, f.admin, {})).statusCode, 409);
  assert.equal((await f.call('POST', `/api/alarms/rules/${id}/relearn`, f.admin, {})).statusCode, 200);
  assert.equal((await f.call('GET', `/api/alarms/rules/${id}/baseline`, f.admin)).json().baseline, null);
  const audit = f.db.prepare("SELECT action, module FROM audit WHERE action IN ('point-rule-anomaly-bulk', 'point-rule-relearn') ORDER BY id").all();
  assert.deepEqual(audit, [{ action: 'point-rule-anomaly-bulk', module: 'alarms' }, { action: 'point-rule-relearn', module: 'alarms' }]);
});
