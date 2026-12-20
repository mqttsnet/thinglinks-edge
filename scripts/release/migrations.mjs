#!/usr/bin/env node
/**
 * Released migrations never change.
 *
 *   node scripts/release/migrations.mjs --check          # every recorded migration is present and unchanged (default)
 *   node scripts/release/migrations.mjs --all            # ... and every migration is recorded (Release prepare, plan.mjs)
 *   node scripts/release/migrations.mjs --record 1.0.3   # record the unrecorded ones as shipped in 1.0.3 (release PR)
 *   node scripts/release/migrations.mjs --compare <file|->  # hash the MIGRATIONS literals of another build's db.ts or db.js
 *
 * apps/manager/src/core/db.ts builds MIGRATIONS partly from SQL constants in domain modules, and a database
 * stores only how many of them it has run. A released migration edited in place, in db.ts or in a schema
 * module it imports, splits every database that ran it from the code, and nothing at runtime can tell.
 * apps/manager/src/core/released-migrations.txt records the SHA-256 of each entry a published image ships.
 * The Manager tests check the record too (src/core/released-migrations.test.ts).
 *
 * MIGRATIONS is read by importing db.ts with every npm package replaced by a stub that throws when used:
 * nothing needs installing and no dependency code runs, so the Release prepare job, which holds the Docker
 * Hub login and installs nothing, can run --all, and CI with node_modules reads the same strings.
 * --compare parses instead of importing (with the workspace's typescript), so it can read a file taken
 * out of a published image without running it. Given a file, an entry that names a schema constant is
 * followed into the module it is imported from, next to that file (copy the image's whole dist/core);
 * from stdin, or when that module is not there, the entry is named, not hashed.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createRequire, isBuiltin, registerHooks } from 'node:module';
import { dirname, join, posix, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SEMVER } from './version.mjs';

export const DB_MODULE = 'apps/manager/src/core/db.ts';
export const MANIFEST = 'apps/manager/src/core/released-migrations.txt';
const LINE = /^v(\d+)\s+([0-9a-f]{64})\s+(\S+)\s+(\S.*)$/;

export function digest(sql) {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/** `v<N>  <sha256>  <release that first shipped it>  <note>` per line; # starts a comment line. */
export function parseReleased(text) {
  const entries = [];
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const match = LINE.exec(line);
    if (!match) throw new Error(`${MANIFEST}:${index + 1}: expected "v<N>  <sha256>  <release>  <note>", got "${line}"`);
    const [, version, sha256, release, note] = match;
    if (!SEMVER.test(release)) throw new Error(`${MANIFEST}:${index + 1}: ${release} is not a release version (X.Y.Z, no v)`);
    entries.push({ version: Number(version), sha256, release, note: note.trim() });
  }
  return entries;
}

function ranges(versions) {
  const out = [];
  for (const v of versions) {
    const last = out.at(-1);
    if (last && v === last[1] + 1) last[1] = v;
    else out.push([v, v]);
  }
  return out.map(([from, to]) => (from === to ? `v${from}` : `v${from}–v${to}`)).join(', ');
}

/** What is wrong with the record against the current MIGRATIONS; `all` also requires every one recorded. */
export function problems(released, migrations, { all = false, version = 'X.Y.Z' } = {}) {
  const found = [];
  if (released.some((entry, index) => entry.version !== index + 1)) {
    found.push(`${MANIFEST} must list the released migrations in order, from v1, with no gaps or repeats: `
      + `it lists ${released.map((entry) => `v${entry.version}`).join(', ')}`);
  }
  for (const { version: v, sha256, release } of released) {
    const sql = migrations[v - 1];
    if (sql === undefined) {
      found.push(`v${v} (shipped in ${release}) is no longer in MIGRATIONS: a released migration is never removed or renumbered`);
    } else if (digest(sql) !== sha256) {
      found.push(`v${v} (shipped in ${release}) has changed, and databases have run it: add a new migration instead. `
        + 'If db.ts did not change, a schema constant it imports did; restore that');
    }
  }
  if (all) {
    const listed = new Set(released.map((entry) => entry.version));
    const missing = migrations.map((_, index) => index + 1).filter((v) => !listed.has(v));
    if (missing.length > 0) {
      found.push(`${ranges(missing)} ${missing.length === 1 ? 'is' : 'are'} not recorded in ${MANIFEST}. Run `
        + `\`node scripts/release/migrations.mjs --record ${version}\` and commit it in the release pull request: `
        + 'once an image ships them, they must never change');
    }
  }
  return found;
}

/** A default note for a recorded line: the tables the SQL creates, alters and drops. Edit it freely. */
export function describeSql(sql) {
  const code = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const names = (pattern) => [...new Set([...code.matchAll(pattern)].map((match) => match[1]))];
  const parts = [];
  const created = names(/\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)/gi);
  const altered = names(/\bALTER\s+TABLE\s+["`]?(\w+)/gi);
  const dropped = names(/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)/gi);
  if (created.length > 0) parts.push(`creates ${created.join(', ')}`);
  if (altered.length > 0) parts.push(`alters ${altered.join(', ')}`);
  if (dropped.length > 0) parts.push(`drops ${dropped.join(', ')}`);
  if (/(?:^|;)\s*(?:INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i.test(code)) parts.push('writes rows');
  return parts.join('; ') || 'see db.ts';
}

const isLiteral = (ts, node) => ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node);
const FOLLOW_DEPTH = 6;

/** The initializer of the top-level `const name = ...` in `file`, or undefined. */
function constantInitializer(ts, file, name) {
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration.initializer;
    }
  }
  return undefined;
}

/** The module specifier and exported name `local` is imported under in `file`, or undefined. */
function importOf(ts, file, local) {
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.name.text === local) {
        return { specifier: statement.moduleSpecifier.text, name: (element.propertyName ?? element.name).text };
      }
    }
  }
  return undefined;
}

/** `specifier`, imported by the module at `from` (relative to db.ts; undefined is db.ts itself), relative to db.ts. */
function relativeToDb(from, specifier) {
  if (from === undefined) return specifier;
  const joined = posix.join(posix.dirname(from), specifier);
  return joined.startsWith('.') ? joined : `./${joined}`;
}

/**
 * The MIGRATIONS array of a db.ts or compiled db.js source text, parsed, never run.
 *
 * An entry that names a constant (`COMMAND_SCHEMA`), or is a template of such constants, is followed to the
 * string it holds: in the same file or, given `resolveModule(specifier)` returning the text of a module
 * relative to db.ts, through relative imports. Those modules are parsed too, never run, and npm packages are
 * never read. Entries built by running code (`list.map(...).join(...)`) cannot be followed: they are named,
 * not hashed.
 */
export function literalMigrations(source, ts, { resolveModule } = {}) {
  const parse = (name, text) => ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const file = parse('db.ts', source);
  let array;
  const visit = (node) => {
    if (array) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'MIGRATIONS'
      && node.initializer && ts.isArrayLiteralExpression(node.initializer)) array = node.initializer;
    else ts.forEachChild(node, visit);
  };
  visit(file);
  if (!array) throw new Error('no `MIGRATIONS = [...]` array in the given source');
  const modules = new Map();
  const moduleAt = (path) => {
    if (!modules.has(path)) {
      const text = resolveModule?.(path);
      modules.set(path, text === undefined ? undefined : parse(path, text));
    }
    return modules.get(path);
  };
  // The string `node` evaluates to in `context` (`{ file, path }`), or undefined when that needs running code.
  const value = (context, node, depth) => {
    if (depth > FOLLOW_DEPTH) return undefined;
    if (isLiteral(ts, node)) return node.text;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node)) {
      return value(context, node.expression, depth);
    }
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      for (const span of node.templateSpans) {
        const part = value(context, span.expression, depth + 1);
        if (part === undefined) return undefined;
        text += part + span.literal.text;
      }
      return text;
    }
    if (!ts.isIdentifier(node)) return undefined;
    const initializer = constantInitializer(ts, context.file, node.text);
    if (initializer) return value(context, initializer, depth + 1);
    const imported = importOf(ts, context.file, node.text);
    if (!imported || !/^\.\.?\//.test(imported.specifier)) return undefined;
    const path = relativeToDb(context.path, imported.specifier);
    const target = moduleAt(path);
    if (!target) return undefined;
    const exported = constantInitializer(ts, target, imported.name);
    return exported ? value({ file: target, path }, exported, depth + 1) : undefined;
  };
  return array.elements.map((element) => {
    if (isLiteral(ts, element)) return { sql: element.text };
    const expression = element.getText(file).replace(/\s+/g, ' ').slice(0, 60);
    const sql = value({ file, path: undefined }, element, 0);
    if (sql === undefined) return { expression };
    const imported = ts.isIdentifier(element) ? importOf(ts, file, element.text) : undefined;
    return { sql, expression, from: imported ? imported.specifier : 'db' };
  });
}

/**
 * Reads the relative imports of `dbFile` from disk, for literalMigrations: the specifier as written, then with
 * .ts and .js swapped, because sources import `./x.ts` and the build emits `./x.js`.
 */
export function moduleReader(dbFile) {
  const base = dirname(resolve(dbFile));
  return (specifier) => {
    const candidates = [specifier, specifier.replace(/\.ts$/, '.js'), specifier.replace(/\.js$/, '.ts')];
    for (const candidate of new Set(candidates)) {
      const path = resolve(base, candidate);
      if (existsSync(path)) return readFileSync(path, 'utf8');
    }
    return undefined;
  };
}

/** MIGRATIONS from db.ts under `root`, with npm packages stubbed out. */
export async function loadMigrations(root) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isBuiltin(specifier) || /^(?:\.|\/|#|file:|data:)/.test(specifier)) return nextResolve(specifier, context);
      const stub = `const name = ${JSON.stringify(specifier)};\nexport default function unavailable() {\n`
        + '  throw new Error(`${name} is not loaded: scripts/release/migrations.mjs only reads the SQL`);\n}\n';
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
    },
  });
  try {
    const { MIGRATIONS } = await import(pathToFileURL(join(root, DB_MODULE)).href);
    if (!Array.isArray(MIGRATIONS) || !MIGRATIONS.every((sql) => typeof sql === 'string')) {
      throw new Error(`${DB_MODULE} must export MIGRATIONS, an array of SQL strings`);
    }
    return MIGRATIONS;
  } finally {
    hooks.deregister();
  }
}

function packageVersion(root) {
  try {
    return String(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version ?? '');
  } catch {
    return '';
  }
}

function summary(released, migrations) {
  const n = released.length;
  const done = n === 0 ? 'nothing released yet' : `${ranges(released.map((entry) => entry.version))} released and unchanged`;
  const rest = migrations.length > n ? `; ${ranges(migrations.map((_, i) => i + 1).slice(n))} not released yet` : '';
  return `migrations: ${done}${rest}`;
}

function compare(source, root, released, migrations, resolveModule) {
  let ts;
  try {
    ts = createRequire(join(root, 'apps/manager/package.json'))('typescript');
  } catch {
    throw new Error('--compare parses with the workspace typescript: run `pnpm install --frozen-lockfile` first');
  }
  const entries = literalMigrations(source, ts, { resolveModule });
  const byVersion = new Map(released.map((entry) => [entry.version, entry]));
  let failures = 0;
  const extra = [];
  const count = Math.max(entries.length, released.length);
  for (let v = 1; v <= count; v += 1) {
    const entry = entries[v - 1];
    const record = byVersion.get(v);
    const current = migrations[v - 1];
    if (!entry) {
      failures += 1;
      console.log(`v${v}  ${'-'.repeat(64)}  MISSING from the given file (recorded as shipped in ${record?.release ?? '?'})`);
      continue;
    }
    if (entry.sql === undefined) {
      if (record) failures += 1;
      else extra.push(v);
      console.log(`v${v}  ${'?'.repeat(64)}  not a literal (${entry.expression})${record ? `: cannot confirm the record (${record.release})` : ''}`);
      continue;
    }
    const hash = digest(entry.sql);
    let status;
    if (record) {
      status = hash === record.sha256 ? `matches the record (shipped in ${record.release})` : `DIFFERS from the record (shipped in ${record.release})`;
      if (hash !== record.sha256) failures += 1;
    } else {
      extra.push(v);
      status = `not recorded; ${current === undefined ? 'not in the current MIGRATIONS' : digest(current) === hash ? 'same as the current MIGRATIONS' : 'DIFFERS from the current MIGRATIONS'}`;
    }
    const followed = entry.from === undefined ? '' : entry.from === 'db' ? ` (followed ${entry.expression})` : ` (${entry.expression} from ${entry.from})`;
    console.log(`v${v}  ${hash}  ${status}${followed}`);
  }
  console.log(`compare: the given file has ${entries.length} migrations; ${released.length - failures} of ${released.length} recorded ones confirmed`);
  if (extra.length > 0) {
    console.log(`compare: ${ranges(extra)} not recorded. If the file came from a published image, those shipped too and must be recorded with its release`);
  }
  return failures === 0 ? 0 : 1;
}

async function main(argv, env) {
  const root = env.TLE_VERSION_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const [command = '--check', value, ...rest] = argv;
  const usage = () => {
    console.error('usage: migrations.mjs [--check | --all | --record X.Y.Z | --compare <file|->]');
    return 2;
  };
  if (rest.length > 0) return usage();
  if ((command === '--check' || command === '--all') && value !== undefined) return usage();
  if (command === '--record' && (value === undefined || !SEMVER.test(value))) {
    console.error(`migrations: --record needs the version being released, X.Y.Z without a v${value ? ` (got ${value})` : ''}`);
    return 2;
  }
  if (command === '--compare' && value === undefined) return usage();
  if (!['--check', '--all', '--record', '--compare'].includes(command)) return usage();

  const released = parseReleased(readFileSync(join(root, MANIFEST), 'utf8'));
  const migrations = await loadMigrations(root);
  const report = (found) => {
    for (const problem of found) console.error(`migrations: ${problem}`);
    return found.length > 0 ? 1 : 0;
  };

  if (command === '--compare') {
    return compare(readFileSync(value === '-' ? 0 : value, 'utf8'), root, released, migrations,
      value === '-' ? undefined : moduleReader(value));
  }
  if (command === '--record') {
    const current = packageVersion(root);
    if (value !== current) {
      console.error(`migrations: package.json is ${current || 'unreadable'}; record migrations for the release being prepared, `
        + `after \`node scripts/release/version.mjs --set ${value}\``);
      return 1;
    }
    if (report(problems(released, migrations)) !== 0) return 1;
    const lines = migrations.slice(released.length).map((sql, i) => {
      const v = released.length + i + 1;
      const note = describeSql(sql);
      return { v, note, text: `v${v}  ${digest(sql)}  ${value}  ${note}` };
    });
    if (lines.length === 0) {
      console.log('migrations: every migration is already recorded');
      return 0;
    }
    const file = join(root, MANIFEST);
    const text = readFileSync(file, 'utf8');
    appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}${lines.map((line) => line.text).join('\n')}\n`);
    for (const { v, note } of lines) console.log(`migrations: recorded v${v} as shipped in ${value}: ${note}`);
    console.log(`migrations: commit ${MANIFEST}; edit the notes if they say too little`);
    return 0;
  }
  const found = problems(released, migrations, { all: command === '--all', version: packageVersion(root) || 'X.Y.Z' });
  if (report(found) !== 0) return 1;
  console.log(summary(released, migrations));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  }, (error) => {
    console.error(`migrations: ${error.message}`);
    process.exitCode = 1;
  });
}
