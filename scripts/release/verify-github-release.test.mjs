import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(REPO, 'scripts/release/verify-github-release.mjs');
const SHA = 'c'.repeat(40);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** Local files, and a fake gh whose release holds the given assets. */
function bed(t, { assets, draft = true, tagCommit = SHA } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tle-release-readback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'release');
  const bin = join(root, 'bin');
  mkdirSync(dir);
  mkdirSync(bin);
  const files = {
    'thinglinks-edge-offline-1.2.0-linux-amd64.tar.gz': 'amd64 bundle',
    'thinglinks-edge-offline-1.2.0-linux-arm64.tar.gz': 'arm64 bundle',
  };
  files.SHA256SUMS = Object.entries(files).map(([name, data]) => `${sha256(data)}  ${name}`).join('\n') + '\n';
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
  const remote = assets ?? Object.entries(files).map(([name, data]) => ({ name, size: Buffer.byteLength(data), digest: `sha256:${sha256(data)}` }));
  writeFileSync(join(root, 'release.json'), JSON.stringify({
    view: { apiUrl: 'https://api.github.com/repos/mqttsnet/thinglinks-edge/releases/1', isDraft: draft, url: 'https://github.com/mqttsnet/thinglinks-edge/releases/tag/1.2.0' },
    assets: remote, tagCommit,
  }));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const r = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, 'release.json'))}, 'utf8'));
if (args[0] === 'release' && args[1] === 'view') { console.log(JSON.stringify(r.view)); process.exit(0); }
if (args[0] === 'api' && args.includes('--paginate')) { for (const a of r.assets) console.log([a.name, a.size, a.digest ?? '-'].join('\\t')); process.exit(0); }
if (args[0] === 'api' && args[1].includes('/commits/')) { console.log(r.tagCommit); process.exit(0); }
console.error('fake gh: unexpected ' + args.join(' ')); process.exit(99);
`);
  chmodSync(join(bin, 'gh'), 0o755);
  return { root, dir, bin, files };
}

async function downloads(t, files, { missing = '', sums } = {}) {
  const server = createServer((req, res) => {
    // No keep-alive: the read-back process would otherwise wait for idle sockets before exiting.
    res.setHeader('connection', 'close');
    const name = decodeURIComponent(req.url.split('/').at(-1));
    if (name === missing || !(name in files)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200);
    res.end(name === 'SHA256SUMS' && sums !== undefined ? sums : files[name]);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/download`;
}

async function readBack(b, args, env = {}) {
  const child = spawn(process.execPath, [SCRIPT, '1.2.0', b.dir, ...args], {
    env: { ...process.env, PATH: `${b.bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'mqttsnet/thinglinks-edge', ...env },
  });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  const [code] = await once(child, 'exit');
  return { code, out };
}

test('a draft with exactly the built files, byte for byte, passes', async (t) => {
  const b = bed(t);
  const result = await readBack(b, []);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /3 files/);
});

test('a missing, changed or extra asset fails', async (t) => {
  const good = bed(t);
  const assets = JSON.parse(readFileSync(join(good.root, 'release.json'), 'utf8')).assets;
  for (const [remote, expected] of [
    [assets.slice(1), /has no thinglinks-edge-offline-1\.2\.0-linux-amd64\.tar\.gz/],
    [assets.map((a, i) => (i === 0 ? { ...a, digest: `sha256:${'0'.repeat(64)}` } : a)), /amd64\.tar\.gz is sha256:0{64}/],
    [assets.map((a, i) => (i === 1 ? { ...a, size: a.size + 1 } : a)), /arm64\.tar\.gz is \d+ bytes/],
    [[...assets, { name: 'notes.md', size: 1, digest: `sha256:${'1'.repeat(64)}` }], /4 files, expected the 3/],
  ]) {
    const result = await readBack(bed(t, { assets: remote }), []);
    assert.equal(result.code, 1, String(expected));
    assert.match(result.out, expected);
  }
});

test('--public: published, tagged on the released commit, every file downloadable, same SHA256SUMS', async (t) => {
  const b = bed(t, { draft: false });
  const base = await downloads(t, b.files);
  const result = await readBack(b, ['--public'], { EXPECTED_COMMIT: SHA, TLE_RELEASE_DOWNLOAD_BASE: base });
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /is public/);
});

test('--public refuses a draft, a tag on another commit, a file that does not download, other checksums', async (t) => {
  const cases = [
    [{ draft: true }, {}, /still a draft/],
    [{ draft: false, tagCommit: 'd'.repeat(40) }, {}, /points at d{40}, expected c{40}/],
    [{ draft: false }, { missing: 'thinglinks-edge-offline-1.2.0-linux-arm64.tar.gz' }, /arm64\.tar\.gz does not download/],
    [{ draft: false }, { sums: 'other\n' }, /public \S+\/SHA256SUMS differs/],
  ];
  for (const [release, serve, expected] of cases) {
    const b = bed(t, release);
    const base = await downloads(t, b.files, serve);
    const result = await readBack(b, ['--public'], { EXPECTED_COMMIT: SHA, TLE_RELEASE_DOWNLOAD_BASE: base });
    assert.equal(result.code, 1, String(expected));
    assert.match(result.out, expected);
  }
});
