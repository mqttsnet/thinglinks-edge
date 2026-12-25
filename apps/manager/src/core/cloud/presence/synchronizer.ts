import { DeviceIdentities } from '../../edge/device-identity.ts';
import type { Db } from '../../db.ts';
import { ownedDevices, successfulDevices } from './results.ts';
import { withDeadline } from './deadline.ts';

export type PresenceState = 'ONLINE' | 'OFFLINE';
export interface PresenceDiagnostic {
  deviceId: string;
  desiredStatus: PresenceState | null;
  confirmedStatus: PresenceState | null;
  confirmedAt: string | null;
  failures: number;
  nextAttemptAt: string | null;
  observed: number;
  sourceConflict: boolean;
  sources: { instanceId: string; state: boolean | null; activity: number }[];
  lastError: string;
}
export interface PresenceCloud {
  status(): { state: string; deviceIdentification: string };
  onStateChange(handler: () => void): () => void;
  querySubDevices(deviceIds: string[], expectedGatewayId: string, signal?: AbortSignal): Promise<unknown>;
  updateSubDeviceStatus(statuses: { deviceId: string; status: PresenceState }[], expectedGatewayId: string, signal?: AbortSignal): Promise<unknown>;
}
interface Source { online: boolean | undefined; activity: number }
interface Device {
  sources: Map<string, Source>;
  revision: number;
  confirmed: PresenceState | undefined;
  confirmedAt: number;
  nextAttemptAt: number;
  failures: number;
  observed: number;
  confirmedObserved: number;
  sourcesDirty: boolean;
  offlineBlocked: boolean;
  /** 这台设备还没解决的同步错误，同步成功后清空 */
  error: string;
}
interface Snapshot { id: string; device: Device; revision: number; status: PresenceState; observed: number }
interface Options {
  db: Db;
  cloud: PresenceCloud;
  listInstances(signal: AbortSignal): Promise<{ id: string; running: boolean; state?: string }[]>;
  now?: () => number;
  /** repeated：和上一次相同，用来避免重复打日志 */
  onError?: (message: string, repeated: boolean) => void;
  /** 之前报过的错误已经全部恢复 */
  onRecovered?: () => void;
  /** Polling only detects actual container stop/removal; it is not a device-silence timeout. */
  intervalMs?: number;
  instanceTimeoutMs?: number;
  /** 设备编码归属。不传就按同一个库就地建一个 —— 归属检查不能因为装配漏了就跳过 */
  identities?: DeviceIdentities;
}
const MAX_SOURCES = 10_000;
const REFRESH_MS = 5 * 60_000;
const MAX_BATCH = 100;

/**
 * Live-ingest presence, separate from durable telemetry replay. Cloud ownership is checked before
 * each bounded status batch. This client check does not replace authorization in the Cloud server.
 */
export class PresenceSynchronizer {
  readonly #o: Options;
  readonly #now: () => number;
  #gatewayId = '';
  #devices = new Map<string, Device>();
  #sources = 0;
  #epoch = 0;
  #closed = false;
  #timer: NodeJS.Timeout | undefined;
  #unsubscribe: (() => void) | undefined;
  #round: Promise<void> | undefined;
  #abort: AbortController | undefined;
  #lastError = '';
  /** device：个别设备，等待重试；round：整轮没做成；limit：达到上限，不会自己恢复 */
  #errorScope: 'device' | 'round' | 'limit' = 'limit';
  #roundFailed = false;
  #roundChecked = false;

  readonly #identities: DeviceIdentities;
  constructor(options: Options) {
    this.#o = options; this.#now = options.now ?? Date.now;
    this.#identities = options.identities ?? new DeviceIdentities(options.db);
  }

  start(): void {
    if (this.#closed || this.#timer) return;
    this.#unsubscribe = this.#o.cloud.onStateChange(() => {
      this.#epoch++; this.#abort?.abort();
      this.#selectGateway();
      for (const device of this.#devices.values()) {
        device.confirmed = undefined;
        device.nextAttemptAt = 0;
        // Broker reconnect is not new device evidence. Quiet sources stay unknown until live ingest.
        for (const source of device.sources.values()) if (source.online === true) source.online = undefined;
        device.revision++;
      }
    });
    this.#timer = setInterval(() => { void this.runOnce(); }, this.#o.intervalMs ?? 5_000);
    this.#timer.unref();
    void this.runOnce();
  }

  /** Called only after authenticated, validated live uplink has been recorded locally. */
  observeUplink(instanceId: string, deviceId: string): void { this.#observe(instanceId, deviceId, true); }

  /** Explicit false only. A registration or status:true is not proof of live data. */
  observeOffline(instanceId: string, deviceId: string): void { this.#observe(instanceId, deviceId, false); }

  /** A peer's cached good state may preserve ONLINE, but only fresh accepted data may establish it. */
  observeAggregate(instanceId: string, deviceId: string, online: boolean | undefined, freshData: boolean): void {
    this.#observe(instanceId, deviceId, online, freshData);
  }

  #observe(instanceId: string, deviceId: string, online: boolean | undefined, freshData = online === true): void {
    if (this.#closed) return;
    this.#selectGateway();
    if (!this.#gatewayId || !instanceId || !deviceId || deviceId === '_gateway' || deviceId === this.#gatewayId) return;
    // 编码归别的实例：这个实例的在线判断只留在本机，不能拿去改云端那台设备的状态
    if (!this.#identities.use(instanceId, deviceId, 'presence')) return;
    let device = this.#devices.get(deviceId);
    if (!device) {
      if (this.#sources >= MAX_SOURCES) { this.#error('子设备状态同步候选达到上限；采集继续，新增状态尚未同步'); return; }
      device = this.#newDevice();
      this.#devices.set(deviceId, device);
    }
    let source = device.sources.get(instanceId);
    if (!source) {
      if (this.#sources >= MAX_SOURCES) { this.#markConflict(deviceId, device); this.#error('子设备状态同步来源达到上限；该设备离线状态需人工核对'); return; }
      source = { online: undefined, activity: 0 }; device.sources.set(instanceId, source); this.#sources++;
      device.sourcesDirty = true;
    }
    if (online === true && !freshData && source.online !== true) online = undefined;
    source.activity++;
    if (online === true && freshData) device.observed++;
    if (source.online !== online) {
      const before = this.#desired(device);
      source.online = online;
      device.revision++;
      // An additional active source does not require another Cloud action log entry.
      if (before !== this.#desired(device)) device.nextAttemptAt = 0;
    }
  }

  runOnce(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    if (this.#round) return this.#round;
    this.#abort = new AbortController();
    this.#roundFailed = false; this.#roundChecked = false;
    this.#round = this.#run(this.#abort.signal).catch(() => { this.#error('子设备状态同步未完成，等待下一轮重试', 'round'); })
      .finally(() => { this.#settle(); this.#round = undefined; this.#abort = undefined; });
    return this.#round;
  }

  async close(): Promise<void> {
    this.#closed = true; this.#epoch++; this.#abort?.abort();
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#unsubscribe?.(); this.#unsubscribe = undefined;
    // Cancel transport waits and await the owned round; no timer or late state mutation survives close.
    await this.#round;
  }

  /** Read-only, per-device cloud-edge evidence for the operator console. */
  diagnostics(instanceId?: string): PresenceDiagnostic[] {
    this.#selectGateway();
    const rows = this.#gatewayId
      ? this.#o.db.prepare(`SELECT device_id, instance_id, confirmed_status, source_conflict
          FROM cloud_presence WHERE gateway_id=?${instanceId ? ' AND instance_id=?' : ''}
          ORDER BY device_id, instance_id`).all(...(instanceId ? [this.#gatewayId, instanceId] : [this.#gatewayId])) as
          { device_id: string; instance_id: string; confirmed_status: PresenceState | null; source_conflict: number }[]
      : [];
    const byDevice = new Map<string, PresenceDiagnostic>();
    for (const [deviceId, device] of this.#devices) {
      const sources = [...device.sources.entries()]
        .filter(([id]) => !instanceId || id === instanceId)
        .map(([id, source]) => ({ instanceId: id, state: source.online ?? null, activity: source.activity }));
      if (instanceId && !sources.length) continue;
      byDevice.set(deviceId, { deviceId, desiredStatus: this.#desired(device) ?? null,
        confirmedStatus: device.confirmed ?? null,
        confirmedAt: device.confirmedAt ? new Date(device.confirmedAt).toISOString() : null,
        failures: device.failures, nextAttemptAt: device.nextAttemptAt ? new Date(device.nextAttemptAt).toISOString() : null,
        observed: device.observed, sourceConflict: device.offlineBlocked, sources, lastError: device.error || this.#sharedError() });
    }
    for (const row of rows) {
      const current = byDevice.get(row.device_id);
      if (current) { current.sourceConflict ||= row.source_conflict === 1; continue; }
      byDevice.set(row.device_id, { deviceId: row.device_id, desiredStatus: null,
        confirmedStatus: row.confirmed_status, confirmedAt: null, failures: 0, nextAttemptAt: null,
        observed: 0, sourceConflict: row.source_conflict === 1,
        sources: [{ instanceId: row.instance_id, state: null, activity: 0 }], lastError: this.#sharedError() });
    }
    return [...byDevice.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId));
  }

  #newDevice(): Device {
    return { sources: new Map(), revision: 0, confirmed: undefined, confirmedAt: 0, nextAttemptAt: 0, failures: 0, observed: 0, confirmedObserved: 0, sourcesDirty: false, offlineBlocked: false, error: '' };
  }

  #selectGateway(): void {
    const gatewayId = this.#o.cloud.status().deviceIdentification;
    if (gatewayId === this.#gatewayId) return;
    this.#gatewayId = gatewayId; this.#epoch++;
    this.#devices.clear(); this.#sources = 0;
    if (!gatewayId) return;
    const rows = this.#o.db.prepare('SELECT instance_id, device_id, source_conflict FROM cloud_presence WHERE gateway_id = ? LIMIT ?')
      .all(gatewayId, MAX_SOURCES) as { instance_id: string; device_id: string; source_conflict: number }[];
    for (const row of rows) {
      let device = this.#devices.get(row.device_id);
      if (!device) { device = this.#newDevice(); this.#devices.set(row.device_id, device); }
      // A running instance after Manager restart is unknown until fresh live ingestion.
      device.sources.set(row.instance_id, { online: undefined, activity: 0 }); this.#sources++;
      if (row.source_conflict) { device.offlineBlocked = true; this.#error('存在未完整跟踪的设备来源；该设备离线状态需人工核对'); }
    }
  }

  #desired(device: Device): PresenceState | undefined {
    const values = [...device.sources.values()].map(source => source.online);
    if (values.includes(true)) return 'ONLINE';
    return !device.offlineBlocked && values.length > 0 && values.every(value => value === false) ? 'OFFLINE' : undefined;
  }

  async #reconcileInstances(epoch: number, signal: AbortSignal): Promise<boolean> {
    const activity = new Map([...this.#devices.values()].flatMap(device =>
      [...device.sources.values()].map(source => [source, source.activity] as const)));
    let instances: { id: string; running: boolean; state?: string }[];
    try { instances = await withDeadline(current => this.#o.listInstances(current), signal, this.#o.instanceTimeoutMs ?? 3_000); }
    catch { this.#error('无法核对实例运行状态，本轮不推送子设备状态', 'round'); return false; }
    if (this.#closed || epoch !== this.#epoch) return false;
    // A paused process retains its run; collector lease expiry handles a prolonged pause.
    const running = new Set(instances.filter(instance => instance.running || instance.state === 'paused').map(instance => instance.id));
    for (const device of this.#devices.values()) {
      for (const [id, source] of device.sources) {
        if (!running.has(id) && source.online !== false && activity.get(source) === source.activity) {
          source.online = false; device.revision++; device.nextAttemptAt = 0;
        }
      }
    }
    return true;
  }

  #current(epoch: number, batch: Snapshot[]): Snapshot[] {
    if (this.#closed || epoch !== this.#epoch || this.#o.cloud.status().state !== 'online') return [];
    return batch.filter(item => this.#devices.get(item.id) === item.device && item.revision === item.device.revision && this.#desired(item.device) === item.status);
  }

  async #run(signal: AbortSignal): Promise<void> {
    this.#selectGateway();
    const epoch = this.#epoch;
    if (!this.#gatewayId || !(await this.#reconcileInstances(epoch, signal)) || this.#o.cloud.status().state !== 'online') return;
    this.#roundChecked = true;
    const now = this.#now();
    const candidates: Snapshot[] = [];
    for (const [id, device] of this.#devices) {
      const status = this.#desired(device);
      if (status && now >= device.nextAttemptAt && (device.sourcesDirty || device.confirmed !== status || (status === 'ONLINE' && device.observed > device.confirmedObserved && now - device.confirmedAt >= REFRESH_MS))) {
        candidates.push({ id, device, revision: device.revision, status, observed: device.observed });
      }
    }
    candidates.sort((a, b) => Number(a.device.confirmed === a.status) - Number(b.device.confirmed === b.status));
    const batch = candidates.slice(0, MAX_BATCH);
    if (!batch.length) return;
    const gatewayId = this.#gatewayId;
    let valid: Snapshot[] = [];
    try {
      const owned = ownedDevices(await this.#o.cloud.querySubDevices(batch.map(item => item.id), gatewayId, signal), batch.map(item => item.id), gatewayId);
      if (!(await this.#reconcileInstances(epoch, signal))) return;
      const current = this.#current(epoch, batch);
      const denied = current.filter(item => !owned.has(item.id));
      if (denied.length) this.#backoff(denied, '子设备归属未确认：响应缺失、失败、重复或不属于当前网关');
      valid = current.filter(item => owned.has(item.id));
      if (!valid.length) return;
      const needsStatusUpdate = (item: Snapshot) => item.device.confirmed !== item.status
        || (item.status === 'ONLINE' && item.observed > item.device.confirmedObserved && now - item.device.confirmedAt >= REFRESH_MS);
      // Source ownership needs persistence even when an old OFFLINE needs no Cloud status refresh.
      for (const item of valid.filter(item => !needsStatusUpdate(item))) {
        if (this.#persist(gatewayId, item) === 'stored') { item.device.sourcesDirty = false; item.device.error = ''; }
        else this.#backoff([item], '子设备状态来源达到上限；保持待核对并退避重试');
      }
      valid = valid.filter(needsStatusUpdate);
      // Retain correction responsibility before any Cloud side effect, including a lost response/crash.
      valid = valid.filter(item => {
        const retained = this.#persist(gatewayId, item, false);
        if (retained !== 'stored') this.#backoff([item], '子设备状态来源达到上限；保持待核对并退避重试');
        return retained !== 'missing';
      });
      valid = this.#current(epoch, valid);
      if (!valid.length) return;
      // The request may change Cloud even when its response is lost or superseded. A former
      // confirmation must not suppress the compensating update after a local state round trip.
      for (const item of valid) item.device.confirmed = undefined;
      const response = await this.#o.cloud.updateSubDeviceStatus(valid.map(item => ({ deviceId: item.id, status: item.status })), gatewayId, signal);
      const succeeded = successfulDevices(response, valid.map(item => item.id));
      if (!(await this.#reconcileInstances(epoch, signal))) return;
      const remaining = this.#current(epoch, valid);
      this.#backoff(remaining.filter(item => !succeeded.has(item.id)), '云端子设备状态存在逐项失败或缺失，尚未确认同步');
      for (const item of remaining.filter(item => succeeded.has(item.id))) {
        const retained = this.#persist(gatewayId, item);
        item.device.confirmed = item.status; item.device.confirmedAt = now;
        item.device.confirmedObserved = item.observed;
        item.device.sourcesDirty = retained !== 'stored';
        if (retained === 'stored') { item.device.failures = 0; item.device.nextAttemptAt = 0; item.device.error = ''; }
        else this.#backoff([item], '子设备状态来源达到上限；保持待核对并退避重试');
      }
    } catch {
      this.#backoff(this.#current(epoch, valid.length ? valid : batch), '云端子设备状态请求或响应校验失败，等待退避重试');
    }
  }

  #markConflict(deviceId: string, device: Device): void {
    device.offlineBlocked = true;
    // This update needs no extra row, even when old gateways occupy the entire persistence budget.
    this.#o.db.prepare('UPDATE cloud_presence SET source_conflict = 1 WHERE gateway_id = ? AND device_id = ?')
      .run(this.#gatewayId, deviceId);
  }

  #persist(gatewayId: string, item: Snapshot, confirmed = true): 'stored' | 'guarded' | 'missing' {
    const sources = [...item.device.sources].filter(([, source]) => source.online !== undefined);
    return this.#o.db.transaction(() => {
      const existing = this.#o.db.prepare('SELECT 1 FROM cloud_presence WHERE gateway_id = ? AND instance_id = ? AND device_id = ?');
      const needed = sources.filter(([id]) => !existing.get(gatewayId, id, item.id)).length;
      const total = (this.#o.db.prepare('SELECT count(*) n FROM cloud_presence').get() as { n: number }).n;
      if (total + needed > MAX_SOURCES) {
        this.#markConflict(item.id, item.device);
        this.#error('子设备状态持久化达到上限；该设备离线状态需人工核对，采集继续');
        // A retained conflict guard still permits an evidenced ONLINE; it prevents restart from
        // inferring OFFLINE from the incomplete source list. No row means no state side effect.
        const retained = this.#o.db.prepare('UPDATE cloud_presence SET confirmed_status = ? WHERE gateway_id = ? AND device_id = ?')
          .run(confirmed ? item.status : null, gatewayId, item.id).changes;
        return retained ? 'guarded' : 'missing';
      }
      const upsert = this.#o.db.prepare(`INSERT INTO cloud_presence (gateway_id, instance_id, device_id, confirmed_status, source_conflict)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (gateway_id, instance_id, device_id) DO UPDATE SET confirmed_status = excluded.confirmed_status, source_conflict = MAX(source_conflict, excluded.source_conflict)`);
      for (const [id] of sources) upsert.run(gatewayId, id, item.id, confirmed ? item.status : null, item.device.offlineBlocked ? 1 : 0);
      return 'stored';
    })();
  }

  #backoff(items: Snapshot[], message: string): void {
    if (!items.length) return;
    for (const item of items) {
      item.device.failures = Math.min(item.device.failures + 1, 7);
      item.device.nextAttemptAt = this.#now() + Math.min(300_000, 5_000 * 2 ** (item.device.failures - 1));
      item.device.error = message;
    }
    this.#error(message, 'device');
  }
  #error(message: string, scope: 'device' | 'round' | 'limit' = 'limit'): void {
    if (scope !== 'limit') this.#roundFailed = true;
    const repeated = message === this.#lastError;
    this.#lastError = message; this.#errorScope = scope;
    this.#o.onError?.(message, repeated);
  }
  /** 整轮或达到上限的错误与每台设备都有关，个别设备的错误只显示在那台设备上。 */
  #sharedError(): string { return this.#errorScope === 'device' ? '' : this.#lastError; }

  /** 一轮核对完、没有新错误、也没有设备等着重试时，之前的错误已经恢复，不能继续显示。 */
  #settle(): void {
    if (!this.#lastError || this.#errorScope === 'limit' || this.#roundFailed || !this.#roundChecked) return;
    if ([...this.#devices.values()].some(device => device.error !== '')) return;
    this.#lastError = '';
    this.#o.onRecovered?.();
  }
}
