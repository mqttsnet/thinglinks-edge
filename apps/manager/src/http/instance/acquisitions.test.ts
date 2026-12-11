import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { InstanceRepo } from '../../core/instance/repo.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { InstanceOperationGate } from '../../core/instance/operation-gate.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerFlows } from './flows.ts';
import { renderBuiltinTemplate } from '../../core/flows/templates/catalog.ts';
import { readAcquisitions } from '../../core/flows/acquisition/graph.ts';
import type { FlowNode } from '../../core/flows/types.ts';

test('采集配置读取与写入遵循实例授权、CSRF及不可缓存约束', async t => {
  const db = openDb(':memory:'); const key = Buffer.alloc(32, 4); const auth = new AuthService(db, key);
  const password = 'isolated-acquisition-test'; auth.createFirstAdmin('admin', password);
  const users = new UserRepo(db); auth.changePassword('viewer', users.create('viewer', 'viewer', 'admin'), password);
  const session = async (name: string) => { const r = await auth.login(name, password); assert.ok('sid' in r); return { cookie: `tle_sid=${r.sid}; tle_csrf=fixture`, 'x-csrf-token': 'fixture' }; };
  const admin = await session('admin'), viewer = await session('viewer');
  let calls = 0;
  let flows: FlowNode[] = [];
  const recipe = renderBuiltinTemplate('builtin:udp', { nodeId: 'device-a', serviceCode: 'telemetry', port: 17001 })!;
  const modules = (recipe.requirements ?? []).map(r => ({ module: r.module, version: r.version, types: r.nodeTypes, enabled: true }));
  const supplied = new Set(modules.flatMap(m => m.types));
  modules.push({ module: 'node-red', version: '5.0.7', types: [...new Set(recipe.flows.map(n => n.type))].filter(type => !supplied.has(type)), enabled: true });
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    calls++;
    if (String(url).endsWith('/auth/token')) return Response.json({ access_token: 'fixture' });
    if (String(url).endsWith('/nodes')) return Response.json(modules);
    if (init?.method === 'POST') { flows = JSON.parse(String(init.body)).flows; return Response.json({ rev: '1' }); }
    return Response.json({ rev: '1', flows });
  });
  const app = Fastify(); await app.register(cookie);
  const ctx = createContext({ config: { basePath: '', externalUrl: 'http://localhost', cookieSecure: false }, db, auth,
    repo: new InstanceRepo(db, key), proxySessions: new ProxySessionRegistry(),
    adminRuntime: { target: () => ({ upstream: 'http://fixture', adminRoot: '/', username: 'fixture', password: 'fixture' }) },
    operationGate: new InstanceOperationGate({ assertAllowed() {} }),
  } as unknown as ServerDeps);
  registerFlows(app, ctx);
  t.after(async () => { ctx.disposeEditorSessions(); await app.close(); db.close(); });
  const url = '/api/instances/private/acquisitions';
  assert.equal((await app.inject(url)).statusCode, 401);
  assert.equal((await app.inject({ url, headers: viewer })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `${url}/id`, headers: viewer, payload: { action: 'update' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `${url}/id`, headers: { cookie: admin.cookie }, payload: { action: 'update' } })).statusCode, 403);
  assert.equal(calls, 0);
  const response = await app.inject({ url, headers: admin });
  assert.equal(response.statusCode, 200, response.body); assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(response.json(), { acquisitions: [] });
  const before = calls;
  const noPreview = await app.inject({ method: 'POST', url: `${url}/id`, headers: admin, payload: { action: 'update', parameters: {} } });
  assert.equal(noPreview.statusCode, 409); assert.equal(calls, before, '没有预览版本不得接触实例');
  const body = { templateId: 'builtin:udp', parameters: recipe.parameterValues, mode: 'append', trackAcquisition: true };
  const preview = await app.inject({ method: 'POST', url: '/api/instances/private/flows', headers: admin, payload: { ...body, dryRun: true } });
  assert.equal(preview.statusCode, 200, preview.body); assert.equal(flows.length, 0);
  const deployed = await app.inject({ method: 'POST', url: '/api/instances/private/flows', headers: admin, payload: { ...body, expectedRevision: preview.json().revision } });
  assert.equal(deployed.statusCode, 200, deployed.body);
  assert.equal(readAcquisitions('private', key, flows).length, 1);
  const saved = await app.inject({ url: `${url}?nodeId=device-a`, headers: admin });
  assert.equal(saved.json().acquisitions.length, 1); assert.equal(saved.json().acquisitions[0].canUpdate, true);
});
