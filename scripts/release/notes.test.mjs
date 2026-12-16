import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { absolutizeLinks, releaseNotes } from './notes.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(REPO, 'scripts/release/notes.mjs');
const SHA = 'c'.repeat(40);
const DIGEST = `sha256:${'d'.repeat(64)}`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tle-notes-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'changelogs'));
  mkdirSync(join(root, 'assets'));
  writeFileSync(join(root, 'changelogs/v1.2.0.md'), [
    '# 1.2.0 (2027-01-05)', '', 'Developer summary.', '',
    '## Upgrading from 1.1.0', '',
    'Read [the upgrade guide](../docs/guides/upgrade.md#before) and [1.1.0](v1.1.0.md).',
    'See [Docker Hub](https://hub.docker.com/r/mqttsnet/thinglinks-edge) and [below](#changes).',
    '![diagram](../docs/images/architecture/overview.svg)', '',
  ].join('\n'));
  writeFileSync(join(root, 'changelogs/v1.2.0.zh-CN.md'), [
    '# 1.2.0', '', '<!--', '写给作者，不会渲染进弹窗', '-->', '', '## 本次更新', '', '- **新功能**：说明', '',
  ].join('\n'));
  writeFileSync(join(root, 'assets/thinglinks-edge-offline-1.2.0-linux-amd64.tar.gz'), 'a'.repeat(2048));
  writeFileSync(join(root, 'assets/thinglinks-edge-offline-1.2.0-linux-arm64.tar.gz'), 'b'.repeat(1024 * 1024 * 3));
  writeFileSync(join(root, 'assets/SHA256SUMS'), [
    `${'1'.repeat(64)}  thinglinks-edge-offline-1.2.0-linux-amd64.tar.gz`,
    `${'2'.repeat(64)}  thinglinks-edge-offline-1.2.0-linux-arm64.tar.gz`, '',
  ].join('\n'));
  return root;
}

const options = (root, extra = {}) => ({
  root, version: '1.2.0', repo: 'mqttsnet/thinglinks-edge', commit: SHA,
  tags: ['1.2.0', '1.2', 'latest'], digest: DIGEST, assets: join(root, 'assets'), ...extra,
});

test('the notes are both changelogs, developer first, without repeating the version heading', (t) => {
  const notes = releaseNotes(options(fixture(t)));
  assert.match(notes, /Developer summary\./);
  assert.match(notes, /## Upgrading from 1\.1\.0/);
  assert.match(notes, /## 简体中文/);
  // The operator notes sit one level below their language heading.
  assert.match(notes, /### 本次更新\n\n- \*\*新功能\*\*：说明/);
  assert.doesNotMatch(notes, /^# 1\.2\.0/m);
  assert.ok(notes.indexOf('Developer summary.') < notes.indexOf('## 简体中文'));
});

test('repository links point at the released commit; anchors and absolute URLs stay', () => {
  const text = absolutizeLinks(
    '[g](../docs/guides/upgrade.md#before) [p](v1.1.0.md) [h](https://example.com/x) [a](#changes) ![i](../docs/images/a.svg)',
    { repo: 'mqttsnet/thinglinks-edge', commit: SHA, base: 'changelogs' },
  );
  assert.equal(text, [
    `[g](https://github.com/mqttsnet/thinglinks-edge/blob/${SHA}/docs/guides/upgrade.md#before)`,
    `[p](https://github.com/mqttsnet/thinglinks-edge/blob/${SHA}/changelogs/v1.1.0.md)`,
    '[h](https://example.com/x)',
    '[a](#changes)',
    `![i](https://raw.githubusercontent.com/mqttsnet/thinglinks-edge/${SHA}/docs/images/a.svg)`,
  ].join(' '));
});

test('the install section names the image tags, the digest, the Compose file and every bundle with its checksum', (t) => {
  const notes = releaseNotes(options(fixture(t)));
  assert.match(notes, /docker pull mqttsnet\/thinglinks-edge:1\.2\.0/);
  assert.match(notes, /`1\.2\.0` `1\.2` `latest`/);
  assert.ok(notes.includes(DIGEST));
  assert.ok(notes.includes(SHA));
  assert.match(notes, /docker run --rm --entrypoint cat mqttsnet\/thinglinks-edge:1\.2\.0 \/app\/docker-compose\.yml > docker-compose\.yml/);
  assert.match(notes, /\| `thinglinks-edge-offline-1\.2\.0-linux-amd64\.tar\.gz` \| linux\/amd64 \| 2\.0 KiB \| `1{64}` \|/);
  assert.match(notes, /\| `thinglinks-edge-offline-1\.2\.0-linux-arm64\.tar\.gz` \| linux\/arm64 \| 3\.0 MiB \| `2{64}` \|/);
  // Users download one bundle, so the check skips the other one.
  assert.match(notes, /sha256sum -c --ignore-missing SHA256SUMS/);
  assert.match(notes, /shasum -a 256 -c --ignore-missing SHA256SUMS/);
  assert.doesNotMatch(notes, /\]\(\.\.\//);
});

test('a prerelease is not offered as latest, and a rehearsal says it published nothing', (t) => {
  const root = fixture(t);
  const pre = releaseNotes(options(root, { tags: ['1.2.0'] }));
  assert.match(pre, /\| Tags \| `1\.2\.0` \|/);
  const rehearsal = releaseNotes(options(root, { digest: '' }));
  assert.match(rehearsal, /not published by a rehearsal/);
  assert.doesNotMatch(rehearsal, /docker pull/);
});

test('a missing changelog or an asset outside SHA256SUMS stops the notes', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'assets/extra.tar.gz'), 'x');
  assert.throws(() => releaseNotes(options(root)), /extra\.tar\.gz.*SHA256SUMS/);
  rmSync(join(root, 'assets/extra.tar.gz'));
  rmSync(join(root, 'changelogs/v1.2.0.zh-CN.md'));
  assert.throws(() => releaseNotes(options(root)), /v1\.2\.0\.zh-CN\.md/);
});

test('command line: the notes of the current version build from the real changelogs', (t) => {
  const version = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
  const assets = mkdtempSync(join(tmpdir(), 'tle-notes-assets-'));
  t.after(() => rmSync(assets, { recursive: true, force: true }));
  const bundle = `thinglinks-edge-offline-${version}-linux-amd64.tar.gz`;
  writeFileSync(join(assets, bundle), 'bundle');
  writeFileSync(join(assets, 'SHA256SUMS'), `${'3'.repeat(64)}  ${bundle}\n`);
  const result = spawnSync(process.execPath, [SCRIPT,
    '--version', version, '--repo', 'mqttsnet/thinglinks-edge', '--commit', SHA,
    '--tags', `${version} latest`, '--digest', DIGEST, '--assets', assets,
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /## 简体中文/);
  assert.ok(result.stdout.includes(bundle));
  assert.doesNotMatch(result.stdout, /\]\((?!https:|#)/);
});
