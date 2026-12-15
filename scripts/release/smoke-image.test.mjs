import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = join(REPO, 'scripts/release/smoke-image.mjs');
const IMAGE = 'docker.io/mqttsnet/thinglinks-edge:1.2.0';
const REVISION = 'c'.repeat(40);

/**
 * A fake docker on PATH. Every call is logged; `run -d` "starts" a Manager by writing the
 * database and the key file into the data root named in its env file, as the real one does.
 */
function fakeDocker(t, behaviour = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tle-smoke-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const state = join(root, 'state.json');
  writeFileSync(state, JSON.stringify({ started: 0, ...behaviour }));
  writeFileSync(join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(root, 'calls'))}, JSON.stringify(args) + '\\n');
const state = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(state));
const out = (s) => process.stdout.write(s + '\\n');
const id = (n) => String(n).repeat(64).slice(0, 64);
const has = (flag) => args.includes(flag);
if (args[0] === 'version') { out(state.serverArch ?? 'arm64'); process.exit(0); }
if (args[0] === 'image' && args[1] === 'inspect') {
  const format = args[args.indexOf('--format') + 1];
  if (format.includes('Labels')) out(JSON.stringify({
    'org.opencontainers.image.version': state.labelVersion ?? '1.2.0',
    'org.opencontainers.image.revision': state.labelRevision ?? ${JSON.stringify(REVISION)},
  }));
  else out(state.imageArch ?? 'arm64');
  process.exit(0);
}
if (args[0] === 'run' && !has('-d')) {
  // The in-image file check.
  if (state.filesFail) { console.error(state.filesFail); process.exit(1); }
  out('image files ok'); process.exit(0);
}
if (args[0] === 'run' && has('-d')) {
  state.started += 1; save();
  const envFile = args[args.indexOf('--env-file') + 1];
  const env = Object.fromEntries(fs.readFileSync(envFile, 'utf8').trim().split('\\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
  const dataRoot = env.EDGE_DATA_ROOT;
  fs.mkdirSync(path.join(dataRoot, 'manager'), { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'manager', 'edge.db'), 'db');
  const keyFile = env.MASTER_KEY_FILE;
  if (state.regenerateKey && state.started === 2) fs.rmSync(keyFile, { force: true });
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, 'key-' + state.started);
  out(id(state.started)); process.exit(0);
}
if (args[0] === 'stop') { state.stopped = [...(state.stopped ?? []), args.at(-1)]; save(); process.exit(0); }
if (args[0] === 'inspect') {
  if ((state.stopped ?? []).includes(args[1])) {
    out(JSON.stringify({ Status: 'exited', ExitCode: state.stopExit ?? 0, Health: { Status: 'unhealthy' } }));
    process.exit(0);
  }
  const unhealthy = state.unhealthyOn === state.started;
  out(JSON.stringify(unhealthy
    ? { Status: 'exited', ExitCode: 1, Health: { Status: 'unhealthy' } }
    : { Status: 'running', Health: { Status: 'healthy' } }));
  process.exit(0);
}
if (args[0] === 'port') { out('127.0.0.1:' + state.port); process.exit(0); }
if (args[0] === 'logs') { out('[init] manager log line'); process.exit(0); }
if (args[0] === 'rm') { out(args.at(-1)); process.exit(0); }
console.error('fake docker: unexpected ' + args.join(' ')); process.exit(99);
`);
  chmodSync(join(bin, 'docker'), 0o755);
  const calls = () => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { root, bin, calls, state };
}

async function healthz(t, status = 200) {
  const server = createServer((req, res) => {
    res.writeHead(req.url === '/healthz' ? status : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: status === 200 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

async function smoke(bed, port, ...extra) {
  const state = JSON.parse(readFileSync(bed.state, 'utf8'));
  writeFileSync(bed.state, JSON.stringify({ ...state, port }));
  const child = spawn(process.execPath, [SCRIPT, '--image', IMAGE, '--version', '1.2.0', '--revision', REVISION, ...extra], {
    env: { ...process.env, PATH: `${bed.bin}:${process.env.PATH}`, TLE_SMOKE_PARENT: bed.root, TLE_SMOKE_POLL_MS: '10', TLE_SMOKE_TIMEOUT_MS: '2000' },
  });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  const [code] = await once(child, 'exit');
  return { code, out };
}

test('the candidate starts on an empty data root, then again on the same data, and is removed', async (t) => {
  const bed = fakeDocker(t);
  const result = await smoke(bed, await healthz(t));
  assert.equal(result.code, 0, result.out);
  const calls = bed.calls();
  const starts = calls.filter((c) => c[0] === 'run' && c.includes('-d'));
  assert.equal(starts.length, 2);
  // Both containers run the image as shipped: read-only root, no capabilities, no Docker socket.
  for (const start of starts) {
    for (const flag of ['--read-only', '--cap-drop', '--security-opt']) assert.ok(start.includes(flag), flag);
    assert.ok(!start.join(' ').includes('docker.sock'));
    assert.equal(start.at(-1), IMAGE);
  }
  const mounts = starts.map((s) => s[s.indexOf('-v') + 1]);
  assert.equal(mounts[0], mounts[1], 'the second start reuses the data root of the first');
  // Only the containers it created are removed, by their full ID.
  const removed = calls.filter((c) => c[0] === 'rm').map((c) => c.at(-1));
  assert.deepEqual(removed.sort(), ['1'.repeat(64), '2'.repeat(64)]);
  assert.ok(!calls.some((c) => c[0] === 'push' || c[0] === 'tag'));
  assert.match(result.out, /healthy/);
  assert.match(result.out, /same data/);
});

test('a label that does not match the release stops before any container starts', async (t) => {
  for (const [behaviour, expected] of [
    [{ labelVersion: '1.1.9' }, /org\.opencontainers\.image\.version is 1\.1\.9, expected 1\.2\.0/],
    [{ labelRevision: 'd'.repeat(40) }, /revision is d{40}/],
    [{ imageArch: 'amd64', serverArch: 'arm64' }, /amd64.*arm64/],
    [{ filesFail: 'VERSION is 1.1.9' }, /VERSION is 1\.1\.9/],
  ]) {
    const bed = fakeDocker(t, behaviour);
    const result = await smoke(bed, await healthz(t));
    assert.equal(result.code, 1, JSON.stringify(behaviour));
    assert.match(result.out, expected);
    assert.ok(!bed.calls().some((c) => c[0] === 'run' && c.includes('-d')), JSON.stringify(behaviour));
  }
});

test('a Manager that exits is reported with its log, and its container is still removed', async (t) => {
  const bed = fakeDocker(t, { unhealthyOn: 1 });
  const result = await smoke(bed, await healthz(t));
  assert.equal(result.code, 1);
  assert.match(result.out, /exited/);
  assert.match(result.out, /manager log line/);
  assert.deepEqual(bed.calls().filter((c) => c[0] === 'rm').map((c) => c.at(-1)), ['1'.repeat(64)]);
});

test('/healthz must answer 200 on the published port', async (t) => {
  const bed = fakeDocker(t);
  const result = await smoke(bed, await healthz(t, 503));
  assert.equal(result.code, 1);
  assert.match(result.out, /healthz/);
});

test('a Manager that does not exit cleanly on SIGTERM fails the smoke test', async (t) => {
  const bed = fakeDocker(t, { stopExit: 137 });
  const result = await smoke(bed, await healthz(t));
  assert.equal(result.code, 1);
  assert.match(result.out, /exited with code 137 on SIGTERM/);
  assert.deepEqual(bed.calls().filter((c) => c[0] === 'rm').map((c) => c.at(-1)), ['1'.repeat(64)]);
});

test('the second start must reuse the key the first one generated', async (t) => {
  const bed = fakeDocker(t, { regenerateKey: true });
  const result = await smoke(bed, await healthz(t));
  assert.equal(result.code, 1);
  assert.match(result.out, /master key/i);
});

test('the generated password and key never reach the output', async (t) => {
  const bed = fakeDocker(t);
  const result = await smoke(bed, await healthz(t));
  assert.equal(result.code, 0, result.out);
  const leftovers = bed.calls().flat().join('\n');
  assert.doesNotMatch(leftovers, /INITIAL_PASSWORD=/, 'secrets go through an env file, not the command line');
  assert.doesNotMatch(result.out, /INITIAL_PASSWORD|key-1/);
  // The env file itself is gone with the rest of the scratch directory.
  const envFiles = bed.calls().filter((c) => c.includes('--env-file')).map((c) => c[c.indexOf('--env-file') + 1]);
  assert.ok(envFiles.length > 0);
  for (const file of envFiles) assert.equal(existsSync(file), false, file);
});
