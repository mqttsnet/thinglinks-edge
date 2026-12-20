import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DB_MODULE, MANIFEST, describeSql, digest, literalMigrations, moduleReader, parseReleased, problems } from './migrations.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(REPO, 'scripts/release/migrations.mjs');
const A = 'CREATE TABLE a (x TEXT);';
const B = 'CREATE TABLE b (y TEXT);';
const C = 'ALTER TABLE a ADD COLUMN z TEXT;';

const line = (version, sql, release = '1.0.1', note = 'note') => `v${version}  ${digest(sql)}  ${release}  ${note}`;

// ── The rules ───────────────────────────────────────────────────────────────

test('the record is read line by line; comments and blank lines are skipped', () => {
  const entries = parseReleased(`# header\n\n${line(1, A, '1.0.1', 'creates a')}\n${line(2, B, '1.1.0-rc.1', 'creates b, then c')}\n`);
  assert.deepEqual(entries, [
    { version: 1, sha256: digest(A), release: '1.0.1', note: 'creates a' },
    { version: 2, sha256: digest(B), release: '1.1.0-rc.1', note: 'creates b, then c' },
  ]);
  assert.throws(() => parseReleased(`v1  ${'a'.repeat(63)}  1.0.1  short hash\n`), /:1: expected/);
  assert.throws(() => parseReleased(`v1  ${digest(A)}  v1.0.1  leading v\n`), /v1\.0\.1 is not a release version/);
  assert.throws(() => parseReleased(`v1  ${digest(A)}  1.0.1\n`), /expected/, 'a note is required');
});

test('released migrations are listed from v1 with no gaps or repeats', () => {
  const migrations = [A, B, C];
  assert.deepEqual(problems(parseReleased(`${line(1, A)}\n${line(2, B)}\n`), migrations), []);
  for (const text of [line(2, B), `${line(1, A)}\n${line(3, C)}`, `${line(1, A)}\n${line(1, A)}`]) {
    assert.ok(problems(parseReleased(text), migrations).some((p) => /in order, from v1, with no gaps/.test(p)), text);
  }
});

test('a released migration that changes is a problem, named with the release that shipped it', () => {
  const found = problems(parseReleased(`${line(1, A)}\n${line(2, B, '1.0.2')}\n`), [A, `${B} `]);
  assert.equal(found.length, 1);
  assert.match(found[0], /^v2 \(shipped in 1\.0\.2\) has changed/);
  assert.match(found[0], /add a new migration/);
});

test('a released migration can never disappear', () => {
  const found = problems(parseReleased(`${line(1, A)}\n${line(2, B)}\n`), [A]);
  assert.ok(found.some((p) => /^v2 \(shipped in 1\.0\.1\) is no longer in MIGRATIONS/.test(p)), found.join('\n'));
});

test('unrecorded migrations after the last recorded one pass --check and fail --all', () => {
  const released = parseReleased(`${line(1, A)}\n`);
  assert.deepEqual(problems(released, [A, B, C]), []);
  const found = problems(released, [A, B, C], { all: true, version: '1.4.2' });
  assert.equal(found.length, 1);
  assert.match(found[0], /^v2–v3 are not recorded in apps\/manager\/src\/core\/released-migrations\.txt/);
  assert.match(found[0], /--record 1\.4\.2/);
  assert.match(problems(released, [A, B], { all: true })[0], /^v2 is not recorded/);
  assert.deepEqual(problems(parseReleased(`${line(1, A)}\n${line(2, B)}\n`), [A, B], { all: true }), []);
});

test('a recorded migration gets a note from what its SQL touches', () => {
  assert.equal(describeSql(`
    -- comment: DROP TABLE nothing
    CREATE TABLE IF NOT EXISTS a (id INTEGER REFERENCES b(id) ON DELETE CASCADE);
    CREATE INDEX idx_a ON a(id);
    ALTER TABLE b ADD COLUMN c TEXT;
    ALTER TABLE b ADD COLUMN d TEXT;
  `), 'creates a; alters b');
  assert.equal(describeSql('INSERT INTO a SELECT * FROM b; DROP TABLE b;'), 'drops b; writes rows');
  assert.equal(describeSql('CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END;'), 'see db.ts');
});

// ── The command line, on a throwaway repository ─────────────────────────────

/** db.ts like the real one: an npm import (not installed here), types, and an imported schema constant. */
function fixture(t, { recorded = [A], version = '1.4.2' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tle-migrations-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, dirname(DB_MODULE)), { recursive: true });
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ version })}\n`);
  writeFileSync(join(root, 'apps/manager/package.json'), `${JSON.stringify({ type: 'module' })}\n`);
  writeFileSync(join(root, 'apps/manager/src/core/b-schema.ts'), `export const B_SCHEMA: string = ${JSON.stringify(B)};\n`);
  writeFileSync(join(root, DB_MODULE), [
    "import Database from 'better-sqlite3';",
    "import { B_SCHEMA } from './b-schema.ts';",
    'export type Db = Database.Database;',
    `export const MIGRATIONS: readonly string[] = [${JSON.stringify(A)}, B_SCHEMA, ${JSON.stringify(C)}];`,
    'export function open(file: string): Db { return new Database(file); }',
    '',
  ].join('\n'));
  writeFileSync(join(root, MANIFEST), `# header\n${recorded.map((sql, i) => line(i + 1, sql)).join('\n')}\n`);
  return root;
}

function run(root, ...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, TLE_VERSION_ROOT: root } });
}

test('command line: --check reads MIGRATIONS without installing or running any npm package', (t) => {
  const root = fixture(t);
  const result = run(root, '--check');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /v1 released and unchanged; v2–v3 not released yet/);
  assert.equal(run(root).status, 0, '--check is the default');
});

test('command line: --check fails when a recorded migration changes, also through an imported constant', (t) => {
  const root = fixture(t, { recorded: [A, B] });
  assert.equal(run(root, '--check').status, 0);
  writeFileSync(join(root, 'apps/manager/src/core/b-schema.ts'), `export const B_SCHEMA = ${JSON.stringify(`${B}\n`)};\n`);
  const result = run(root, '--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /migrations: v2 \(shipped in 1\.0\.1\) has changed/);
});

test('command line: --all refuses unrecorded migrations until --record records them', (t) => {
  const root = fixture(t);
  const refused = run(root, '--all');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /migrations: v2–v3 are not recorded.*--record 1\.4\.2/);

  const recorded = run(root, '--record', '1.4.2');
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.match(recorded.stdout, /recorded v2 as shipped in 1\.4\.2: creates b/);
  assert.match(recorded.stdout, /recorded v3 as shipped in 1\.4\.2: alters a/);
  const manifest = readFileSync(join(root, MANIFEST), 'utf8');
  assert.ok(manifest.startsWith(`# header\n${line(1, A)}\n`), 'earlier lines are kept as they were');
  assert.ok(manifest.endsWith(`v2  ${digest(B)}  1.4.2  creates b\nv3  ${digest(C)}  1.4.2  alters a\n`), manifest);
  assert.equal(run(root, '--all').status, 0);

  const again = run(root, '--record', '1.4.2');
  assert.equal(again.status, 0);
  assert.match(again.stdout, /every migration is already recorded/);
  assert.equal(readFileSync(join(root, MANIFEST), 'utf8'), manifest);
});

test('command line: --record only records for the version being prepared, and never over a changed one', (t) => {
  const root = fixture(t);
  const other = run(root, '--record', '1.4.3');
  assert.equal(other.status, 1);
  assert.match(other.stderr, /package\.json is 1\.4\.2.*version\.mjs --set 1\.4\.3/);
  assert.equal(run(root, '--record', 'v1.4.2').status, 2);
  assert.equal(run(root, '--record').status, 2);

  writeFileSync(join(root, MANIFEST), `${line(1, `${A} `)}\n`);
  const drifted = run(root, '--record', '1.4.2');
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /v1 \(shipped in 1\.0\.1\) has changed/);
  assert.equal(readFileSync(join(root, MANIFEST), 'utf8'), `${line(1, `${A} `)}\n`, 'nothing is recorded on top of a change');
});

// ── This repository ─────────────────────────────────────────────────────────

test('this repository: every released migration is present and unchanged', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--check'], { encoding: 'utf8', env: { ...process.env, TLE_VERSION_ROOT: '' } });
  assert.equal(result.status, 0, result.stderr);
});

test('--compare hashes the MIGRATIONS of db.ts and of its compiled db.js alike, schema constants included', () => {
  // A published image carries dist/core/db.js next to the compiled schema modules it imports: every recorded
  // entry that parsing can follow, inline, imported or a template of constants, must hash the same as in
  // the source. v26 is built by running code (a list mapped and joined), so parsing can never confirm it;
  // --check, which imports db.ts, covers it.
  const ts = createRequire(join(REPO, 'apps/manager/package.json'))('typescript');
  const dbFile = join(REPO, DB_MODULE);
  const source = readFileSync(dbFile, 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText;
  const released = parseReleased(readFileSync(join(REPO, MANIFEST), 'utf8'));
  const resolveModule = moduleReader(dbFile);
  for (const text of [source, compiled]) {
    const entries = literalMigrations(text, ts, { resolveModule });
    const unfollowed = [];
    for (const { version, sha256 } of released) {
      const entry = entries[version - 1];
      if (entry.sql === undefined) unfollowed.push(version);
      else assert.equal(digest(entry.sql), sha256, `v${version}`);
    }
    assert.deepEqual(unfollowed, [26], 'only migrations built by running code stay unconfirmed');
    assert.ok(entries.some((entry) => /_SCHEMA/.test(entry.expression ?? '') && entry.from?.startsWith('./')), 'imported constants are followed');
    const named = literalMigrations(text, ts);
    assert.ok(named.some((entry) => entry.sql === undefined && /_SCHEMA/.test(entry.expression)), 'without a reader, imported constants are named, not hashed');
  }
  const read = spawnSync(process.execPath, [SCRIPT, '--compare', dbFile], { encoding: 'utf8', env: { ...process.env, TLE_VERSION_ROOT: '' } });
  assert.match(read.stdout, /^v1 {2}[0-9a-f]{64} {2}matches the record \(shipped in 1\.0\.1\)$/m);
  assert.match(read.stdout, /^v16 {2}[0-9a-f]{64} {2}matches the record \(shipped in 1\.0\.1\) \(COMMAND_SCHEMA from \.\/cloud\/commands\/schema\.ts\)$/m);
  assert.match(read.stdout, /^v24 {2}[0-9a-f]{64} {2}matches the record \(shipped in 1\.0\.2\) \(followed /m);
  assert.match(read.stdout, /^v26 {2}\?{64} {2}not a literal \(PLATFORM_TENANT_SCHEMA\): cannot confirm the record \(1\.0\.2\)$/m);
  assert.equal(read.status, 1, 'an entry that cannot be confirmed is not reported as confirmed');
  assert.doesNotMatch(read.stdout, /DIFFERS|MISSING/);

  // From stdin nothing can be followed: a recorded imported constant cannot be confirmed.
  const piped = spawnSync(process.execPath, [SCRIPT, '--compare', '-'], { input: compiled, encoding: 'utf8', env: { ...process.env, TLE_VERSION_ROOT: '' } });
  assert.equal(piped.status, 1);
  assert.match(piped.stdout, /^v16 {2}\?{64} {2}not a literal \(COMMAND_SCHEMA\): cannot confirm the record \(1\.0\.1\)$/m);

  const changed = compiled.replace('CREATE TABLE app_user (', 'CREATE TABLE app_user  (');
  const bad = spawnSync(process.execPath, [SCRIPT, '--compare', '-'], { input: changed, encoding: 'utf8', env: { ...process.env, TLE_VERSION_ROOT: '' } });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^v1 {2}[0-9a-f]{64} {2}DIFFERS from the record/m);
});

test('literalMigrations follows constants and templates of them through relative imports, never a package or running code', () => {
  const ts = createRequire(join(REPO, 'apps/manager/package.json'))('typescript');
  const db = [
    "import { A_SCHEMA as RENAMED } from './a.js';",
    "import { PKG_SCHEMA } from 'some-package';",
    "import { GONE_SCHEMA } from './gone.js';",
    "import { C_SCHEMA } from './dir/c.js';",
    'const LOCAL_SCHEMA = `CREATE TABLE local (x)`;',
    'const parts = [1, 2].map(String).join();',
    'export const MIGRATIONS = [`CREATE TABLE inline (x)`, RENAMED, LOCAL_SCHEMA, `${RENAMED}\\n${LOCAL_SCHEMA}`, C_SCHEMA,',
    '  PKG_SCHEMA, GONE_SCHEMA, `A` + `B`, `${parts}`];',
  ].join('\n');
  const modules = {
    './a.js': 'export const A_SCHEMA = `CREATE TABLE a (x)`;\nexport const OTHER = 1;',
    './dir/c.js': "import { NAME } from '../names.js';\nexport const C_SCHEMA = `CREATE TABLE ${NAME} (x)`;",
    './names.js': "export const NAME = 'c';",
  };
  const requested = [];
  const entries = literalMigrations(db, ts, { resolveModule: (specifier) => { requested.push(specifier); return modules[specifier]; } });
  assert.deepEqual(entries.map((entry) => entry.sql), [
    'CREATE TABLE inline (x)', 'CREATE TABLE a (x)', 'CREATE TABLE local (x)', 'CREATE TABLE a (x)\nCREATE TABLE local (x)',
    'CREATE TABLE c (x)', undefined, undefined, undefined, undefined,
  ]);
  assert.deepEqual(entries.map((entry) => entry.from), [undefined, './a.js', 'db', 'db', './dir/c.js', undefined, undefined, undefined, undefined]);
  assert.deepEqual([...new Set(requested)].sort(), ['./a.js', './dir/c.js', './gone.js', './names.js'], 'package imports are never read');
  assert.deepEqual(entries.slice(5).map((entry) => entry.expression), ['PKG_SCHEMA', 'GONE_SCHEMA', '`A` + `B`', '`${parts}`']);
});
