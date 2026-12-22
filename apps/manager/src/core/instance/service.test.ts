import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { openDb } from '../db.ts';
import { deriveKey } from '../auth/crypto.ts';
import {
  InstanceRepo,
  type InstanceRecord,
  type NodeMigrationErrorCode,
  type NodeMigrationState,
} from './repo.ts';
import {
  InstanceOperationGate,
  InstanceRepositoryOperationPolicy,
  type InstanceOperationLease,
  type RepositoryOperationPolicy,
} from './operation-gate.ts';
import {
  BootstrapCompensationError,
  InstanceService,
  ServiceError,
  type CreateInstanceInput,
  type InstanceServiceOptions,
} from './service.ts';
import type { DockerClient } from './docker-client.ts';
import {
  PLATFORM_COMMON_PACKAGE,
  PLATFORM_NODE_PACKAGE,
  PLATFORM_NODE_TYPES,
} from '../nodes/platform-contract.ts';
import type { InstanceAdminRuntime } from './admin-runtime.ts';
import type { PlatformNodeOperationBarrier } from '../nodes/platform-operation-barrier.ts';
import { registerInstances } from '../../http/instance/crud.ts';
import type { HttpContext } from '../../http/context.ts';

const record = (id = 'line-a'): InstanceRecord => ({
  id,
  name: id,
  imageTag: '5.0.4-24-minimal',
  memLimit: 512,
  cpuLimit: 0.5,
  adminRoot: `/red/${id}/`,
  credSecret: 'credential-secret',
  notes: '',
});

const badRequest: HttpContext['fail'] = (reply, error) => (
  reply.code(400).send({ error: (error as Error).message })
);

type PolicySetup = (
  repo: InstanceRepo,
  db: ReturnType<typeof openDb>,
) => RepositoryOperationPolicy;

function persistedPolicy(
  state: NodeMigrationState,
  error: NodeMigrationErrorCode = 'none',
): PolicySetup {
  return (repo, db) => {
    if (state === 'idle') {
      db.prepare(
        'UPDATE instance SET node_migration_state = ?, node_migration_error = ? WHERE id = ?',
      ).run(state, error, 'line-a');
      return new InstanceRepositoryOperationPolicy(repo);
    }
    repo.beginNodeMigration({
      instanceId: 'line-a',
      txId: `tx-service-${state}`,
      operationKind: 'bootstrap',
      phase: 'preparing',
      originalRunning: false,
      stagedBefore: false,
      modeBefore: 'legacy',
      imageIdBefore: 'sha256:image-a',
      targetIntegrity: PLATFORM_NODE_PACKAGE.integrity,
      checkpointDir: '',
      snapshot: { version: 1, kind: 'bootstrap' },
      actor: 'admin',
    });
    if (state === 'committed') {
      db.transaction(() => {
        db.prepare(
          'UPDATE instance_node_migration SET phase = ?, error = ? WHERE instance_id = ?',
        ).run(state, error, 'line-a');
        db.prepare(
          'UPDATE instance SET node_migration_state = ?, node_migration_error = ? WHERE id = ?',
        ).run(state, error, 'line-a');
      })();
    } else if (state !== 'preparing' || error !== 'none') {
      repo.updateNodeMigration('line-a', state, error);
    }
    return new InstanceRepositoryOperationPolicy(repo);
  };
}

function fixture(
  policySetup?: PolicySetup,
  pendingStartCompletion?: {
    completePendingStartUnderLease(
      id: string,
      lease: InstanceOperationLease,
      actor: string,
    ): Promise<{ phase: string }>;
  },
  removalLifecycle?: InstanceServiceOptions['removalLifecycle'],
) {
  const db = openDb(':memory:');
  const repo = new InstanceRepo(db, deriveKey('service-gate-test', 'instance'));
  repo.create(record(), [], [{ username: 'admin', password: 'old-password', permissions: '*' }]);
  repo.setIngestToken('line-a', 'ingest-token');
  const calls: string[] = [];
  let removed = false;
  const docker = {
    raw: {
      getNetwork: () => ({ inspect: async () => { throw Object.assign(new Error('missing'), { statusCode: 404 }); } }),
    },
    imageRepo: 'nodered/node-red',
    assertManaged: async (id: string) => {
      calls.push(`assertManaged:${id}`);
      if (removed) throw Object.assign(new Error('container missing'), { statusCode: 404 });
    },
    assertRestartable: async (id: string) => {
      calls.push(`assertRestartable:${id}`);
      return { settingsJs: 'original-settings-bytes', running: true };
    },
    start: async (id: string) => { calls.push(`start:${id}`); },
    stop: async (id: string) => { calls.push(`stop:${id}`); },
    remove: async (id: string) => { calls.push(`remove:${id}`); removed = true; },
    writeSettings: async (id: string) => { calls.push(`writeSettings:${id}`); },
    restart: async (id: string) => { calls.push(`restart:${id}`); },
    list: async () => [{ id: 'line-a', state: 'running', running: true }],
    assertImagePresent: async (image: string) => { calls.push(`assertImagePresent:${image}`); },
    imageRef: (tag: string) => `nodered/node-red:${tag}`,
    instanceNetwork: (id: string) => `thinglinks-edge-${id}`,
    inspectMigrationRuntime: async () => ({
      running: true,
      imageId: `sha256:${'a'.repeat(64)}`,
      environment: [],
    }),
    recreateInstance: async (input: { spec: { id: string }; running: boolean; imageId: string }) => {
      calls.push(`recreate:${input.spec.id}:${input.running}:${input.imageId}`);
    },
    createInstance: async (input: { id: string }, _settings: string, mode: string) => {
      calls.push(`create:${input.id}:${mode}`);
    },
  } as unknown as DockerClient;
  const gate = new InstanceOperationGate(
    policySetup?.(repo, db) ?? new InstanceRepositoryOperationPolicy(repo),
  );
  const adminRuntime: InstanceAdminRuntime = {
    target: () => ({
      upstream: 'http://127.0.0.1:1880', adminRoot: '/red/line-a/',
      username: 'admin', password: 'old-password',
    }),
    waitReady: async (id) => { calls.push(`ready:${id}`); },
  };
  const service = new InstanceService({
    db,
    repo,
    docker,
    gate,
    removalLifecycle,
    adminRuntime,
    instanceDataRoot: '/tmp/thinglinks-service-test-instances',
    platformPackages: { verifyForInstall: () => ({}) } as never,
    barrier: { reach: async () => undefined },
    pendingStartCompletion: pendingStartCompletion ?? {
      completePendingStartUnderLease: async (id) => {
        await docker.assertManaged(id);
        await docker.start(id);
        return { phase: 'committed' };
      },
    },
    basePath: '',
    portRange: { min: 30_000, max: 30_100 },
    allowedImageTags: ['5.0.4-24-minimal', '5.1.0-24-minimal'],
    probeHostPorts: false,
    readHostStats: async () => ({
      cpuCount: 4, loadPercent: 1, memTotalMb: 4096, memUsedMb: 512,
      memPercent: 12.5, memReliable: true, diskTotalGb: 100, diskUsedGb: 10,
      diskPercent: 10, uptimeSec: 100,
    }),
    palettePolicy: () => ({
      allowInstall: true,
      allowList: [],
      denyList: ['*'],
      catalogues: [],
    }),
  });
  return { db, repo, calls, gate, service, docker, adminRuntime };
}

const newInstance: CreateInstanceInput = {
  id: 'line-new',
  name: 'new line',
  imageTag: '5.0.4-24-minimal',
  memoryMb: 512,
  cpus: 0.5,
  ports: [],
  actor: 'admin',
};

test('hostStats uses the configured resource reader shared by metrics and admission checks', async () => {
  const f = fixture();
  try {
    assert.deepEqual(await f.service.hostStats(), {
      cpuCount: 4, loadPercent: 1, memTotalMb: 4096, memUsedMb: 512,
      memPercent: 12.5, memReliable: true, diskTotalGb: 100, diskUsedGb: 10,
      diskPercent: 10, uptimeSec: 100,
    });
  } finally { f.db.close(); }
});

test('a platform migration blocks every public service mutator before side effects', async () => {
  const actions = [
    { id: 'line-new', run: (f: ReturnType<typeof fixture>) => f.service.create(newInstance) },
    { id: 'line-a', run: (f: ReturnType<typeof fixture>) => f.service.start('line-a', 'admin') },
    { id: 'line-a', run: (f: ReturnType<typeof fixture>) => f.service.stop('line-a', 'admin') },
    { id: 'line-a', run: (f: ReturnType<typeof fixture>) => f.service.remove('line-a', { removeData: false, actor: 'admin' }) },
    { id: 'line-a', run: (f: ReturnType<typeof fixture>) => f.service.resetCredential('line-a', 'admin', 'admin') },
    { id: 'line-a', run: (f: ReturnType<typeof fixture>) => f.service.applyNodePolicy('line-a', 'admin') },
    { id: 'line-a', run: (f: ReturnType<typeof fixture>) => f.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin') },
  ];

  for (const action of actions) {
    const f = fixture();
    const beforeAudit = (f.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n;
    const beforeCredential = f.repo.credentials('line-a')[0]?.password;
    await f.gate.run(action.id, 'platform-migration', async () => {
      await assert.rejects(() => action.run(f), /platform-migration/);
    });
    assert.deepEqual(f.calls, [], `blocked ${action.id} operation reached Docker`);
    assert.equal(f.repo.get('line-a')?.imageTag, '5.0.4-24-minimal');
    assert.equal(f.repo.credentials('line-a')[0]?.password, beforeCredential);
    assert.equal(
      (f.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n,
      beforeAudit,
    );
    assert.equal(f.repo.get('line-new'), undefined);
  }
});

test('platform migration lease renders npm settings without recursively acquiring a public gate', async () => {
  const f = fixture();
  await f.gate.run('line-a', 'platform-migration', async (lease) => {
    const settings = f.service.renderNodeSettingsUnderLease('line-a', lease, 'npm');
    const match = settings.match(/nodesExcludes:\s*(\[[^\n]+\])/);
    assert.ok(match);
    const excludes = JSON.parse(match[1]!) as string[];
    assert.deepEqual(
      excludes.filter((path) => path.startsWith('tl-')),
      ['tl-device.js', 'tl-tag.js', 'tl-uplink.js'],
    );
    assert.equal(f.gate.current('line-a'), 'platform-migration');
  });
  assert.deepEqual(f.calls, []);
});

test('public start acquires one start lease and its under-lease primitive reuses it', async () => {
  const f = fixture();
  await f.service.start('line-a', 'admin');
  assert.deepEqual(f.calls, ['assertManaged:line-a', 'start:line-a']);
  assert.equal(f.gate.current('line-a'), undefined);
});

test('credential reset refuses an incompatible instance before any repository or configuration write', async () => {
  const f = fixture();
  const original = f.repo.credentials('line-a')[0]!.password;
  f.docker.assertRestartable = async () => { throw new Error('legacy runtime incompatible'); };
  await assert.rejects(f.service.resetCredential('line-a', 'admin', 'admin'), /隔离|重建/);
  assert.equal(f.repo.credentials('line-a')[0]!.password === original, true);
  assert.deepEqual(f.calls, []);
});

test('credential reset restores exact original settings and repository password after write or restart failure', async () => {
  for (const failAt of ['write', 'restart']) {
    const f = fixture();
    const original = f.repo.credentials('line-a')[0]!.password;
    const settings: string[] = [];
    let writes = 0, restarts = 0;
    f.docker.writeSettings = async (_id, value) => {
      settings.push(value); writes++;
      if (failAt === 'write' && writes === 1) throw new Error('fake write failure');
    };
    f.docker.restart = async () => {
      restarts++;
      if (failAt === 'restart' && restarts === 1) throw new Error('fake restart failure');
    };
    await assert.rejects(f.service.resetCredential('line-a', 'admin', 'admin'), /已恢复/);
    assert.equal(f.repo.credentials('line-a')[0]!.password === original, true);
    assert.equal(settings.at(-1) === 'original-settings-bytes', true);
    assert.equal(restarts, failAt === 'write' ? 1 : 2);
    const audit = f.db.prepare("SELECT result FROM audit WHERE action = 'reset-instance-credential'").all() as { result: string }[];
    assert.equal(audit.length, 1); assert.equal(audit[0]!.result, 'fail');
  }
});

test('failed credential compensation is explicit and never leaves the new repository password reported as success', async () => {
  const f = fixture();
  const original = f.repo.credentials('line-a')[0]!.password;
  f.docker.writeSettings = async () => { throw new Error('fake write unavailable'); };
  await assert.rejects(f.service.resetCredential('line-a', 'admin', 'admin'), /人工恢复/);
  assert.equal(f.repo.credentials('line-a')[0]!.password === original, true);
  const audit = f.db.prepare("SELECT result, detail FROM audit WHERE action = 'reset-instance-credential'").all() as { result: string; detail: string }[];
  assert.equal(audit.length, 1); assert.equal(audit[0]!.result, 'fail');
  assert.equal(audit[0]!.detail.includes(original), false);
});

test('credential reset returns its new password only after restart and authenticated readiness', async () => {
  const f = fixture();
  const result = await f.service.resetCredential('line-a', 'admin', 'admin');
  assert.equal(f.repo.credentials('line-a')[0]!.password === result, true);
  assert.deepEqual(f.calls, ['assertRestartable:line-a', 'writeSettings:line-a', 'restart:line-a', 'ready:line-a']);
});

test('credential reset of a stopped instance stays stopped and takes effect at next start', async () => {
  const f = fixture();
  f.docker.assertRestartable = async () => ({ settingsJs: 'original-settings-bytes', running: false });
  const result = await f.service.resetCredential('line-a', 'admin', 'admin');
  assert.equal(f.repo.credentials('line-a')[0]!.password === result, true);
  assert.deepEqual(f.calls, ['writeSettings:line-a']);
  const audit = f.db.prepare("SELECT detail FROM audit WHERE action = 'reset-instance-credential'").get() as { detail: string };
  assert.equal(audit.detail.includes('next-start'), true);
});

test('a running instance whose new credential is rejected restores the old account and rechecks it', async () => {
  const f = fixture();
  const original = f.repo.credentials('line-a')[0]!.password;
  let attempts = 0;
  f.adminRuntime.waitReady = async (_id, options) => {
    assert.equal(options.username === 'admin', true);
    attempts++;
    if (attempts === 1) throw new Error('fake authentication refused');
    assert.equal(f.repo.credentials('line-a')[0]!.password === original, true);
  };
  await assert.rejects(f.service.resetCredential('line-a', 'admin', 'admin'), /已恢复/);
  assert.equal(attempts, 2);
  assert.equal(f.repo.credentials('line-a')[0]!.password === original, true);
});

test('stopped credential compensation does not accidentally start the instance', async () => {
  const f = fixture();
  const original = f.repo.credentials('line-a')[0]!.password;
  f.docker.assertRestartable = async () => ({ settingsJs: 'original-settings-bytes', running: false });
  let attempts = 0;
  f.docker.writeSettings = async () => { if (++attempts === 1) throw new Error('fake write refused'); };
  await assert.rejects(f.service.resetCredential('line-a', 'admin', 'admin'), /已恢复/);
  assert.equal(attempts, 2);
  assert.equal(f.repo.credentials('line-a')[0]!.password === original, true);
  assert.deepEqual(f.calls, []);
});

test('credential reset compensates if recording its successful completion fails', async () => {
  const f = fixture();
  const original = f.repo.credentials('line-a')[0]!.password;
  f.db.exec(`CREATE TRIGGER fail_reset_success_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'reset-instance-credential' AND NEW.result = 'ok'
    BEGIN SELECT RAISE(FAIL, 'test audit failure'); END;`);
  await assert.rejects(f.service.resetCredential('line-a', 'admin', 'admin'), /已恢复/);
  assert.equal(f.repo.credentials('line-a')[0]!.password === original, true);
});

test('under-lease primitives reject fabricated and wrong-instance leases before Docker', async () => {
  const f = fixture();
  const fake = {
    instanceId: 'line-a',
    operation: 'start-instance',
  } as InstanceOperationLease;
  await assert.rejects(
    () => f.service.startUnderLease('line-a', fake, 'admin'),
    /lease.*invalid|invalid.*lease/i,
  );

  await f.gate.run('line-a', 'platform-migration', async (lease) => {
    await assert.rejects(
      () => f.service.stopUnderLease('line-b', lease, 'admin'),
      /line-b/,
    );
  });
  assert.deepEqual(f.calls, []);
});

test('under-lease primitives reject wrong-operation and expired leases before Docker', async () => {
  const f = fixture();
  let expired: InstanceOperationLease | undefined;
  await f.gate.run('line-a', 'start-instance', async (lease) => {
    expired = lease;
    await assert.rejects(
      () => f.service.stopUnderLease('line-a', lease, 'admin'),
      /cannot authorize/,
    );
  });
  assert.deepEqual(f.calls, []);

  assert.ok(expired);
  const expiredLease = expired;
  await assert.rejects(
    () => f.service.startUnderLease('line-a', expiredLease, 'admin'),
    /invalid|no longer active/,
  );
  assert.deepEqual(f.calls, []);
});

test('public same-image rebuild is gated and passes the complete persisted spec with immutable image id', async () => {
  const f = fixture();
  f.repo.bindPort('line-a', {
    hostPort: 30005, containerPort: 502, protocol: 'tcp', hostIp: '127.0.0.1', purpose: 'modbus',
  });
  let captured: Record<string, any> | undefined;
  (f.docker as unknown as { recreateInstance(input: Record<string, any>): Promise<void> })
    .recreateInstance = async (input) => {
      captured = input;
      f.calls.push(`recreate:${input.spec.id}:${input.running}:${input.imageId}`);
    };
  await f.service.recreateSameImage('line-a', 'admin');

  const recreated = f.calls.find((call) => call.startsWith('recreate:'));
  assert.equal(
    recreated,
    `recreate:line-a:true:sha256:${'a'.repeat(64)}`,
  );
  assert.deepEqual(f.calls.slice(-2), [recreated, 'ready:line-a']);
  assert.deepEqual(captured?.spec, {
    id: 'line-a', imageTag: '5.0.4-24-minimal', memoryMb: 512, cpus: 0.5,
    ports: [{
      hostPort: 30005, containerPort: 502, protocol: 'tcp',
      hostIp: '127.0.0.1', purpose: 'modbus',
    }],
    adminRoot: '/red/line-a/', ingestToken: 'ingest-token',
  });
  assert.equal(captured?.runtimeMode, 'legacy');
  assert.match(captured?.settingsJs ?? '', /\/red\/line-a\//);
  assert.equal(f.repo.get('line-a')?.imageTag, '5.0.4-24-minimal');
});

test('same-image rebuild preserves an originally stopped instance and does not wait for readiness', async () => {
  const f = fixture();
  (f.docker as unknown as {
    inspectMigrationRuntime: () => Promise<{ running: boolean; imageId: string; environment: string[] }>;
  }).inspectMigrationRuntime = async () => ({
    running: false, imageId: `sha256:${'b'.repeat(64)}`, environment: [],
  });

  await f.service.recreateSameImage('line-a', 'admin');
  assert.deepEqual(f.calls, [
    `assertImagePresent:sha256:${'b'.repeat(64)}`,
    `recreate:line-a:false:sha256:${'b'.repeat(64)}`,
  ]);
});

test('same-image rebuild compensates with the same immutable input and original running state', async () => {
  const f = fixture();
  let attempts = 0;
  (f.docker as unknown as {
    recreateInstance: (input: { spec: { id: string }; running: boolean; imageId: string }) => Promise<void>;
  }).recreateInstance = async (input) => {
    attempts += 1;
    f.calls.push(`recreate:${input.spec.id}:${input.running}:${input.imageId}`);
    if (attempts === 1) throw new Error('raw-token-must-not-escape');
  };

  await assert.rejects(
    () => f.service.recreateSameImage('line-a', 'admin'),
    (error: unknown) => {
      assert.match((error as Error).message, /恢复|rebuild/i);
      assert.doesNotMatch((error as Error).message, /raw-token/);
      return true;
    },
  );
  assert.equal(attempts, 2);
  assert.equal(f.calls.filter((call) => call === 'ready:line-a').length, 1);
  assert.equal(new Set(
    f.calls.filter((call) => call.startsWith('recreate:')),
  ).size, 1, 'compensation must reuse the exact captured immutable input');
});

test('same-image stopped rebuild failure compensates without starting or readiness probing', async () => {
  const f = fixture();
  (f.docker as unknown as {
    inspectMigrationRuntime: () => Promise<{ running: boolean; imageId: string; environment: string[] }>;
  }).inspectMigrationRuntime = async () => ({
    running: false, imageId: `sha256:${'c'.repeat(64)}`, environment: [],
  });
  let attempts = 0;
  (f.docker as unknown as { recreateInstance(): Promise<void> }).recreateInstance = async () => {
    attempts += 1;
    f.calls.push('recreate-stopped');
    if (attempts === 1) throw new Error('raw-secret');
  };

  await assert.rejects(() => f.service.recreateSameImage('line-a', 'admin'), /恢复/);
  assert.equal(attempts, 2);
  assert.equal(f.calls.some((call) => call.startsWith('start:') || call.startsWith('ready:')), false);
});

test('same-image rebuild plus compensation failure persists a manual fence without raw errors', async () => {
  const f = fixture(undefined, undefined);
  (f.docker as unknown as { recreateInstance(): Promise<void> }).recreateInstance = async () => {
    throw new Error('TLE_INGEST_TOKEN=raw-secret-must-not-escape');
  };

  await assert.rejects(
    () => f.service.recreateSameImage('line-a', 'admin'),
    (error: unknown) => {
      assert.match((error as Error).message, /人工处理/);
      assert.doesNotMatch((error as Error).message, /raw-secret|TLE_INGEST_TOKEN/);
      return true;
    },
  );

  assert.deepEqual(f.repo.nodeRuntime('line-a'), {
    mode: 'legacy', platformVersion: '',
    migrationState: 'manual_required', migrationError: 'compensation',
  });
  await assert.rejects(() => f.service.start('line-a', 'admin'), /manual_required/);
});

for (const terminal of ['committed', 'rolled_back'] as const) {
  test(`same-image double failure fences an exact clean ${terminal} journal`, async () => {
    const f = fixture(persistedPolicy(terminal));
    const txId = f.repo.nodeMigration('line-a')?.txId;
    assert.ok(txId);
    (f.docker as unknown as { recreateInstance(): Promise<void> }).recreateInstance = async () => {
      throw new Error('password=must-not-escape');
    };

    await assert.rejects(
      () => f.service.recreateSameImage('line-a', 'admin'),
      (error: unknown) => /人工处理/.test((error as Error).message)
        && !/must-not-escape|password/.test((error as Error).message),
    );

    assert.equal(f.repo.nodeMigration('line-a')?.txId, txId);
    assert.equal(f.repo.nodeMigration('line-a')?.phase, 'manual_required');
    assert.equal(f.repo.nodeMigration('line-a')?.error, 'compensation');
    assert.equal(f.repo.nodeRuntime('line-a')?.migrationState, 'manual_required');
  });
}

test('same-image double failure verifies the manual fence instead of swallowing a no-op repository write', async () => {
  const f = fixture(persistedPolicy('committed'));
  (f.docker as unknown as { recreateInstance(): Promise<void> }).recreateInstance = async () => {
    throw new Error('token=must-not-escape');
  };
  (f.repo as unknown as {
    fenceSameImageRebuildFailureExact(): void;
  }).fenceSameImageRebuildFailureExact = () => undefined;

  await assert.rejects(
    () => f.service.recreateSameImage('line-a', 'admin'),
    (error: unknown) => /未能持久化人工围栏/.test((error as Error).message)
      && !/must-not-escape|token=/.test((error as Error).message),
  );
  assert.equal(f.repo.nodeRuntime('line-a')?.migrationState, 'committed');
});

test('operator same-image rebuild records the operator, not the system, in the audit trail', async () => {
  const f = fixture();
  await f.service.recreateSameImage('line-a', 'ops-1');

  const audit = f.db.prepare(
    "SELECT actor, result, detail FROM audit WHERE action = 'same-image-rebuild' AND target = 'line-a'",
  ).all() as Array<{ actor: string; result: string; detail: string }>;
  assert.equal(audit.length, 1);
  assert.equal(audit[0]?.actor, 'ops-1');
  assert.equal(audit[0]?.result, 'ok');
  assert.deepEqual(JSON.parse(audit[0]!.detail), { reason: 'operator', running: true });
});

test('same-image rebuild refuses an unavailable original image before any mutation or manual fence', async () => {
  const f = fixture();
  (f.docker as unknown as { assertImagePresent(image: string): Promise<void> })
    .assertImagePresent = async (image) => {
      f.calls.push(`assertImagePresent:${image}`);
      throw new Error('registryAuth=raw-secret-must-not-escape');
    };

  await assert.rejects(
    () => f.service.recreateSameImage('line-a', 'ops-1'),
    (error: unknown) => {
      assert.ok(error instanceof ServiceError);
      assert.match(error.message, /未做任何改动/);
      assert.doesNotMatch(error.message, /raw-secret|registryAuth/);
      return true;
    },
  );

  assert.deepEqual(f.calls, [`assertImagePresent:sha256:${'a'.repeat(64)}`]);
  assert.deepEqual(f.repo.nodeRuntime('line-a'), {
    mode: 'legacy', platformVersion: '', migrationState: 'idle', migrationError: 'none',
  });
  assert.equal(
    (f.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action LIKE 'same-image-rebuild%'").get() as { n: number }).n,
    0,
  );
  await f.service.stop('line-a', 'ops-1');
  assert.ok(f.calls.includes('stop:line-a'), 'a refused rebuild leaves the instance operable');
});

test('rebuild route requires CSRF and per-instance operate permission and passes the operator as actor', async () => {
  const f = fixture();
  const guards: unknown[] = [];
  const app = Fastify({ logger: false });
  registerInstances(app, {
    config: { basePath: '' },
    service: f.service,
    guard: (_req: unknown, _reply: unknown, opts: unknown) => {
      guards.push(opts);
      return { username: 'ops-1', role: 'operator' };
    },
    users: { grantFor: () => undefined },
    fail: badRequest,
  } as unknown as HttpContext);
  try {
    const response = await app.inject({ method: 'POST', url: '/api/instances/line-a/rebuild' });
    assert.equal(response.statusCode, 204, response.body);
    assert.deepEqual(guards, [{ csrf: true, need: 'instance:operate', instance: 'line-a' }]);
    assert.ok(f.calls.includes(`recreate:line-a:true:sha256:${'a'.repeat(64)}`));
    const audit = f.db.prepare(
      "SELECT actor FROM audit WHERE action = 'same-image-rebuild' AND target = 'line-a'",
    ).get() as { actor: string };
    assert.equal(audit.actor, 'ops-1');
  } finally {
    await app.close();
    f.db.close();
  }
});

test('rebuild route performs nothing when the guard rejects the request or the service refuses it', async () => {
  const f = fixture();
  const app = Fastify({ logger: false });
  let allow = false;
  registerInstances(app, {
    config: { basePath: '' },
    service: f.service,
    guard: (_req: unknown, reply: { code(status: number): { send(body: unknown): void } }) => {
      if (allow) return { username: 'ops-1', role: 'operator' };
      reply.code(403).send({ error: '权限不足：instance:operate' });
      return undefined;
    },
    users: { grantFor: () => undefined },
    fail: badRequest,
  } as unknown as HttpContext);
  try {
    const denied = await app.inject({ method: 'POST', url: '/api/instances/line-a/rebuild' });
    assert.equal(denied.statusCode, 403);
    assert.equal(f.calls.length, 0);

    allow = true;
    (f.docker as unknown as { inspectMigrationRuntime(): Promise<never> }).inspectMigrationRuntime = async () => {
      throw new Error('TLE_INGEST_TOKEN=raw-secret-must-not-escape');
    };
    const refused = await app.inject({ method: 'POST', url: '/api/instances/line-a/rebuild' });
    assert.equal(refused.statusCode, 400);
    assert.doesNotMatch(refused.body, /raw-secret|TLE_INGEST_TOKEN/);
    assert.equal(f.calls.some((call) => call.startsWith('recreate:')), false);
    assert.equal(
      (f.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action LIKE 'same-image-rebuild%'").get() as { n: number }).n,
      0,
    );
  } finally {
    await app.close();
    f.db.close();
  }
});

test('platform migration lease reuses same-image under-lease primitive without nested gate acquisition', async () => {
  const f = fixture();
  await f.gate.run('line-a', 'platform-migration', async (lease) => {
    await f.service.recreateSameImageUnderLease('line-a', lease, 'environment-repair');
    assert.equal(f.gate.current('line-a'), 'platform-migration');
    assert.equal((f.db.prepare(
      "SELECT actor FROM audit WHERE action = 'same-image-rebuild' AND target = 'line-a'",
    ).get() as { actor: string }).actor, 'system');
    await assert.rejects(() => f.service.recreateSameImage('line-a', 'admin'), /platform-migration/);
  });
  assert.equal(f.calls.filter((call) => call.startsWith('recreate:')).length, 1);

  const fabricated = {
    instanceId: 'line-a', operation: 'platform-migration',
  } as InstanceOperationLease;
  await assert.rejects(
    () => f.service.recreateSameImageUnderLease(
      'line-a', fabricated, 'environment-repair',
    ),
    /lease.*invalid|invalid.*lease/i,
  );
});

test('repository-backed manual_required blocks every public service mutator before side effects', async () => {
  const actions = [
    (f: ReturnType<typeof fixture>) => f.service.start('line-a', 'admin'),
    (f: ReturnType<typeof fixture>) => f.service.stop('line-a', 'admin'),
    (f: ReturnType<typeof fixture>) => f.service.remove('line-a', { removeData: false, actor: 'admin' }),
    (f: ReturnType<typeof fixture>) => f.service.resetCredential('line-a', 'admin', 'admin'),
    (f: ReturnType<typeof fixture>) => f.service.applyNodePolicy('line-a', 'admin'),
    (f: ReturnType<typeof fixture>) => f.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin'),
  ];

  for (const run of actions) {
    const f = fixture(persistedPolicy('manual_required', 'state-inconsistent'));
    const beforeAudit = (f.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n;
    const beforeCredential = f.repo.credentials('line-a')[0]?.password;
    await assert.rejects(() => run(f), /manual_required\/state-inconsistent/);
    assert.deepEqual(f.calls, []);
    assert.ok(f.repo.get('line-a'));
    assert.equal(f.repo.get('line-a')?.imageTag, '5.0.4-24-minimal');
    assert.equal(f.repo.credentials('line-a')[0]?.password, beforeCredential);
    assert.equal(
      (f.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n,
      beforeAudit,
    );
  }
});

for (const state of ['idle', 'committed', 'rolled_back'] as const) {
  test(`public start remains usable in clean ${state}`, async () => {
    const f = fixture(persistedPolicy(state));
    await f.service.start('line-a', 'admin');
    assert.deepEqual(f.calls, ['assertManaged:line-a', 'start:line-a']);
    const audit = f.db.prepare(
      "SELECT result FROM audit WHERE action = 'start-instance' AND target = 'line-a'",
    ).get() as { result: string } | undefined;
    assert.equal(audit?.result, 'ok');
  });
}

test('clean pending_start_verification permits only the public start facade', async () => {
  const start = fixture(persistedPolicy('pending_start_verification'));
  await start.service.start('line-a', 'admin');
  assert.deepEqual(start.calls, ['assertManaged:line-a', 'start:line-a']);

  const blocked = [
    (f: ReturnType<typeof fixture>) => f.service.stop('line-a', 'admin'),
    (f: ReturnType<typeof fixture>) => f.service.remove('line-a', { removeData: false, actor: 'admin' }),
    (f: ReturnType<typeof fixture>) => f.service.resetCredential('line-a', 'admin', 'admin'),
    (f: ReturnType<typeof fixture>) => f.service.applyNodePolicy('line-a', 'admin'),
    (f: ReturnType<typeof fixture>) => f.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin'),
  ];
  for (const run of blocked) {
    const f = fixture(persistedPolicy('pending_start_verification'));
    const beforeAudit = (f.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n;
    await assert.rejects(() => run(f), /pending_start_verification\/none/);
    assert.deepEqual(f.calls, []);
    assert.equal(
      (f.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n,
      beforeAudit,
    );
  }
});

test('pending public start owns one start lease and delegates one exact internal start path', async () => {
  let completions = 0;
  const holder: { fixture?: ReturnType<typeof fixture> } = {};
  const completion = {
    completePendingStartUnderLease: async (
      id: string,
      lease: InstanceOperationLease,
      actor: string,
    ) => {
      completions += 1;
      assert.equal(actor, 'admin');
      assert.ok(holder.fixture);
      holder.fixture.gate.assertLease(lease, id, ['start-instance']);
      assert.equal(holder.fixture.gate.current(id), 'start-instance');
      await (holder.fixture.docker as unknown as { start(id: string): Promise<void> }).start(id);
      return { phase: 'committed' };
    },
  };
  const f = fixture(persistedPolicy('pending_start_verification'), completion);
  holder.fixture = f;

  await f.service.start('line-a', 'admin');

  assert.equal(completions, 1);
  assert.equal(f.calls.filter((call) => call === 'start:line-a').length, 1);
  assert.equal(f.gate.current('line-a'), undefined);
});

test('pending public start surfaces failed verification and does not report a successful start audit', async () => {
  const f = fixture(persistedPolicy('pending_start_verification'), {
    completePendingStartUnderLease: async () => ({ phase: 'rolled_back' }),
  });

  await assert.rejects(() => f.service.start('line-a', 'admin'), /保持停机/);

  assert.equal(
    (f.db.prepare(
      "SELECT COUNT(*) AS n FROM audit WHERE action = 'start-instance' AND result = 'ok'",
    ).get() as { n: number }).n,
    0,
  );
  assert.equal(f.gate.current('line-a'), undefined);
});

test('start recreates a missing managed container from the persisted instance record', async () => {
  const f = fixture();
  f.docker.assertManaged = async () => {
    throw Object.assign(new Error('container missing'), { statusCode: 404 });
  };
  (f.docker.raw as unknown as {
    getImage: () => { inspect: () => Promise<{ Id: string }> };
  }).getImage = () => ({ inspect: async () => ({ Id: `sha256:${'b'.repeat(64)}` }) });

  await f.service.start('line-a', 'admin');

  assert.ok(f.calls.some((call) => call.startsWith('recreate:line-a:true:sha256:')));
  assert.ok(f.calls.includes('ready:line-a'));
  assert.equal(
    (f.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'start-instance' AND result = 'ok'").get() as { n: number }).n,
    1,
  );
});

/** After a restore on another host the record and data directory exist, the container does not. */
function restoredFixture(images: string[]) {
  const f = fixture();
  const missing = () => Object.assign(new Error('no such container: tle-nr-line-a'), { statusCode: 404 });
  f.docker.assertManaged = async (id: string) => { f.calls.push(`assertManaged:${id}`); throw missing(); };
  (f.docker.raw as unknown as { getImage: (ref: string) => { inspect: () => Promise<{ Id: string }> } }).getImage = ref => ({
    inspect: async () => {
      if (!images.some(tag => ref.endsWith(`:${tag}`))) throw Object.assign(new Error(`(HTTP code 404) no such image - No such image: ${ref}`), { statusCode: 404 });
      return { Id: `sha256:${'b'.repeat(64)}` };
    },
  });
  return f;
}
const auditOf = (f: ReturnType<typeof fixture>, action: string) =>
  f.db.prepare('SELECT result, detail FROM audit WHERE action = ? AND target = ?').all(action, 'line-a') as { result: string; detail: string | null }[];

test('start of a restored instance names the missing image and the way out instead of a raw Docker error', async () => {
  const f = restoredFixture([]);
  await assert.rejects(() => f.service.start('line-a', 'admin'), (error: Error) => {
    assert.match(error.message, /nodered\/node-red:5\.0\.4-24-minimal/);
    assert.match(error.message, /docker pull/); assert.match(error.message, /升级/);
    assert.doesNotMatch(error.message, /HTTP code/);
    return true;
  });
  assert.equal(f.calls.some(call => /^(?:recreate|create|remove|start):/.test(call)), false);
  assert.deepEqual(auditOf(f, 'start-instance'), []);
});

const policyDenied = () => Object.assign(new Error('(HTTP code 403) unexpected - Docker operation denied by instance isolation policy '), { statusCode: 403 });

test('a rebuild the policy proxy refuses after a restore says which service to restart', async () => {
  // Restore swaps the instances directory; a proxy started before it still has the old one mounted and refuses
  const start = restoredFixture(['5.0.4-24-minimal']);
  (start.docker as unknown as { recreateInstance: () => Promise<void> }).recreateInstance = async () => { throw policyDenied(); };
  await assert.rejects(() => start.service.start('line-a', 'admin'), (error: Error) => {
    assert.match(error.message, /docker compose restart docker-proxy/); assert.match(error.message, /HTTP code 403/);
    return true;
  });
  assert.deepEqual(auditOf(start, 'start-instance'), []);

  const upgrade = restoredFixture(['5.1.0-24-minimal']);
  (upgrade.docker as unknown as { createInstance: () => Promise<void> }).createInstance = async () => { throw policyDenied(); };
  await assert.rejects(() => upgrade.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin'), /docker compose restart docker-proxy/);
  assert.equal(upgrade.repo.get('line-a')?.imageTag, '5.0.4-24-minimal');
});

test('a restored instance without a container can be upgraded directly to an image this host has', async () => {
  const f = restoredFixture(['5.1.0-24-minimal']);
  const result = await f.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin');
  assert.deepEqual(result, { from: '5.0.4-24-minimal', to: '5.1.0-24-minimal', rolledBack: false });
  assert.ok(f.calls.includes('create:line-a:legacy')); assert.ok(f.calls.includes('start:line-a'));
  assert.equal(f.repo.get('line-a')?.imageTag, '5.1.0-24-minimal');
  assert.equal(auditOf(f, 'upgrade-instance-image')[0]?.result, 'ok');
});

test('a failed upgrade of a missing container removes the half-made one and keeps the record for another try', async () => {
  const f = restoredFixture(['5.1.0-24-minimal']);
  let creates = 0;
  (f.docker as unknown as { createInstance: () => Promise<void> }).createInstance = async () => { creates += 1; throw new Error('port is already allocated'); };
  await assert.rejects(() => f.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin'), (error: Error) => {
    assert.match(error.message, /port is already allocated/); assert.match(error.message, /数据目录/);
    assert.doesNotMatch(error.message, /已回滚|照常运行/);
    return true;
  });
  assert.equal(creates, 1, 'there is no previous container to put back');
  assert.equal(f.calls.at(-1), 'remove:line-a');
  assert.equal(f.repo.get('line-a')?.imageTag, '5.0.4-24-minimal');
  assert.equal(auditOf(f, 'upgrade-instance-image')[0]?.result, 'fail');
});

test('upgrade still refuses a same-named container that belongs to someone else', async () => {
  const f = fixture();
  f.docker.assertManaged = async () => { throw new Error('不受本平台管理，拒绝操作'); };
  await assert.rejects(() => f.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin'), /不受本平台管理/);
  assert.equal(f.calls.some(call => call.startsWith('remove:')), false);
});

test('image upgrade and rollback both preserve the explicitly persisted npm runtime mode', async () => {
  const success = fixture();
  success.db.prepare("UPDATE instance SET node_runtime_mode = 'npm' WHERE id = 'line-a'").run();
  await success.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin');
  assert.ok(success.calls.includes('create:line-a:npm'));

  const rollback = fixture();
  rollback.db.prepare("UPDATE instance SET node_runtime_mode = 'npm' WHERE id = 'line-a'").run();
  let creates = 0;
  (rollback.docker as unknown as {
    createInstance: (input: { id: string }, settings: string, mode: string) => Promise<void>;
  }).createInstance = async (input, _settings, mode) => {
    rollback.calls.push(`create:${input.id}:${mode}`);
    creates += 1;
    if (creates === 1) throw new Error('new image failed');
  };
  await assert.rejects(
    () => rollback.service.upgradeImage('line-a', '5.1.0-24-minimal', 'admin'),
    /已回滚/,
  );
  assert.deepEqual(
    rollback.calls.filter((call) => call.startsWith('create:')),
    ['create:line-a:npm', 'create:line-a:npm'],
  );
});

type BootstrapFailure =
  | 'image'
  | 'image-probe'
  | 'trust'
  | 'data'
  | 'create'
  | 'start'
  | 'readiness'
  | 'install'
  | 'node-set'
  | 'on-disk';

function json(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function writeInstalledFiles(root: string, id: string, corruptLock: boolean): void {
  const instance = join(root, id);
  const edgePath = `node_modules/${PLATFORM_NODE_PACKAGE.name}`;
  const commonPath = `node_modules/${PLATFORM_COMMON_PACKAGE.name}`;
  json(join(instance, 'package.json'), {
    dependencies: { [PLATFORM_NODE_PACKAGE.name]: PLATFORM_NODE_PACKAGE.version },
  });
  json(join(instance, 'package-lock.json'), {
    lockfileVersion: 3,
    packages: {
      '': { dependencies: { [PLATFORM_NODE_PACKAGE.name]: PLATFORM_NODE_PACKAGE.version } },
      [edgePath]: {
        version: PLATFORM_NODE_PACKAGE.version,
        integrity: corruptLock ? 'sha512-corrupt' : PLATFORM_NODE_PACKAGE.integrity,
        dependencies: { [PLATFORM_COMMON_PACKAGE.name]: PLATFORM_COMMON_PACKAGE.version },
      },
      [commonPath]: {
        version: PLATFORM_COMMON_PACKAGE.version,
        integrity: PLATFORM_COMMON_PACKAGE.integrity,
      },
    },
  });
  json(join(instance, edgePath, 'package.json'), {
    name: PLATFORM_NODE_PACKAGE.name,
    version: PLATFORM_NODE_PACKAGE.version,
    dependencies: { [PLATFORM_COMMON_PACKAGE.name]: PLATFORM_COMMON_PACKAGE.version },
    'node-red': { nodes: Object.fromEntries(PLATFORM_NODE_TYPES.map((type) => [type, `${type}.js`])) },
  });
  json(join(instance, commonPath, 'package.json'), {
    name: PLATFORM_COMMON_PACKAGE.name,
    version: PLATFORM_COMMON_PACKAGE.version,
  });
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

async function bootstrapFixture(options: {
  failure?: BootstrapFailure;
  residuals?: Array<'container' | 'network' | 'data'>;
} = {}) {
  const base = mkdtempSync(join(tmpdir(), 'tle-bootstrap-service-'));
  const instanceDataRoot = join(base, 'instances');
  mkdirSync(instanceDataRoot, { recursive: true });
  const flowPath = join(instanceDataRoot, 'line-existing', 'flows.json');
  json(flowPath, [{ id: 'existing-flow', type: 'tab' }]);
  const initialFlowHash = sha256(flowPath);
  const seedPath = join(base, 'npm-seed', 'platform-seed.tgz');
  mkdirSync(dirname(seedPath), { recursive: true });
  writeFileSync(seedPath, 'global-seed-must-survive');

  const db = openDb(':memory:');
  const repo = new InstanceRepo(db, deriveKey('bootstrap-service-test', 'instance'));
  const events: string[] = [];
  let containerPresent = false;

  const healthyNodeSets = PLATFORM_NODE_TYPES.map((type) => ({
    id: type,
    name: type,
    module: PLATFORM_NODE_PACKAGE.name,
    version: PLATFORM_NODE_PACKAGE.version,
    types: [type],
    enabled: true,
    err: '',
    local: false,
  }));
  const server = createServer((req, res) => {
    if (req.url?.endsWith('/auth/token')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"access_token":"test-token"}');
      return;
    }
    if (req.method === 'POST' && req.url?.endsWith('/nodes')) {
      events.push('install');
      if (options.failure === 'install') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"code":"install_failed","detail":"opaque-secret-value"}');
        return;
      }
      const nodes = options.failure === 'node-set' ? healthyNodeSets.slice(0, 2) : healthyNodeSets;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        name: PLATFORM_NODE_PACKAGE.name,
        version: PLATFORM_NODE_PACKAGE.version,
        nodes,
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const docker = {
    raw: {},
    imageRepo: 'nodered/node-red',
    imageRef: (tag: string) => `nodered/node-red:${tag}`,
    assertImagePresent: async (image: string) => {
      events.push(`image:${image}`);
      if (options.failure === 'image') {
        throw new Error(
          `本机没有镜像 ${image}，无法创建实例。\n`
          + `有外网的机器：docker pull ${image}\n`
          + `现场无外网：在有网机器上 docker pull 后 docker save ${image} -o image.tar，`
          + '拷到现场执行 docker load -i image.tar',
        );
      }
      if (options.failure === 'image-probe') {
        throw new Error('registry authorization token=opaque-secret-value');
      }
    },
    assertBootstrapResourcesAbsent: async () => { events.push('resources-absent'); },
    prepareBootstrapDataDir: async (id: string, txId: string) => {
      events.push(`data:${txId}`);
      if (options.failure === 'data') throw new Error('opaque-secret-value');
      writeInstalledFiles(instanceDataRoot, id, options.failure === 'on-disk');
    },
    createBootstrapInstance: async (_spec: unknown, _settings: string, txId: string) => {
      events.push(`create:${txId}`);
      if (options.failure === 'create') throw new Error('opaque-secret-value');
      containerPresent = true;
    },
    start: async () => {
      events.push('start');
      if (options.failure === 'start') throw new Error('opaque-secret-value');
    },
    cleanupBootstrap: async (_id: string, txId: string) => {
      events.push(`cleanup:${txId}`);
      if ((options.residuals?.length ?? 0) === 0) containerPresent = false;
      return { residuals: options.residuals ?? [] };
    },
    list: async () => containerPresent
      ? [{ id: 'line-new', state: 'running', running: true }]
      : [],
  } as unknown as DockerClient;
  const adminRuntime: InstanceAdminRuntime = {
    target: () => ({
      upstream: `http://127.0.0.1:${address.port}`,
      adminRoot: '/red/line-new/',
      username: 'admin',
      password: 'admin-password',
    }),
    waitReady: async () => {
      events.push('readiness');
      if (options.failure === 'readiness') throw new Error('opaque-secret-value');
    },
  };
  const barrier: PlatformNodeOperationBarrier = {
    reach: async (event) => {
      assert.ok(repo.nodeMigration(event.instanceId));
      events.push(`barrier:${event.txId}:${event.phase}:${event.boundary}`);
    },
  };
  const platformPackages = {
    verifyForInstall: () => {
      events.push('trust');
      if (options.failure === 'trust') throw new Error('opaque-secret-value');
      return { meta: { integrity: PLATFORM_NODE_PACKAGE.integrity } };
    },
  };
  const gate = new InstanceOperationGate(new InstanceRepositoryOperationPolicy(repo));
  const service = new InstanceService({
    db,
    repo,
    docker,
    gate,
    adminRuntime,
    instanceDataRoot,
    platformPackages: platformPackages as never,
    barrier,
    basePath: '',
    portRange: { min: 30_000, max: 30_100 },
    allowedImageTags: ['5.0.4-24-minimal'],
    probeHostPorts: false,
    readHostStats: async () => ({
      cpuCount: 4, loadPercent: 1, memTotalMb: 4096, memUsedMb: 512,
      memPercent: 12.5, memReliable: true, diskTotalGb: 100, diskUsedGb: 10,
      diskPercent: 10, uptimeSec: 100,
    }),
    palettePolicy: () => ({
      allowInstall: true, allowList: [], denyList: ['*'], catalogues: [],
    }),
  });
  const initialLedgerCounts = {
    devices: (db.prepare('SELECT COUNT(*) AS n FROM field_device').get() as { n: number }).n,
    tags: (db.prepare('SELECT COUNT(*) AS n FROM field_tag').get() as { n: number }).n,
  };
  return {
    base, db, repo, service, docker, events, flowPath, initialFlowHash, seedPath, initialLedgerCounts,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function assertNoSyntheticWrites(f: Awaited<ReturnType<typeof bootstrapFixture>>): void {
  assert.equal(sha256(f.flowPath), f.initialFlowHash);
  assert.deepEqual({
    devices: (f.db.prepare('SELECT COUNT(*) AS n FROM field_device').get() as { n: number }).n,
    tags: (f.db.prepare('SELECT COUNT(*) AS n FROM field_tag').get() as { n: number }).n,
  }, f.initialLedgerCounts);
  assert.equal(readFileSync(f.seedPath, 'utf8'), 'global-seed-must-survive');
}

test('missing bootstrap image fails before instance row token data or Docker resource side effects', async () => {
  const f = await bootstrapFixture({ failure: 'image' });
  try {
    await assert.rejects(
      () => f.service.create(newInstance),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.match(error.message, /本机没有镜像 nodered\/node-red:5\.0\.4-24-minimal/);
        assert.match(error.message, /docker pull nodered\/node-red:5\.0\.4-24-minimal/);
        assert.match(error.message, /docker load -i image\.tar/);
        return true;
      },
    );

    assert.deepEqual(f.events, ['image:nodered/node-red:5.0.4-24-minimal']);
    assert.equal(f.repo.get('line-new'), undefined);
    assert.equal(f.repo.ingestToken('line-new'), undefined);
    assert.equal(f.repo.nodeMigration('line-new'), undefined);
    assert.equal(existsSync(join(f.base, 'instances', 'line-new')), false);
    const audit = f.db.prepare(
      "SELECT detail FROM audit WHERE action = 'create-instance' AND target = 'line-new' AND result = 'fail'",
    ).get() as { detail: string } | undefined;
    assert.deepEqual(JSON.parse(audit?.detail ?? '{}'), { code: 'preflight', reason: 'image' });
    assert.doesNotMatch(audit?.detail ?? '', /docker|image\.tar|opaque-secret-value/);
    assertNoSyntheticWrites(f);
  } finally {
    await f.close();
  }
});

test('unexpected image preflight errors never expose raw external details', async () => {
  const f = await bootstrapFixture({ failure: 'image-probe' });
  try {
    await assert.rejects(
      () => f.service.create(newInstance),
      (error: unknown) => {
        assert.ok(error instanceof ServiceError);
        assert.match(error.message, /镜像 nodered\/node-red:5\.0\.4-24-minimal 预检未通过/);
        assert.doesNotMatch(error.message, /authorization|token|opaque-secret-value/);
        return true;
      },
    );
    assert.deepEqual(f.events, ['image:nodered/node-red:5.0.4-24-minimal']);
    const audit = f.db.prepare(
      "SELECT detail FROM audit WHERE action = 'create-instance' AND target = 'line-new' AND result = 'fail'",
    ).get() as { detail: string } | undefined;
    assert.deepEqual(JSON.parse(audit?.detail ?? '{}'), { code: 'preflight', reason: 'image' });
    assert.doesNotMatch(audit?.detail ?? '', /authorization|token|opaque-secret-value/);
  } finally {
    await f.close();
  }
});

test('new instance accepts an explicit editor password without returning or auditing it', async () => {
  const f = await bootstrapFixture();
  const password = 'Fixture-editor-pass-2026';
  try {
    const created = await f.service.create({ ...newInstance, editorPassword: password } as CreateInstanceInput);
    assert.equal(f.repo.credentials('line-new')[0]?.password === password, true);
    assert.equal(JSON.stringify(created).includes(password), false);
    assert.equal(JSON.stringify(f.db.prepare('SELECT * FROM audit').all()).includes(password), false);
  } finally { await f.close(); }
});

test('invalid explicit editor passwords fail before instance or Docker side effects', async () => {
  for (const editorPassword of ['', 'short', 'a'.repeat(73), '密'.repeat(25), 123, null]) {
    const f = await bootstrapFixture();
    try {
      await assert.rejects(() => f.service.create({ ...newInstance, editorPassword } as unknown as CreateInstanceInput), /编辑器口令/);
      assert.equal(f.repo.get('line-new'), undefined);
      assert.equal(f.events.length, 0);
    } finally { await f.close(); }
  }
});

test('concurrent instance creation cannot double reserve remaining host capacity', async () => {
  const f = await bootstrapFixture();
  try {
    const results = await Promise.allSettled([
      f.service.create({ ...newInstance, cpus: 2.5 }),
      f.service.create({ ...newInstance, id: 'line-other', cpus: 2.5 }),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = results.find(result => result.status === 'rejected');
    assert.ok(rejected?.status === 'rejected' && /CPU 预算/.test(String(rejected.reason)));
    assert.equal(f.repo.list().length, 1);
  } finally { await f.close(); }
});

test('new instance returns only after npm install Admin health and host files are committed', async () => {
  const f = await bootstrapFixture();
  try {
    const created = await f.service.create(newInstance);
    assert.equal(created.id, 'line-new');
    assert.deepEqual(f.repo.nodeRuntime('line-new'), {
      mode: 'npm', platformVersion: '0.0.1', migrationState: 'committed', migrationError: 'none',
    });
    assert.equal(f.repo.nodeMigration('line-new')?.phase, 'committed');
    const txId = f.repo.nodeMigration('line-new')?.txId;
    assert.ok(txId);
    assert.deepEqual(f.events, [
      'image:nodered/node-red:5.0.4-24-minimal',
      'trust',
      'resources-absent',
      `barrier:${txId}:preparing:after-phase-persist`,
      `data:${txId}`,
      `create:${txId}`,
      `barrier:${txId}:preparing:after-container-create`,
      'start',
      'readiness',
      'install',
    ]);
    const audit = f.db.prepare(
      "SELECT result FROM audit WHERE action = 'commit-node-migration' AND target = 'line-new'",
    ).get() as { result: string } | undefined;
    assert.equal(audit?.result, 'ok');
    assertNoSyntheticWrites(f);
  } finally {
    await f.close();
  }
});

const expectedBootstrapBoundary = {
  data: 'prepare-data',
  create: 'create-container',
  start: 'start-container',
  readiness: 'wait-admin',
  install: 'install-module',
  'node-set': 'verify-module',
  'on-disk': 'verify-files',
} as const;

for (const failure of [
  'trust', 'data', 'create', 'start', 'readiness', 'install', 'node-set', 'on-disk',
] as const) {
  test(`bootstrap ${failure} failure compensates before deleting row and token`, async () => {
    const f = await bootstrapFixture({ failure });
    try {
      await assert.rejects(
        () => f.service.create(newInstance),
        (error: unknown) => {
          assert.ok(error instanceof ServiceError);
          assert.doesNotMatch(error.message, /opaque-secret-value|admin-password|test-token/);
          if (failure !== 'trust') {
            assert.match(error.message,
              new RegExp(`\\b${expectedBootstrapBoundary[failure]}\\b`));
          }
          return true;
        },
      );
      assert.equal(f.repo.get('line-new'), undefined);
      assert.equal(f.repo.ingestToken('line-new'), undefined);
      if (failure === 'trust') assert.ok(!f.events.some((event) => event.startsWith('cleanup:')));
      else {
        const cleanup = f.events.find((event) => event.startsWith('cleanup:'));
        const preparing = f.events.find((event) => event.startsWith('barrier:'));
        const txId = preparing?.split(':')[1];
        assert.ok(txId);
        assert.equal(cleanup, `cleanup:${txId}`);
      }
      const audit = f.db.prepare(
        "SELECT detail FROM audit WHERE action = 'create-instance' AND target = 'line-new' AND result = 'fail'",
      ).get() as { detail: string } | undefined;
      assert.ok(audit);
      assert.doesNotMatch(audit.detail, /opaque-secret-value|admin-password|test-token/);
      assertNoSyntheticWrites(f);
    } finally {
      await f.close();
    }
  });
}

test('bootstrap failure never returns HTTP 201 from the public create route', async () => {
  const f = await bootstrapFixture({ failure: 'start' });
  const app = Fastify({ logger: false });
  registerInstances(app, {
    config: { basePath: '' },
    service: f.service,
    guard: () => ({ username: 'admin', role: 'admin' }),
    users: { grantFor: () => undefined },
    fail: badRequest,
  } as unknown as HttpContext);
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/instances',
      payload: { ...newInstance, actor: undefined },
    });
    assert.equal(response.statusCode, 400);
    assert.notEqual(response.statusCode, 201);
    assert.equal(f.repo.get('line-new'), undefined);
  } finally {
    await app.close();
    await f.close();
  }
});

for (const residual of ['container', 'network', 'data'] as const) {
  test(`bootstrap compensation retains traceable manual_required for ${residual} residual`, async () => {
    const f = await bootstrapFixture({ failure: 'start', residuals: [residual] });
    try {
      await assert.rejects(
        () => f.service.create(newInstance),
        (error: unknown) => {
          assert.ok(error instanceof BootstrapCompensationError);
          assert.deepEqual(error.residuals, [residual]);
          assert.doesNotMatch(error.message, /opaque-secret-value|admin-password|test-token/);
          return true;
        },
      );
      assert.ok(f.repo.get('line-new'));
      assert.deepEqual(f.repo.nodeRuntime('line-new'), {
        mode: 'npm', platformVersion: '',
        migrationState: 'manual_required', migrationError: 'compensation',
      });
      assert.equal(f.repo.nodeMigration('line-new')?.phase, 'manual_required');
      const audit = f.db.prepare(
        "SELECT detail FROM audit WHERE action = 'bootstrap-compensation' AND target = 'line-new'",
      ).get() as { detail: string };
      assert.deepEqual(JSON.parse(audit.detail), { code: 'compensation', residuals: [residual] });
      assert.doesNotMatch(audit.detail, /opaque-secret-value|admin-password|test-token/);
      assertNoSyntheticWrites(f);
    } finally {
      await f.close();
    }
  });
}

test('late exact-label Docker residuals retain the bootstrap row as manual_required', async () => {
  const f = await bootstrapFixture({
    failure: 'start',
    residuals: ['container', 'network'],
  });
  try {
    await assert.rejects(
      () => f.service.create(newInstance),
      (error: unknown) => {
        assert.ok(error instanceof BootstrapCompensationError);
        assert.deepEqual(error.residuals, ['container', 'network']);
        return true;
      },
    );
    assert.ok(f.repo.get('line-new'));
    assert.deepEqual(f.repo.nodeRuntime('line-new'), {
      mode: 'npm', platformVersion: '',
      migrationState: 'manual_required', migrationError: 'compensation',
    });
  } finally {
    await f.close();
  }
});

function seedInterruptedBootstrap(f: Awaited<ReturnType<typeof bootstrapFixture>>, id: string): void {
  f.repo.createWithNodeMigration(
    {
      ...record(id),
      adminRoot: `/red/${id}/`,
      nodeRuntimeMode: 'npm',
    },
    [],
    [{ username: 'admin', password: 'recovery-password', permissions: '*' }],
    {
      instanceId: id,
      txId: `tx-recover-${id}`,
      operationKind: 'bootstrap',
      phase: 'preparing',
      originalRunning: false,
      stagedBefore: false,
      modeBefore: 'npm',
      imageIdBefore: 'nodered/node-red:5.0.4-24-minimal',
      targetIntegrity: PLATFORM_NODE_PACKAGE.integrity,
      checkpointDir: '',
      snapshot: { version: 1, kind: 'bootstrap' },
      actor: 'admin',
    },
  );
  f.repo.setIngestToken(id, 'recovery-ingest-token');
}

test('startup recovery selects interrupted bootstrap journals and awaits verified cleanup', async () => {
  const f = await bootstrapFixture();
  try {
    seedInterruptedBootstrap(f, 'line-recover');
    const recovered = await f.service.recoverInterruptedBootstraps();
    assert.deepEqual(recovered, [{ instanceId: 'line-recover', residuals: [] }]);
    assert.equal(f.repo.get('line-recover'), undefined);
    assert.equal(f.repo.ingestToken('line-recover'), undefined);
    assert.ok(f.events.some((event) => event === 'cleanup:tx-recover-line-recover'));
  } finally {
    await f.close();
  }
});

test('startup recovery preserves manual_required when verified cleanup reports residuals', async () => {
  const f = await bootstrapFixture({ residuals: ['network'] });
  try {
    seedInterruptedBootstrap(f, 'line-recover');
    const recovered = await f.service.recoverInterruptedBootstraps();
    assert.deepEqual(recovered, [{ instanceId: 'line-recover', residuals: ['network'] }]);
    assert.deepEqual(f.repo.nodeRuntime('line-recover'), {
      mode: 'npm', platformVersion: '',
      migrationState: 'manual_required', migrationError: 'compensation',
    });
    assert.equal(f.repo.ingestToken('line-recover'), 'recovery-ingest-token');
  } finally {
    await f.close();
  }
});

test('startup recovery leaves a projection-mismatch manual bootstrap untouched', async () => {
  const f = await bootstrapFixture();
  try {
    seedInterruptedBootstrap(f, 'line-recover');
    f.db.prepare(
      "UPDATE instance SET node_migration_state = 'verifying', node_migration_error = 'verification' WHERE id = ?",
    ).run('line-recover');
    // Startup constructor reconciliation makes both authoritative rows manual_required.
    new InstanceRepo(f.db, deriveKey('bootstrap-service-test', 'instance'));
    const before = f.repo.nodeMigration('line-recover');
    const cleanupBefore = f.events.filter((event) => event.startsWith('cleanup:')).length;

    assert.deepEqual(await f.service.recoverInterruptedBootstraps(), []);
    assert.deepEqual(f.repo.nodeMigration('line-recover'), before);
    assert.ok(f.repo.get('line-recover'));
    assert.equal(
      f.events.filter((event) => event.startsWith('cleanup:')).length,
      cleanupBefore,
    );
  } finally {
    await f.close();
  }
});

test('startup recovery leaves rolled_back_dirty bootstrap evidence untouched', async () => {
  const f = await bootstrapFixture();
  try {
    seedInterruptedBootstrap(f, 'line-recover');
    f.repo.updateNodeMigration('line-recover', 'rolled_back_dirty', 'rollback');
    const before = f.repo.nodeMigration('line-recover');
    const cleanupBefore = f.events.filter((event) => event.startsWith('cleanup:')).length;

    assert.deepEqual(await f.service.recoverInterruptedBootstraps(), []);
    assert.deepEqual(f.repo.nodeMigration('line-recover'), before);
    assert.ok(f.repo.get('line-recover'));
    assert.equal(
      f.events.filter((event) => event.startsWith('cleanup:')).length,
      cleanupBefore,
    );
  } finally {
    await f.close();
  }
});

test('startup recovery leaves pending_start_verification bootstrap evidence untouched', async () => {
  const f = await bootstrapFixture();
  try {
    seedInterruptedBootstrap(f, 'line-recover');
    f.repo.updateNodeMigration('line-recover', 'pending_start_verification');
    const before = f.repo.nodeMigration('line-recover');

    assert.deepEqual(await f.service.recoverInterruptedBootstraps(), []);
    assert.deepEqual(f.repo.nodeMigration('line-recover'), before);
    assert.ok(f.repo.get('line-recover'));
  } finally {
    await f.close();
  }
});

test('successful bootstrap relies on the atomic commit audit and is not undone by a later create audit', async () => {
  const f = await bootstrapFixture();
  try {
    f.db.exec(`CREATE TRIGGER reject_nonatomic_create_success BEFORE INSERT ON audit
      WHEN NEW.action = 'create-instance' AND NEW.result = 'ok'
      BEGIN SELECT RAISE(ABORT, 'non-atomic create success rejected'); END;`);
    await assert.doesNotReject(() => f.service.create(newInstance));
    assert.equal(f.repo.nodeRuntime('line-new')?.migrationState, 'committed');
    assert.equal(
      (f.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'commit-node-migration'").get() as { n: number }).n,
      1,
    );
  } finally {
    await f.close();
  }
});

test('a final instance-view read failure is compensated before bootstrap commit', async () => {
  const f = await bootstrapFixture();
  try {
    (f.docker as unknown as { list: () => Promise<never> }).list = async () => {
      throw new Error('opaque-secret-value');
    };
    await assert.rejects(() => f.service.create(newInstance), /已完成补偿清理/);
    assert.equal(f.repo.get('line-new'), undefined);
    const audit = f.db.prepare(
      "SELECT detail FROM audit WHERE action = 'create-instance' AND result = 'fail'",
    ).get() as { detail: string };
    assert.doesNotMatch(audit.detail, /opaque-secret-value/);
  } finally {
    await f.close();
  }
});

test('clean compensation keeps the row when its trace audit cannot commit', async () => {
  const f = await bootstrapFixture({ failure: 'data' });
  try {
    f.db.exec(`CREATE TRIGGER reject_compensated_create_audit BEFORE INSERT ON audit
      WHEN NEW.action = 'create-instance' AND NEW.result = 'fail'
      BEGIN SELECT RAISE(ABORT, 'compensated create audit rejected'); END;`);
    await assert.rejects(
      () => f.service.create(newInstance),
      (error: unknown) => {
        assert.ok(error instanceof BootstrapCompensationError);
        assert.deepEqual(error.residuals, []);
        assert.doesNotMatch(error.message, /compensated create audit rejected|opaque-secret-value/);
        return true;
      },
    );
    assert.ok(f.repo.get('line-new'));
    assert.deepEqual(f.repo.nodeRuntime('line-new'), {
      mode: 'npm', platformVersion: '',
      migrationState: 'manual_required', migrationError: 'compensation',
    });
    assert.equal(
      (f.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'create-instance' AND result = 'fail'").get() as { n: number }).n,
      0,
    );
  } finally {
    await f.close();
  }
});

test('residual compensation commits manual_required and its trace audit atomically', async () => {
  const f = await bootstrapFixture({ failure: 'start', residuals: ['network'] });
  try {
    f.db.exec(`CREATE TRIGGER reject_residual_audit BEFORE INSERT ON audit
      WHEN NEW.action = 'bootstrap-compensation'
      BEGIN SELECT RAISE(ABORT, 'residual audit rejected'); END;`);
    await assert.rejects(
      () => f.service.create(newInstance),
      (error: unknown) => {
        assert.ok(error instanceof BootstrapCompensationError);
        assert.deepEqual(error.residuals, ['network']);
        assert.doesNotMatch(error.message, /residual audit rejected|opaque-secret-value/);
        return true;
      },
    );
    assert.deepEqual(f.repo.nodeRuntime('line-new'), {
      mode: 'npm', platformVersion: '',
      migrationState: 'manual_required', migrationError: 'compensation',
    });
    assert.equal(
      (f.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'bootstrap-compensation'").get() as { n: number }).n,
      0,
    );
  } finally {
    await f.close();
  }
});

test('audit-finalization failure reaches HTTP only as a controlled redacted compensation error', async () => {
  const f = await bootstrapFixture({ failure: 'data' });
  const app = Fastify({ logger: false });
  f.db.exec(`CREATE TRIGGER reject_http_compensation_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'create-instance' AND NEW.result = 'fail'
    BEGIN SELECT RAISE(ABORT, 'opaque-db-finalization-secret'); END;`);
  registerInstances(app, {
    config: { basePath: '' },
    service: f.service,
    guard: () => ({ username: 'admin', role: 'admin' }),
    users: { grantFor: () => undefined },
    fail: badRequest,
  } as unknown as HttpContext);
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/instances',
      payload: { ...newInstance, actor: undefined },
    });
    assert.equal(response.statusCode, 400);
    assert.match(response.json().error, /补偿收尾未完成/);
    assert.doesNotMatch(response.body, /opaque-db-finalization-secret|opaque-secret-value/);
    assert.deepEqual(f.repo.nodeRuntime('line-new'), {
      mode: 'npm', platformVersion: '',
      migrationState: 'manual_required', migrationError: 'compensation',
    });
  } finally {
    await app.close();
    await f.close();
  }
});


test('diagnostic deletion hooks reject retained data before mutation and settle only after successful removal',async()=>{
 let settled=0;const f=fixture(undefined,undefined,{beforeRemove:(_id,options)=>{if(!options.removeData)throw new ServiceError('先清理或同时删除实例数据');return true;},afterDataRemoved:()=>{assert.ok(f.calls.includes('remove:line-a'));assert.ok(f.repo.get('line-a'));settled++;}});
 try{await assert.rejects(f.service.remove('line-a',{removeData:false,actor:'admin'}));assert.equal(f.calls.length,0);assert.ok(f.repo.get('line-a'));assert.equal(settled,0);await f.service.remove('line-a',{removeData:true,actor:'admin'});assert.equal(settled,1);assert.equal(f.repo.get('line-a'),undefined);}finally{f.db.close();}
});
test('removal or completion-hook failure retains the instance and does not claim a completed cleanup',async()=>{
 for(const boundary of ['remove','settlement']as const){let settled=0;const f=fixture(undefined,undefined,{beforeRemove:()=>true,afterDataRemoved:()=>{if(boundary==='settlement')throw new Error('cleanup settlement failed');settled++;}});try{if(boundary==='remove')f.docker.remove=async()=>{throw new Error('partial removal');};await assert.rejects(f.service.remove('line-a',{removeData:true,actor:'admin'}));assert.ok(f.repo.get('line-a'));assert.equal(settled,0);}finally{f.db.close();}}
});
test('strict removal hook admits missing containers but refuses an ownership failure',async()=>{
 for(const statusCode of [404,403]){let settled=0;const f=fixture(undefined,undefined,{beforeRemove:()=>true,afterDataRemoved:()=>{settled++;}});try{f.docker.assertManaged=async()=>{throw Object.assign(new Error('inspection failed'),{statusCode});};const removal=f.service.remove('line-a',{removeData:true,actor:'admin'});if(statusCode===404){await removal;assert.equal(settled,1);}else{await assert.rejects(removal);assert.equal(settled,0);assert.equal(f.calls.length,0);assert.ok(f.repo.get('line-a'));}}finally{f.db.close();}}
});


test('retaining data removes runtime resources but preserves data and the instance ledger',async()=>{
 let settled=0;const f=fixture(undefined,undefined,{beforeRemove:()=>false,afterDataRemoved:()=>{settled++;}});
 const dataRoot = '/tmp/thinglinks-service-test-instances/line-a';
 mkdirSync(dataRoot, { recursive: true }); writeFileSync(join(dataRoot, 'flows.json'), '[]');
 try{await f.service.remove('line-a',{removeData:false,actor:'admin'});assert.equal(settled,0);assert.ok(f.repo.get('line-a'));assert.equal(existsSync(join(dataRoot,'flows.json')),true);assert.ok(f.calls.includes('remove:line-a'));}
 finally{rmSync('/tmp/thinglinks-service-test-instances',{recursive:true,force:true});f.db.close();}
});

test('public DELETE never returns success from a purge flag alone; completion proof is required',async()=>{
 let verified=false;let settled=0;
 const f=fixture(undefined,undefined,{beforeRemove:(_id,options)=>{if(!options.removeData)throw new ServiceError('请先清理或同时删除实例数据');return true;},afterDataRemoved:()=>{if(!verified)throw new Error('resource remains');settled++;}});
 const app=Fastify({logger:false});registerInstances(app,{config:{basePath:''},service:f.service,guard:()=>({username:'admin',role:'admin'}),users:{grantFor:()=>undefined},fail:badRequest} as unknown as HttpContext);
 try{
  const retained=await app.inject({method:'DELETE',url:'/api/instances/line-a'});assert.equal(retained.statusCode,400);assert.match(retained.json().error,/同时删除实例数据|保留数据脱离实例台账/);assert.equal(f.calls.length,0);
  const incomplete=await app.inject({method:'DELETE',url:'/api/instances/line-a?removeData=true'});assert.equal(incomplete.statusCode,400);assert.equal(settled,0);assert.ok(f.repo.get('line-a'));assert.doesNotMatch(incomplete.body,/resource remains/);
  verified=true;const done=await app.inject({method:'DELETE',url:'/api/instances/line-a?removeData=true'});assert.equal(done.statusCode,204);assert.equal(settled,1);assert.equal(f.repo.get('line-a'),undefined);
 }finally{await app.close();f.db.close();}
});
