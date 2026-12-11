import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { migrate, openDb, SCHEMA_VERSION, SchemaTooNewError } from './db.ts';

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'tl-db-upgrade-'));
  return { dir, file: join(dir, 'edge.db'), done: () => rmSync(dir, { recursive: true, force: true }) };
}
function oldDatabase(file: string, version: number) {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  migrate(db, version);
  db.prepare("INSERT INTO app_user (username, pwd_hash, pwd_salt) VALUES ('keep-me', 'x', 'y')").run();
  db.close();
}
const snapshots = (dir: string) => {
  try { return readdirSync(join(dir, 'pre-upgrade')).sort(); } catch { return []; }
};

test('a database written by a newer release is refused instead of silently opened', () => {
  const db = new Database(':memory:');
  migrate(db);
  db.prepare('UPDATE schema_version SET version = ?').run(SCHEMA_VERSION + 1);
  assert.throws(() => migrate(db), (error: unknown) => error instanceof SchemaTooNewError
    && /比当前程序支持的/.test((error as Error).message));
  // A test-only lower target on a current database is still a no-op, not a downgrade.
  db.prepare('UPDATE schema_version SET version = ?').run(SCHEMA_VERSION);
  assert.equal(migrate(db, 12), SCHEMA_VERSION);
});

test('openDb refuses a newer database file and leaves it untouched', () => {
  const ws = workspace();
  try {
    const db = new Database(ws.file); migrate(db);
    db.prepare('UPDATE schema_version SET version = ?').run(SCHEMA_VERSION + 3); db.close();
    assert.throws(() => openDb(ws.file), SchemaTooNewError);
    const check = new Database(ws.file, { readonly: true });
    assert.equal((check.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION + 3);
    check.close();
    assert.deepEqual(snapshots(ws.dir), []);
  } finally { ws.done(); }
});

test('upgrading an existing database first writes a private pre-upgrade snapshot of the old version', () => {
  const ws = workspace();
  try {
    oldDatabase(ws.file, 20);
    const upgrades: Array<{ from: number; to: number; snapshot: string | null }> = [];
    const db = openDb(ws.file, { onUpgrade: (info) => upgrades.push(info) });
    assert.equal((db.prepare('SELECT version FROM schema_version').get() as { version: number }).version, SCHEMA_VERSION);
    db.close();
    const files = snapshots(ws.dir);
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^edge\.\d{8}T\d{6}Z\.v20\.db$/);
    const snapshotPath = join(ws.dir, 'pre-upgrade', files[0]!);
    assert.equal(statSync(snapshotPath).mode & 0o077, 0, 'snapshot must not be readable by group or others');
    const old = new Database(snapshotPath, { readonly: true });
    assert.equal((old.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 20);
    assert.equal((old.prepare("SELECT COUNT(*) AS n FROM app_user WHERE username = 'keep-me'").get() as { n: number }).n, 1);
    old.close();
    assert.deepEqual(upgrades, [{ from: 20, to: SCHEMA_VERSION, snapshot: snapshotPath }]);
  } finally { ws.done(); }
});

test('the upgrade is written to the audit log once, and a current database is not snapshotted again', () => {
  const ws = workspace();
  try {
    oldDatabase(ws.file, 24);
    openDb(ws.file).close();
    const db = openDb(ws.file);
    const rows = db.prepare("SELECT actor, action, result, detail FROM audit WHERE action = 'schema-upgrade'").all() as Array<{ actor: string; result: string; detail: string }>;
    db.close();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.actor, 'system');
    assert.equal(rows[0]!.result, 'ok');
    assert.match(rows[0]!.detail, new RegExp(`v24 → v${SCHEMA_VERSION}`));
    assert.equal(snapshots(ws.dir).length, 1);
  } finally { ws.done(); }
});

test('a fresh database is created without a snapshot', () => {
  const ws = workspace();
  try {
    openDb(ws.file).close();
    assert.deepEqual(snapshots(ws.dir), []);
  } finally { ws.done(); }
});

test('only the newest three pre-upgrade snapshots are kept', () => {
  const ws = workspace();
  try {
    oldDatabase(ws.file, 22);
    const dir = join(ws.dir, 'pre-upgrade');
    mkdirSync(dir, { mode: 0o700 });
    for (const stamp of ['20250101T000000Z', '20250201T000000Z', '20250301T000000Z']) {
      writeFileSync(join(dir, `edge.${stamp}.v10.db`), '', { mode: 0o600 });
    }
    writeFileSync(join(dir, 'operator-notes.txt'), 'not ours');
    openDb(ws.file).close();
    const kept = snapshots(ws.dir);
    assert.equal(kept.filter((name) => name.endsWith('.db')).length, 3);
    assert.ok(!kept.includes('edge.20250101T000000Z.v10.db'));
    assert.ok(kept.includes('operator-notes.txt'), 'files the Manager did not write are never pruned');
  } finally { ws.done(); }
});

test('a snapshot that cannot be written stops the upgrade before any migration runs', () => {
  const ws = workspace();
  try {
    oldDatabase(ws.file, 20);
    writeFileSync(join(ws.dir, 'pre-upgrade'), 'a file where the snapshot directory should be');
    assert.throws(() => openDb(ws.file), /升级前快照失败/);
    const check = new Database(ws.file, { readonly: true });
    assert.equal((check.prepare('SELECT version FROM schema_version').get() as { version: number }).version, 20);
    check.close();
  } finally { ws.done(); }
});
