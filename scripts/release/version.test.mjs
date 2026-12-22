import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { VERSION_FILES, checkVersions, setVersion } from './version.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(REPO, 'scripts/release/version.mjs');

/** A throwaway copy of exactly the files the version lives in, plus both changelogs. */
function fixture(t, version = '1.4.2') {
  const root = mkdtempSync(join(tmpdir(), 'tle-version-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of VERSION_FILES) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    cpSync(join(REPO, file), join(root, file));
  }
  mkdirSync(join(root, 'changelogs'));
  setVersion(root, version);
  writeFileSync(join(root, `changelogs/v${version}.md`), `# ${version}\n\nDeveloper notes.\n`);
  writeFileSync(join(root, `changelogs/v${version}.zh-CN.md`), `# ${version}\n\n## 本次更新\n\n- 说明\n`);
  return root;
}

function run(root, ...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8', env: { ...process.env, TLE_VERSION_ROOT: root },
  });
}

test('the repository itself is in sync: every version place and both changelogs agree', () => {
  const result = checkVersions(REPO);
  assert.deepEqual(result.problems, []);
  assert.match(result.version, /^\d+\.\d+\.\d+/);
});

test('the version lives in the four product places, the shipped Compose defaults and the install instructions', () => {
  assert.deepEqual(VERSION_FILES, [
    'package.json',
    'apps/manager/package.json',
    'apps/web-console/package.json',
    'apps/manager/src/core/version.ts',
    'docker-compose.yml',
    'docker-compose.build.yml',
    '.env.example',
    'docs/architecture/deployment.md',
  ]);
});

test('a stale image in .env.example is reported: copied to .env it would run the old Manager under the new Compose file', (t) => {
  const root = fixture(t, '1.4.2');
  const file = join(root, '.env.example');
  writeFileSync(file, readFileSync(file, 'utf8').replace('mqttsnet/thinglinks-edge:1.4.2', 'mqttsnet/thinglinks-edge:1.4.1'));
  assert.deepEqual(checkVersions(root).problems, ['.env.example has 1.4.1, package.json has 1.4.2']);
});

test('--set writes every place, keeps the rest of each file, and --check then passes', (t) => {
  const root = fixture(t, '1.4.2');
  const result = run(root, '--set', '2.0.0-rc.1');
  assert.equal(result.status, 0, result.stderr);
  for (const file of ['package.json', 'apps/manager/package.json', 'apps/web-console/package.json']) {
    const before = JSON.parse(readFileSync(join(REPO, file), 'utf8'));
    const after = JSON.parse(readFileSync(join(root, file), 'utf8'));
    assert.equal(after.version, '2.0.0-rc.1', file);
    assert.deepEqual({ ...after, version: before.version }, before, `${file} changed beyond its version`);
  }
  assert.match(readFileSync(join(root, 'apps/manager/src/core/version.ts'), 'utf8'),
    /^export const VERSION = '2\.0\.0-rc\.1';$/m);
  const compose = readFileSync(join(root, 'docker-compose.yml'), 'utf8');
  assert.equal(compose.match(/mqttsnet\/thinglinks-edge:2\.0\.0-rc\.1\}/g)?.length, 3);
  assert.doesNotMatch(compose, /mqttsnet\/thinglinks-edge:1\.4\.2/);
  // Node-RED and other pinned images are not the product version and stay as they were.
  assert.match(compose, /nodered\/node-red\}:5\.0\.7-24-minimal/);
  assert.match(readFileSync(join(root, 'docker-compose.build.yml'), 'utf8'),
    /mqttsnet\/thinglinks-edge:2\.0\.0-rc\.1\}/);

  writeFileSync(join(root, 'changelogs/v2.0.0-rc.1.md'), '# 2.0.0-rc.1\n');
  writeFileSync(join(root, 'changelogs/v2.0.0-rc.1.zh-CN.md'), '# 2.0.0-rc.1\n');
  const check = run(root, '--check');
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /2\.0\.0-rc\.1/);
});

test('--check names each place that disagrees with package.json', (t) => {
  const root = fixture(t, '1.4.2');
  const web = join(root, 'apps/web-console/package.json');
  writeFileSync(web, readFileSync(web, 'utf8').replace('"version": "1.4.2"', '"version": "1.4.1"'));
  const ts = join(root, 'apps/manager/src/core/version.ts');
  writeFileSync(ts, readFileSync(ts, 'utf8').replace("VERSION = '1.4.2'", "VERSION = '1.3.0'"));
  const compose = join(root, 'docker-compose.yml');
  writeFileSync(compose, readFileSync(compose, 'utf8').replace('mqttsnet/thinglinks-edge:1.4.2}}}', 'mqttsnet/thinglinks-edge:1.4.0}}}'));

  const result = run(root, '--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /apps\/web-console\/package\.json.*1\.4\.1/);
  assert.match(result.stderr, /apps\/manager\/src\/core\/version\.ts.*1\.3\.0/);
  assert.match(result.stderr, /docker-compose\.yml.*1\.4\.0/);
  assert.doesNotMatch(result.stderr, /apps\/manager\/package\.json/);
  assert.doesNotMatch(result.stderr, /changelogs\/v/);
});

test('--check requires both changelogs of the version, and neither may be empty', (t) => {
  const root = fixture(t, '1.4.2');
  rmSync(join(root, 'changelogs/v1.4.2.zh-CN.md'));
  writeFileSync(join(root, 'changelogs/v1.4.2.md'), '  \n');
  const result = run(root, '--check');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /changelogs\/v1\.4\.2\.zh-CN\.md/);
  assert.match(result.stderr, /changelogs\/v1\.4\.2\.md/);
});

test('a version that is not X.Y.Z or X.Y.Z-prerelease is refused, by --check and by --set', (t) => {
  const root = fixture(t, '1.4.2');
  for (const bad of ['v1.4.3', '1.4', '1.4.3.1', '01.4.3', '1.4.3-', 'latest']) {
    const set = run(root, '--set', bad);
    assert.equal(set.status, 2, bad);
    assert.match(set.stderr, /X\.Y\.Z/);
  }
  const pkg = join(root, 'package.json');
  writeFileSync(pkg, readFileSync(pkg, 'utf8').replace('"version": "1.4.2"', '"version": "v1.4.2"'));
  assert.ok(checkVersions(root).problems.some((problem) => /X\.Y\.Z/.test(problem)));
});

test('a Compose file that loses its pinned Manager image is a problem, not a silent pass', (t) => {
  const root = fixture(t, '1.4.2');
  const build = join(root, 'docker-compose.build.yml');
  writeFileSync(build, readFileSync(build, 'utf8').replaceAll('mqttsnet/thinglinks-edge:1.4.2', 'mqttsnet/thinglinks-edge:latest'));
  assert.ok(checkVersions(root).problems.some((problem) => /docker-compose\.build\.yml/.test(problem)));
});

test('without arguments it prints the version and nothing else', (t) => {
  const root = fixture(t, '3.1.4');
  const result = run(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '3.1.4\n');
});
