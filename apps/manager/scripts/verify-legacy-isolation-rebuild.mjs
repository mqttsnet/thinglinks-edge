#!/usr/bin/env node
/**
 * Real-container recovery check for instances created before network isolation.
 *
 * The real DockerExecutionPolicy and NetworkCoordinator authorize every Manager
 * request against the local Docker daemon, and the real InstanceService and
 * DockerClient drive them. Two pieces are deliberately substituted and reported:
 *
 * - The network-isolation guard is an in-process recorder, so no host firewall
 *   rule is created or changed. A rebuilt Node-RED therefore stops at its startup
 *   gate; the check proves the gate, not Node-RED readiness.
 * - The policy runs behind a thin in-process forwarder instead of its HTTP server,
 *   whose peer check only admits the Manager container's addresses.
 *
 * Usage: pnpm build && node scripts/verify-legacy-isolation-rebuild.mjs
 * Only local cached images are used. Every container, network and directory is
 * created by this run under random names, and removed by immutable ID.
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcryptjs';
import Docker from 'dockerode';

import { DockerExecutionPolicy, PolicyDenied } from '../dist/core/docker-policy/policy.js';
import { NETWORK_POLICY_DEFAULTS, deploymentRealm } from '../dist/core/docker-policy/config.js';
import { NetworkCoordinator } from '../dist/core/docker-policy/network-coordinator.js';
import { NETWORK_POLICY_REALM_LABEL, NetworkIntentStore } from '../dist/core/docker-policy/network-intents.js';
import { containerName } from '../dist/core/instance/container-spec.js';
import { DockerClient } from '../dist/core/instance/docker-client.js';
import { InstanceOperationGate, InstanceRepositoryOperationPolicy } from '../dist/core/instance/operation-gate.js';
import { InstanceRepo } from '../dist/core/instance/repo.js';
import { InstanceService } from '../dist/core/instance/service.js';
import { renderSettings } from '../dist/core/instance/settings-template.js';
import { deriveKey } from '../dist/core/auth/crypto.js';
import { openDb } from '../dist/core/db.js';
import {
  assertExactDockerResource,
  createFixtureIdentity,
  exactResourceLabels,
  resolveCanonicalTempParent,
} from './_real-instance-fixture.mjs';

const IMAGE_REPO = 'nodered/node-red';
const APPROVED_TAG = '5.0.4-24-minimal';
/** Present locally but outside the policy's approved tags: models a retired image version. */
const RETIRED_TAG = '4.1.13-22-minimal';
const MANAGED = 'com.mqttsnet.thinglinks-edge.managed';
const INSTANCE = 'com.mqttsnet.thinglinks-edge.instance';
const GUARD_PREFIX = 'TLE_NETWORK_GUARD_';
const HEALTH_PORT = NETWORK_POLICY_DEFAULTS.networkHealthPort;
const ACTOR = 'verify-legacy-rebuild';

const results = [];
/** Inner causes the service deliberately redacts; printed only when a check fails. */
const diagnostics = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? `  — ${detail}` : ''}`);
};
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const guardEnv = (env) => (env ?? []).filter((entry) => entry.startsWith(GUARD_PREFIX)).sort();

function dockerSocket() {
  const host = process.env.DOCKER_HOST?.trim();
  if (host) {
    if (!host.startsWith('unix://')) throw new Error('DOCKER_HOST must name a unix socket for this verifier');
    return host.slice('unix://'.length);
  }
  for (const candidate of ['/var/run/docker.sock', join(homedir(), '.docker', 'run', 'docker.sock')]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('no local Docker socket found');
}

const socketPath = dockerSocket();
const raw = new Docker({ socketPath });
const identity = createFixtureIdentity({ suite: 'lgr', roles: ['run', 'stop', 'old'] });
const ids = identity.instances;
const fixtureLabels = (role, id) => ({ [MANAGED]: 'true', [INSTANCE]: id, ...exactResourceLabels(identity, role, id) });

const inspectOrAbsent = async (kind, ref) => {
  try {
    return await (kind === 'container' ? raw.getContainer(ref) : raw.getNetwork(ref)).inspect();
  } catch (error) {
    if (error?.statusCode === 404) return undefined;
    throw error;
  }
};

// ── Daemon access used by the real policy (read through the same JSON contract as server.ts) ──

function daemonRequest(plan, signal) {
  return new Promise((resolveResponse, reject) => {
    const headers = {};
    if (plan.body) {
      headers['content-type'] = plan.contentType ?? 'application/json';
      headers['content-length'] = plan.body.length;
    }
    const outgoing = httpRequest({ socketPath, method: plan.method, path: plan.path, headers, signal }, resolveResponse);
    outgoing.on('error', reject);
    outgoing.end(plan.body);
  });
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

const daemon = {
  async json(path, signal = AbortSignal.timeout(30_000)) {
    const response = await daemonRequest({ method: 'GET', path }, signal);
    if ((response.statusCode ?? 500) >= 400) {
      response.resume();
      throw new PolicyDenied(response.statusCode === 404 ? 404 : 502);
    }
    return JSON.parse((await readAll(response)).toString('utf8'));
  },
  async deleteNetwork(networkId, signal = AbortSignal.timeout(30_000)) {
    const response = await daemonRequest({ method: 'DELETE', path: `/networks/${networkId}` }, signal);
    response.resume();
    if (![200, 204, 404].includes(response.statusCode)) throw new PolicyDenied(503);
  },
};

/** Records what the policy asks of network isolation; readiness only after registration. */
class RecordingNetworkGuard {
  registered = new Map();
  calls = [];
  async assertAvailable() { this.calls.push('available'); }
  async register(descriptor) { this.calls.push(`register:${descriptor.networkId}`); this.registered.set(descriptor.networkId, descriptor); }
  async assertReady(networkId) {
    if (!this.registered.has(networkId)) throw new Error('network not registered');
    this.calls.push(`ready:${networkId}`);
  }
  async unregister(networkId) { this.calls.push(`unregister:${networkId}`); this.registered.delete(networkId); }
}

/** Same authorize → beforeForward → dispatch → afterForward/transform/onFailure order as server.ts. */
function startPolicyForwarder(config, networks, decisions) {
  const server = createServer(async (request, response) => {
    const body = await readAll(request);
    const path = request.url ?? '';
    let plan, dispatched = false, recorded = false;
    try {
      const policy = new DockerExecutionPolicy(config, daemon, networks);
      plan = await policy.authorize({ method: request.method ?? '', path, body });
      if (plan.beforeForward) await plan.beforeForward();
      dispatched = true;
      const upstream = await daemonRequest(plan, AbortSignal.timeout(60_000));
      const status = upstream.statusCode ?? 502;
      if (status >= 400) {
        const reason = (await readAll(upstream)).toString('utf8').slice(0, 200).trim();
        decisions.push({ method: request.method, path, status, source: 'daemon', reason });
        recorded = true;
        throw new PolicyDenied(status);
      }
      decisions.push({ method: request.method, path, status });
      response.statusCode = status;
      if (upstream.headers['content-type']) response.setHeader('content-type', upstream.headers['content-type']);
      if (plan.afterForward) {
        const bytes = await readAll(upstream);
        await plan.afterForward(bytes.length ? JSON.parse(bytes.toString('utf8')) : {});
        response.end(bytes);
        return;
      }
      if (plan.transform) {
        const value = await plan.transform(JSON.parse((await readAll(upstream)).toString('utf8')));
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(value));
        return;
      }
      response.end(await readAll(upstream));
    } catch (error) {
      let status = error instanceof PolicyDenied ? error.statusCode : 502;
      if (plan?.onFailure) {
        try { await plan.onFailure(dispatched); } catch { status = 503; }
      }
      if (!recorded) decisions.push({ method: request.method, path, status, source: dispatched ? 'after-dispatch' : 'policy' });
      response.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({
        message: status === 403 ? 'Docker operation denied by instance isolation policy' : 'Docker operation unavailable',
      }));
    }
  });
  return new Promise((resolveServer) => server.listen(0, '127.0.0.1', () => resolveServer(server)));
}

// ── Pre-isolation fixtures, created directly on the daemon as the old Manager did ──

/** Exact create shape of the Manager release before network isolation (no startup gate). */
function preIsolationCreateOptions(id, imageId, dataRoot, networkId, role) {
  return {
    name: containerName(id),
    Image: imageId,
    User: 'node-red',
    Env: [
      'TZ=UTC', `TLE_INSTANCE_ID=${id}`, `TLE_ADMIN_ROOT=/red/${id}/`, 'XDG_CONFIG_HOME=/data/.config',
    ],
    Labels: fixtureLabels(role, id),
    ExposedPorts: {},
    HostConfig: {
      Memory: 256 * 1024 * 1024,
      NanoCpus: 0.25e9,
      PidsLimit: 512,
      Binds: [`${join(dataRoot, id)}:/data`],
      PortBindings: {},
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      RestartPolicy: { Name: 'unless-stopped' },
      NetworkMode: networkId,
      Tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },
    },
  };
}

async function imageId(tag) {
  const info = await raw.getImage(`${IMAGE_REPO}:${tag}`).inspect().catch((error) => {
    if (error?.statusCode === 404) throw new Error(`local image ${IMAGE_REPO}:${tag} is missing; this verifier never pulls`);
    throw error;
  });
  assert.match(info.Id, /^sha256:[a-f0-9]{64}$/);
  return info.Id;
}

async function main() {
  const approvedImageId = await imageId(APPROVED_TAG);
  const retiredImageId = await imageId(RETIRED_TAG);
  assert.notEqual(approvedImageId, retiredImageId);

  const created = { containers: new Map(), networks: new Map() };
  const root = await mkdtemp(join(resolveCanonicalTempParent(), identity.rootPrefix));
  const dataRoot = join(root, 'instances');
  const stateRoot = join(root, 'policy-state');
  let forwarder;
  let db;
  const decisions = [];
  let completed = false;
  try {
    await mkdir(dataRoot, { mode: 0o770 });
    await mkdir(stateRoot, { mode: 0o700 });
    const config = {
      ...NETWORK_POLICY_DEFAULTS,
      dataRoot, stateRoot,
      networkPrefix: identity.networkPrefix,
      managerContainer: `tle-lgr-manager-${identity.invocation}`,
      imageRepo: IMAGE_REPO,
      allowedTags: [APPROVED_TAG],
      allowedImageIds: [],
      portRange: { min: 30000, max: 30999 },
    };
    const guard = new RecordingNetworkGuard();
    const networks = new NetworkCoordinator(config, daemon, guard,
      new NetworkIntentStore(join(stateRoot, 'network-intents')));
    forwarder = await startPolicyForwarder(config, networks, decisions);
    const docker = new DockerClient({
      connection: { host: '127.0.0.1', port: forwarder.address().port },
      network: identity.networkPrefix,
      imageRepo: IMAGE_REPO,
      portRange: config.portRange,
      instanceDataRoot: dataRoot,
      timezone: 'UTC',
    });
    const recreate = docker.recreateInstance.bind(docker);
    docker.recreateInstance = async (input) => {
      try { return await recreate(input); } catch (error) {
        diagnostics.push(`recreateInstance(${input.spec.id}): ${error?.statusCode ?? ''} ${error?.message ?? error}`.slice(0, 400));
        throw error;
      }
    };

    db = openDb(join(root, 'edge.db'));
    const master = randomBytes(24).toString('hex');
    const repo = new InstanceRepo(db, deriveKey(master, 'instance'));
    const gate = new InstanceOperationGate(new InstanceRepositoryOperationPolicy(repo));
    const gated = new Map();
    const service = new InstanceService({
      db, repo, docker, gate,
      adminRuntime: {
        target: () => { throw new Error('admin target is not used by this verifier'); },
        // Node-RED cannot become ready without the real network-isolation service. Prove instead
        // that the rebuilt container runs its startup gate and is waiting for that service.
        waitReady: async (id) => {
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline) {
            const info = await raw.getContainer(containerName(id)).inspect();
            const logs = (await raw.getContainer(info.Id).logs({ stdout: true, stderr: true, tail: 50 })).toString('utf8');
            if (info.State.Running && logs.includes('[network-guard] waiting for verified network isolation')) {
              gated.set(id, info.Id);
              return;
            }
            await sleep(250);
          }
          diagnostics.push(`waitReady(${id}) timed out`);
          throw new Error(`rebuilt ${id} never reached its network startup gate`);
        },
      },
      instanceDataRoot: dataRoot,
      platformPackages: { verifyForInstall: () => ({}) },
      barrier: { reach: async () => undefined },
      basePath: '',
      portRange: config.portRange,
      allowedImageTags: [APPROVED_TAG],
      probeHostPorts: false,
    });

    // Repository records and data directories for three pre-isolation instances.
    const roles = [
      { role: 'run', id: ids.run, image: approvedImageId, tag: APPROVED_TAG, running: true, mode: 'npm' },
      { role: 'stop', id: ids.stop, image: approvedImageId, tag: APPROVED_TAG, running: false, mode: 'legacy' },
      { role: 'old', id: ids.old, image: retiredImageId, tag: RETIRED_TAG, running: false, mode: 'npm' },
    ];
    const flowsHash = new Map();
    for (const fixture of roles) {
      const credSecret = randomBytes(16).toString('hex');
      repo.create({
        id: fixture.id, name: fixture.id, imageTag: fixture.tag, memLimit: 256, cpuLimit: 0.25,
        adminRoot: `/red/${fixture.id}/`, credSecret, notes: '', nodeRuntimeMode: fixture.mode,
      }, [], [{ username: 'admin', password: randomBytes(12).toString('hex'), permissions: '*' }]);
      repo.setIngestToken(fixture.id, randomBytes(24).toString('hex'));
      const dir = join(dataRoot, fixture.id);
      await mkdir(dir, { mode: 0o770 });
      await chmod(dir, 0o777);
      const flows = JSON.stringify([{ id: `flow-${fixture.role}`, type: 'tab', label: fixture.id }]);
      await writeFile(join(dir, 'flows.json'), flows, { mode: 0o666 });
      flowsHash.set(fixture.id, sha256(flows));
      await writeFile(join(dir, 'settings.js'), renderSettings({
        instanceId: fixture.id, adminRoot: `/red/${fixture.id}/`, credentialSecret: credSecret,
        credentials: [{ username: 'admin', passwordHash: bcrypt.hashSync('pre-isolation', 8), permissions: '*' }],
        nodeRuntimeMode: fixture.mode,
      }), { mode: 0o666 });

      // The old Manager labelled instance networks with owner labels only, and the policy's
      // network intents accept nothing else; verifier labels would make the fixture undeletable.
      // Cleanup still matches the run-unique name, the immutable ID and these owner labels.
      const network = await raw.createNetwork({
        Name: docker.instanceNetwork(fixture.id), Driver: 'bridge',
        Labels: { [MANAGED]: 'true', [INSTANCE]: fixture.id },
      });
      created.networks.set(docker.instanceNetwork(fixture.id), network.id);
      const container = await raw.createContainer(
        preIsolationCreateOptions(fixture.id, fixture.image, dataRoot, network.id, fixture.role),
      );
      created.containers.set(containerName(fixture.id), container.id);
      if (fixture.running) await container.start();
      fixture.containerId = container.id;
      fixture.networkId = network.id;
    }
    console.log(`  fixtures ${roles.map((fixture) => fixture.id).join(', ')} (policy behind 127.0.0.1:${forwarder.address().port})`);

    const runFixture = roles[0], stopFixture = roles[1], oldFixture = roles[2];
    for (const fixture of roles) {
      const inspection = await docker.inspectMigrationRuntime(fixture.id);
      check(`${fixture.role}: pre-isolation shape has no startup guard`,
        guardEnv(inspection.environment).length === 0 && inspection.running === fixture.running);
      const network = await raw.getNetwork(fixture.networkId).inspect();
      check(`${fixture.role}: pre-isolation network has no realm label`,
        network.Labels?.[NETWORK_POLICY_REALM_LABEL] === undefined);
      check(`${fixture.role}: migration preflight reports isolation drift`,
        await docker.migrationIsolationCurrent(fixture.id, inspection.environment) === false);
    }

    // ── 1. Reproduce: the real policy refuses starting or restarting old-shape instances ──
    const denied = async (action) => {
      try { await action(); return 'allowed'; } catch (error) { return error?.statusCode ?? error?.message; }
    };
    check('stopped pre-isolation instance cannot be started', await denied(() => service.start(stopFixture.id, ACTOR)) === 403);
    check('running pre-isolation instance cannot be restarted', await denied(() => docker.restart(runFixture.id)) === 403);
    check('credential-change preflight refuses a pre-isolation instance',
      typeof await denied(() => docker.assertRestartable(runFixture.id)) === 'string');
    check('refused operations changed no container',
      (await raw.getContainer(stopFixture.containerId).inspect()).State.Running === false
      && (await raw.getContainer(runFixture.containerId).inspect()).State.Running === true);

    // ── 2. Recover: same-image rebuild through the real policy ──
    const realm = deploymentRealm(config);
    for (const fixture of [runFixture, stopFixture]) {
      await service.recreateSameImage(fixture.id, ACTOR);
      const info = await raw.getContainer(containerName(fixture.id)).inspect();
      const network = await raw.getNetwork(docker.instanceNetwork(fixture.id)).inspect();
      created.containers.set(containerName(fixture.id), info.Id);
      created.networks.set(docker.instanceNetwork(fixture.id), network.Id);
      const gateway = network.IPAM?.Config?.[0]?.Gateway;
      check(`${fixture.role}: container and network were replaced`,
        info.Id !== fixture.containerId && network.Id !== fixture.networkId
        && await inspectOrAbsent('container', fixture.containerId) === undefined
        && await inspectOrAbsent('network', fixture.networkId) === undefined);
      check(`${fixture.role}: same immutable image`, info.Image === fixture.image);
      check(`${fixture.role}: network carries this deployment's realm label`,
        network.Labels?.[NETWORK_POLICY_REALM_LABEL] === realm && guard.registered.has(network.Id));
      check(`${fixture.role}: policy injected the startup guard for the new network`,
        JSON.stringify(guardEnv(info.Config.Env)) === JSON.stringify([
          `TLE_NETWORK_GUARD_GATEWAY=${gateway}`, `TLE_NETWORK_GUARD_ID=${network.Id}`, `TLE_NETWORK_GUARD_PORT=${HEALTH_PORT}`,
        ]));
      check(`${fixture.role}: original running state kept`, info.State.Running === fixture.running);
      check(`${fixture.role}: flows preserved`,
        sha256(await readFile(join(dataRoot, fixture.id, 'flows.json'))) === flowsHash.get(fixture.id));
      check(`${fixture.role}: migration preflight reports isolation current`,
        await docker.migrationIsolationCurrent(fixture.id, info.Config.Env) === true);
      const audit = db.prepare(
        "SELECT actor, result, detail FROM audit WHERE action = 'same-image-rebuild' AND target = ?",
      ).all(fixture.id);
      check(`${fixture.role}: audited with the operator`, audit.length === 1 && audit[0].actor === ACTOR
        && audit[0].result === 'ok' && JSON.parse(audit[0].detail).running === fixture.running);
      check(`${fixture.role}: no manual fence`, repo.nodeRuntime(fixture.id)?.migrationState === 'idle');
    }
    check('run: rebuilt container is running behind its network startup gate', gated.has(runFixture.id));
    check('credential-change preflight accepts the rebuilt instance',
      (await docker.assertRestartable(runFixture.id)).running === true);

    await service.start(stopFixture.id, ACTOR);
    const started = await raw.getContainer(containerName(stopFixture.id)).inspect();
    check('stop: rebuilt instance starts through the policy', started.State.Running === true
      && decisions.some((item) => item.method === 'POST' && item.path === `/containers/${containerName(stopFixture.id)}/start`
        && item.status < 300));

    // ── 3. Retired image: refused before any change, and the instance is not fenced ──
    let refusal = '';
    try { await service.recreateSameImage(oldFixture.id, ACTOR); } catch (error) { refusal = error?.message ?? String(error); }
    check('retired image: rebuild refused with guidance', /未做任何改动/.test(refusal), refusal.slice(0, 80));
    check('retired image: container and network untouched',
      (await raw.getContainer(containerName(oldFixture.id)).inspect()).Id === oldFixture.containerId
      && (await raw.getNetwork(docker.instanceNetwork(oldFixture.id)).inspect()).Id === oldFixture.networkId);
    check('retired image: no manual fence or audit row',
      repo.nodeRuntime(oldFixture.id)?.migrationState === 'idle'
      && db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action LIKE 'same-image-rebuild%' AND target = ?")
        .get(oldFixture.id).n === 0);

    console.log(`  guard calls: ${guard.calls.filter((call) => !call.startsWith('available')).length}, `
      + `policy denials: ${decisions.filter((item) => item.status === 403).length}`);
    completed = true;
  } finally {
    if (!completed || results.some((result) => !result.ok)) {
      for (const line of diagnostics) console.log(`  · ${line}`);
      for (const item of decisions.filter((entry) => entry.status >= 400).slice(-12)) {
        console.log(`  · ${item.source} ${item.status} ${item.method} ${item.path.slice(0, 120)}${item.reason ? ` — ${item.reason}` : ''}`);
      }
    }
    forwarder?.close();
    db?.close();
    const residue = await cleanup(created);
    check('cleanup removed every resource this run created', residue.length === 0, residue.join(', '));
    await rm(root, { recursive: true, force: true });
  }
}

/** Remove only names carrying this run's random token, verified by immutable ID before deletion. */
async function cleanup(created) {
  const residue = [];
  const expectedLabels = (name) => {
    const id = Object.values(ids).find((value) => name === containerName(value) || name.endsWith(`-${value}`));
    assert.ok(id && name.includes(identity.invocation), `refusing cleanup outside this run: ${name}`);
    return { [MANAGED]: 'true', [INSTANCE]: id };
  };
  for (const [name, id] of created.containers) {
    try {
      const info = await inspectOrAbsent('container', id);
      if (!info) continue;
      assertExactDockerResource(info, { kind: 'container', id, name, labels: expectedLabels(name) });
      await raw.getContainer(id).remove({ force: true });
    } catch (error) { residue.push(`container ${name}: ${error?.message ?? error}`); }
  }
  for (const [name, id] of created.networks) {
    try {
      const info = await inspectOrAbsent('network', id);
      if (!info) continue;
      assertExactDockerResource(info, { kind: 'network', id, name, labels: expectedLabels(name) });
      await raw.getNetwork(id).remove();
    } catch (error) { residue.push(`network ${name}: ${error?.message ?? error}`); }
  }
  const containers = await raw.listContainers({ all: true });
  const networks = await raw.listNetworks();
  for (const item of containers) {
    if (item.Names.some((name) => name.includes(identity.invocation))) residue.push(`container ${item.Names[0]}`);
  }
  for (const item of networks) if (item.Name.includes(identity.invocation)) residue.push(`network ${item.Name}`);
  return residue;
}

try {
  console.log('Pre-isolation instance recovery (real Docker, real execution policy, recorded network guard)');
  await main();
} catch (error) {
  check('verifier completed', false, String(error?.stack ?? error).slice(0, 1200));
}
const passed = results.filter((result) => result.ok).length;
console.log(`\n${passed}/${results.length} 通过`);
process.exitCode = passed === results.length ? 0 : 1;
