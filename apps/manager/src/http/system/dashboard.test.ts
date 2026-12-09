import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { SettingsRepo } from '../../core/auth/settings.ts';
import { InstanceRepo } from '../../core/instance/repo.ts';
import { FieldRegistry } from '../../core/edge/registry.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import type { InstanceView } from '../../core/instance/service.ts';
import { createContext, type ServerDeps } from '../context.ts';
import type { DashboardSnapshot } from '../../core/dashboard/types.ts';
import type { AlertsService } from '../../core/system/alerts/service.ts';
import { registerDashboard } from './dashboard.ts';

test('真实 Auth/SQLite 按实例授权裁剪；非管理员连全局告警仓储也不能查询，轮询不续期', async (t) => {
  const db = openDb(':memory:');
  const auth = new AuthService(db), users = new UserRepo(db), settings = new SettingsRepo(db);
  const password = 'dashboard-fixture-password';
  auth.createFirstAdmin('admin', password);
  const temporary = users.create('viewer', 'viewer', 'admin');
  auth.changePassword('viewer', temporary, password);
  settings.save({ ...settings.get(), sessionIdleMin: 5 }, 'admin');
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const login = async (username: string) => {
    const result = await auth.login(username, password);
    assert.ok('sid' in result); return result.sid;
  };
  const admin = await login('admin'), viewer = await login('viewer');
  const views: InstanceView[] = [];
  const registry = new FieldRegistry(db);
  for (const id of ['public', 'private']) {
    db.prepare('INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES(?,?,?,512,1,?,?)').run(id, id, 'test', `/red/${id}/`, 'fixture');
    views.push({ id, name: id, imageTag: 'test', memLimit: 512, cpuLimit: 1, adminRoot: `/red/${id}/`, ports: [], running: true, state: 'running' });
    registry.upsertDevice(id, { nodeId: `${id}-plc`, name: `${id}-plc` });
    registry.recordValues(id, [{ nodeId: `${id}-plc`, serviceCode: 'boiler', tagId: 'temperature', value: 0 }]);
  }
  users.grant('viewer', 'public', 'view', 'admin');
  let listCalls = 0, alertCalls = 0;
  const app = Fastify(); await app.register(cookie);
  const ctx = createContext({ config: { dataDir: '/tmp', basePath: '/edge', externalUrl: 'http://localhost:19100', allowedOrigins: ['http://localhost:19100'] },
    db, auth, repo: new InstanceRepo(db, Buffer.alloc(32, 1)), proxySessions: new ProxySessionRegistry(),
    service: { list: async () => { listCalls++; return views; } },
  } as unknown as ServerDeps);
  const alerts = { config() { alertCalls++; return { enabled: true }; }, events(limit: number) {
    alertCalls++; assert.equal(limit, 5);
    return { active: 9, pending: 4, queueFull: false, lastSampleAt: null, samplingError: '', items: [] };
  } } as unknown as AlertsService;
  registerDashboard(app, ctx, { alerts });
  t.after(async () => { ctx.disposeEditorSessions(); await app.close(); db.close(); });
  const url = '/edge/api/dashboard';
  assert.equal((await app.inject(url)).statusCode, 401);
  const read = (sid: string) => app.inject({ url, headers: { cookie: `tle_sid=${sid}` } });
  const first = await read(viewer), body = first.json<DashboardSnapshot>();
  assert.equal(first.statusCode, 200); assert.equal(first.headers['cache-control'], 'no-store');
  assert.equal(body.scope, 'assigned'); assert.equal(body.instances.data?.total, 1);
  assert.equal(body.instances.data?.items[0]?.id, 'public'); assert.equal(body.field.data?.tags.total, 1);
  assert.deepEqual(body.alerts, { state: 'forbidden', data: null, updatedAt: null, error: '' });
  assert.equal(alertCalls, 0); assert.ok(!first.body.includes('private'));
  const all = (await read(admin)).json<DashboardSnapshot>();
  assert.equal(all.scope, 'all'); assert.equal(all.instances.data?.total, 2); assert.equal(all.field.data?.devices.total, 2);
  assert.equal(all.alerts.data?.active, 9); assert.equal(alertCalls, 2); assert.equal(listCalls, 1, 'shared raw cache must be filtered per request');
  users.revoke('viewer', 'public');
  assert.equal((await read(viewer)).json<DashboardSnapshot>().instances.data?.total, 0, 'grant changes apply even while runtime data are cached');
  now += 4 * 60_000;
  assert.equal((await read(viewer)).statusCode, 200);
  now += 2 * 60_000;
  assert.equal((await read(viewer)).statusCode, 401, 'dashboard polling must not renew the session');
});
