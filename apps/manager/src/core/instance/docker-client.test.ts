import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BOOTSTRAP_OWNER_FILE,
  BootstrapContainerCreateError,
  DockerClient,
  MANAGED_LABEL,
  type DockerClientOptions,
} from './docker-client.ts';
import { BOOTSTRAP_TX_LABEL, buildCreateOptions } from './container-spec.ts';
import {
  MIGRATION_PROBE_LABEL,
  MIGRATION_TX_LABEL,
  migrationProbeDataDir,
  migrationProbeName,
  migrationProbeNetworkName,
} from './container-spec.ts';
import { MigrationCheckpointStore } from '../nodes/migration-checkpoint.ts';
import { deploymentRealm } from '../docker-policy/config.ts';
import { NETWORK_POLICY_REALM_LABEL } from '../docker-policy/network-intents.ts';

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture(over: Partial<DockerClientOptions> = {}) {
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'thinglinks-docker-client-test-'));
  roots.push(temporaryRoot);
  const legacyDir = join(temporaryRoot, 'legacy-nodes');
  const instanceNodesDir = join(temporaryRoot, 'line-a', 'nodes');
  const cpCalls: Array<[string, string]> = [];
  const docker = new DockerClient({
    connection: { socketPath: '/dev/null' },
    network: 'test-edge',
    imageRepo: 'nodered/node-red',
    portRange: { min: 30_000, max: 30_999 },
    instanceDataRoot: temporaryRoot,
    timezone: 'UTC',
    nodePackageDir: legacyDir,
    copyDir: async (from, to) => { cpCalls.push([from, to]); },
    ...over,
  });
  return { docker, cpCalls, legacyDir, instanceNodesDir };
}

const missing = () => Object.assign(new Error('not found'), { statusCode: 404 });
const instanceLabel = 'com.mqttsnet.thinglinks-edge.instance';
const quarantineFor = (root: string, id: string, txId: string) =>
  join(root, `.thinglinks-bootstrap-quarantine-${id}-${txId}`);

function rawOf(docker: DockerClient): Record<string, any> {
  return docker.raw as unknown as Record<string, any>;
}

function installAbsentResourceApi(docker: DockerClient): void {
  const raw = rawOf(docker);
  raw.listContainers = async () => [];
  raw.listNetworks = async () => [];
  raw.getContainer = () => ({ inspect: async () => { throw missing(); } });
  raw.getNetwork = () => ({ inspect: async () => { throw missing(); } });
}

function ownedLabels(instanceId: string, txId: string): Record<string, string> {
  return {
    [MANAGED_LABEL]: 'true',
    [instanceLabel]: instanceId,
    [BOOTSTRAP_TX_LABEL]: txId,
  };
}

test('restart preflight reads exact settings only after proving runtime isolation without mutation', async () => {
  const f = fixture();
  const root = dirname(dirname(f.instanceNodesDir)), dataDir = join(root, 'line-a');
  const networkId = 'c'.repeat(64);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'settings.js'), 'original-settings-bytes');
  const options = buildCreateOptions({ id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: .5, ports: [], adminRoot: '/red/line-a/' },
    { network: networkId, imageRepo: 'nodered/node-red', instanceDataRoot: root, timezone: 'UTC' });
  options['Env'] = [...options['Env'] as string[], `TLE_NETWORK_GUARD_ID=${networkId}`, 'TLE_NETWORK_GUARD_GATEWAY=172.30.0.1', 'TLE_NETWORK_GUARD_PORT=31555'];
  const info = { Id: 'a'.repeat(64), Name: '/tle-nr-line-a', Image: `sha256:${'b'.repeat(64)}`, Config: options,
    HostConfig: options['HostConfig'], State: { Running: false }, Mounts: [{ Type: 'bind', Source: dataDir, Destination: '/data', RW: true }] };
  const raw = rawOf(f.docker), mutations: string[] = [];
  raw.getContainer = () => ({ inspect: async () => info, restart: async () => { mutations.push('restart'); }, putArchive: async () => { mutations.push('write'); } });
  raw.getNetwork = () => ({ inspect: async () => ({ Id: networkId, Name: 'test-edge-line-a', EnableIPv6: false,
    IPAM: { Config: [{ Subnet: '172.30.0.0/24', Gateway: '172.30.0.1' }] },
    Labels: { ...options['Labels'] as Record<string, string>, [NETWORK_POLICY_REALM_LABEL]: deploymentRealm({ dataRoot: root, networkPrefix: 'test-edge' }) } }) });
  raw.getImage = () => ({ inspect: async () => ({ Id: info.Image }) });
  const snapshot = await f.docker.assertRestartable('line-a');
  assert.equal(snapshot.settingsJs === 'original-settings-bytes', true);
  assert.equal(snapshot.running, false);
  assert.deepEqual(mutations, []);
  options['User'] = 'node-red';
  await assert.rejects(f.docker.assertRestartable('line-a'));
  options['User'] = '1000:1000';
  const host = options['HostConfig'] as Record<string, unknown>;
  host['NetworkMode'] = 'host';
  await assert.rejects(f.docker.assertRestartable('line-a'));
  host['NetworkMode'] = networkId;
  rmSync(join(dataDir, 'settings.js'));
  symlinkSync('/etc/passwd', join(dataDir, 'settings.js'));
  await assert.rejects(f.docker.assertRestartable('line-a'));
  assert.deepEqual(mutations, []);
});

test('migration inspection returns immutable running and environment evidence only for exact managed owner', async () => {
  const f = fixture({
    managerUrl: 'http://tle-mgr:19100/nodered',
    npmRegistry: 'http://tle-mgr:19100/nodered/npm/',
  });
  const raw = rawOf(f.docker);
  raw.getContainer = () => ({
    inspect: async () => ({
      Image: 'sha256:immutable-image-a',
      State: { Running: true },
      Config: {
        Labels: {
          [MANAGED_LABEL]: 'true',
          [instanceLabel]: 'line-a',
        },
        Env: [
          'TLE_INSTANCE_ID=line-a',
          'TLE_MANAGER_URL=http://tle-mgr:19100/nodered',
          'TLE_INGEST_TOKEN=opaque-token',
          'NPM_CONFIG_REGISTRY=http://tle-mgr:19100/nodered/npm/',
        ],
      },
    }),
  });

  assert.deepEqual(f.docker.expectedMigrationEnvironment(), {
    managerUrl: 'http://tle-mgr:19100/nodered',
    npmRegistry: 'http://tle-mgr:19100/nodered/npm/',
  });
  assert.deepEqual(await f.docker.inspectMigrationRuntime('line-a'), {
    running: true,
    imageId: 'sha256:immutable-image-a',
    environment: [
      'TLE_INSTANCE_ID=line-a',
      'TLE_MANAGER_URL=http://tle-mgr:19100/nodered',
      'TLE_INGEST_TOKEN=opaque-token',
      'NPM_CONFIG_REGISTRY=http://tle-mgr:19100/nodered/npm/',
    ],
  });

  raw.getContainer = () => ({
    inspect: async () => ({
      Image: 'sha256:immutable-image-a',
      State: { Running: true },
      Config: { Labels: { [MANAGED_LABEL]: 'true', [instanceLabel]: 'line-b' }, Env: [] },
    }),
  });
  await assert.rejects(
    () => f.docker.inspectMigrationRuntime('line-a'),
    /归属|managed|owner/i,
  );
});

test('migration isolation check accepts only the current deployment guard on the owned instance network', async () => {
  const f = fixture();
  const root = dirname(dirname(f.instanceNodesDir));
  const networkId = 'c'.repeat(64);
  const owner = { [MANAGED_LABEL]: 'true', [instanceLabel]: 'line-a' };
  const realm = deploymentRealm({ dataRoot: root, networkPrefix: 'test-edge' });
  const current = {
    Id: networkId, Name: 'test-edge-line-a', EnableIPv6: false,
    IPAM: { Config: [{ Subnet: '172.30.0.0/24', Gateway: '172.30.0.1' }] },
    Labels: { ...owner, [NETWORK_POLICY_REALM_LABEL]: realm },
  };
  let network: Record<string, unknown> = current;
  const raw = rawOf(f.docker);
  const mutations: string[] = [];
  raw.getNetwork = () => ({
    inspect: async () => structuredClone(network),
    remove: async () => { mutations.push('remove-network'); },
  });
  const base = ['TLE_INSTANCE_ID=line-a', 'TZ=UTC'];
  const guard = [
    `TLE_NETWORK_GUARD_ID=${networkId}`, 'TLE_NETWORK_GUARD_GATEWAY=172.30.0.1', 'TLE_NETWORK_GUARD_PORT=31555',
  ];
  const check = (environment: string[]) => f.docker.migrationIsolationCurrent('line-a', environment);

  assert.equal(await check([...base, ...guard]), true);
  // Created before isolation: the policy never injected a startup guard.
  assert.equal(await check(base), false);
  for (const index of [0, 1, 2]) {
    assert.equal(await check([...base, ...guard.filter((_, i) => i !== index)]), false, `guard ${index} missing`);
  }
  assert.equal(await check([...base, `TLE_NETWORK_GUARD_ID=${'d'.repeat(64)}`, guard[1]!, guard[2]!]), false);
  assert.equal(await check([...base, guard[0]!, 'TLE_NETWORK_GUARD_GATEWAY=172.31.0.1', guard[2]!]), false);
  assert.equal(await check([...base, guard[0]!, guard[1]!, 'TLE_NETWORK_GUARD_PORT=80']), false);
  assert.equal(await check([...base, ...guard, guard[0]!]), false, 'duplicated guard');
  // Network created before isolation carries no realm label; another deployment's realm is not ours.
  network = { ...current, Labels: owner };
  assert.equal(await check([...base, ...guard]), false);
  network = { ...current, Labels: { ...owner, [NETWORK_POLICY_REALM_LABEL]: 'f'.repeat(64) } };
  assert.equal(await check([...base, ...guard]), false);
  network = current;
  raw.getNetwork = () => ({ inspect: async () => { throw missing(); } });
  assert.equal(await check([...base, ...guard]), false, 'a missing network is repaired by rebuild');

  // Foreign ownership and unknown daemon state fail closed instead of being reported as repairable.
  raw.getNetwork = () => ({ inspect: async () => ({ ...current, Labels: { [MANAGED_LABEL]: 'true', [instanceLabel]: 'line-b' } }) });
  await assert.rejects(() => check([...base, ...guard]), /归属/);
  raw.getNetwork = () => ({ inspect: async () => { throw Object.assign(new Error('daemon unavailable'), { statusCode: 503 }); } });
  await assert.rejects(() => check([...base, ...guard]), /daemon unavailable/);
  assert.deepEqual(mutations, []);
});

test('same-image recreate uses the immutable image id and preserves stopped state without a host-side reconstruction', async () => {
  const f = fixture();
  const raw = rawOf(f.docker);
  const calls: string[] = [];
  const imageId = `sha256:${'a'.repeat(64)}`;
  let created: Record<string, unknown> | undefined;
  raw.getImage = (ref: string) => ({
    inspect: async () => { calls.push(`image:${ref}`); return {}; },
  });
  raw.listNetworks = async () => [{ Name: 'test-edge-line-a', Id: 'network-id' }];
  raw.getNetwork = () => ({
    inspect: async () => ({
      Id: 'network-id',
      Labels: { [MANAGED_LABEL]: 'true', [instanceLabel]: 'line-a' },
      Containers: {},
    }),
  });
  raw.createContainer = async (options: Record<string, unknown>) => {
    assert.deepEqual(options['_query'], { name: 'tle-nr-line-a' });
    assert.deepEqual(Object.keys(options).sort(), ['_body', '_query']);
    created = options['_body'] as Record<string, unknown>;
    return { putArchive: async () => { calls.push('settings'); } };
  };
  f.docker.remove = async (id) => { calls.push(`remove:${id}`); };
  f.docker.start = async (id) => { calls.push(`start:${id}`); };

  await f.docker.recreateInstance({
    spec: {
      id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 768, cpus: 0.75,
      ports: [{ hostPort: 30005, containerPort: 502, protocol: 'tcp', hostIp: '127.0.0.1' }],
      adminRoot: '/red/line-a/', ingestToken: 'opaque-token',
    },
    settingsJs: 'module.exports = {};',
    runtimeMode: 'npm',
    imageId,
    running: false,
  });

  assert.equal(created?.['Image'], imageId);
  assert.equal((created?.['HostConfig'] as Record<string, unknown>)['Memory'], 768 * 1024 * 1024);
  assert.deepEqual(calls, [`image:${imageId}`, `remove:line-a`, 'settings']);
});

test('same-image recreate starts exactly once only when the captured original state was running', async () => {
  const f = fixture();
  const raw = rawOf(f.docker);
  const imageId = `sha256:${'b'.repeat(64)}`;
  const calls: string[] = [];
  raw.getImage = () => ({ inspect: async () => ({}) });
  raw.listNetworks = async () => [{ Name: 'test-edge-line-a', Id: 'network-id' }];
  raw.getNetwork = () => ({
    inspect: async () => ({
      Id: 'network-id',
      Labels: { [MANAGED_LABEL]: 'true', [instanceLabel]: 'line-a' },
      Containers: {},
    }),
  });
  raw.createContainer = async () => ({ putArchive: async () => undefined });
  f.docker.remove = async () => { calls.push('remove'); };
  f.docker.start = async () => { calls.push('start'); };

  await f.docker.recreateInstance({
    spec: {
      id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
      ports: [], adminRoot: '/red/line-a/',
    },
    settingsJs: 'module.exports = {};', runtimeMode: 'legacy', imageId, running: true,
  });
  assert.deepEqual(calls, ['remove', 'start']);
});

test('stopped probe restores only immutable checkpoint files and owns exact container/network/work root', async () => {
  const f = fixture({ managerContainer: 'manager-ref' });
  const root = dirname(f.legacyDir);
  const txId = 'tx-probe-01';
  const live = join(root, 'line-a');
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, 'settings.js'), 'checkpoint-settings', { mode: 0o600 });
  writeFileSync(join(live, 'package.json'), '{"name":"line-a"}\n', { mode: 0o640 });
  writeFileSync(join(live, 'not-allowlisted.txt'), 'must-not-copy');
  await new MigrationCheckpointStore(root).create('line-a', txId);

  const raw = rawOf(f.docker);
  let networkOptions: Record<string, unknown> | undefined;
  let containerOptions: Record<string, unknown> | undefined;
  let connectOptions: Record<string, unknown> | undefined;
  let started = 0;
  let containerExists = true;
  let networkExists = true;
  raw.getImage = () => ({ inspect: async () => ({}) });
  raw.createNetwork = async (options: Record<string, unknown>) => {
    assert.deepEqual(options['_query'], {});
    networkOptions = options['_body'] as Record<string, unknown>;
    return { id: 'probe-network-id' };
  };
  raw.createContainer = async (options: Record<string, unknown>) => {
    containerOptions = options['_body'] as Record<string, unknown>;
    return { id: 'probe-container-id', start: async () => { started += 1; } };
  };
  raw.getContainer = (ref: string) => ({
    inspect: async () => {
      if (ref === 'manager-ref') return { Id: 'manager-id' };
      if (!containerExists) throw missing();
      return { Id: ref, Config: { Labels: containerOptions?.['Labels'] } };
    },
    remove: async () => { containerExists = false; },
  });
  raw.getNetwork = () => ({
    inspect: async () => {
      if (!networkExists) throw missing();
      return {
        Id: 'probe-network-id', Labels: networkOptions?.['Labels'], Containers: {},
      };
    },
    connect: async (options: Record<string, unknown>) => { connectOptions = options; },
    disconnect: async () => undefined,
    remove: async () => { networkExists = false; },
  });

  const handle = await f.docker.createMigrationProbe({
    spec: {
      id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
      ports: [{ hostPort: 30001, containerPort: 1883, protocol: 'tcp', hostIp: '127.0.0.1' }],
      adminRoot: '/red/line-a/', ingestToken: 'opaque-token',
    },
    txId,
    imageId: `sha256:${'e'.repeat(64)}`,
    checkpointDir: `.thinglinks-migration/line-a/${txId}`,
  });

  const probeRoot = migrationProbeDataDir(root, 'line-a', txId);
  assert.equal(handle.containerId, 'probe-container-id');
  assert.equal(handle.networkId, 'probe-network-id');
  assert.equal(handle.containerName, migrationProbeName('line-a', txId));
  assert.equal(handle.networkName, migrationProbeNetworkName('line-a', txId));
  assert.equal(readFileSync(join(probeRoot, 'settings.js'), 'utf8'), 'checkpoint-settings');
  assert.equal(existsSync(join(probeRoot, 'not-allowlisted.txt')), false);
  // 执行策略代理以无能力的 root 加实例数据属组运行：原生 Linux 上只能凭组 x 位走到探针目录，
  // 读不到也写不了里面的文件
  for (const dir of [join(root, '.thinglinks-probes'), dirname(probeRoot), probeRoot]) {
    assert.equal(statSync(dir).mode & 0o777, 0o710, dir);
  }
  assert.equal(containerOptions?.['name'], migrationProbeName('line-a', txId));
  assert.equal(containerOptions?.['Image'], `sha256:${'e'.repeat(64)}`);
  assert.deepEqual((containerOptions?.['HostConfig'] as Record<string, unknown>)['PortBindings'], {});
  assert.equal((containerOptions?.['Labels'] as Record<string, unknown>)[MIGRATION_TX_LABEL], txId);
  assert.equal((networkOptions?.['Labels'] as Record<string, unknown>)[MIGRATION_PROBE_LABEL], 'true');
  assert.equal(networkOptions?.['Internal'], true);
  assert.deepEqual(connectOptions, {
    Container: 'manager-id',
    EndpointConfig: { Aliases: ['manager-ref'], GwPriority: -1 },
  });
  assert.equal(started, 1);

  assert.deepEqual(await f.docker.cleanupMigrationProbe(handle), { residuals: [] });
  assert.equal(containerExists, false);
  assert.equal(networkExists, false);
  assert.equal(existsSync(probeRoot), false);
});

test('npm-mode data preparation never copies legacy raw nodes', async () => {
  const f = fixture();
  await f.docker.ensureDataDir('line-a', 'npm');
  assert.equal(f.cpCalls.length, 0);
});

test('legacy-mode data preparation keeps compatibility copy', async () => {
  const f = fixture();
  await f.docker.ensureDataDir('line-a', 'legacy');
  assert.deepEqual(f.cpCalls, [[f.legacyDir, f.instanceNodesDir]]);
});

test('bootstrap data root is exclusively created and fsynced with the exact tx owner marker', async () => {
  const f = fixture();
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');
  const instanceDir = join(dirname(f.legacyDir), 'line-a');
  assert.equal(dirname(f.instanceNodesDir), instanceDir);
  assert.equal(
    readFileSync(join(instanceDir, BOOTSTRAP_OWNER_FILE), 'utf8'),
    'bootstrap-tx-a',
  );
  await assert.rejects(
    () => f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a'),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'EEXIST',
  );
});

test('check then create race cannot adopt or overwrite a foreign data directory', async () => {
  const f = fixture();
  installAbsentResourceApi(f.docker);
  await f.docker.assertBootstrapResourcesAbsent('line-a');
  const instanceDir = join(dirname(f.legacyDir), 'line-a');
  mkdirSync(instanceDir);
  writeFileSync(join(instanceDir, 'foreign.txt'), 'foreign-data');

  await assert.rejects(
    () => f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a'),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'EEXIST',
  );
  assert.equal(readFileSync(join(instanceDir, 'foreign.txt'), 'utf8'), 'foreign-data');
  assert.equal(existsSync(join(instanceDir, BOOTSTRAP_OWNER_FILE)), false);
});

test('bootstrap create writes the exact tx owner label to network and container only', async () => {
  const f = fixture();
  const raw = rawOf(f.docker);
  let networkOptions: Record<string, unknown> | undefined;
  let containerOptions: Record<string, unknown> | undefined;
  raw.getImage = () => ({ inspect: async () => ({}) });
  raw.createNetwork = async (options: Record<string, unknown>) => {
    assert.deepEqual(options['_query'], {});
    networkOptions = options['_body'] as Record<string, unknown>;
    return { id: 'network-id' };
  };
  raw.createContainer = async (options: Record<string, unknown>) => {
    containerOptions = options['_body'] as Record<string, unknown>;
    return { putArchive: async () => undefined };
  };
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');
  await f.docker.createBootstrapInstance({
    id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
    ports: [], adminRoot: '/red/line-a/',
  }, 'module.exports = {};', 'bootstrap-tx-a');

  assert.equal(
    (networkOptions?.['Labels'] as Record<string, unknown>)[BOOTSTRAP_TX_LABEL],
    'bootstrap-tx-a',
  );
  assert.equal(
    (containerOptions?.['Labels'] as Record<string, unknown>)[BOOTSTRAP_TX_LABEL],
    'bootstrap-tx-a',
  );
});

test('bootstrap create reports a controlled data-ownership substep without raw filesystem detail', async () => {
  const f = fixture();
  const raw = rawOf(f.docker);
  raw.getImage = () => ({ inspect: async () => ({}) });

  await assert.rejects(
    () => f.docker.createBootstrapInstance({
      id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
      ports: [], adminRoot: '/red/line-a/',
    }, 'module.exports = {};', 'bootstrap-tx-a'),
    (error: unknown) => {
      assert.ok(error instanceof BootstrapContainerCreateError);
      assert.equal(error.step, 'data-ownership');
      assert.match(error.message, /data-ownership/);
      assert.doesNotMatch(error.message, /thinglinks-docker-client-test|line-a\/\.thinglinks/);
      return true;
    },
  );
});

test('bootstrap Manager attach uses captured network ID and never a same-name replacement', async () => {
  const f = fixture({ managerContainer: 'manager-ref' });
  const raw = rawOf(f.docker);
  let capturedConnects = 0;
  let foreignConnects = 0;
  let connectOptions: Record<string, unknown> | undefined;
  const ownedNetwork = {
    Id: 'owned-network-id', Labels: ownedLabels('line-a', 'bootstrap-tx-a'), Containers: {},
  };
  const foreignNetwork = {
    Id: 'foreign-network-id', Labels: ownedLabels('line-a', 'foreign-tx'), Containers: {},
  };
  raw.getImage = () => ({ inspect: async () => ({}) });
  raw.createNetwork = async () => ({ id: 'owned-network-id' });
  raw.createContainer = async () => ({ putArchive: async () => undefined });
  raw.getContainer = (ref: string) => ({
    inspect: async () => ref === 'manager-ref' ? { Id: 'manager-immutable-id' } : { Id: ref },
  });
  raw.getNetwork = (ref: string) => {
    if (ref === 'owned-network-id') {
      return {
        inspect: async () => ownedNetwork,
        connect: async (options: Record<string, unknown>) => {
          capturedConnects += 1;
          connectOptions = options;
        },
      };
    }
    return {
      inspect: async () => foreignNetwork,
      connect: async () => { foreignConnects += 1; },
    };
  };
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  await f.docker.createBootstrapInstance({
    id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
    ports: [], adminRoot: '/red/line-a/',
  }, 'module.exports = {};', 'bootstrap-tx-a');
  assert.equal(capturedConnects, 1);
  assert.equal(foreignConnects, 0);
  assert.deepEqual(connectOptions, {
    Container: 'manager-immutable-id',
    EndpointConfig: { Aliases: ['manager-ref'], GwPriority: -1 },
  });
});

test('reconnect Manager registers its stable registry alias on every owned instance network', async () => {
  const f = fixture({ managerContainer: 'manager-ref' });
  const raw = rawOf(f.docker);
  let connectOptions: Record<string, unknown> | undefined;
  raw.getContainer = (ref: string) => ({
    inspect: async () => {
      assert.equal(ref, 'manager-ref');
      return { Id: 'manager-immutable-id' };
    },
  });
  raw.getNetwork = (ref: string) => ({
    inspect: async () => {
      assert.equal(ref, 'test-edge-line-a');
      return {
        Id: 'owned-network-id',
        Name: 'test-edge-line-a',
        Labels: { [MANAGED_LABEL]: 'true', [instanceLabel]: 'line-a' },
        Containers: {},
      };
    },
    connect: async (options: Record<string, unknown>) => { connectOptions = options; },
  });

  await f.docker.reconnectManager('line-a');

  assert.deepEqual(connectOptions, {
    Container: 'manager-immutable-id',
    EndpointConfig: { Aliases: ['manager-ref'], GwPriority: -1 },
  });
});

test('reconnect Manager keeps instance gateway priority below its control network with immutable identity and alias', async () => {
  const f = fixture({ managerContainer: 'manager-ref' });
  const raw = rawOf(f.docker);
  const signal = new AbortController().signal;
  let connectOptions: Record<string, unknown> | undefined;
  let connectedNetworkId: string | undefined;
  raw.getContainer = (ref: string) => ({
    inspect: async () => {
      assert.equal(ref, 'manager-ref');
      return { Id: 'manager-immutable-id' };
    },
  });
  raw.getNetwork = (ref: string) => ({
    inspect: async () => {
      assert.equal(ref, 'test-edge-line-a');
      return {
        Id: 'owned-network-id',
        Name: 'test-edge-line-a',
        Labels: { [MANAGED_LABEL]: 'true', [instanceLabel]: 'line-a' },
        Containers: {},
      };
    },
    connect: async (options: Record<string, unknown>) => {
      connectedNetworkId = ref;
      connectOptions = options;
    },
  });

  await f.docker.reconnectManager('line-a', signal);

  assert.equal(connectedNetworkId, 'owned-network-id');
  assert.deepEqual(connectOptions, {
    Container: 'manager-immutable-id',
    EndpointConfig: { Aliases: ['manager-ref'], GwPriority: -1 },
    abortSignal: signal,
  });
});

test('bootstrap Manager attach rejects captured network ID with mismatched tx label', async () => {
  const f = fixture({ managerContainer: 'manager-ref' });
  const raw = rawOf(f.docker);
  let connects = 0;
  const mismatched = {
    Id: 'owned-network-id', Labels: ownedLabels('line-a', 'foreign-tx'), Containers: {},
  };
  raw.getImage = () => ({ inspect: async () => ({}) });
  raw.createNetwork = async () => ({ id: 'owned-network-id' });
  raw.createContainer = async () => ({ putArchive: async () => undefined });
  raw.getContainer = () => ({ inspect: async () => ({ Id: 'manager-immutable-id' }) });
  raw.getNetwork = () => ({
    inspect: async () => mismatched,
    connect: async () => { connects += 1; },
  });
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  await assert.rejects(
    () => f.docker.createBootstrapInstance({
      id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
      ports: [], adminRoot: '/red/line-a/',
    }, 'module.exports = {};', 'bootstrap-tx-a'),
    (error: unknown) => {
      assert.ok(error instanceof BootstrapContainerCreateError);
      assert.equal(error.step, 'manager-attach');
      assert.match((error.cause as Error).message, /bootstrap.*network.*owner|owner.*network/i);
      return true;
    },
  );
  assert.equal(connects, 0);
});

test('network created after preflight is rejected and preserved as a foreign race winner', async () => {
  const f = fixture();
  installAbsentResourceApi(f.docker);
  await f.docker.assertBootstrapResourcesAbsent('line-a');
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');
  const raw = rawOf(f.docker);
  const foreignNetwork = {
    Id: 'foreign-network', Name: 'test-edge-line-a',
    Labels: ownedLabels('line-a', 'foreign-tx'), Containers: {},
  };
  let networkRemoveCalls = 0;
  raw.getImage = () => ({ inspect: async () => ({}) });
  raw.createNetwork = async () => { throw new Error('network name conflict'); };
  raw.getNetwork = () => ({
    inspect: async () => foreignNetwork,
    remove: async () => { networkRemoveCalls += 1; },
  });

  await assert.rejects(
    () => f.docker.createBootstrapInstance({
      id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
      ports: [], adminRoot: '/red/line-a/',
    }, 'module.exports = {};', 'bootstrap-tx-a'),
    (error: unknown) => {
      assert.ok(error instanceof BootstrapContainerCreateError);
      assert.equal(error.step, 'network-create');
      assert.match((error.cause as Error).message, /network name conflict/);
      return true;
    },
  );
  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['network'] },
  );
  assert.equal(networkRemoveCalls, 0);
});

function installCleanupApi(docker: DockerClient, options: {
  instanceId?: string;
  txId?: string;
  containerLabels?: Record<string, string>;
  networkLabels?: Record<string, string>;
  failContainerDelete?: boolean;
  failNetworkDelete?: boolean;
  replaceContainer?: boolean;
  replaceNetwork?: boolean;
}) {
  const id = options.instanceId ?? 'line-a';
  const txId = options.txId ?? 'bootstrap-tx-a';
  const raw = rawOf(docker);
  const state = {
    containerRemoved: false,
    networkRemoved: false,
    containerRemoveCalls: 0,
    networkRemoveCalls: 0,
  };
  const container = {
    Id: 'container-id',
    Config: { Labels: options.containerLabels ?? ownedLabels(id, txId) },
  };
  const network = {
    Id: 'network-id',
    Name: `test-edge-${id}`,
    Labels: options.networkLabels ?? ownedLabels(id, txId),
    Containers: {},
  };
  raw.listContainers = async () => (
    state.containerRemoved || container.Config.Labels[BOOTSTRAP_TX_LABEL] !== txId
      ? []
      : [{ Id: container.Id, Labels: container.Config.Labels }]
  );
  raw.listNetworks = async () => (
    state.networkRemoved || network.Labels[BOOTSTRAP_TX_LABEL] !== txId
      ? []
      : [{ Id: network.Id, Labels: network.Labels }]
  );
  raw.getContainer = (ref: string) => ({
    inspect: async () => {
      if (ref === 'container-id') {
        if (state.containerRemoved) throw missing();
        return container;
      }
      if (state.containerRemoved) {
        if (options.replaceContainer) {
          return { ...container, Id: 'foreign-container', Config: { Labels: ownedLabels(id, 'foreign-tx') } };
        }
        throw missing();
      }
      return container;
    },
    remove: async () => {
      state.containerRemoveCalls += 1;
      if (options.failContainerDelete) throw new Error('container delete failed');
      state.containerRemoved = true;
    },
  });
  raw.getNetwork = (ref: string) => ({
    inspect: async () => {
      if (ref === 'network-id') {
        if (state.networkRemoved) throw missing();
        return network;
      }
      if (state.networkRemoved) {
        if (options.replaceNetwork) {
          return { ...network, Id: 'foreign-network', Labels: ownedLabels(id, 'foreign-tx') };
        }
        throw missing();
      }
      return network;
    },
    remove: async () => {
      state.networkRemoveCalls += 1;
      if (options.failNetworkDelete) throw new Error('network delete failed');
      state.networkRemoved = true;
    },
    disconnect: async () => undefined,
  });
  return state;
}

test('container created after preflight is preserved while owned network and data are cleaned', async () => {
  const f = fixture();
  installAbsentResourceApi(f.docker);
  await f.docker.assertBootstrapResourcesAbsent('line-a');
  const state = installCleanupApi(f.docker, {
    containerLabels: ownedLabels('line-a', 'foreign-tx'),
  });
  const raw = rawOf(f.docker);
  raw.getImage = () => ({ inspect: async () => ({}) });
  raw.createNetwork = async () => ({ id: 'network-id' });
  raw.createContainer = async () => { throw new Error('container name conflict'); };
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  await assert.rejects(
    () => f.docker.createBootstrapInstance({
      id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
      ports: [], adminRoot: '/red/line-a/',
    }, 'module.exports = {};', 'bootstrap-tx-a'),
    (error: unknown) => {
      assert.ok(error instanceof BootstrapContainerCreateError);
      assert.equal(error.step, 'container-create');
      assert.match((error.cause as Error).message, /container name conflict/);
      return true;
    },
  );
  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['container'] },
  );
  assert.equal(state.containerRemoveCalls, 0);
  assert.equal(state.networkRemoveCalls, 1);
  assert.equal(existsSync(join(dirname(f.legacyDir), 'line-a')), false);
});

test('cleanup continues network and data branches when owned container deletion fails', async () => {
  const f = fixture();
  const state = installCleanupApi(f.docker, { failContainerDelete: true });
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['container'] },
  );
  assert.equal(state.networkRemoved, true);
  assert.equal(existsSync(join(dirname(f.legacyDir), 'line-a')), false);
});

test('cleanup reports network deletion failure while continuing owned data deletion', async () => {
  const f = fixture();
  const state = installCleanupApi(f.docker, { failNetworkDelete: true });
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['network'] },
  );
  assert.equal(state.containerRemoved, true);
  assert.equal(existsSync(join(dirname(f.legacyDir), 'line-a')), false);
});

test('cleanup reports data deletion failure after still cleaning owned container and network', async () => {
  const f = fixture({
    removeDir: async () => { throw new Error('data delete failed'); },
  });
  const state = installCleanupApi(f.docker, {});
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['data'] },
  );
  assert.equal(state.containerRemoved, true);
  assert.equal(state.networkRemoved, true);
  assert.equal(existsSync(join(dirname(f.legacyDir), 'line-a')), false);
  assert.equal(
    existsSync(quarantineFor(dirname(f.legacyDir), 'line-a', 'bootstrap-tx-a')),
    true,
  );
});

test('cleanup preserves every foreign-labeled or marker-mismatched resource', async () => {
  const f = fixture();
  const state = installCleanupApi(f.docker, {
    containerLabels: ownedLabels('line-a', 'foreign-tx'),
    networkLabels: ownedLabels('line-a', 'foreign-tx'),
  });
  await f.docker.prepareBootstrapDataDir('line-a', 'foreign-tx');
  const instanceDir = join(dirname(f.legacyDir), 'line-a');
  const quarantine = quarantineFor(dirname(f.legacyDir), 'line-a', 'bootstrap-tx-a');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['container', 'network', 'data'] },
  );
  assert.equal(state.containerRemoveCalls, 0);
  assert.equal(state.networkRemoveCalls, 0);
  assert.equal(existsSync(instanceDir), false);
  assert.equal(readFileSync(join(quarantine, BOOTSTRAP_OWNER_FILE), 'utf8'), 'foreign-tx');
});

test('cleanup treats a missing owner marker as a data residual and preserves the directory', async () => {
  const f = fixture();
  installAbsentResourceApi(f.docker);
  const instanceDir = join(dirname(f.legacyDir), 'line-a');
  const quarantine = quarantineFor(dirname(f.legacyDir), 'line-a', 'bootstrap-tx-a');
  mkdirSync(instanceDir);
  writeFileSync(join(instanceDir, 'foreign.txt'), 'foreign-data');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['data'] },
  );
  assert.equal(existsSync(instanceDir), false);
  assert.equal(readFileSync(join(quarantine, 'foreign.txt'), 'utf8'), 'foreign-data');
});

test('data replacement created after quarantine rename is preserved and reported as residual', async () => {
  let original = '';
  const f = fixture({
    removeDir: async (quarantine) => {
      mkdirSync(original);
      writeFileSync(join(original, 'replacement.txt'), 'foreign-replacement');
      rmSync(quarantine, { recursive: true, force: false });
    },
  });
  installAbsentResourceApi(f.docker);
  original = join(dirname(f.legacyDir), 'line-a');
  const quarantine = quarantineFor(dirname(f.legacyDir), 'line-a', 'bootstrap-tx-a');
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['data'] },
  );
  assert.equal(readFileSync(join(original, 'replacement.txt'), 'utf8'), 'foreign-replacement');
  assert.equal(existsSync(quarantine), false);
});

test('marker mismatch is quarantined and never auto-restored even when original is absent', async () => {
  const renames: Array<[string, string]> = [];
  const f = fixture({
    renameDir: async (source, destination) => {
      renames.push([source, destination]);
      renameSync(source, destination);
    },
  });
  installAbsentResourceApi(f.docker);
  const original = join(dirname(f.legacyDir), 'line-a');
  const quarantine = quarantineFor(dirname(f.legacyDir), 'line-a', 'bootstrap-tx-a');
  await f.docker.prepareBootstrapDataDir('line-a', 'foreign-tx');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['data'] },
  );
  assert.deepEqual(renames, [[original, quarantine]]);
  assert.equal(existsSync(original), false);
  assert.equal(readFileSync(join(quarantine, BOOTSTRAP_OWNER_FILE), 'utf8'), 'foreign-tx');
});

test('mismatched quarantine never overwrites a concurrently created empty original directory', async () => {
  let interleavings = 0;
  const f = fixture({
    afterBootstrapDataOwnershipCheck: async ({ original, ownership }) => {
      assert.equal(ownership, 'foreign');
      interleavings += 1;
      mkdirSync(original);
    },
  });
  installAbsentResourceApi(f.docker);
  const original = join(dirname(f.legacyDir), 'line-a');
  const quarantine = quarantineFor(dirname(f.legacyDir), 'line-a', 'bootstrap-tx-a');
  await f.docker.prepareBootstrapDataDir('line-a', 'foreign-tx');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['data'] },
  );
  assert.equal(interleavings, 1);
  assert.deepEqual(readdirSync(original), []);
  assert.equal(readFileSync(join(quarantine, BOOTSTRAP_OWNER_FILE), 'utf8'), 'foreign-tx');
});

test('occupied original preserves both replacement and mismatched quarantine', async () => {
  let renameCalls = 0;
  const f = fixture({
    renameDir: async (source, destination) => {
      renameCalls += 1;
      renameSync(source, destination);
      if (renameCalls === 1) {
        mkdirSync(source);
        writeFileSync(join(source, 'replacement.txt'), 'foreign-replacement');
      }
    },
  });
  installAbsentResourceApi(f.docker);
  const original = join(dirname(f.legacyDir), 'line-a');
  const quarantine = quarantineFor(dirname(f.legacyDir), 'line-a', 'bootstrap-tx-a');
  await f.docker.prepareBootstrapDataDir('line-a', 'foreign-tx');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['data'] },
  );
  assert.equal(readFileSync(join(original, 'replacement.txt'), 'utf8'), 'foreign-replacement');
  assert.equal(readFileSync(join(quarantine, BOOTSTRAP_OWNER_FILE), 'utf8'), 'foreign-tx');
});

test('delete failure leaves owned quarantine for a later cleanup retry', async () => {
  let removeCalls = 0;
  const f = fixture({
    removeDir: async (path) => {
      removeCalls += 1;
      if (removeCalls === 1) throw new Error('delete failed');
      rmSync(path, { recursive: true, force: false });
    },
  });
  installAbsentResourceApi(f.docker);
  const original = join(dirname(f.legacyDir), 'line-a');
  const quarantine = quarantineFor(dirname(f.legacyDir), 'line-a', 'bootstrap-tx-a');
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['data'] },
  );
  assert.equal(existsSync(original), false);
  assert.equal(existsSync(quarantine), true);

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: [] },
  );
  assert.equal(existsSync(quarantine), false);
});

test('post-delete same-name replacements are residuals and are never deleted twice', async () => {
  const f = fixture();
  const state = installCleanupApi(f.docker, { replaceContainer: true, replaceNetwork: true });
  await f.docker.prepareBootstrapDataDir('line-a', 'bootstrap-tx-a');

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['container', 'network'] },
  );
  assert.equal(state.containerRemoveCalls, 1);
  assert.equal(state.networkRemoveCalls, 1);
});

test('cleanup deletes exact-label task resources by immutable ID while preserving same-name foreign replacements', async () => {
  const f = fixture();
  const raw = rawOf(f.docker);
  const ownedContainer = {
    Id: 'owned-container-id', Config: { Labels: ownedLabels('line-a', 'bootstrap-tx-a') },
  };
  const foreignContainer = {
    Id: 'foreign-container-id', Config: { Labels: ownedLabels('line-a', 'foreign-tx') },
  };
  const ownedNetwork = {
    Id: 'owned-network-id', Labels: ownedLabels('line-a', 'bootstrap-tx-a'), Containers: {},
  };
  const foreignNetwork = {
    Id: 'foreign-network-id', Labels: ownedLabels('line-a', 'foreign-tx'), Containers: {},
  };
  let ownedContainerDeletes = 0;
  let foreignContainerDeletes = 0;
  let ownedNetworkDeletes = 0;
  let foreignNetworkDeletes = 0;
  let ownedContainerGone = false;
  let ownedNetworkGone = false;
  raw.listContainers = async () => ownedContainerGone
    ? []
    : [{ Id: 'owned-container-id', Labels: ownedLabels('line-a', 'bootstrap-tx-a') }];
  raw.listNetworks = async () => ownedNetworkGone
    ? []
    : [{ Id: 'owned-network-id', Labels: ownedLabels('line-a', 'bootstrap-tx-a') }];
  raw.getContainer = (ref: string) => ({
    inspect: async () => {
      if (ref === 'owned-container-id') {
        if (ownedContainerGone) throw missing();
        return ownedContainer;
      }
      return foreignContainer;
    },
    remove: async () => {
      if (ref === 'owned-container-id') {
        ownedContainerDeletes += 1;
        ownedContainerGone = true;
      }
      else foreignContainerDeletes += 1;
    },
  });
  raw.getNetwork = (ref: string) => ({
    inspect: async () => {
      if (ref === 'owned-network-id') {
        if (ownedNetworkGone) throw missing();
        return ownedNetwork;
      }
      return foreignNetwork;
    },
    remove: async () => {
      if (ref === 'owned-network-id') {
        ownedNetworkDeletes += 1;
        ownedNetworkGone = true;
      }
      else foreignNetworkDeletes += 1;
    },
    disconnect: async () => undefined,
  });

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['container', 'network'] },
  );
  assert.equal(ownedContainerDeletes, 1);
  assert.equal(ownedNetworkDeletes, 1);
  assert.equal(foreignContainerDeletes, 0);
  assert.equal(foreignNetworkDeletes, 0);
});

test('late exact-label container is detection-only residual and is not deleted in this pass', async () => {
  const f = fixture();
  const raw = rawOf(f.docker);
  let discoveries = 0;
  let lateDeletes = 0;
  raw.listContainers = async () => {
    discoveries += 1;
    return discoveries === 1
      ? []
      : [{ Id: 'late-container-id', Labels: ownedLabels('line-a', 'bootstrap-tx-a') }];
  };
  raw.listNetworks = async () => [];
  raw.getContainer = () => ({
    inspect: async () => { throw missing(); },
    remove: async () => { lateDeletes += 1; },
  });
  raw.getNetwork = () => ({ inspect: async () => { throw missing(); } });

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['container'] },
  );
  assert.equal(discoveries, 2);
  assert.equal(lateDeletes, 0);
});

test('late exact-label network is detection-only residual and is not deleted in this pass', async () => {
  const f = fixture();
  const raw = rawOf(f.docker);
  let discoveries = 0;
  let lateDeletes = 0;
  raw.listContainers = async () => [];
  raw.listNetworks = async () => {
    discoveries += 1;
    return discoveries === 1
      ? []
      : [{ Id: 'late-network-id', Labels: ownedLabels('line-a', 'bootstrap-tx-a') }];
  };
  raw.getContainer = () => ({ inspect: async () => { throw missing(); } });
  raw.getNetwork = () => ({
    inspect: async () => { throw missing(); },
    remove: async () => { lateDeletes += 1; },
  });

  assert.deepEqual(
    await f.docker.cleanupBootstrap('line-a', 'bootstrap-tx-a'),
    { residuals: ['network'] },
  );
  assert.equal(discoveries, 2);
  assert.equal(lateDeletes, 0);
});
