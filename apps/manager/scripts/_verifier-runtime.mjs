/**
 * The instance runtime an in-process verifier Manager needs before buildServer().
 *
 * Since the September isolation work, createContext() requires the single
 * operation gate, proxy-session registry, migration service and admin runtime
 * that index.ts builds. Verifiers that only passed { db, auth, repo, service }
 * crashed at startup ("reading 'onRevoked'"). This assembles the same objects
 * the same way index.ts does, so verifiers exercise the real wiring instead of
 * stubs. Package trust stays fail-closed: nothing here can install a package.
 */
import { join } from 'node:path';

import { InstanceService } from '../dist/core/instance/service.js';
import {
  InstanceOperationGate,
  InstanceRepositoryOperationPolicy,
} from '../dist/core/instance/operation-gate.js';
import { ProxySessionRegistry } from '../dist/core/instance/proxy-session-registry.js';
import { NodeStore } from '../dist/core/nodes/store.js';
import { NodeCatalog } from '../dist/core/nodes/catalog.js';
import { PlatformPackageService } from '../dist/core/nodes/platform-package.js';
import { MigrationCheckpointStore } from '../dist/core/nodes/migration-checkpoint.js';
import {
  NodeRedPlatformMigrationAdminActions,
  PlatformMigrationService,
} from '../dist/core/nodes/platform-migration.js';
import {
  assembleInstanceAdminRuntime,
  assemblePlatformOperationBarrier,
} from '../dist/index.js';

/**
 * @param {object} input
 * @param {import('../dist/core/db.js').Db} input.db
 * @param {import('../dist/core/instance/repo.js').InstanceRepo} input.repo
 * @param {import('../dist/core/instance/docker-client.js').DockerClient} input.docker
 * @param {string} input.dataRoot  verifier-owned directory for package store and checkpoints
 * @param {object} [input.serviceOptions]  extra InstanceService options (basePath, portRange, allowedImageTags, ...)
 * @param {(id: string) => string} [input.upstreamFor]
 */
export function assembleVerifierRuntime({ db, repo, docker, dataRoot, serviceOptions = {}, upstreamFor }) {
  const operationGate = new InstanceOperationGate(new InstanceRepositoryOperationPolicy(repo));
  const proxySessions = new ProxySessionRegistry();
  const instanceAdmin = assembleInstanceAdminRuntime({ repo, ...(upstreamFor ? { upstreamFor } : {}) });
  const platformOperation = assemblePlatformOperationBarrier();
  const platformPackages = new PlatformPackageService({
    store: new NodeStore(join(dataRoot, 'npm')),
    catalog: new NodeCatalog(db),
  });
  let migrationService;
  const pendingStartCompletion = {
    completePendingStartUnderLease(instanceId, lease, actor) {
      if (!migrationService) throw new Error('migration service is not assembled');
      return migrationService.completePendingStartUnderLease(instanceId, lease, actor);
    },
  };
  const service = new InstanceService({
    basePath: '', portRange: { min: 30000, max: 30999 }, allowedImageTags: ['5.0.4-24-minimal'],
    ...serviceOptions,
    ...instanceAdmin.instanceServiceDeps,
    ...platformOperation.instanceServiceDeps,
    db, repo, docker, gate: operationGate, platformPackages, pendingStartCompletion,
    ...(upstreamFor ? { upstreamFor } : {}),
  });
  migrationService = new PlatformMigrationService({
    repo, gate: operationGate, proxySessions, docker,
    adminRuntime: instanceAdmin.adminRuntime,
    admin: new NodeRedPlatformMigrationAdminActions(instanceAdmin.adminRuntime),
    platformPackages,
    checkpoint: new MigrationCheckpointStore(dataRoot),
    settings: service, repair: service, bootstrapRecovery: service,
    ...platformOperation.migrationServiceDeps,
    instanceDataRoot: dataRoot,
  });
  return {
    service,
    /** Spread into buildServer({...}) next to config/db/auth/repo. */
    serverDeps: {
      service, operationGate, proxySessions, migrationService,
      adminRuntime: instanceAdmin.adminRuntime,
    },
  };
}
