/**
 * 现场设备台账与点位表。
 *
 * 数据来源是**实例里的 `@thinglinks` 节点主动回报**，不是解析 flows.json 反推
 * （`06-功能可行性审视.md` 第 2 节：方案 A 脆弱，只能尽力探测；方案 B 才是可信台账）。
 *
 * 因此这里的内容**天然不完整**：用户用原生 modbus/opcua 节点采的那部分，
 * 平台看不见。界面上必须如实标注「未纳管」，不能让用户以为看到的是全部 ——
 * 06 号文把这条定为诚信问题。
 *
 * 只存**当前值**，不存时序。历史数据在云端 TDengine，边缘不做 historian。
 */
import type { Db } from '../db.ts';
import { shouldStore, type ValueHistory } from './history.ts';

export interface FieldDeviceInput {
  nodeId: string;
  name: string;
  protocol?: string;
  address?: string;
  model?: string;
  manufacturer?: string;
}

export interface FieldDeviceRecord {
  instanceId: string;
  nodeId: string;
  name: string;
  protocol: string;
  address: string;
  model: string;
  manufacturer: string;
  online: boolean;
  lastSeen: string | null;
  registeredAt: string;
}

export interface FieldTagInput {
  nodeId: string;
  serviceCode?: string | undefined;
  tagId: string;
  name?: string;
  unit?: string;
  dataType?: string;
}

export interface FieldTagRecord {
  instanceId: string;
  nodeId: string;
  serviceCode: string;
  tagId: string;
  name: string;
  unit: string;
  dataType: string;
  /** 最近一次上报的值，已还原为原始类型；从未上报过时为 null */
  lastValue: unknown;
  quality: string;
  lastAt: string | null;
}

export interface TagValueInput {
  nodeId: string;
  serviceCode?: string | undefined;
  tagId: string;
  value: unknown;
  /** 质量码，留空按 good 处理 */
  quality?: string;
  /** 采集时刻，ISO 串；留空用当前时间 */
  at?: string;
}

/** 已落库的一条值（服务编码、质量码、时刻都已规范化），交给点位告警求值 */
export interface RecordedValue { nodeId: string; serviceCode: string; tagId: string; value: unknown; quality: string; at: string }

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

const nowIso = () => new Date().toISOString();

export function fieldServiceCode(value: unknown): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(value)
    || ['__proto__', 'constructor', 'prototype'].includes(value)) throw new RegistryError('服务编码格式无效');
  return value;
}

function assertId(value: string, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RegistryError(`${what} 不能为空`);
  }
  if (value.length > 128) throw new RegistryError(`${what} 过长（上限 128）：${value.slice(0, 32)}…`);
  return value;
}

export class FieldRegistry {
  private readonly db: Db;
  /**
   * 点位历史。留空表示这个部署不记历史 —— 记录入口只有一个（recordValues），
   * 由它顺手写掉，而不是让调用方记得再调一次。两处写入迟早会漏掉一处，
   * 而漏掉的表现是「有些点位有趋势、有些没有」，极难查。
   */
  private readonly history?: ValueHistory | undefined;
  /**
   * 写完当前值之后的回调（点位告警求值）。与历史同理放在唯一的入口里：
   * 放到各个调用点去调，总有一条上报路径会漏掉，而漏掉的表现是「有的点位从不报警」。
   * 回调在事务提交之后执行，抛错只记日志 —— 告警求值出问题不能让采集数据丢失。
   */
  private readonly onRecorded?: ((instanceId: string, values: RecordedValue[]) => void) | undefined;

  constructor(db: Db, history?: ValueHistory | undefined, onRecorded?: ((instanceId: string, values: RecordedValue[]) => void) | undefined) {
    this.db = db;
    this.history = history;
    this.onRecorded = onRecorded;
  }

  /** 注册或更新一台现场设备。重复注册是幂等的 —— flow 重启会重放注册 */
  upsertDevice(instanceId: string, d: FieldDeviceInput): void {
    assertId(instanceId, 'instanceId');
    assertId(d.nodeId, 'nodeId');
    this.db.prepare(
      `INSERT INTO field_device (instance_id, node_id, name, protocol, address, model, manufacturer)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(instance_id, node_id) DO UPDATE SET
         name = excluded.name, protocol = excluded.protocol, address = excluded.address,
         model = excluded.model, manufacturer = excluded.manufacturer`,
    ).run(instanceId, d.nodeId, d.name ?? d.nodeId, d.protocol ?? '', d.address ?? '',
          d.model ?? '', d.manufacturer ?? '');
  }

  setDeviceOnline(instanceId: string, nodeId: string, online: boolean): void {
    this.db.prepare(
      'UPDATE field_device SET online = ?, last_seen = ? WHERE instance_id = ? AND node_id = ?',
    ).run(online ? 1 : 0, nowIso(), instanceId, nodeId);
  }

  /** Observer aggregation changes presence without pretending that new device data arrived. */
  setObservedOnline(instanceId: string, nodeId: string, online: boolean): void {
    this.db.prepare('UPDATE field_device SET online = ? WHERE instance_id = ? AND node_id = ?')
      .run(online ? 1 : 0, instanceId, nodeId);
  }

  /** 定义一个点位。同样幂等 */
  upsertTag(instanceId: string, t: FieldTagInput): void {
    assertId(instanceId, 'instanceId');
    assertId(t.nodeId, 'nodeId');
    assertId(t.tagId, 'tagId');
    const serviceCode = fieldServiceCode(t.serviceCode);
    this.db.prepare(
      `INSERT INTO field_tag (instance_id, node_id, service_code, tag_id, name, unit, data_type)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(instance_id, node_id, service_code, tag_id) DO UPDATE SET
         name = excluded.name, unit = excluded.unit, data_type = excluded.data_type`,
    ).run(instanceId, t.nodeId, serviceCode, t.tagId, t.name ?? t.tagId, t.unit ?? '', t.dataType ?? '');
  }

  /**
   * 记录点位当前值。
   *
   * 值以 JSON 串落库，读出时还原 —— 数值、布尔、字符串、对象都能原样回来，
   * 存成 TEXT 再猜类型会把 `"1"` 和 `1` 弄混。
   *
   * 未定义过的点位会**自动补一条定义**：现场常见先有值后补元数据，
   * 丢掉这类值会让界面出现「有设备没点位」的空洞。
   */
  recordValues(instanceId: string, values: TagValueInput[], options: { updateOnline?: boolean } = {}): number {
    assertId(instanceId, 'instanceId');
    const upsertTag = this.db.prepare(
      `INSERT INTO field_tag (instance_id, node_id, service_code, tag_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(instance_id, node_id, service_code, tag_id) DO NOTHING`,
    );
    const setValue = this.db.prepare(
      `UPDATE field_tag SET last_value = ?, quality = ?, last_at = ?
       WHERE instance_id = ? AND node_id = ? AND service_code = ? AND tag_id = ?`,
    );
    // 上一条的值 / 质量 / 上次存历史的时刻 —— 一次查表就够，见 history.ts 的说明
    const prevOf = this.db.prepare(
      `SELECT last_value AS value, quality, hist_at AS histAt FROM field_tag
        WHERE instance_id = ? AND node_id = ? AND service_code = ? AND tag_id = ?`,
    );
    const markHist = this.db.prepare(
      `UPDATE field_tag SET hist_at = ? WHERE instance_id = ? AND node_id = ? AND service_code = ? AND tag_id = ?`,
    );
    const touchDevice = this.db.prepare(
      options.updateOnline === false
        ? 'UPDATE field_device SET last_seen = ? WHERE instance_id = ? AND node_id = ?'
        : 'UPDATE field_device SET online = 1, last_seen = ? WHERE instance_id = ? AND node_id = ?',
    );

    const recorded: RecordedValue[] = [];
    const run = this.db.transaction((items: TagValueInput[]) => {
      for (const v of items) {
        assertId(v.nodeId, 'nodeId');
        assertId(v.tagId, 'tagId');
        const serviceCode = fieldServiceCode(v.serviceCode);
        const at = v.at ?? nowIso();
        const encoded = JSON.stringify(v.value ?? null);
        const quality = v.quality ?? 'good';
        upsertTag.run(instanceId, v.nodeId, serviceCode, v.tagId);

        /*
         * 历史要在 setValue **之前**判断：setValue 一跑，上一条的值就没了，
         * 而「变没变」正是要拿它比。顺序反了会让每个采样点都被当成「变了」，
         * 于是历史表按最大速率增长 —— 而现象只是磁盘悄悄变满。
         */
        if (this.history?.enabled) {
          const prev = prevOf.get(instanceId, v.nodeId, serviceCode, v.tagId) as
            { value?: string | null; quality?: string | null; histAt?: string | null } | undefined;
          const store = shouldStore(
            {
              value: prev?.value ?? undefined,
              quality: prev?.quality ?? undefined,
              histAt: prev?.histAt ?? undefined,
            },
            { value: encoded, quality, at },
            this.history.limits,
          );
          if (store) {
            this.history.append(instanceId, v.nodeId, v.tagId, { at, value: encoded, quality }, serviceCode);
            markHist.run(at, instanceId, v.nodeId, serviceCode, v.tagId);
          }
        }

        setValue.run(encoded, quality, at, instanceId, v.nodeId, serviceCode, v.tagId);
        // 有值上来说明设备是活的
        touchDevice.run(at, instanceId, v.nodeId);
        if (this.onRecorded) recorded.push({ nodeId: v.nodeId, serviceCode, tagId: v.tagId, value: v.value ?? null, quality, at });
      }
      return items.length;
    });
    const n = run(values);
    // 裁剪放在事务外：它是维护动作，没必要和数据写入绑在一个事务里互相拖
    this.history?.prune();
    if (this.onRecorded && recorded.length) {
      try { this.onRecorded(instanceId, recorded); } catch (e) { console.warn(`[alarms] 点位告警求值失败：${(e as Error).message}`); }
    }
    return n;
  }

  /**
   * 补录管理台不可达期间采到的值，`at` 是当时的采集时刻。
   *
   * 与 {@link recordValues} 的区别：历史按时刻补在中间；当前值和最近收到时间只往新的方向更新；
   * 不改在线状态，也不做点位告警求值 —— 拿旧数据触发告警，会让人去处理一件已经过去的事。
   * 同一批重复提交不会产生重复历史。
   */
  recordBuffered(instanceId: string, values: (TagValueInput & { at: string })[]): number {
    assertId(instanceId, 'instanceId');
    const upsertTag = this.db.prepare(
      `INSERT INTO field_tag (instance_id, node_id, service_code, tag_id) VALUES (?, ?, ?, ?)
       ON CONFLICT(instance_id, node_id, service_code, tag_id) DO NOTHING`,
    );
    const setNewer = this.db.prepare(
      `UPDATE field_tag SET last_value = ?, quality = ?, last_at = ?
        WHERE instance_id = ? AND node_id = ? AND service_code = ? AND tag_id = ? AND (last_at IS NULL OR last_at < ?)`,
    );
    const markHist = this.db.prepare(
      `UPDATE field_tag SET hist_at = ?
        WHERE instance_id = ? AND node_id = ? AND service_code = ? AND tag_id = ? AND (hist_at IS NULL OR hist_at < ?)`,
    );
    const seen = this.db.prepare(
      'UPDATE field_device SET last_seen = ? WHERE instance_id = ? AND node_id = ? AND (last_seen IS NULL OR last_seen < ?)',
    );
    const n = this.db.transaction((items: (TagValueInput & { at: string })[]) => {
      for (const v of items) {
        assertId(v.nodeId, 'nodeId');
        assertId(v.tagId, 'tagId');
        const serviceCode = fieldServiceCode(v.serviceCode);
        const scope = [instanceId, v.nodeId, serviceCode, v.tagId] as const;
        const value = JSON.stringify(v.value ?? null), quality = v.quality ?? 'good', { at } = v;
        upsertTag.run(...scope);
        if (this.history?.enabled) {
          const prev = this.history.before(instanceId, v.nodeId, v.tagId, serviceCode, at);
          const repeated = prev?.at === at && prev.value === value && prev.quality === quality;
          if (!repeated && shouldStore(
            { value: prev?.value ?? undefined, quality: prev?.quality, histAt: prev?.at }, { value, quality, at }, this.history.limits,
          )) {
            this.history.append(instanceId, v.nodeId, v.tagId, { at, value, quality }, serviceCode);
            markHist.run(at, ...scope, at);
          }
        }
        setNewer.run(value, quality, at, ...scope, at);
        seen.run(at, instanceId, v.nodeId, at);
      }
      return items.length;
    })(values);
    this.history?.prune();
    return n;
  }

  devices(instanceId?: string): FieldDeviceRecord[] {
    const rows = instanceId
      ? this.db.prepare('SELECT * FROM field_device WHERE instance_id = ? ORDER BY node_id').all(instanceId)
      : this.db.prepare('SELECT * FROM field_device ORDER BY instance_id, node_id').all();
    return (rows as Record<string, unknown>[]).map((r) => ({
      instanceId: String(r['instance_id']),
      nodeId: String(r['node_id']),
      name: String(r['name']),
      protocol: String(r['protocol']),
      address: String(r['address']),
      model: String(r['model']),
      manufacturer: String(r['manufacturer']),
      online: Number(r['online']) === 1,
      lastSeen: (r['last_seen'] as string | null) ?? null,
      registeredAt: String(r['registered_at']),
    }));
  }

  tags(instanceId?: string, nodeId?: string, serviceCode?: string): FieldTagRecord[] {
    const where: string[] = [];
    const args: string[] = [];
    if (instanceId) { where.push('instance_id = ?'); args.push(instanceId); }
    if (nodeId) { where.push('node_id = ?'); args.push(nodeId); }
    if (serviceCode !== undefined) { where.push('service_code = ?'); args.push(fieldServiceCode(serviceCode)); }
    const sql = `SELECT * FROM field_tag${where.length ? ' WHERE ' + where.join(' AND ') : ''}`
      + ' ORDER BY node_id, service_code, tag_id';
    const rows = this.db.prepare(sql).all(...args) as Record<string, unknown>[];
    return rows.map((r) => ({
      instanceId: String(r['instance_id']),
      nodeId: String(r['node_id']),
      serviceCode: String(r['service_code']),
      tagId: String(r['tag_id']),
      name: String(r['name']),
      unit: String(r['unit']),
      dataType: String(r['data_type']),
      lastValue: r['last_value'] === null || r['last_value'] === undefined
        ? null : JSON.parse(String(r['last_value'])),
      quality: String(r['quality']),
      lastAt: (r['last_at'] as string | null) ?? null,
    }));
  }

  /** 总览用。注意这些数字只涵盖已纳管的部分 */
  summary(instanceId?: string): { devices: number; online: number; tags: number } {
    const d = this.devices(instanceId);
    return {
      devices: d.length,
      online: d.filter((x) => x.online).length,
      tags: this.tags(instanceId).length,
    };
  }
}
