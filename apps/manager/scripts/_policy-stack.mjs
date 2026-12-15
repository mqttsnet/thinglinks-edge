/**
 * Production-shaped Docker execution boundary for real-container verifiers.
 *
 * Since the September isolation work an instance only starts after its network is
 * registered with the network-isolation service: the Docker policy proxy injects the
 * network-guard environment and the instance entrypoint waits for /ready. Verifiers
 * that talk to the raw Docker socket create instances that exit 78 and restart
 * forever. This helper starts the same two services compose runs, from the image
 * under test, for one verifier invocation:
 *
 *   network-isolation   host network, NET_ADMIN only, private control volume
 *   docker-proxy        the only holder of the Docker socket, policy-checked
 *   manager relay       socat named as TLE_POLICY_MANAGER_CONTAINER
 *
 * The policy only serves requests whose peer IP belongs to the Manager container.
 * An in-process verifier Manager is not a container, so it reaches the proxy through
 * the relay: the relay *is* the Manager's network identity, exactly like the real
 * Manager container. Nothing here weakens a policy check.
 *
 * A verifier that runs the real Manager image as a container passes
 * `managerContainer` instead: no relay is created, the policy serves that container,
 * and the caller attaches it to `network` and points DOCKER_HOST at `dockerHost`,
 * exactly as compose does.
 *
 * Every resource carries the invocation's exact ownership labels and is removed by
 * immutable ID. Kernel rules survive the isolation service by design, so close()
 * first asks it to unregister every network it still knows.
 */
import { randomInt } from 'node:crypto';
import Docker from 'dockerode';

import { exactResourceLabels } from './_real-instance-fixture.mjs';

export const POLICY_RELAY_IMAGE = 'alpine/socat@sha256:5f275aa1b6e9889c851f61097142ee050fc6ac4615b4ea64ac1f2b0e81ff8d7f';
const CONTROL_DIR = '/run/tle-network';
const POLICY_STATE = '/var/lib/tle-policy';
// Outside the instance port range and the Linux ephemeral range (32768-60999).
const HEALTH_PORT_RANGE = { min: 61100, max: 61899 };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isNotFound = (error) => error?.statusCode === 404;

/** Unregister every network the isolation service still holds; prints the count. */
const UNREGISTER_ALL = `
const fs = require('node:fs'), http = require('node:http');
let ids = [];
try { ids = JSON.parse(fs.readFileSync('${CONTROL_DIR}/state/networks.json', 'utf8')).networks.map(n => n.networkId); } catch {}
(async () => {
  let removed = 0;
  for (const id of ids) {
    const ok = await new Promise(resolve => {
      const request = http.request({ socketPath: '${CONTROL_DIR}/control.sock', method: 'DELETE', path: '/networks/' + id }, response => {
        response.resume(); response.on('end', () => resolve(response.statusCode === 200));
      });
      request.on('error', () => resolve(false)); request.end();
    });
    if (ok) removed++;
  }
  console.log('unregistered ' + removed + '/' + ids.length);
  process.exitCode = removed === ids.length ? 0 : 1;
})();`;

async function waitHealthy(raw, id, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await raw.getContainer(id).inspect();
    if (last.State?.Health?.Status === 'healthy') return;
    if (last.State?.Status === 'exited' || last.State?.Status === 'dead') break;
    await sleep(500);
  }
  const logs = await raw.getContainer(id).logs({ stdout: true, stderr: true, tail: 20 })
    .then((buffer) => buffer.toString('utf8').replace(/[\x00-\x08]/g, '').trim())
    .catch(() => '');
  throw new Error(`${label} did not become healthy (${last?.State?.Status ?? 'unknown'})${logs ? `: ${logs}` : ''}`);
}

async function execOutput(raw, id, cmd) {
  const exec = await raw.getContainer(id).exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  const chunks = [];
  await new Promise((resolve, reject) => {
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', resolve); stream.on('error', reject);
  });
  const { ExitCode } = await exec.inspect();
  return { exitCode: ExitCode, output: Buffer.concat(chunks).toString('utf8').replace(/[\x00-\x08]/g, '').trim() };
}

/**
 * @param {object} input
 * @param {ReturnType<import('./_real-instance-fixture.mjs').createFixtureIdentity>} input.identity
 * @param {string} input.instanceDataRoot  host path shared at the same absolute path
 * @param {string} [input.networkPrefix]   defaults to identity.networkPrefix
 * @param {string[]} input.allowedTags
 * @param {{min:number,max:number}} input.portRange
 * @param {string} [input.image]           policy/network image; defaults to MANAGER_IMAGE
 * @param {string} [input.imageRepo]
 * @param {import('dockerode')} [input.raw]
 * @param {string} [input.managerContainer]  name of a real Manager container the caller
 *   will run on `network`; when given, no relay is created
 * @param {string[]} [input.allowedHostEndpoints]  TLE_POLICY_ALLOWED_HOST_ENDPOINTS entries
 * @param {Record<string,string>} [input.networkLabels]  extra labels for the stack network
 *   (e.g. the Compose project label a restore maintenance identity is checked against)
 */
export async function startPolicyStack({
  identity, instanceDataRoot, networkPrefix = identity.networkPrefix, allowedTags, portRange,
  image = process.env.MANAGER_IMAGE?.trim() || '', imageRepo = 'nodered/node-red', raw = new Docker(),
  managerContainer, allowedHostEndpoints = [], networkLabels = {},
}) {
  if (!image) throw new Error('policy stack requires MANAGER_IMAGE (the image under test)');
  await raw.getImage(image).inspect().catch((error) => {
    throw new Error(isNotFound(error) ? `policy stack image is not present: ${image}` : error.message);
  });
  await raw.getImage(POLICY_RELAY_IMAGE).inspect().catch((error) => {
    throw new Error(isNotFound(error) ? `policy relay image is not present: ${POLICY_RELAY_IMAGE}` : error.message);
  });

  const tag = `${identity.suite}-${identity.invocation}`;
  const names = {
    control: `tle-pol-ctl-${tag}`, state: `tle-pol-state-${tag}`, network: `tle-pol-net-${tag}`,
    isolation: `tle-pol-iso-${tag}`, proxy: `tle-pol-proxy-${tag}`, relay: `tle-pol-mgr-${tag}`,
  };
  const owned = { containers: [], volumes: [], networks: [] };
  const labels = (role) => exactResourceLabels(identity, role);

  const close = async () => {
    const failures = [];
    const isolation = owned.containers.find((entry) => entry.role === 'isolation');
    if (isolation) {
      try {
        const result = await execOutput(raw, isolation.id, ['node', '-e', UNREGISTER_ALL]);
        if (result.exitCode !== 0) failures.push(new Error(`network isolation unregister incomplete: ${result.output}`));
      } catch (error) { if (!isNotFound(error)) failures.push(error); }
    }
    for (const entry of [...owned.containers].reverse()) {
      try {
        const info = await raw.getContainer(entry.id).inspect();
        if (info.Name !== `/${entry.name}`) throw new Error(`refusing cleanup for renamed ${entry.name}`);
        await raw.getContainer(entry.id).remove({ force: true, v: false });
      } catch (error) { if (!isNotFound(error)) failures.push(error); }
    }
    owned.containers.length = 0;
    for (const entry of owned.networks) {
      try { await raw.getNetwork(entry.id).remove(); } catch (error) { if (!isNotFound(error)) failures.push(error); }
    }
    owned.networks.length = 0;
    for (const entry of owned.volumes) {
      try {
        const info = await raw.getVolume(entry.name).inspect();
        const expected = labels(entry.role);
        if (!Object.entries(expected).every(([key, value]) => info.Labels?.[key] === value)) {
          throw new Error(`refusing cleanup for foreign volume ${entry.name}`);
        }
        await raw.getVolume(entry.name).remove();
      } catch (error) { if (!isNotFound(error)) failures.push(error); }
    }
    owned.volumes.length = 0;
    return failures;
  };

  const create = async (role, options, start = true) => {
    const container = await raw.createContainer({ ...options, Labels: labels(`policy-${role}`) });
    owned.containers.push({ role, id: container.id, name: options.name });
    if (start) await container.start();
    return container.id;
  };

  try {
    for (const [role, name] of [['control', names.control], ['state', names.state]]) {
      await raw.createVolume({ Name: name, Labels: labels(`policy-${role}`) });
      owned.volumes.push({ role: `policy-${role}`, name });
    }
    const network = await raw.createNetwork({
      Name: names.network, Driver: 'bridge', Labels: { ...networkLabels, ...labels('policy-network') },
    });
    owned.networks.push({ id: network.id, name: names.network });

    // Host networking shares one port space with every other deployment on the host
    // (or Docker Desktop VM): pick a fresh health port and retry on collision.
    let healthPort;
    let isolationId;
    for (let attempt = 0; attempt < 4 && !isolationId; attempt++) {
      healthPort = randomInt(HEALTH_PORT_RANGE.min, HEALTH_PORT_RANGE.max + 1);
      const id = await create('isolation', {
        name: attempt === 0 ? names.isolation : `${names.isolation}-${attempt}`,
        Image: image,
        Cmd: ['node', 'dist/network-isolation-main.js'],
        User: '0:0',
        Env: [
          `TLE_NET_CONTROL_SOCKET=${CONTROL_DIR}/control.sock`,
          `TLE_NET_STATE_DIR=${CONTROL_DIR}/state`,
          'TLE_NET_HEALTH_HOST=0.0.0.0',
          `TLE_NET_HEALTH_PORT=${healthPort}`,
          'TLE_NET_RECONCILE_MS=1000',
        ],
        Healthcheck: {
          Test: ['CMD-SHELL', `wget -q -O /dev/null http://127.0.0.1:${healthPort}/healthz`],
          Interval: 1_000_000_000, Timeout: 3_000_000_000, Retries: 30, StartPeriod: 0,
        },
        HostConfig: {
          NetworkMode: 'host', CapDrop: ['ALL'], CapAdd: ['NET_ADMIN'], ReadonlyRootfs: true,
          SecurityOpt: ['no-new-privileges:true'], Memory: 192 * 1024 ** 2, PidsLimit: 64,
          Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=16m' },
          Mounts: [{ Type: 'volume', Source: names.control, Target: CONTROL_DIR }],
        },
      });
      try {
        await waitHealthy(raw, id, 'network isolation');
        isolationId = id;
      } catch (error) {
        if (!/EADDRINUSE|address already in use/i.test(error.message) || attempt === 3) throw error;
        await raw.getContainer(id).remove({ force: true });
        owned.containers.splice(owned.containers.findIndex((entry) => entry.id === id), 1);
      }
    }

    const proxyId = await create('proxy', {
      name: names.proxy,
      Image: image,
      Cmd: ['node', 'dist/docker-policy-main.js'],
      User: '0:0',
      Env: [
        `TLE_POLICY_DATA_ROOT=${instanceDataRoot}`,
        `TLE_POLICY_NETWORK_PREFIX=${networkPrefix}`,
        `TLE_POLICY_MANAGER_CONTAINER=${managerContainer ?? names.relay}`,
        `TLE_POLICY_IMAGE_REPO=${imageRepo}`,
        `TLE_POLICY_ALLOWED_TAGS=${allowedTags.join(',')}`,
        `TLE_POLICY_PORT_MIN=${portRange.min}`,
        `TLE_POLICY_PORT_MAX=${portRange.max}`,
        `TLE_POLICY_NETWORK_SOCKET=${CONTROL_DIR}/control.sock`,
        `TLE_POLICY_NETWORK_HEALTH_PORT=${healthPort}`,
        `TLE_POLICY_STATE_ROOT=${POLICY_STATE}`,
        `TLE_POLICY_ALLOWED_HOST_ENDPOINTS=${JSON.stringify(allowedHostEndpoints)}`,
      ],
      Healthcheck: {
        Test: ['CMD', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:2375/healthz'],
        Interval: 1_000_000_000, Timeout: 3_000_000_000, Retries: 60, StartPeriod: 0,
      },
      HostConfig: {
        // As in compose: the policy enters 0770 instance directories only through the
        // owning group. In-process verifier Managers create them as the runner user.
        GroupAdd: [...new Set(['1000', ...(process.platform === 'linux' ? [String(process.getgid())] : [])])],
        NetworkMode: network.id, CapDrop: ['ALL'], ReadonlyRootfs: true,
        SecurityOpt: ['no-new-privileges:true'], Memory: 192 * 1024 ** 2, PidsLimit: 64,
        Tmpfs: { '/tmp': 'rw,noexec,nosuid,nodev,size=16m' },
        Binds: ['/var/run/docker.sock:/var/run/docker.sock:ro', `${instanceDataRoot}:${instanceDataRoot}:ro`],
        Mounts: [
          { Type: 'volume', Source: names.control, Target: CONTROL_DIR },
          { Type: 'volume', Source: names.state, Target: POLICY_STATE },
        ],
      },
    });
    await waitHealthy(raw, proxyId, 'Docker policy proxy');

    if (managerContainer) {
      return {
        /** Attach the Manager container here (NetworkMode or connect). */
        network: { id: network.id, name: names.network },
        /** DOCKER_HOST for the Manager container, as compose sets it. */
        dockerHost: `tcp://${names.proxy}:2375`,
        managerContainer,
        proxyContainer: names.proxy,
        healthPort,
        close,
      };
    }

    const relayId = await create('relay', {
      name: names.relay,
      Image: POLICY_RELAY_IMAGE,
      Cmd: ['TCP-LISTEN:2375,fork,reuseaddr', `TCP:${names.proxy}:2375`],
      ExposedPorts: { '2375/tcp': {} },
      HostConfig: {
        NetworkMode: network.id,
        PortBindings: { '2375/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] },
      },
    });
    let port;
    for (let i = 0; i < 20 && !port; i++) {
      const info = await raw.getContainer(relayId).inspect();
      port = Number(info.NetworkSettings?.Ports?.['2375/tcp']?.[0]?.HostPort) || undefined;
      if (!port) await sleep(250);
    }
    if (!port) throw new Error('policy relay did not publish a loopback port');
    // The relay only forwards; prove the proxy answers through it before handing it out.
    const probe = new Docker({ host: '127.0.0.1', port });
    for (let i = 0; ; i++) {
      try { await probe.version(); break; } catch (error) {
        if (i >= 40) throw new Error(`policy proxy is not reachable through the relay: ${error.message}`);
        await sleep(250);
      }
    }

    return {
      /** Pass as DockerClient({ connection }) so every Manager call goes through policy. */
      connection: { host: '127.0.0.1', port },
      managerContainer: names.relay,
      healthPort,
      close,
    };
  } catch (error) {
    const failures = await close();
    if (failures.length) throw new AggregateError([error, ...failures], 'policy stack startup failed');
    throw error;
  }
}
