#!/usr/bin/env node
/**
 * Smoke test of a release candidate image on this machine's architecture.
 *
 *   node scripts/release/smoke-image.mjs --image <ref> --version X.Y.Z [--revision <commit>]
 *
 *   1. The image is the release: its version and revision labels, its architecture, the runtime
 *      VERSION constant, the Compose file it ships pinning this version, both changelogs, the
 *      Manager and both policy entry points, the console, a non-root user.
 *   2. The Manager starts on an empty data root as Compose runs it (read-only root file system,
 *      no capabilities, no new privileges), becomes healthy by the image's own HEALTHCHECK and
 *      answers /healthz on its published port; its database lands on the data root.
 *   3. It stops cleanly, and a new container on the same data root becomes healthy again with the
 *      master key file the first one generated.
 *
 * It needs no Docker socket and gives the Manager none: instances, the policy proxy and network
 * isolation are covered by the real-container regression of CI on the same commit. It creates
 * only containers named tle-release-smoke-<random>, removes exactly those by ID, and never
 * pushes or tags anything. The generated admin password goes through an env file that is deleted
 * before the run ends, and is never printed.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const LABEL = 'com.mqttsnet.thinglinks-edge.release-smoke';

// Runs inside the image with no network, as the image's own user.
const IMAGE_FILES_CHECK = `
import { existsSync, readFileSync } from 'node:fs';
const version = process.env.TLE_SMOKE_VERSION;
const problems = [];
const { VERSION } = await import('/app/dist/core/version.js');
if (VERSION !== version) problems.push('dist/core/version.js VERSION is ' + VERSION + ', expected ' + version);
const pinned = [...readFileSync('/app/docker-compose.yml', 'utf8').matchAll(/mqttsnet\\/thinglinks-edge:([^}\\s"']+)/g)].map((m) => m[1]);
if (pinned.length === 0 || pinned.some((tag) => tag !== version)) {
  problems.push('/app/docker-compose.yml pins ' + ([...new Set(pinned)].join(', ') || 'no Manager image') + ', expected ' + version);
}
for (const file of ['/app/changelogs/v' + version + '.md', '/app/changelogs/v' + version + '.zh-CN.md', '/app/dist/index.js',
  '/app/dist/docker-policy-main.js', '/app/dist/network-isolation-main.js', '/app/web/index.html']) {
  if (!existsSync(file)) problems.push(file + ' is missing');
}
if (process.getuid() === 0) problems.push('the image runs as root');
if (problems.length > 0) { console.error(problems.join('\\n')); process.exit(1); }
console.log('image files ok');
`;

class SmokeError extends Error {}

function docker(args, { allowFailure = false } = {}) {
  const result = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw new SmokeError(`docker ${args[0]} failed: ${`${result.stderr}${result.stdout}`.trim()}`);
  }
  return result;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function parse(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, '');
    if (!['image', 'version', 'revision'].includes(key) || argv[i + 1] === undefined) {
      throw new SmokeError('usage: smoke-image.mjs --image <ref> --version X.Y.Z [--revision <commit>]');
    }
    options[key] = argv[i + 1];
  }
  if (!options.image || !options.version) throw new SmokeError('--image and --version are required');
  return options;
}

function checkImage({ image, version, revision }) {
  const labels = JSON.parse(docker(['image', 'inspect', image, '--format', '{{json .Config.Labels}}']).stdout) ?? {};
  const label = (name) => labels[`org.opencontainers.image.${name}`] ?? '';
  if (label('version') !== version) {
    throw new SmokeError(`org.opencontainers.image.version is ${label('version') || 'missing'}, expected ${version}`);
  }
  if (revision && label('revision') !== revision) {
    throw new SmokeError(`org.opencontainers.image.revision is ${label('revision') || 'missing'}, expected ${revision}`);
  }
  const arch = docker(['image', 'inspect', image, '--format', '{{.Architecture}}']).stdout.trim();
  const server = docker(['version', '--format', '{{.Server.Arch}}']).stdout.trim();
  if (arch !== server) throw new SmokeError(`the image is ${arch} but this Docker runs ${server}`);
  const files = docker(['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true', '-e', `TLE_SMOKE_VERSION=${version}`,
    '--entrypoint', 'node', image, '--input-type=module', '-e', IMAGE_FILES_CHECK], { allowFailure: true });
  if (files.status !== 0) throw new SmokeError(`the image content is not release ${version}:\n${`${files.stderr}${files.stdout}`.trim()}`);
  console.log(`  ✓ ${image}: version ${version}${revision ? `, revision ${revision}` : ''}, linux/${arch}, release files present`);
}

function state(id) {
  return JSON.parse(docker(['inspect', id, '--format', '{{json .State}}']).stdout);
}

function logs(id) {
  const result = docker(['logs', '--tail', '40', id], { allowFailure: true });
  return `${result.stdout}${result.stderr}`.trim().split('\n').map((line) => `      ${line}`).join('\n');
}

async function healthz(id) {
  const published = docker(['port', id, '19100/tcp']).stdout.trim().split('\n')[0];
  const url = `http://${published.replace(/^0\.0\.0\.0:/, '127.0.0.1:')}/healthz`;
  let response;
  try {
    response = await globalThis.fetch(url, { signal: globalThis.AbortSignal.timeout(5000) });
    if (response.status === 200 && (await response.json())?.ok === true) return;
  } catch (error) {
    throw new SmokeError(`${url} did not answer: ${error.message}`);
  }
  throw new SmokeError(`${url} answered HTTP ${response.status}, expected 200 {"ok":true}`);
}

async function waitHealthy(id, label, { pollMs, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = state(id);
    const health = current.Health?.Status;
    if (health === 'healthy') break;
    if (['exited', 'dead'].includes(current.Status) || health === 'unhealthy') {
      throw new SmokeError(`${label}: the Manager is ${current.Status}${health ? `, ${health}` : ''}`
        + `${current.ExitCode ? ` (exit code ${current.ExitCode})` : ''}. Last log lines:\n${logs(id)}`);
    }
    if (Date.now() > deadline) {
      throw new SmokeError(`${label}: not healthy after ${timeoutMs / 1000}s (${current.Status}, ${health ?? 'no health'}). `
        + `Last log lines:\n${logs(id)}`);
    }
    sleep(pollMs);
  }
  await healthz(id);
  console.log(`  ✓ ${label}: healthy, /healthz answers 200`);
}

function keyIdentity(file) {
  // The key file is the container user's, mode 0600: compare its identity, never its content.
  const stat = statSync(file);
  return createHash('sha256').update(`${stat.ino}:${stat.size}:${stat.mtimeMs}`).digest('hex');
}

export async function smoke(options, env = process.env) {
  const timing = { pollMs: Number(env.TLE_SMOKE_POLL_MS ?? 1000), timeoutMs: Number(env.TLE_SMOKE_TIMEOUT_MS ?? 180000) };
  checkImage(options);

  const run = randomBytes(6).toString('hex');
  const scratch = mkdtempSync(join(env.TLE_SMOKE_PARENT || tmpdir(), 'tle-release-smoke-'));
  const data = join(scratch, 'data');
  const envFile = join(scratch, 'manager.env');
  const created = new Map();
  mkdirSync(data);
  // The image runs as its own user (node, uid 1000): the data root must be writable for it.
  chmodSync(data, 0o777);
  writeFileSync(envFile, [
    `EDGE_DATA_ROOT=${data}`,
    'EXTERNAL_URL=http://127.0.0.1:19100',
    `MASTER_KEY_FILE=${data}/.master.key`,
    `INITIAL_PASSWORD=Aa1!${randomBytes(24).toString('base64url')}`,
    '',
  ].join('\n'), { mode: 0o600 });

  const start = (n) => {
    const name = `tle-release-smoke-${run}-${n}`;
    const result = docker(['run', '-d', '--name', name, '--label', `${LABEL}=${run}`,
      '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--env-file', envFile, '-v', `${data}:${data}`,
      '-p', '127.0.0.1::19100', '--health-interval', '2s', options.image], { allowFailure: true });
    const id = result.stdout.trim();
    if (result.status !== 0 || !/^[0-9a-f]{64}$/.test(id)) {
      // A container may exist although it did not start: remove it by its unique name.
      docker(['rm', '-f', name], { allowFailure: true });
      throw new SmokeError(`docker run ${name} failed: ${`${result.stderr}${result.stdout}`.trim()}`);
    }
    created.set(id, name);
    return id;
  };
  const stop = (id, label) => {
    docker(['stop', '--time', '30', id]);
    const { ExitCode: code } = state(id);
    if (code !== 0) throw new SmokeError(`${label}: the Manager exited with code ${code} on SIGTERM. Last log lines:\n${logs(id)}`);
    docker(['rm', '-f', id]);
    created.delete(id);
    console.log(`  ✓ ${label}: stopped cleanly`);
  };

  try {
    const first = start(1);
    await waitHealthy(first, 'empty data root', timing);
    if (!existsSync(join(data, 'manager', 'edge.db'))) {
      throw new SmokeError('the database is not on the data root: it would be lost with the container');
    }
    const key = join(data, '.master.key');
    if (!existsSync(key)) throw new SmokeError('no master key file was generated on the data root');
    const identity = keyIdentity(key);
    stop(first, 'empty data root');

    const second = start(2);
    await waitHealthy(second, 'same data root, new container', timing);
    if (keyIdentity(key) !== identity) {
      throw new SmokeError('the master key file changed on the second start: the encryption identity would be lost');
    }
    console.log('  ✓ same data root: the master key file and database were reused');
    stop(second, 'same data root, new container');
    console.log(`smoke test passed: ${options.image}`);
  } finally {
    for (const id of created.keys()) docker(['rm', '-f', id], { allowFailure: true });
    if (existsSync(envFile)) unlinkSync(envFile);
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch (error) {
      // On Linux the Manager's files belong to the image's user (an ephemeral runner discards
      // them); the env file holding the password is already gone.
      console.log(`  note: left ${scratch} behind: ${error.message}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await smoke(parse(process.argv.slice(2)));
  } catch (error) {
    console.error(`smoke test failed: ${error.message}`);
    process.exitCode = 1;
  }
}
