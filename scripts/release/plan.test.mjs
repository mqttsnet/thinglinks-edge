import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DB_MODULE, MANIFEST, digest } from './migrations.mjs';
import { compareVersions, decide, parseAcceptedRevisions } from './plan.mjs';
import { VERSION_FILES } from './version.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(REPO, 'scripts/release/plan.mjs');
const SHA = 'c'.repeat(40);
const OLD = 'a'.repeat(40);
const FOREIGN = 'f'.repeat(40);

/** A merge to main that bumps 1.0.2 to 1.0.3, with 1.0.2 behind 1.0 and latest. */
function facts(overrides = {}) {
  return {
    mode: 'publish',
    version: '1.0.3',
    versionProblems: [],
    migrationProblems: [],
    ref: 'refs/heads/main',
    sha: SHA,
    onMain: true,
    tagCommit: null,
    images: {
      '1.0.3': null,
      '1.0': { digest: `sha256:${'1'.repeat(64)}`, version: '1.0.2', revision: OLD },
      latest: { digest: `sha256:${'1'.repeat(64)}`, version: '1.0.2', revision: OLD },
    },
    ancestors: { [OLD]: true },
    accepted: {},
    dockerhubConfigured: true,
    ...overrides,
  };
}

test('a version bump merged into main is released with X.Y.Z, X.Y and latest', () => {
  const plan = decide(facts());
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.release, true);
  assert.equal(plan.publish, true);
  assert.deepEqual(plan.tags, ['1.0.3', '1.0', 'latest']);
  assert.equal(plan.prerelease, false);
});

test('an ordinary merge without a bump finishes successfully and publishes nothing', () => {
  // The secrets are not even needed then: a skipped run must not fail for a missing token.
  const plan = decide(facts({ tagCommit: OLD, dockerhubConfigured: false, images: {} }));
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.release, false);
  assert.match(plan.summary, /1\.0\.3 is already released/);
  assert.match(plan.summary, /Nothing was published/);
});

test('an image pushed outside this workflow is never overwritten, and the merge does not fail', () => {
  const images = { ...facts().images, '1.0.3': { digest: `sha256:${'2'.repeat(64)}`, version: '1.0.3', revision: FOREIGN } };
  const plan = decide(facts({ images }));
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.release, false);
  assert.ok(plan.warnings.some((warning) => /already on Docker Hub/.test(warning) && warning.includes(FOREIGN)));
});

test('a release comes from main only', () => {
  assert.ok(decide(facts({ onMain: false })).errors.some((error) => /not on main/.test(error)));
  const branch = decide(facts({ ref: 'refs/heads/dev' }));
  assert.ok(branch.errors.some((error) => /from main only/.test(error)));
});

test('X.Y and latest only move forward along main', () => {
  const images = { ...facts().images, latest: { digest: `sha256:${'3'.repeat(64)}`, version: '1.0.2', revision: FOREIGN } };
  const plan = decide(facts({ images, ancestors: { [OLD]: true, [FOREIGN]: false } }));
  assert.ok(plan.errors.some((error) => /latest was built from f{40}, which is not an ancestor/.test(error)));
  assert.ok(!plan.errors.some((error) => /mqttsnet\/thinglinks-edge:1\.0 /.test(error)));
});

test('a revision recorded in accepted-revisions.txt may be moved forward from', () => {
  const images = { ...facts().images, latest: { digest: `sha256:${'3'.repeat(64)}`, version: '1.0.1', revision: FOREIGN } };
  const plan = decide(facts({ images, ancestors: { [OLD]: true }, accepted: { [FOREIGN]: '1.0.1 built from a local commit' } }));
  assert.deepEqual(plan.errors, []);
  assert.ok(plan.notices.some((notice) => /accepted-revisions\.txt/.test(notice)));
});

test('latest never moves back to an older version, whatever the ancestry says', () => {
  const images = { ...facts().images, latest: { digest: `sha256:${'4'.repeat(64)}`, version: '1.1.0', revision: OLD } };
  const plan = decide(facts({ images }));
  assert.ok(plan.errors.some((error) => /latest is 1\.1\.0.*older/.test(error)));
});

test('an image without a revision label is not assumed to be on main', () => {
  const images = { ...facts().images, '1.0': { digest: `sha256:${'5'.repeat(64)}`, version: '1.0.2', revision: '' } };
  assert.ok(decide(facts({ images })).errors.some((error) => /1\.0 has no revision label/.test(error)));
});

test('a prerelease gets only its own tag and is marked as one', () => {
  const plan = decide(facts({ version: '1.1.0-rc.1', images: { '1.1.0-rc.1': null } }));
  assert.deepEqual(plan.errors, []);
  assert.deepEqual(plan.tags, ['1.1.0-rc.1']);
  assert.equal(plan.prerelease, true);
});

test('publishing needs the Docker Hub secrets', () => {
  const plan = decide(facts({ dockerhubConfigured: false }));
  assert.ok(plan.errors.some((error) => /DOCKERHUB_USERNAME/.test(error)));
});

test('version files out of step stop a release and a rehearsal alike', () => {
  for (const mode of ['publish', 'rehearsal']) {
    const plan = decide(facts({ mode, versionProblems: ['apps/web-console/package.json has 1.0.2'] }));
    assert.ok(plan.errors.some((error) => /web-console/.test(error)), mode);
  }
});

test('every migration must be recorded as released before it is published', () => {
  const unrecorded = 'v6–v30 are not recorded in apps/manager/src/core/released-migrations.txt';
  const plan = decide(facts({ migrationProblems: [unrecorded] }));
  assert.equal(plan.release, false);
  assert.ok(plan.errors.includes(unrecorded));
  const rehearsal = decide(facts({ mode: 'rehearsal', migrationProblems: [unrecorded] }));
  assert.deepEqual(rehearsal.errors, []);
  assert.ok(rehearsal.warnings.includes(`A release would stop here: ${unrecorded}`));
});

test('unrecorded migrations do not fail a merge that carries no version bump', () => {
  const plan = decide(facts({ tagCommit: OLD, migrationProblems: ['v6 is not recorded'] }));
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.release, false);
});

test('a rehearsal reports what would stop a release as warnings, and publishes nothing', () => {
  const images = { ...facts().images, latest: { digest: `sha256:${'3'.repeat(64)}`, version: '1.0.2', revision: FOREIGN } };
  const plan = decide(facts({
    mode: 'rehearsal', ref: 'refs/heads/ci/release-on-main', onMain: false,
    tagCommit: OLD, dockerhubConfigured: false, images, ancestors: { [OLD]: true },
  }));
  assert.deepEqual(plan.errors, []);
  assert.equal(plan.release, true);
  assert.equal(plan.publish, false);
  for (const expected of [/from main only/, /not on main/, /already released/, /DOCKERHUB/, /not an ancestor/]) {
    assert.ok(plan.warnings.some((warning) => expected.test(warning) && /A release would stop here/.test(warning)), expected);
  }
  assert.match(plan.summary, /Rehearsal/);
  assert.match(plan.summary, /Nothing is published/);
});

test('versions compare as semver, a prerelease before its release', () => {
  assert.ok(compareVersions('1.0.10', '1.0.9') > 0);
  assert.ok(compareVersions('1.1.0-rc.1', '1.1.0') < 0);
  assert.ok(compareVersions('1.1.0-rc.2', '1.1.0-rc.10') < 0);
  assert.ok(compareVersions('2.0.0', '1.99.99') > 0);
  assert.equal(compareVersions('1.0.3', '1.0.3'), 0);
});

test('accepted revisions are full commit hashes with a reason', () => {
  const text = `# comment\n\n${FOREIGN}  1.0.1 image behind latest\n`;
  assert.deepEqual(parseAcceptedRevisions(text), { [FOREIGN]: '1.0.1 image behind latest' });
  assert.throws(() => parseAcceptedRevisions('f61b2c04  short hash\n'), /40/);
  assert.throws(() => parseAcceptedRevisions(`${FOREIGN}\n`), /reason/);
});

test('the shipped accepted-revisions.txt parses', () => {
  parseAcceptedRevisions(readFileSync(join(REPO, 'scripts/release/accepted-revisions.txt'), 'utf8'));
});

// ── The command line, against fake git and docker ──────────────────────────

/** The repository files plan.mjs reads, with a two-migration db.ts of which `recorded` are released. */
function repository(root, recorded) {
  const version = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
  for (const file of [...VERSION_FILES, `changelogs/v${version}.md`, `changelogs/v${version}.zh-CN.md`,
    'scripts/release/accepted-revisions.txt']) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(REPO, file), join(root, file));
  }
  const migrations = ['CREATE TABLE a (x TEXT);', 'CREATE TABLE b (y TEXT);'];
  writeFileSync(join(root, DB_MODULE), `export const MIGRATIONS: readonly string[] = ${JSON.stringify(migrations)};\n`);
  writeFileSync(join(root, MANIFEST), migrations.slice(0, recorded).map((sql, i) => `v${i + 1}  ${digest(sql)}  0.0.1  test\n`).join(''));
}

function bed(t, { tags = {}, images = {}, onMain = true, registryError = '', recorded = 2 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tle-plan-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  repository(join(root, 'repo'), recorded);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(root, 'tags.json'), JSON.stringify(tags));
  writeFileSync(join(root, 'images.json'), JSON.stringify(images));
  const fake = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env node\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake('git', `
const fs = require('node:fs');
const args = process.argv.slice(2);
const tags = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, 'tags.json'))}, 'utf8'));
if (args[0] === 'rev-parse') {
  const tag = args.at(-1).replace(/^refs\\/tags\\//, '').replace(/\\^\\{commit\\}$/, '');
  if (tags[tag]) { console.log(tags[tag]); process.exit(0); }
  process.exit(1);
}
if (args[0] === 'cat-file') process.exit(args[2].startsWith('a') ? 0 : 128);
if (args[0] === 'merge-base') {
  if (args[3] === 'origin/main') process.exit(${onMain ? 0 : 1});
  process.exit(args[2].startsWith('a') ? 0 : 1);
}
process.exit(99);`);
  fake('docker', `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (${JSON.stringify(registryError)}) { console.error(${JSON.stringify(registryError)}); process.exit(1); }
const images = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, 'images.json'))}, 'utf8'));
const ref = args[3];
const tag = ref.slice(ref.lastIndexOf(':') + 1);
const image = images[tag];
if (!image) { console.error('ERROR: ' + ref + ': not found'); process.exit(1); }
const format = args[args.indexOf('--format') + 1];
const labels = { 'org.opencontainers.image.version': image.version, 'org.opencontainers.image.revision': image.revision };
if (format.includes('.Manifest')) console.log(JSON.stringify({ digest: image.digest }));
else console.log(JSON.stringify({ 'linux/amd64': { config: { Labels: labels } }, 'linux/arm64': { config: { Labels: labels } } }));`);
  return { root, bin };
}

function plan(t, env, options) {
  const { root, bin } = bed(t, options);
  const output = join(root, 'output');
  const summary = join(root, 'summary');
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: SHA,
      GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, DOCKERHUB_CONFIGURED: 'true',
      TLE_PLAN_ATTEMPTS: '2', TLE_PLAN_RETRY_MS: '1', TLE_VERSION_ROOT: join(root, 'repo'),
      ...env,
    },
  });
  const read = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
  const outputs = Object.fromEntries(read(output).trim().split('\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)));
  return { ...result, outputs, summary: read(summary) };
}

test('command line: a release plan goes to GITHUB_OUTPUT and the step summary', (t) => {
  const version = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
  const minor = version.split('.').slice(0, 2).join('.');
  const older = { digest: `sha256:${'1'.repeat(64)}`, version: '0.0.1', revision: OLD };
  const result = plan(t, {}, { images: { [minor]: older, latest: older } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.outputs.release, 'true');
  assert.equal(result.outputs.publish, 'true');
  assert.equal(result.outputs.version, version);
  assert.equal(result.outputs.tags, `${version} ${minor} latest`);
  assert.equal(result.outputs.latest_digest, older.digest);
  assert.match(result.summary, new RegExp(`Releasing ThingLinks Edge ${version.replaceAll('.', '\\.')}`));
});

test('command line: unrecorded migrations stop a release in prepare', (t) => {
  const result = plan(t, {}, { recorded: 1 });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error::v2 is not recorded in apps\/manager\/src\/core\/released-migrations\.txt\. Run `node scripts\/release\/migrations\.mjs --record /);
  assert.equal(result.outputs.release, undefined);
});

test('command line: an existing tag ends the run successfully with release=false', (t) => {
  const version = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
  // Unrecorded migrations do not matter when nothing is being released.
  const result = plan(t, { DOCKERHUB_CONFIGURED: 'false' }, { tags: { [version]: OLD }, recorded: 1 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.outputs.release, 'false');
  assert.match(result.summary, /already released/);
});

test('command line: a registry that cannot be reached fails instead of passing for "not published"', (t) => {
  const result = plan(t, {}, { registryError: 'dial tcp: lookup registry-1.docker.io: i/o timeout' });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /i\/o timeout/);
  assert.equal(result.outputs.release, undefined);
});

test('command line: a manual run without publish is a rehearsal', (t) => {
  const result = plan(t, {
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/ci/release-on-main', PUBLISH_INPUT: 'false',
    DOCKERHUB_CONFIGURED: 'false',
  }, { onMain: false });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.outputs.release, 'true');
  assert.equal(result.outputs.publish, 'false');
  assert.match(result.stdout, /::warning::A release would stop here/);
});
