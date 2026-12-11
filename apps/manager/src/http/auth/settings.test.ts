import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { deriveKey } from '../../core/auth/crypto.ts';
import { codeAt, stepAt } from '../../core/auth/totp.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerSession } from './session.ts';
import { registerSettings } from './settings.ts';

const password = 'settings-test-password';
async function fixture() {
  const db = openDb(':memory:'); const auth = new AuthService(db, deriveKey('test-key', 'test-salt'));
  auth.createFirstAdmin('admin', password);
  const result = await auth.login('admin', password); assert.ok('sid' in result);
  const app = Fastify(); await app.register(cookie);
  const ctx = createContext({ config: { basePath: '', cookieSecure: false, externalUrl: 'http://localhost:19100' }, db, auth,
    proxySessions: new ProxySessionRegistry(), repo: {} } as unknown as ServerDeps);
  registerSettings(app, ctx); registerSession(app, ctx);
  const headers = { cookie: `tle_sid=${result.sid}; tle_csrf=test-csrf`, 'x-csrf-token': 'test-csrf' };
  return { app, ctx, auth, db, headers, sid: result.sid, close: async () => { await app.close(); db.close(); } };
}

test('settings require revision and reject competing administrator saves, bad types and unknown fields', async t => {
  const f = await fixture(); t.after(f.close);
  const before = (await f.app.inject({ url: '/api/settings', headers: f.headers })).json().settings;
  const put = (payload: unknown) => f.app.inject({ method: 'PUT', url: '/api/settings', headers: f.headers, payload: payload as object });
  assert.equal((await put({ loginLockMin: 8 })).statusCode, 428);
  assert.equal((await put({ require2fa: 'false', expectedRevision: before.revision })).statusCode, 400);
  assert.equal((await put({ sessionIdleMin: null, expectedRevision: before.revision })).statusCode, 400);
  assert.equal((await put({ sessionIdleMin: '', expectedRevision: before.revision })).statusCode, 400);
  assert.equal((await put({ mystery: true, expectedRevision: before.revision })).statusCode, 400);
  const saved = await put({ loginLockMin: 8, expectedRevision: before.revision });
  assert.equal(saved.statusCode, 200);
  const conflict = await put({ sessionIdleMin: 15, expectedRevision: before.revision });
  assert.equal(conflict.statusCode, 409); assert.equal(conflict.json().current.loginLockMin, 8);
  assert.equal(f.ctx.settings.get().sessionIdleMin, 480);
});

test('GET polling and failed CSRF cannot renew idle sessions; actual activity can', async t => {
  const f = await fixture(); t.after(f.close);
  f.ctx.settings.save({ sessionIdleMin: 5 }, 'admin');
  // Keep the mock clock limited to auth checks; Fastify timers continue normally.
  const start = Date.now(); t.mock.method(Date, 'now', () => start + 4 * 60_000);
  for (const url of ['/api/me', '/api/settings', '/api/me/totp']) {
    assert.equal((await f.app.inject({ url, headers: f.headers })).statusCode, 200);
  }
  assert.equal((await f.app.inject({ method: 'POST', url: '/api/session/activity', headers: { cookie: f.headers.cookie } })).statusCode, 403);
  t.mock.method(Date, 'now', () => start + 5 * 60_000 + 100);
  assert.equal((await f.app.inject({ url: '/api/me', headers: f.headers })).statusCode, 401);
  assert.equal((await f.app.inject({ method: 'POST', url: '/api/session/activity', headers: f.headers })).statusCode, 401);
});

test('CSRF-authenticated activity and accepted mutations renew but never revive expired sessions', async t => {
  const f = await fixture(); t.after(f.close);
  f.ctx.settings.save({ sessionIdleMin: 5 }, 'admin');
  const start = Date.now(); t.mock.method(Date, 'now', () => start + 4 * 60_000);
  assert.equal((await f.app.inject({ method: 'POST', url: '/api/session/activity', headers: f.headers })).statusCode, 204);
  t.mock.method(Date, 'now', () => start + 8 * 60_000);
  const revision = f.ctx.settings.get().revision;
  assert.equal((await f.app.inject({ method: 'PUT', url: '/api/settings', headers: f.headers,
    payload: { expectedRevision: revision, loginLockMin: 8 } })).statusCode, 200);
  t.mock.method(Date, 'now', () => start + 12 * 60_000);
  assert.equal((await f.app.inject({ url: '/api/me', headers: f.headers })).statusCode, 200);
  t.mock.method(Date, 'now', () => start + 13 * 60_000 + 100);
  assert.equal((await f.app.inject({ url: '/api/me', headers: f.headers })).statusCode, 401);
});

test('MFA recovery rotation requires CSRF and two credentials; disable clears cookie and active channels', async t => {
  const f = await fixture(); t.after(f.close);
  const secret = f.auth.beginTotpEnroll('admin').secret;
  const original = f.auth.confirmTotpEnroll('admin', codeAt(secret, stepAt()));
  const payload = { password, code: original[0] };
  assert.equal((await f.app.inject({ method: 'POST', url: '/api/me/totp/recovery-codes', headers: { cookie: f.headers.cookie }, payload })).statusCode, 403);
  const rotated = await f.app.inject({ method: 'POST', url: '/api/me/totp/recovery-codes', headers: f.headers, payload });
  assert.equal(rotated.statusCode, 200); assert.equal(rotated.json().codes.length, 10);
  const disabled = await f.app.inject({ method: 'DELETE', url: '/api/me/totp', headers: f.headers, payload: { password } });
  assert.equal(disabled.statusCode, 204); assert.match(String(disabled.headers['set-cookie']), /tle_sid=;/);
  assert.equal(f.auth.peek(f.sid), undefined);
});

test('the signed-in user learns the gateway time zone; anonymous callers do not', async t => {
  const f = await fixture(); t.after(f.close);
  const signedIn = await f.app.inject({ url: '/api/me', headers: f.headers });
  assert.equal(signedIn.statusCode, 200);
  assert.equal(signedIn.json().gateway.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  const anonymous = await f.app.inject({ url: '/api/me' });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(anonymous.json().gateway, undefined);
});
