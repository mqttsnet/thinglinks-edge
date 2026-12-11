import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import Database from 'better-sqlite3';
import { migrate } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { InstanceRepo } from '../../core/instance/repo.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { CloudConfigRepo } from '../../core/cloud/config-repo.ts';
import { CloudRuntime } from '../../core/cloud/runtime.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerCloud } from './config.ts';

async function fixture(unresolved = false) {
  const db = new Database(':memory:');
  migrate(db, 25);
  if (unresolved) db.prepare("INSERT INTO cloud_config(id,enabled,broker_url,client_id,device_identification) VALUES (1,0,'mqtt://fixture.invalid','legacy@unknown','gateway')").run();
  migrate(db);
  const auth = new AuthService(db, Buffer.alloc(32, 4));
  const password = 'tenant-http-fixture-password';
  auth.createFirstAdmin('admin', password);
  const users = new UserRepo(db); auth.changePassword('viewer', users.create('viewer', 'viewer', 'admin'), password);
  const headers = async (name: string) => { const result = await auth.login(name, password); assert.ok('sid' in result); return { cookie: `tle_sid=${result.sid}; tle_csrf=fixture`, 'x-csrf-token': 'fixture' }; };
  const cloudConfig = new CloudConfigRepo(db, Buffer.alloc(32, 4));
  const cloud = new CloudRuntime({ connectFn: () => { throw Error('must not connect'); } });
  const app = Fastify(); await app.register(cookie);
  const ctx = createContext({ config: { basePath: '', externalUrl: 'http://localhost:19100', cookieSecure: false }, db, auth,
    repo: new InstanceRepo(db, Buffer.alloc(32, 4)), proxySessions: new ProxySessionRegistry(), cloudConfig, cloud } as unknown as ServerDeps);
  registerCloud(app, ctx);
  return { app, cloudConfig, cloud, admin: await headers('admin'), viewer: await headers('viewer'), close: async () => { ctx.disposeEditorSessions(); await app.close(); await cloud.close(); db.close(); } };
}
const input = (tenantId = '9007199254740993') => ({ tenantId, enabled: false, brokerUrl: 'mqtt://fixture.invalid',
  clientId: `registered@${tenantId}`, deviceIdentification: 'gateway', username: 'fixture', password: 'fixture', cipherFlag: 0, signKey: 'tenant-fixture-sign-key' });

test('HTTP tenant binding is explicit, precise, authorized and survives clearing the Cloud connection', async t => {
  const f = await fixture(); t.after(f.close);
  const put = (payload: object, headers = f.admin) => f.app.inject({ method: 'PUT', url: '/api/cloud', headers, payload });
  assert.equal((await f.app.inject('/api/cloud')).statusCode, 401);
  const initial = await f.app.inject({ url: '/api/cloud', headers: f.viewer });
  assert.deepEqual(initial.json().tenant, { tenantId: null, bound: false, source: 'unconfigured' });
  assert.equal((await put(input(), f.viewer)).statusCode, 403);
  assert.equal((await put(input(), { cookie: f.admin.cookie } as typeof f.admin)).statusCode, 403);
  assert.equal((await put({ ...input(), tenantId: undefined })).statusCode, 400);
  assert.equal((await put({ ...input(), tenantId: 1 })).statusCode, 400);
  assert.equal((await put({ ...input(), tenantId: '1' })).statusCode, 400);
  assert.equal(f.cloudConfig.tenantSettings().bound, false);
  const saved = await put(input());
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().tenant.tenantId, '9007199254740993');
  assert.equal(saved.json().config.tenantId, '9007199254740993');
  assert.equal(saved.json().status.tenantId, '9007199254740993');
  assert.equal((await put(input('2'))).statusCode, 409);
  assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/cloud', headers: f.admin })).statusCode, 200);
  const cleared = (await f.app.inject({ url: '/api/cloud', headers: f.admin })).json();
  assert.equal(cleared.config, null); assert.equal(cleared.tenant.tenantId, '9007199254740993');
  assert.equal((await put(input('2'))).statusCode, 409);
  assert.equal((await put(input())).statusCode, 200);
});

test('unresolved legacy tenant remains visible and isolated instead of becoming a 500 or new binding', async t => {
  const f = await fixture(true); t.after(f.close);
  const response = await f.app.inject({ url: '/api/cloud', headers: f.admin });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().tenant, { tenantId: null, bound: false, source: 'unresolved' });
  assert.equal(response.json().config, null);
  assert.equal((await f.app.inject({ method: 'POST', url: '/api/cloud/reconnect', headers: f.admin })).statusCode, 409);
  assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/cloud', headers: f.admin })).statusCode, 200);
  const saved = await f.app.inject({ method: 'PUT', url: '/api/cloud', headers: f.admin, payload: input('1') });
  assert.equal(saved.statusCode, 409);
  assert.equal(f.cloudConfig.tenantSettings().source, 'unresolved');
});
