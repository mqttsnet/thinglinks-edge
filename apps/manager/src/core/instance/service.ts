/**
 * 实例服务 —— 编排仓储与 Docker。
 *
 * 创建顺序：先原子写实例与 bootstrap 日志，再落 Docker/npm 并严格验证。
 * 失败补偿会保留日志直到容器、网络、数据三类资源都核验不存在。
 */
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db } from '../db.ts';
import { recordAudit } from '../db.ts';
import { adminRootFor } from '../config.ts';
import {
  InstanceRepo,
  type NodeMigrationErrorCode,
  type NodeRuntimeMode,
  type PortRecord,
} from './repo.ts';
import {
  BootstrapContainerCreateError,
  DockerClient,
  type BootstrapResourceResidual,
  type RecreateInstanceInput,
} from './docker-client.ts';
import { renderSettings } from './settings-template.ts';
import type { PalettePolicy } from '../nodes/policy.ts';
import { assertValidId } from './container-spec.ts';
import { generatePassword } from '../auth/crypto.ts';
import { validatePortMappings, recommendPorts, type PortRange, type PortMapping } from './ports.ts';
import { HealthProbe, analyzeLogs, judge, type InstanceHealth } from '../health/probes.ts';
import type { AcquisitionHealth } from '../health/acquisition.ts';
import { readHostStats, isExhausted, type HostStats } from '../health/host-stats.ts';
import type { InstanceOperationLease } from './operation-gate.ts';
import { InstanceOperationGate } from './operation-gate.ts';
import type { InstanceAdminRuntime } from './admin-runtime.ts';
import type { PlatformPackageService } from '../nodes/platform-package.ts';
import {
  PLATFORM_NODE_PACKAGE,
} from '../nodes/platform-contract.ts';
import { installModule } from '../flows/admin-client.ts';
import { assertHealthyPlatformModule } from '../nodes/inventory.ts';
import { verifyInstalledPlatformFiles } from '../nodes/installed-files.ts';
import { assertInstanceResourceBudget } from './resource-budget.ts';
import {
  type PlatformNodeOperationBarrier,
} from '../nodes/platform-operation-barrier.ts';

export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceError';
  }
}

export class BootstrapCompensationError extends ServiceError {
  readonly code = 'BOOTSTRAP_COMPENSATION_REQUIRED';
  readonly residuals: BootstrapResourceResidual[];

  constructor(instanceId: string, residuals: BootstrapResourceResidual[]) {
    super(
      residuals.length > 0
        ? `实例 ${instanceId} 创建补偿未完成，需人工处理：${residuals.join(',')}`
        : `实例 ${instanceId} 创建补偿收尾未完成，需人工处理`,
    );
    this.name = 'BootstrapCompensationError';
    this.residuals = [...residuals];
  }
}

const BOOTSTRAP_RESOURCES = ['container', 'network', 'data'] as const;
const RECOVERABLE_BOOTSTRAP_PHASES = new Set([
  'preparing',
  'verifying',
  'rolling_back',
]);

type BootstrapFailureBoundary =
  | 'persist-barrier'
  | 'persist-token'
  | 'prepare-data'
  | 'render-settings'
  | 'create-container'
  | 'container-barrier'
  | 'start-container'
  | 'wait-admin'
  | 'install-module'
  | 'verify-module'
  | 'verify-files'
  | 'readback'
  | 'commit';

function controlledResiduals(value: unknown): BootstrapResourceResidual[] {
  if (!Array.isArray(value)) return [...BOOTSTRAP_RESOURCES];
  if (value.some((item) => !BOOTSTRAP_RESOURCES.includes(item as BootstrapResourceResidual))) {
    return [...BOOTSTRAP_RESOURCES];
  }
  return BOOTSTRAP_RESOURCES.filter((resource) => value.includes(resource));
}

function missingImageGuidance(image: string): string {
  return `本机没有镜像 ${image}，无法创建实例。\n`
    + `有外网的机器：docker pull ${image}\n`
    + `现场无外网：在有网机器上 docker pull 后 docker save ${image} -o image.tar，`
    + '拷到现场执行 docker load -i image.tar';
}

/**
 * 恢复会整体替换 instances 目录，而在恢复之前就启动的策略代理仍挂着旧目录，
 * 看不到恢复后的实例，于是按「数据目录不合规」拒绝重建。原始报错只有一句 denied，现场无从下手。
 */
function rebuildFailure(id: string, error: unknown): unknown {
  if ((error as { statusCode?: number }).statusCode !== 403) return error;
  return new ServiceError(
    `实例 ${id} 的容器不存在，重建时被 Docker 策略代理拒绝：${(error as Error).message.trim()}。\n`
    + '如果刚恢复过备份，请先在部署目录执行 docker compose restart docker-proxy，等它健康后再试；'
    + '仍被拒绝时，请检查实例的数据目录和网络归属',
  );
}

/** 异机恢复后最常见的一种情况：记录和数据都在，容器没有，这台机器上也没有当时的镜像。 */
function missingContainerImageGuidance(id: string, image: string): string {
  return `实例 ${id} 的容器不存在，需要用原镜像重建，但本机没有镜像 ${image}。\n`
    + `有外网的机器：docker pull ${image}，然后再启动\n`
    + `现场无外网：在有网机器上 docker save ${image} -o image.tar，拷到现场执行 docker load -i image.tar\n`
    + '也可以用实例菜单里的「升级」换成本机已有的版本，流程和数据会保留';
}

function controlledImagePreflightError(error: unknown, image: string): string {
  const guidance = missingImageGuidance(image);
  return error instanceof Error && error.message === guidance
    ? guidance
    : `创建实例失败：镜像 ${image} 预检未通过`;
}

export interface CreateInstanceInput {
  id: string;
  name: string;
  imageTag: string;
  memoryMb: number;
  cpus: number;
  /** Omission preserves generated credentials for automation; explicit values are validated. */
  editorPassword?: string | undefined;
  /**
   * 端口映射表，一行一条，空数组表示不映射。
   *
   * 早先是「区间字符串 + 一个起始容器端口，其余递增」。那个抽象拟合不了真实协议布局
   * （MQTT 1883、Modbus 502、OPC UA 4840 并不连号），且填错不报错、只是连不上。
   * 现在每条映射显式给全：宿主端口、容器端口、协议、监听网卡、用途。
   */
  ports: PortMapping[];
  actor: string;
}

export interface InstanceView {
  id: string;
  name: string;
  imageTag: string;
  memLimit: number;
  cpuLimit: number;
  adminRoot: string;
  ports: PortRecord[];
  state: string;
  running: boolean;
}

export interface InstanceRemovalLifecycle {
  /** True requires verified data purge and completion before removing the repository record. */
  beforeRemove(instanceId: string, options: { removeData: boolean }): boolean | Promise<boolean>;
  /** Runs under remove-instance only after deletion; must independently verify resource absence. */
  afterDataRemoved(instanceId: string): void | Promise<void>;
}

export interface InstanceServiceOptions {
  removalLifecycle?: InstanceRemovalLifecycle | undefined;
  db: Db;
  repo: InstanceRepo;
  docker: DockerClient;
  gate: InstanceOperationGate;
  adminRuntime: InstanceAdminRuntime;
  instanceDataRoot: string;
  platformPackages: PlatformPackageService;
  barrier: PlatformNodeOperationBarrier;
  pendingStartCompletion?: {
    completePendingStartUnderLease(
      instanceId: string,
      lease: InstanceOperationLease,
      actor: string,
    ): Promise<{ phase: string }>;
  } | undefined;
  basePath: string;
  portRange: PortRange;
  /** 允许创建的镜像 tag 白名单 */
  allowedImageTags: string[];
  /** 校验端口时是否探测宿主实际占用；测试可关掉 */
  probeHostPorts?: boolean;
  /** 资源监测、后台趋势和创建前检查共用；生产读取数据目录所在磁盘，隔离测试可注入快照。 */
  readHostStats?: (() => Promise<HostStats>) | undefined;
  /** 实例 HTTP 基址解析；生产按容器名，验证时可注入 */
  upstreamFor?: ((instanceId: string) => string) | undefined;
  /**
   * 当前的节点安装策略（01 号文 5.7）。
   *
   * 传的是**函数**而不是值：批准清单随时可改，而实例配置是在创建、
   * 重置口令、下发策略这些时刻各自现算的。传值会让先启动的服务
   * 一直用着进程启动那一刻的旧清单，且没有任何症状。
   */
  palettePolicy?: (() => PalettePolicy) | undefined;
  /** 采集中的设备读不读得到数据；没装配时健康判断只看流程日志 */
  acquisitionHealth?: ((instanceId: string) => AcquisitionHealth) | undefined;
}

export type SameImageRecreateReason = 'operator' | 'environment-repair' | 'rollback';

export class InstanceService {
  private readonly o: InstanceServiceOptions;
  private readonly probe: HealthProbe;

  constructor(options: InstanceServiceOptions) {
    this.o = options;
    this.probe = new HealthProbe({
      upstreamFor: options.upstreamFor ?? ((id) => `http://tle-nr-${id}:1880`),
      adminRootFor: (id) => options.repo.get(id)?.adminRoot,
    });
  }

  /**
   * 底层 docker 句柄，**只给安装自检用**（读 version / info / listNetworks）。
   *
   * 那些是环境事实查询，与本类「编排实例容器」的职责无关；
   * 为它们各包一层方法只会让这个类变胖，而放开整个 DockerClient 又太宽。
   */
  get dockerHandle(): DockerClient['raw'] { return this.o.docker.raw; }

  async hostStats(): Promise<HostStats> {
    return this.o.readHostStats?.() ?? readHostStats();
  }

  /** 三层探针：容器 / 应用 / 业务 */
  async health(id: string): Promise<InstanceHealth> {
    this.assertExists(id);
    const container = await this.probe.container(this.o.docker.containerRef(id));
    const app = container.running
      ? await this.probe.app(id)
      : { ok: false, status: null, latencyMs: null, error: '容器未运行' };
    const flow = container.running
      ? analyzeLogs(await this.o.docker.logs(id, 200).catch(() => ''))
      : { started: false, recentErrors: 0, lastError: null };
    const acquisition = container.running ? this.o.acquisitionHealth?.(id) : undefined;
    return { id, container, app, flow, ...(acquisition ? { acquisition } : {}), verdict: judge(container, app, flow, acquisition) };
  }

  async healthAll(): Promise<InstanceHealth[]> {
    const ids = this.o.repo.list().map((i) => i.id);
    return Promise.all(ids.map((id) => this.health(id).catch((e): InstanceHealth => ({
      id,
      container: { state: 'unknown', running: false, restartCount: 0, startedAt: null,
                   cpuPercent: null, memUsedMb: null, memLimitMb: null },
      app: { ok: false, status: null, latencyMs: null, error: (e as Error).message },
      flow: { started: false, recentErrors: 0, lastError: null },
      verdict: 'down',
    }))));
  }

  recommendPorts(count: number): string {
    return recommendPorts(count, this.o.portRange, this.o.repo.usedPorts());
  }

  /**
   * 可选的实例镜像版本，附带「本机有没有」。
   *
   * 前端据此把没有的版本标灰 —— 否则用户选了一个本机没有的版本，
   * 要等到点「创建」才失败。白名单本身来自 `ALLOWED_IMAGE_TAGS`，
   * 前端不再自己硬编码一份（两边会漂移）。
   */
  async imageOptions(): Promise<Array<{ tag: string; present: boolean }>> {
    const repo = this.o.docker.imageRepo;
    return Promise.all(
      this.o.allowedImageTags.map(async (tag) => ({
        tag,
        present: await this.o.docker.imagePresent(`${repo}:${tag}`),
      })),
    );
  }

  async create(input: CreateInstanceInput): Promise<InstanceView> {
    return this.o.gate.run(input.id, 'create-instance',
      async (lease) => this.createUnderLease(input, lease));
  }

  async createUnderLease(
    input: CreateInstanceInput,
    lease: InstanceOperationLease,
  ): Promise<InstanceView> {
    this.o.gate.assertLease(lease, input.id, ['create-instance']);
    if (input.editorPassword !== undefined && (
      typeof input.editorPassword !== 'string' || input.editorPassword.length < 12
      || !input.editorPassword.trim() || Buffer.byteLength(input.editorPassword, 'utf8') > 72
      || input.editorPassword.includes('\0')
    )) throw new ServiceError('编辑器口令至少 12 位，UTF-8 编码最多 72 字节，不能全为空白或包含空字符');
    assertValidId(input.id);
    if (!input.name.trim()) throw new ServiceError('实例名称不能为空');
    if (!this.o.allowedImageTags.includes(input.imageTag)) {
      throw new ServiceError(
        `镜像 ${input.imageTag} 不在白名单内。可用：${this.o.allowedImageTags.join('、')}`,
      );
    }
    if (this.o.repo.get(input.id)) throw new ServiceError(`实例 ${input.id} 已存在`);

    // 宿主资源逼近上限时阻止创建，而不是等它把机器压垮
    const host = await this.hostStats();
    const exhausted = isExhausted(host);
    if (exhausted.exhausted) {
      throw new ServiceError(`${exhausted.reason}，已阻止创建新实例`);
    }

    await validatePortMappings(
      input.ports, this.o.portRange, this.o.repo.usedPorts(),
      { probeHost: this.o.probeHostPorts !== false },
    );

    /*
     * 镜像缺失是可在任何实例行、令牌、数据目录或 Docker 资源副作用之前回答的事实。
     * 这里先给调用方可操作的 pull/load 指引；createBootstrapInstance 内仍会再查一次，
     * 防止预检通过后镜像被并发删除的 TOCTOU。
     */
    const image = this.o.docker.imageRef(input.imageTag);
    try {
      await this.o.docker.assertImagePresent(image);
    } catch (error) {
      recordAudit(this.o.db, {
        actor: input.actor,
        action: 'create-instance',
        target: input.id,
        result: 'fail',
        detail: JSON.stringify({ code: 'preflight', reason: 'image' }),
      });
      throw new ServiceError(controlledImagePreflightError(error, image));
    }

    const adminRoot = adminRootFor(this.o.basePath, input.id);
    const password = input.editorPassword ?? generatePassword();
    const credSecret = generatePassword(24);
    // 接入令牌：给实例里的 @thinglinks 节点回报台账用，与管理口令分开
    const ingestToken = generatePassword(32);
    const ports: PortRecord[] = input.ports.map((m) => ({ ...m }));

    let verified: ReturnType<PlatformPackageService['verifyForInstall']>;
    try {
      // 紧邻首个持久化/资源副作用前重验固定平台包与批准基线。
      verified = this.o.platformPackages.verifyForInstall();
      await this.o.docker.assertBootstrapResourcesAbsent(input.id);
    } catch {
      recordAudit(this.o.db, {
        actor: input.actor,
        action: 'create-instance',
        target: input.id,
        result: 'fail',
        detail: JSON.stringify({ code: 'preflight' }),
      });
      throw new ServiceError('创建实例失败：平台包或实例资源预检未通过');
    }

    const txId = `bootstrap-${randomUUID()}`;
    // Recheck under the SQLite write transaction: concurrent creates on different
    // instance gates must not each reserve the same remaining host capacity.
    this.o.db.transaction(() => {
      assertInstanceResourceBudget(host, this.o.repo.list(), input);
      this.o.repo.createWithNodeMigration(
      {
        id: input.id, name: input.name, imageTag: input.imageTag,
        memLimit: input.memoryMb, cpuLimit: input.cpus,
        adminRoot, credSecret, notes: '', nodeRuntimeMode: 'npm',
      },
      ports,
      [{ username: 'admin', password, permissions: '*' }],
      {
        instanceId: input.id,
        txId,
        operationKind: 'bootstrap',
        phase: 'preparing',
        originalRunning: false,
        stagedBefore: false,
        modeBefore: 'npm',
        imageIdBefore: this.o.docker.imageRef(input.imageTag),
        targetIntegrity: verified.meta.integrity,
        checkpointDir: '',
        snapshot: { version: 1, kind: 'bootstrap' },
        actor: input.actor,
      },
    );
    })();

    let failureCode: NodeMigrationErrorCode = 'preflight';
    let failureBoundary: BootstrapFailureBoundary = 'persist-barrier';
    let completedView: InstanceView | undefined;
    try {
      await this.o.barrier.reach({
        instanceId: input.id,
        txId,
        phase: 'preparing',
        sequence: 1,
        boundary: 'after-phase-persist',
      });
      failureBoundary = 'persist-token';
      this.o.repo.setIngestToken(input.id, ingestToken);
      failureCode = 'install';
      failureBoundary = 'prepare-data';
      await this.o.docker.prepareBootstrapDataDir(input.id, txId);
      failureBoundary = 'render-settings';
      const settings = renderSettings({
        instanceId: input.id,
        adminRoot,
        credentialSecret: credSecret,
        credentials: [{ username: 'admin', passwordHash: bcrypt.hashSync(password, 8), permissions: '*' }],
        palette: this.o.palettePolicy?.(),
        nodeRuntimeMode: 'npm',
      });
      failureBoundary = 'create-container';
      await this.o.docker.createBootstrapInstance(
        { id: input.id, imageTag: input.imageTag, memoryMb: input.memoryMb, cpus: input.cpus,
            ports, adminRoot, ingestToken },
        settings,
        txId,
      );
      failureBoundary = 'container-barrier';
      await this.o.barrier.reach({
        instanceId: input.id,
        txId,
        phase: 'preparing',
        sequence: 2,
        boundary: 'after-container-create',
      });
      failureBoundary = 'start-container';
      await this.o.docker.start(input.id);
      failureBoundary = 'wait-admin';
      await this.o.adminRuntime.waitReady(input.id, {
        timeoutMs: 30_000,
        intervalMs: 250,
      });
      failureBoundary = 'install-module';
      const installed = await installModule(
        this.o.adminRuntime.target(input.id),
        PLATFORM_NODE_PACKAGE.name,
        PLATFORM_NODE_PACKAGE.version,
      );
      failureCode = 'verification';
      failureBoundary = 'verify-module';
      assertHealthyPlatformModule(installed);
      failureBoundary = 'verify-files';
      await verifyInstalledPlatformFiles({
        instanceDataRoot: this.o.instanceDataRoot,
        instanceId: input.id,
        readFile,
      });
      // 所有可能失败的外部读都放在最终提交之前；提交后不得再因只读状态查询而回失败。
      failureBoundary = 'readback';
      completedView = await this.get(input.id);
      if (!completedView) throw new Error('创建后的实例状态不可见');
      failureBoundary = 'commit';
      this.o.repo.updateNodeMigration(input.id, 'verifying');
      this.o.repo.commitNodeMigration(input.id, PLATFORM_NODE_PACKAGE.version, input.actor);
    } catch (error) {
      const controlledBoundary = failureBoundary === 'create-container'
        && error instanceof BootstrapContainerCreateError
        ? `${failureBoundary}.${error.step}`
        : failureBoundary;
      const residuals = await this.compensateBootstrap(
        input.id,
        txId,
        input.actor,
        failureCode,
      );
      if (residuals.length > 0) {
        throw new BootstrapCompensationError(input.id, residuals);
      }
      throw new ServiceError(
        `创建实例失败（${failureCode}/${controlledBoundary}），已完成补偿清理`,
      );
    }

    return completedView;
  }

  private async compensateBootstrap(
    instanceId: string,
    txId: string,
    actor: string,
    failureCode: NodeMigrationErrorCode,
  ): Promise<BootstrapResourceResidual[]> {
    this.o.repo.updateNodeMigration(instanceId, 'rolling_back', failureCode);
    let residuals: BootstrapResourceResidual[];
    try {
      residuals = controlledResiduals(
        (await this.o.docker.cleanupBootstrap(instanceId, txId)).residuals,
      );
    } catch {
      // 清理器本应把三类结果闭合返回；若边界自身异常，保守地全部标残留。
      residuals = ['container', 'network', 'data'];
    }
    if (residuals.length === 0) {
      // 资源均已核验不存在后，才允许删除实例行；journal/凭据/令牌随 FK 级联。
      try {
        this.o.db.transaction(() => {
          this.o.repo.remove(instanceId);
          recordAudit(this.o.db, {
            actor,
            action: 'create-instance',
            target: instanceId,
            result: 'fail',
            detail: JSON.stringify({ code: failureCode }),
          });
        })();
      } catch {
        this.preserveManualCompensation(instanceId);
        throw new BootstrapCompensationError(instanceId, []);
      }
      return [];
    }
    try {
      this.o.db.transaction(() => {
        this.o.repo.updateNodeMigration(instanceId, 'manual_required', 'compensation');
        recordAudit(this.o.db, {
          actor,
          action: 'bootstrap-compensation',
          target: instanceId,
          result: 'fail',
          detail: JSON.stringify({ code: 'compensation', residuals }),
        });
      })();
    } catch {
      this.preserveManualCompensation(instanceId);
      throw new BootstrapCompensationError(instanceId, residuals);
    }
    return residuals;
  }

  /** Audit finalization fallback: persist only the closed recovery state, never raw DB text. */
  private preserveManualCompensation(instanceId: string): void {
    try {
      this.o.db.transaction(() => {
        this.o.repo.updateNodeMigration(instanceId, 'manual_required', 'compensation');
      })();
    } catch {
      // Outward callers still receive only BootstrapCompensationError below.
    }
  }

  /** 启动期内部恢复：不递归获取公开 gate，直接复用同一严格补偿原语。 */
  async recoverInterruptedBootstraps(): Promise<Array<{
    instanceId: string;
    residuals: BootstrapResourceResidual[];
  }>> {
    const interrupted = this.o.repo.interruptedNodeMigrations()
      .filter((journal) => (
        journal.operationKind === 'bootstrap'
        && RECOVERABLE_BOOTSTRAP_PHASES.has(journal.phase)
      ));
    const results: Array<{ instanceId: string; residuals: BootstrapResourceResidual[] }> = [];
    for (const journal of interrupted) {
      const residuals = await this.compensateBootstrap(
        journal.instanceId,
        journal.txId,
        'system',
        journal.error === 'none' ? 'compensation' : journal.error,
      );
      results.push({ instanceId: journal.instanceId, residuals });
    }
    return results;
  }

  async list(signal?: AbortSignal): Promise<InstanceView[]> {
    const statuses = new Map((await this.o.docker.list(signal)).map((s) => [s.id, s]));
    return this.o.repo.list().map((r) => ({
      id: r.id, name: r.name, imageTag: r.imageTag,
      memLimit: r.memLimit, cpuLimit: r.cpuLimit, adminRoot: r.adminRoot,
      ports: this.o.repo.ports(r.id),
      state: statuses.get(r.id)?.state ?? 'missing',
      running: statuses.get(r.id)?.running ?? false,
    }));
  }

  async get(id: string): Promise<InstanceView | undefined> {
    return (await this.list()).find((i) => i.id === id);
  }

  private assertExists(id: string): void {
    if (!this.o.repo.get(id)) throw new ServiceError(`实例 ${id} 不存在`);
  }

  /** Deletion is successful only after every managed runtime resource is observed absent. */
  private async assertRuntimeRemoved(id: string): Promise<void> {
    try {
      await this.o.docker.assertManaged(id);
      throw new ServiceError(`实例 ${id} 的受管容器仍存在，未完成删除`);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    }
    try {
      await this.o.docker.raw.getNetwork(this.o.docker.instanceNetwork(id)).inspect();
      throw new ServiceError(`实例 ${id} 的受管网络仍存在，未完成删除`);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    }
  }

  private async removeDataDirectory(id: string): Promise<void> {
    const path = join(this.o.instanceDataRoot, id);
    try {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new ServiceError(`实例 ${id} 的数据目录不是受管普通目录，拒绝删除`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    await rm(path, { recursive: true, force: false });
    try {
      await lstat(path);
      throw new ServiceError(`实例 ${id} 的数据目录仍存在，未完成删除`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async assertRetainedDataDirectory(id: string): Promise<void> {
    const path = join(this.o.instanceDataRoot, id);
    let stat;
    try { stat = await lstat(path); } catch { throw new ServiceError(`实例 ${id} 的数据目录不存在，不能保留数据删除`); }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ServiceError(`实例 ${id} 的数据目录不是受管普通目录，不能保留数据删除`);
    }
  }

  async start(id: string, actor: string): Promise<void> {
    return this.o.gate.run(id, 'start-instance',
      async (lease) => this.startUnderLease(id, lease, actor));
  }

  async startUnderLease(
    id: string,
    lease: InstanceOperationLease,
    actor: string,
  ): Promise<void> {
    this.o.gate.assertLease(lease, id, ['start-instance']);
    this.assertExists(id);
    if (this.o.repo.nodeRuntime(id)?.migrationState === 'pending_start_verification') {
      if (!this.o.pendingStartCompletion) {
        throw new ServiceError(`实例 ${id} 缺少待启动迁移验证服务`);
      }
      const result = await this.o.pendingStartCompletion.completePendingStartUnderLease(
        id, lease, actor,
      );
      if (result.phase !== 'committed') {
        throw new ServiceError(`实例 ${id} 启动验证失败，已恢复并保持停机`);
      }
      recordAudit(this.o.db, { actor, action: 'start-instance', target: id, result: 'ok' });
      return;
    }
    try {
      await this.o.docker.assertManaged(id);
      await this.o.docker.start(id);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      const inst = this.o.repo.get(id);
      if (!inst) throw new ServiceError(`实例 ${id} 不存在`);
      const imageRef = this.o.docker.imageRef(inst.imageTag);
      const image = await this.o.docker.raw.getImage(imageRef).inspect().catch((imageError: unknown) => {
        if ((imageError as { statusCode?: number }).statusCode !== 404) throw imageError;
        throw new ServiceError(missingContainerImageGuidance(id, imageRef));
      }) as { Id?: unknown };
      if (typeof image.Id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image.Id)) {
        throw new ServiceError(`实例 ${id} 容器缺失，且本机没有可验证的原镜像；请先恢复镜像后重试`);
      }
      await this.o.docker.recreateInstance({
        spec: {
          id, imageTag: inst.imageTag, memoryMb: inst.memLimit, cpus: inst.cpuLimit,
          ports: this.o.repo.ports(id), adminRoot: inst.adminRoot,
          ingestToken: this.o.repo.ingestToken(id),
        },
        settingsJs: this.#renderFor(id),
        runtimeMode: inst.nodeRuntimeMode ?? 'legacy',
        imageId: image.Id,
        running: true,
      }).catch((error: unknown) => { throw rebuildFailure(id, error); });
      await this.o.adminRuntime.waitReady(id, { timeoutMs: 30_000, intervalMs: 250 });
    }
    recordAudit(this.o.db, { actor, action: 'start-instance', target: id, result: 'ok' });
  }

  async stop(id: string, actor: string): Promise<void> {
    return this.o.gate.run(id, 'stop-instance',
      async (lease) => this.stopUnderLease(id, lease, actor));
  }

  async stopUnderLease(
    id: string,
    lease: InstanceOperationLease,
    actor: string,
  ): Promise<void> {
    this.o.gate.assertLease(lease, id, ['stop-instance']);
    this.assertExists(id);
    await this.o.docker.assertManaged(id);
    await this.o.docker.stop(id);
    recordAudit(this.o.db, { actor, action: 'stop-instance', target: id, result: 'ok' });
  }

  /** 删除实例；是否连带删除数据卷由调用方显式指定，绝不默认删数据 */
  async remove(id: string, opts: { removeData: boolean; actor: string }): Promise<void> {
    return this.o.gate.run(id, 'remove-instance',
      async (lease) => this.removeUnderLease(id, lease, opts));
  }

  async removeUnderLease(
    id: string,
    lease: InstanceOperationLease,
    opts: { removeData: boolean; actor: string },
  ): Promise<void> {
    this.o.gate.assertLease(lease, id, ['remove-instance']);
    this.assertExists(id);
    const needsSettlement = await this.o.removalLifecycle?.beforeRemove(id, { removeData: opts.removeData });
    if (needsSettlement) {
      if (!opts.removeData) throw new ServiceError('请先清理诊断任务，或选择同时删除实例数据。');
      try {
        await this.o.docker.assertManaged(id).catch(error => {
          if ((error as { statusCode?: number }).statusCode !== 404) throw error;
        });
        await this.o.docker.remove(id, { removeData: false });
        await this.assertRuntimeRemoved(id);
        if (opts.removeData) {
          await this.removeDataDirectory(id);
          await this.o.removalLifecycle!.afterDataRemoved(id);
        } else await this.assertRetainedDataDirectory(id);
      } catch {
        throw new ServiceError('实例资源或诊断记录尚未确认全部清理，已保留实例记录，请修复后重试删除。');
      }
    } else {
      // Without a diagnostic settlement hook, Docker cleanup is still fail-closed.
      await this.o.docker.assertManaged(id).catch((error) => {
        if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      });
      await this.o.docker.remove(id, { removeData: false });
      await this.assertRuntimeRemoved(id);
      if (opts.removeData) await this.removeDataDirectory(id);
      else await this.assertRetainedDataDirectory(id);
    }
    if (opts.removeData) this.o.repo.remove(id);
    recordAudit(this.o.db, {
      actor: opts.actor, action: 'remove-instance', target: id,
      detail: opts.removeData ? '含数据卷' : '仅清理运行资源，保留实例数据与台账', result: 'ok',
    });
  }

  /** Preflight first, compensate failures, and return the credential only after runtime acceptance. */
  async resetCredential(id: string, username: string, actor: string): Promise<string> {
    return this.o.gate.run(id, 'reset-credential',
      async (lease) => this.resetCredentialUnderLease(id, lease, username, actor));
  }

  async resetCredentialUnderLease(
    id: string,
    lease: InstanceOperationLease,
    username: string,
    actor: string,
  ): Promise<string> {
    this.o.gate.assertLease(lease, id, ['reset-credential']);
    const inst = this.o.repo.get(id);
    if (!inst) throw new ServiceError(`实例 ${id} 不存在`);
    const originalCredential = this.o.repo.credentials(id).find(entry => entry.username === username);
    if (!originalCredential) throw new ServiceError(`实例 ${id} 下没有指定账号`);
    let before: Awaited<ReturnType<DockerClient['assertRestartable']>>;
    try { before = await this.o.docker.assertRestartable(id); }
    catch {
      throw new ServiceError(`实例 ${id} 不满足安全重启要求，尚未修改口令；请核对运行环境并先完成隔离配置重建`);
    }
    const password = generatePassword();
    const readiness = { timeoutMs: 30_000, intervalMs: 250, username };
    try {
      this.o.repo.resetCredential(id, username, password);
      await this.o.docker.writeSettings(id, this.#renderFor(id));
      if (before.running) {
        await this.o.docker.restart(id);
        await this.o.adminRuntime.waitReady(id, readiness);
      }
      recordAudit(this.o.db, {
        actor, action: 'reset-instance-credential', target: `${id}/${username}`, result: 'ok',
        detail: JSON.stringify({ applied: before.running ? 'verified-running' : 'next-start' }),
      });
    } catch {
      let recovered = true;
      // Attempt both parts even if one fails; never leave the new repository
      // password solely because writing the old settings also failed.
      try { this.o.repo.resetCredential(id, username, originalCredential.password); }
      catch { recovered = false; }
      try {
        await this.o.docker.writeSettings(id, before.settingsJs);
        if (before.running) {
          await this.o.docker.restart(id);
          await this.o.adminRuntime.waitReady(id, readiness);
        }
      } catch { recovered = false; }
      try {
        recordAudit(this.o.db, {
          actor, action: 'reset-instance-credential', target: `${id}/${username}`, result: 'fail',
          detail: JSON.stringify({ code: recovered ? 'restored-original' : 'manual-recovery-required', originallyRunning: before.running }),
        });
      } catch {
        throw new ServiceError(recovered
          ? `实例 ${id} 口令重置失败，已恢复原口令和配置，但审计记录无法写入，需要人工核对`
          : `实例 ${id} 口令重置和自动恢复均未完成，且审计记录无法写入，需要立即人工恢复`);
      }
      throw new ServiceError(recovered
        ? `实例 ${id} 口令重置失败，已恢复原口令、配置和运行状态`
        : `实例 ${id} 口令重置失败且自动恢复未完成，需要人工恢复；新口令未确认生效`);
    }
    return password;
  }

  /**
   * 按仓储里的当前状态渲染一份 settings.js。
   *
   * 重置口令、下发节点策略、换镜像版本三处都要这份东西，且内容必须**完全一致** ——
   * 各写一份的话，改了其中一处（比如加了个新的 palette 字段）另外两处会悄悄落后，
   * 表现是「重置口令之后白名单变回旧的了」这种没人能一眼看懂的现象。
   */
  #renderFor(id: string, runtimeMode?: NodeRuntimeMode): string {
    const inst = this.o.repo.get(id);
    if (!inst) throw new ServiceError(`实例 ${id} 不存在`);
    return renderSettings({
      instanceId: id,
      adminRoot: inst.adminRoot,
      credentialSecret: inst.credSecret,
      credentials: this.o.repo.credentials(id).map((c) => ({
        username: c.username,
        passwordHash: bcrypt.hashSync(c.password, 8),
        permissions: c.permissions,
      })),
      palette: this.o.palettePolicy?.(),
      nodeRuntimeMode: runtimeMode ?? inst.nodeRuntimeMode ?? 'legacy',
    });
  }

  /**
   * Migration-only settings primitive. The caller must already hold the one outer lease;
   * rendering performs no Docker, Admin, audit, or recursive gate operation.
   */
  renderNodeSettingsUnderLease(
    id: string,
    lease: InstanceOperationLease,
    runtimeMode: NodeRuntimeMode,
  ): string {
    this.o.gate.assertLease(lease, id, ['platform-migration']);
    return this.#renderFor(id, runtimeMode);
  }

  /**
   * Public same-image repair facade; every direct call owns exactly one durable gate lease.
   * It also recreates containers created before network isolation with the current guard.
   */
  async recreateSameImage(id: string, actor: string): Promise<void> {
    return this.o.gate.run(id, 'same-image-rebuild',
      async (lease) => this.recreateSameImageUnderLease(id, lease, 'operator', actor));
  }

  /**
   * Same-image internal primitive for an outer migration lease. It builds every
   * mutable field from the repository and pins only the inspected immutable image id.
   */
  async recreateSameImageUnderLease(
    id: string,
    lease: InstanceOperationLease,
    reason: SameImageRecreateReason,
    actor = 'system',
  ): Promise<void> {
    this.o.gate.assertLease(lease, id, ['same-image-rebuild', 'platform-migration']);
    const inst = this.o.repo.get(id);
    if (!inst) throw new ServiceError(`实例 ${id} 不存在`);
    const runtimeBefore = this.o.repo.nodeRuntime(id);
    const journalBefore = this.o.repo.nodeMigration(id);
    const inspection = await this.o.docker.inspectMigrationRuntime(id).catch(() => {
      throw new ServiceError(`实例 ${id} 无法读取受管容器身份，拒绝同镜像重建`);
    });
    // Read-only: an image that is gone or no longer approved fails every attempt before
    // removal. Refuse it here, so nothing changes and no manual fence is written.
    await this.o.docker.assertImagePresent(inspection.imageId).catch(() => {
      throw new ServiceError(
        `实例 ${id} 的原镜像在本机不可用或不在批准范围内，未做任何改动；请改用升级版本`,
      );
    });
    const runtimeMode = inst.nodeRuntimeMode ?? 'legacy';
    const input: RecreateInstanceInput = {
      spec: {
        id,
        imageTag: inst.imageTag,
        memoryMb: inst.memLimit,
        cpus: inst.cpuLimit,
        ports: this.o.repo.ports(id),
        adminRoot: inst.adminRoot,
        ingestToken: this.o.repo.ingestToken(id),
      },
      settingsJs: this.#renderFor(id, runtimeMode),
      runtimeMode,
      imageId: inspection.imageId,
      running: inspection.running,
    };
    const apply = async () => {
      await this.o.docker.recreateInstance(input);
      if (input.running) {
        await this.o.adminRuntime.waitReady(id, { timeoutMs: 30_000, intervalMs: 250 });
      }
    };
    try {
      await apply();
    } catch {
      try {
        // Reapply the exact captured input. No repository or environment fact is reread
        // after a partial replacement, so compensation cannot drift to a new image/spec.
        await apply();
      } catch {
        let fenced = false;
        try {
          if (
            journalBefore
            && (journalBefore.phase === 'committed' || journalBefore.phase === 'rolled_back')
          ) {
            this.o.repo.fenceSameImageRebuildFailureExact(
              id, journalBefore.txId, journalBefore.phase, actor,
            );
          } else if (!journalBefore && runtimeBefore?.migrationState === 'idle') {
            this.o.repo.fenceSameImageRebuildFailure(id, actor);
          }
          const runtimeAfter = this.o.repo.nodeRuntime(id);
          const journalAfter = this.o.repo.nodeMigration(id);
          fenced = runtimeAfter?.migrationState === 'manual_required'
            && runtimeAfter.migrationError === 'compensation'
            && (
              journalBefore
                ? journalAfter?.txId === journalBefore.txId
                  && journalAfter.phase === 'manual_required'
                  && journalAfter.error === 'compensation'
                : journalAfter === undefined
            );
        } catch {
          // An active migration journal remains its own recovery authority.
        }
        if (!fenced) {
          throw new ServiceError(
            `实例 ${id} 同镜像重建与自动恢复均失败，且未能持久化人工围栏，需立即人工处理`,
          );
        }
        throw new ServiceError(
          `实例 ${id} 同镜像重建失败且自动恢复未完成，数据目录仍保留，需人工处理`,
        );
      }
      recordAudit(this.o.db, {
        actor, action: 'same-image-rebuild', target: id, result: 'fail',
        detail: JSON.stringify({ code: 'rollback', reason }),
      });
      throw new ServiceError(`实例 ${id} 同镜像重建失败，已按原镜像与运行状态恢复`);
    }
    recordAudit(this.o.db, {
      actor, action: 'same-image-rebuild', target: id, result: 'ok',
      detail: JSON.stringify({ reason, running: input.running }),
    });
  }

  /**
   * 把当前的节点批准清单下发到实例（01 号文 5.7）。
   *
   * **必须重启实例**：Node-RED 只在启动时读一次 settings.js，
   * 只写文件不重启的话，界面上显示「已下发」而闸门其实还是旧的 ——
   * 那种不一致比没下发更危险，所以这里不提供「只写不重启」的选项。
   *
   * 停着的实例只写文件不启动 —— 它下次起来自然会读到新配置，
   * 而替用户把停掉的实例拉起来是越权的动作（人家可能是故意停的）。
   */
  async applyNodePolicy(id: string, actor: string): Promise<{ restarted: boolean }> {
    return this.o.gate.run(id, 'apply-node-policy',
      async (lease) => this.applyNodePolicyUnderLease(id, lease, actor));
  }

  async applyNodePolicyUnderLease(
    id: string,
    lease: InstanceOperationLease,
    actor: string,
  ): Promise<{ restarted: boolean }> {
    this.o.gate.assertLease(lease, id, ['apply-node-policy']);
    const inst = this.o.repo.get(id);
    if (!inst) throw new ServiceError(`实例 ${id} 不存在`);
    await this.o.docker.assertManaged(id);

    const settings = this.#renderFor(id);
    await this.o.docker.writeSettings(id, settings);

    const running = (await this.o.docker.list()).find((x) => x.id === id)?.running === true;
    if (running) await this.o.docker.restart(id);

    recordAudit(this.o.db, {
      actor, action: 'apply-node-policy', target: id,
      result: 'ok', detail: running ? '已重启生效' : '实例未运行，下次启动生效',
    });
    return { restarted: running };
  }

  /**
   * 换镜像版本 —— 现场给已经在跑的实例打补丁（01 号文 5.2）。
   *
   * 保留一切属于「这台实例」的东西：数据目录（流程、凭据文件、已装节点）、
   * 账号、adminRoot、credentialSecret、端口映射。只有镜像 tag 变。
   *
   * ## 顺序是这个方法最重要的部分
   *
   * **先确认新镜像在本机，再动旧容器。** 反过来的话，镜像不在时旧容器已经删了、
   * 新容器又建不起来，现场就只剩一个跑不起来的实例 —— 而这台机器很可能没有外网，
   * 拉不到镜像，等于把生产线停在那儿。受限 docker 代理刻意不放行 `images/create`
   * （见 docker-compose 的白名单），所以「拉一下就好了」这条路在现场根本不存在。
   *
   * ## 失败必须回滚
   *
   * 新版本起不来（架构不符、配置不兼容、内存不够）时自动用旧 tag 重建并启动。
   * 升级失败是可以接受的，升级失败之后实例没了是不可接受的 —— 现场对前者能重试，
   * 对后者只能打电话。
   *
   * ## 不做的事
   *
   * 不校验流程与新版本的兼容性。Node-RED 遇到不认识的节点类型**不报错**
   * （见 T4.6 的实测结论），所以「装上了、跑起来了」不等于流程还能工作。
   * 真要判断得比对 `GET /nodes`，那是套用模板那条路的事；这里如实把风险交给调用方，
   * 由界面在升级前提示，而不是假装检查过。
   */
  async upgradeImage(
    id: string, imageTag: string, actor: string,
  ): Promise<{ from: string; to: string; rolledBack: boolean }> {
    return this.o.gate.run(id, 'upgrade-image',
      async (lease) => this.upgradeImageUnderLease(id, lease, imageTag, actor));
  }

  async upgradeImageUnderLease(
    id: string,
    lease: InstanceOperationLease,
    imageTag: string,
    actor: string,
  ): Promise<{ from: string; to: string; rolledBack: boolean }> {
    this.o.gate.assertLease(lease, id, ['upgrade-image']);
    const inst = this.o.repo.get(id);
    if (!inst) throw new ServiceError(`实例 ${id} 不存在`);
    if (!this.o.allowedImageTags.includes(imageTag)) {
      throw new ServiceError(
        `镜像 ${imageTag} 不在白名单内。可用：${this.o.allowedImageTags.join('、')}`,
      );
    }
    const from = inst.imageTag;
    if (from === imageTag) {
      throw new ServiceError(`实例 ${id} 已经是 ${imageTag}，无需升级`);
    }
    // 恢复到新机器、或容器被人删掉之后，只剩台账和数据目录。这时没有旧容器要保护，直接用新镜像建即可
    let hadContainer = true;
    try { await this.o.docker.assertManaged(id); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode !== 404) throw error;
      hadContainer = false;
    }

    // ① 先确认新镜像在本机 —— 见上面「顺序」那段，这一步绝不能挪到后面
    await this.o.docker.assertImagePresent(this.o.docker.imageRef(imageTag));

    const ports = this.o.repo.ports(id);
    const ingestToken = this.o.repo.ingestToken(id);
    const settings = this.#renderFor(id);
    const spec = (tag: string) => ({
      id, imageTag: tag, memoryMb: inst.memLimit, cpus: inst.cpuLimit,
      ports, adminRoot: inst.adminRoot, ingestToken,
    });
    const runtimeMode = inst.nodeRuntimeMode ?? 'legacy';

    // ② 删容器**保数据**。数据目录是 bind 挂载，不随容器走
    await this.o.docker.remove(id, { removeData: false });

    try {
      await this.o.docker.createInstance(spec(imageTag), settings, runtimeMode);
      await this.o.docker.start(id);
    } catch (e) {
      if (!hadContainer) {
        // 本来就没有可退回的容器：清掉半成品，回到升级前的样子，台账仍指向原版本
        await this.o.docker.remove(id, { removeData: false }).catch(() => { /* 下次启动或升级会再清理一次 */ });
        recordAudit(this.o.db, {
          actor, action: 'upgrade-instance-image', target: id, result: 'fail',
          detail: `${from} → ${imageTag} 失败：${(e as Error).message}；升级前容器已不存在，未创建新容器`,
        });
        const failure = rebuildFailure(id, e);
        if (failure !== e) throw failure;
        throw new ServiceError(
          `升级 ${id} 到 ${imageTag} 失败：${(e as Error).message}。升级前容器就不存在，`
          + '本次没有留下新容器；数据目录没有改动，处理后可以再次启动或升级',
        );
      }
      // ③ 起不来就退回旧版本，别把实例丢在半路
      let rollbackError = '';
      try {
        await this.o.docker.remove(id, { removeData: false });
        await this.o.docker.createInstance(spec(from), settings, runtimeMode);
        await this.o.docker.start(id);
      } catch (re) {
        rollbackError = (re as Error).message;
      }
      recordAudit(this.o.db, {
        actor, action: 'upgrade-instance-image', target: id, result: 'fail',
        detail: `${from} → ${imageTag} 失败：${(e as Error).message}`
          + (rollbackError ? `；回滚也失败：${rollbackError}` : '；已回滚到原版本'),
      });
      if (rollbackError) {
        throw new ServiceError(
          `升级 ${id} 到 ${imageTag} 失败：${(e as Error).message}。`
          + `**回滚也失败了**：${rollbackError}。实例当前不可用，数据目录仍在，`
          + `请人工用原版本 ${from} 重建`,
        );
      }
      throw new ServiceError(
        `升级 ${id} 到 ${imageTag} 失败：${(e as Error).message}。已回滚到 ${from}，实例照常运行`,
      );
    }

    this.o.repo.setImageTag(id, imageTag);
    recordAudit(this.o.db, {
      actor, action: 'upgrade-instance-image', target: id,
      result: 'ok', detail: `${from} → ${imageTag}`,
    });
    return { from, to: imageTag, rolledBack: false };
  }

  async logs(id: string, tail = 200): Promise<string> {
    this.assertExists(id);
    await this.o.docker.assertManaged(id);
    return this.o.docker.logs(id, tail);
  }

  /** 跟随日志。与 logs 走同一套存在性与归属校验，返回未解帧的原始流 */
  async logStream(
    id: string,
    opts: { tail?: number; since?: string } = {},
  ): Promise<NodeJS.ReadableStream> {
    this.assertExists(id);
    await this.o.docker.assertManaged(id);
    return this.o.docker.logStream(id, opts);
  }
}
