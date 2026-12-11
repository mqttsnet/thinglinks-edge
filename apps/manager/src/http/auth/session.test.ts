import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { PasswordGate } from '../../core/auth/crypto.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerSession } from './session.ts';

test('login answers 429 without an audit row when the password gate is full', async (t) => {
  const db = openDb(':memory:');
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const auth = new AuthService(db, undefined, {
    gate: new PasswordGate({ concurrency: 1, queue: 0 }),
    verify: async () => { await held; return false; },
  });
  const app = Fastify({ trustProxy: true }); await app.register(cookie);
  const ctx = createContext({ config: { basePath: '', cookieSecure: false, externalUrl: 'http://localhost:19100' }, db, auth,
    proxySessions: new ProxySessionRegistry(), repo: {} } as unknown as ServerDeps);
  registerSession(app, ctx);
  t.after(async () => { await app.close(); db.close(); });
  const login = (ip: string) => app.inject({ method: 'POST', url: '/api/login', headers: { 'x-forwarded-for': ip },
    payload: { username: 'someone', password: 'not-the-password' } });

  const first = login('10.0.0.1');
  await new Promise((resolve) => setImmediate(resolve));
  const busy = await login('10.0.0.2');
  assert.equal(busy.statusCode, 429);
  assert.equal(busy.headers['retry-after'], '1');
  const audited = () => (db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'login'").get() as { n: number }).n;
  assert.equal(audited(), 0, '卸载负荷不写审计');

  release();
  assert.equal((await first).statusCode, 401);
  assert.equal(audited(), 1);
});
