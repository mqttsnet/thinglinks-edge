import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { InstanceRepo } from '../../core/instance/repo.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { ValueHistory } from '../../core/edge/history.ts';
import { Spool } from '../../core/spool/spool.ts';
import { SpoolDrainer } from '../../core/spool/drainer.ts';
import { DataPolicyService } from '../../core/system/data-policy/service.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerDataPolicyRoutes } from './data-policy.ts';

test('真实鉴权限制读取与修改，保存有CSRF、修订冲突及结构化错误', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tle-policy-http-'));
  const db = openDb(':memory:');
  const auth = new AuthService(db);
  const password = 'local-policy-fixture-password';
  auth.createFirstAdmin('admin', password);
  const users = new UserRepo(db);
  const temporary = users.create('viewer', 'viewer', 'admin');
  auth.changePassword('viewer', temporary, password);
  const login = async (username: string) => {
    const result = await auth.login(username, password);
    assert.ok('sid' in result);
    return result.sid;
  };
  const admin = await login('admin'); const viewer = await login('viewer');
  const app = Fastify(); await app.register(cookie);
  const repo = new InstanceRepo(db, Buffer.alloc(32, 1));
  const ctx = createContext({ config: { basePath: '/edge', cookieSecure: false,
    externalUrl: 'http://localhost:19100', allowedOrigins: ['http://localhost:19100'] },
    db, auth, repo, proxySessions: new ProxySessionRegistry() } as unknown as ServerDeps);
  const spool = await Spool.open({ dir: join(dir, 'spool'), fullPolicy: 'stop-accepting' });
  const service = new DataPolicyService({ db, spool, history: new ValueHistory(db),
    drainer: new SpoolDrainer({ spool, ready: () => false, send: async () => {} }) });
  registerDataPolicyRoutes(app, ctx, service);
  t.after(async () => { ctx.disposeEditorSessions(); await app.close(); await spool.close(); db.close();
    await rm(dir, { recursive: true, force: true }); });
  const headers = (sid: string) => ({ cookie: `tle_sid=${sid}; tle_csrf=fixture-csrf`, 'x-csrf-token': 'fixture-csrf' });
  const url = '/edge/api/system/data-policy';
  assert.equal((await app.inject(url)).statusCode, 401);
  const view = await app.inject({ url, headers: headers(viewer) });
  assert.equal(view.statusCode, 200);
  assert.equal(view.headers['cache-control'], 'no-store');
  const payload = { expectedRevision: 0, config: view.json().config };
  assert.equal((await app.inject({ method: 'PUT', url, headers: headers(viewer), payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PUT', url, headers: { cookie: `tle_sid=${admin}` }, payload })).statusCode, 403);
  const saved = await app.inject({ method: 'PUT', url, headers: headers(admin), payload });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().revision, 1);
  const conflict = await app.inject({ method: 'PUT', url, headers: headers(admin), payload });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.json().code, 'revision_conflict');
  const invalid = await app.inject({ method: 'PUT', url, headers: headers(admin), payload: { ...payload, config: {} } });
  assert.equal(invalid.statusCode, 400);
  const stored = (await app.inject({ url, headers: headers(admin) })).json();
  assert.equal(stored.revision, 1);
  assert.equal(stored.updatedBy, 'admin');
});
