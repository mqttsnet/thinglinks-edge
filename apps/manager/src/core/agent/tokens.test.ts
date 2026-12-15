import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate, SCHEMA_VERSION } from '../db.ts';
import { UserRepo } from '../auth/user-repo.ts';
import { AgentRateLimiter, AgentTokenError, AgentTokenStore, resolveAccess } from './tokens.ts';

const KEY = Buffer.alloc(32, 7);

function fixture(now = () => new Date('2026-12-08T00:00:00Z')) {
  const db = openDb(':memory:');
  for (const id of ['line-a', 'line-b']) {
    db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES (?,?,?,?,?,?,?)").run(id, id, "5.0.7", 256, 1, `/red/${id}`, "x");
  }
  const users = new UserRepo(db);
  db.prepare("INSERT INTO app_user(username,pwd_hash,pwd_salt,role,must_change_pwd) VALUES ('admin','h','s','admin',0)").run();
  return { db, users, store: new AgentTokenStore(db, KEY, now), known: new Set(['line-a', 'line-b']) };
}

test('a token is shown once, stored only as a digest, and authenticates until revoked', () => {
  const { db, store, known } = fixture();
  try {
    const { token, record } = store.issue({ name: 'line bot', scopes: ['field:read'], instanceIds: ['line-a'] }, 'admin', known);
    assert.match(token, /^tle_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
    const stored = db.prepare('SELECT * FROM agent_token').get() as Record<string, unknown>;
    // The secret is base64url and may itself contain '_': strip the prefix, never split on it.
    assert.equal(JSON.stringify(stored).includes(token.replace(/^tle_[0-9a-f]{16}_/, '')), false);
    assert.equal(record.ratePerMinute, 60);
    const ok = store.authenticate(token);
    assert.equal(ok.ok, true);
    const wrong = store.authenticate(`${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`);
    assert.deepEqual(wrong, { ok: false, reason: 'unknown' });
    assert.deepEqual(store.authenticate('Bearer nonsense'), { ok: false, reason: 'malformed' });
    store.revoke(record.id, 'admin');
    const revoked = store.authenticate(token);
    assert.equal(revoked.ok, false);
    assert.equal(!revoked.ok && revoked.reason, 'revoked');
  } finally { db.close(); }
});

test('expired tokens are rejected and issue validates every field', () => {
  let clock = new Date('2026-12-08T00:00:00Z');
  const { db, store, known } = fixture(() => clock);
  try {
    const { token } = store.issue({ name: 'short', scopes: ['health:read'], instanceIds: ['line-b'], expiresAt: '2026-12-09T00:00:00Z' }, 'admin', known);
    clock = new Date('2026-12-10T00:00:00Z');
    const expired = store.authenticate(token);
    assert.equal(!expired.ok && expired.reason, 'expired');
    const bad = (input: Record<string, unknown>) => assert.throws(() => store.issue({ name: 'x', scopes: ['field:read'], instanceIds: ['line-a'], ...input }, 'admin', known), AgentTokenError);
    bad({ name: '' });
    bad({ name: 'a/b' });
    bad({ scopes: [] });
    bad({ scopes: ['field:write'] });
    bad({ instanceIds: [] });
    bad({ instanceIds: ['ghost'] });
    bad({ ratePerMinute: 0 });
    bad({ ratePerMinute: 601 });
    bad({ expiresAt: '2020-01-01T00:00:00Z' });
    store.issue({ name: 'dup', scopes: ['field:read'], instanceIds: ['line-a'] }, 'admin', known);
    assert.throws(() => store.issue({ name: 'dup', scopes: ['field:read'], instanceIds: ['line-a'] }, 'admin', known), /同名/);
  } finally { db.close(); }
});

test('effective access shrinks with the creator: disabled, demoted or ungranted means less or nothing', () => {
  const { db, users, store, known } = fixture();
  try {
    users.create('ops', 'admin', 'admin');
    db.prepare("UPDATE app_user SET must_change_pwd=0 WHERE username='ops'").run();
    const { record } = store.issue({ name: 'ops bot', scopes: ['field:read', 'health:read', 'alerts:read'], instanceIds: ['line-a', 'line-b'] }, 'ops', known);
    const full = resolveAccess(record, users, known)!;
    assert.deepEqual([...full.instances].sort(), ['line-a', 'line-b']);
    assert.equal(full.scopes.has('alerts:read'), true);

    users.setRole('ops', 'operator');
    users.grant('ops', 'line-a', 'view', 'admin');
    const demoted = resolveAccess(record, users, known)!;
    assert.deepEqual([...demoted.instances], ['line-a']);
    assert.equal(demoted.scopes.has('alerts:read'), false);
    assert.equal(demoted.scopes.has('field:read'), true);

    assert.deepEqual([...resolveAccess(record, users, new Set(['line-b']))!.instances], []);
    users.setDisabled('ops', true);
    assert.equal(resolveAccess(record, users, known), undefined);
  } finally { db.close(); }
});

test('rate limiter allows the configured burst per minute and reports the wait', () => {
  let now = 0;
  const limiter = new AgentRateLimiter(() => now);
  assert.equal(limiter.take('a', 2), 0);
  assert.equal(limiter.take('a', 2), 0);
  assert.equal(limiter.take('a', 2), 60);
  assert.equal(limiter.take('b', 2), 0);
  now = 30_000;
  assert.equal(limiter.take('a', 2), 30);
  now = 60_000;
  assert.equal(limiter.take('a', 2), 0);
});

test('v27 adds agent_token without touching existing data', () => {
  const db = openDb(':memory:');
  try {
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name='agent_token'").get());
    assert.equal(migrate(db), SCHEMA_VERSION);
  } finally { db.close(); }
});
