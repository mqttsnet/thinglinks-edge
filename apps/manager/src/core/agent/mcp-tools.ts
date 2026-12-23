/**
 * Edge MCP 只读工具与资源。
 *
 * 这里只做三件事：声明工具、校验参数、按令牌的生效范围裁剪结果。
 * 数据全部来自已有的核心读接口（台账、历史、实例服务、运维告警），不另写 SQL 查业务表，
 * 免得 MCP 与控制台对同一份数据给出两种口径。
 *
 * 刻意不返回的内容：设备地址（可能含 IP 和寄存器信息）、实例凭据、日志原文、应用探针的错误原文。
 */
import type { Db } from '../db.ts';
import { FieldRegistry, type FieldTagRecord } from '../edge/registry.ts';
import { HistoryRangeError, type ValueHistory } from '../edge/history.ts';
import { fieldRuntime, readFieldSummary } from '../dashboard/field-summary.ts';
import type { PresenceObservers } from '../edge/presence-observers/store.ts';
import type { MetricSample } from '../health/metrics-history.ts';
import type { InstanceHealth } from '../health/probes.ts';
import type { InstanceView } from '../instance/service.ts';
import type { AlertsService } from '../system/alerts/service.ts';
import type { PointAlarmService } from '../alarms/service.ts';
import type { AgentAccess, AgentScope } from './tokens.ts';
import type { DiagnosisReport, Locale } from '../diagnosis/engine.ts';

export interface McpToolDeps {
  db: Db;
  history?: ValueHistory | undefined;
  observers?: PresenceObservers | undefined;
  listInstances: () => Promise<InstanceView[]>;
  health: (id: string) => Promise<InstanceHealth>;
  latestMetrics?: (() => MetricSample | undefined) | undefined;
  alerts?: AlertsService | undefined;
  pointAlarms?: PointAlarmService | undefined;
  /** 自动诊断；不带日志与错误原文 */
  diagnose?: ((options: { locale: Locale; instanceId?: string; visible: (instanceId: string) => boolean; manager: boolean }) => Promise<DiagnosisReport>) | undefined;
  /** 测试注入；缺省为 Date.now */
  now?: (() => number) | undefined;
}

/** 参数不对：告诉调用方怎么改，不算越权 */
export class ToolInputError extends Error {}
/** 越权：令牌范围之外的实例。要写审计 */
export class ToolAccessError extends Error {
  readonly instanceId: string;
  constructor(instanceId: string) {
    super(`实例 ${instanceId} 不在此令牌的授权范围内`);
    this.instanceId = instanceId;
  }
}

export interface ToolResult {
  data: Record<string, unknown>;
  /** 写进审计的输出摘要：只要数量与范围，不要数值本身 */
  summary: Record<string, unknown>;
  instanceId?: string;
}

interface JsonSchema { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false }

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  scope: AgentScope | 'any';
  inputSchema: JsonSchema;
  run: (args: Record<string, unknown>, access: AgentAccess, deps: McpToolDeps) => Promise<ToolResult>;
}

const ID = { type: 'string', minLength: 1, maxLength: 128 };
const LIMIT_MAX = 1000;
const READ_POINTS_MAX = 100;
const TOPOLOGY_POINTS_MAX = 5000;
const FIND_POINTS_MAX = 500;
const OPERATIONS_WINDOW = 200;
const DAY_MS = 86_400_000;
const QUALITIES = ['good', 'bad', 'unknown'] as const;

function str(args: Record<string, unknown>, key: string, required: true): string;
function str(args: Record<string, unknown>, key: string, required?: false): string | undefined;
function str(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (required) throw new ToolInputError(`缺少参数 ${key}`);
    return undefined;
  }
  if (typeof value !== 'string' || value.length > 128 || (required && value === '')) throw new ToolInputError(`参数 ${key} 须为不超过 128 个字符的字符串`);
  return value;
}

function onlyKeys(args: Record<string, unknown>, keys: string[]): void {
  const extra = Object.keys(args).filter((key) => !keys.includes(key));
  if (extra.length) throw new ToolInputError(`不支持的参数：${extra.join(', ')}`);
}

function inScope(access: AgentAccess, instanceId: string): void {
  if (!access.instances.has(instanceId)) throw new ToolAccessError(instanceId);
}

function isoOrUndefined(args: Record<string, unknown>, key: string): string | undefined {
  const raw = str(args, key);
  if (raw === undefined) return undefined;
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) throw new ToolInputError(`参数 ${key} 须为 ISO 8601 时间，例如 2026-12-08T08:00:00Z`);
  // 历史表按字符串比较时间，统一成带 Z 的 ISO 才不会漏数据
  return new Date(at).toISOString();
}

function instanceNames(db: Db): Map<string, string> {
  return new Map((db.prepare('SELECT id, name FROM instance').all() as Array<{ id: string; name: string }>).map((r) => [r.id, r.name]));
}

function devicesOf(deps: McpToolDeps, instanceId: string) {
  return new FieldRegistry(deps.db).devices(instanceId).map((d) => {
    let online = d.online;
    let presence: 'online' | 'offline' | 'unknown' = d.online ? 'online' : 'offline';
    if (deps.observers?.hasObservers(d.instanceId, d.nodeId)) {
      const state = deps.observers.aggregate(d.instanceId, d.nodeId);
      online = state === true;
      presence = state === undefined ? 'unknown' : state ? 'online' : 'offline';
    }
    return {
      instanceId: d.instanceId, nodeId: d.nodeId, name: d.name, protocol: d.protocol, model: d.model,
      manufacturer: d.manufacturer, online, presence, lastSeen: d.lastSeen,
    };
  });
}

function point(t: FieldTagRecord) {
  return {
    instanceId: t.instanceId, nodeId: t.nodeId, serviceCode: t.serviceCode, tagId: t.tagId, name: t.name,
    unit: t.unit, dataType: t.dataType, value: t.lastValue, quality: t.quality || 'unknown', updatedAt: t.lastAt,
  };
}

/** 与仪表盘同一口径：没收到过值或质量码为空 / unknown 算未知，good 以外的都算异常 */
function qualityClass(t: FieldTagRecord): typeof QUALITIES[number] {
  if (t.lastAt === null || t.quality === '' || t.quality === 'unknown') return 'unknown';
  return t.quality === 'good' ? 'good' : 'bad';
}

function intArg(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const value = args[key] === undefined ? fallback : args[key];
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) throw new ToolInputError(`${key} 须为 1–${max} 的整数`);
  return value as number;
}

/**
 * 运维告警：最近若干条事件，以及其中仍未恢复的告警（同一告警按时间倒序第一次出现的就是它的最新状态）。
 * 实例反复重启这一类只给令牌可访问的实例。
 */
function operationsAlerts(access: AgentAccess, alerts: AlertsService, limit: number) {
  const events = alerts.events(limit).items
    .filter((e) => e.kind !== 'instance-restarts' || access.instances.has(e.source))
    .map((e) => ({ id: e.id, incidentId: e.incidentId, kind: e.kind, source: e.source, phase: e.phase, message: e.message, occurredAt: e.occurredAt }));
  const latest = new Map<string, typeof events[number]>();
  for (const e of events) if (!latest.has(e.incidentId)) latest.set(e.incidentId, e);
  return { events, active: [...latest.values()].filter((e) => e.phase === 'triggered') };
}

/** 没给 serviceCode 时：唯一匹配就用它，多个服务都有同名点位就要求调用方说清楚 */
function resolveService(deps: McpToolDeps, instanceId: string, nodeId: string, tagId: string, serviceCode: string | undefined): string {
  if (serviceCode !== undefined) return serviceCode;
  const services = [...new Set(new FieldRegistry(deps.db).tags(instanceId, nodeId).filter((t) => t.tagId === tagId).map((t) => t.serviceCode))];
  if (services.length > 1) throw new ToolInputError(`点位 ${tagId} 同时属于服务 ${services.join('、')}，请指定 serviceCode`);
  return services[0] ?? '';
}

const SITE_OVERVIEW: ToolDefinition = {
  name: 'get_site_overview',
  title: '现场总览',
  description: '一次调用看全局，建议最先调用：可访问实例数与运行数；有 health:read 时附各健康结论的实例数；'
    + '有 field:read 时附设备在线 / 离线 / 未确认数与点位质量（good / bad / unknown）计数；'
    + `有 alerts:read 时附活动点位告警（按严重程度、未确认数）与最近 ${OPERATIONS_WINDOW} 条运维事件中仍未恢复的数量。只有计数，不含点位值。`,
  scope: 'any',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  async run(args, access, deps) {
    onlyKeys(args, []);
    const names = instanceNames(deps.db);
    const ids = [...access.instances].filter((id) => names.has(id));
    let views: InstanceView[] | undefined;
    try { views = await deps.listInstances(); } catch { views = undefined; }
    const running = ids.filter((id) => views?.find((v) => v.id === id)?.running === true).length;
    const instances: Record<string, unknown> = { total: ids.length, running, notRunning: views ? ids.length - running : null, statusAvailable: views !== undefined };
    if (access.scopes.has('health:read')) {
      const latest = deps.latestMetrics?.();
      const verdicts = { healthy: 0, degraded: 0, down: 0, unknown: 0 };
      for (const id of ids) {
        const verdict = latest?.instances[id]?.verdict;
        verdicts[verdict && verdict in verdicts ? verdict as keyof typeof verdicts : 'unknown']++;
      }
      instances['verdicts'] = verdicts;
    }
    const data: Record<string, unknown> = { generatedAt: new Date(deps.now?.() ?? Date.now()).toISOString(), instances };
    const summary: Record<string, unknown> = { instances: ids.length };
    if (access.scopes.has('field:read')) {
      const field = readFieldSummary(deps.db, new Set(ids), fieldRuntime(views));
      data['field'] = { devices: field.devices, points: field.tags, lastReportedAt: field.lastReportedAt };
      summary['devices'] = field.devices.total; summary['points'] = field.tags.total;
    }
    if (access.scopes.has('alerts:read')) {
      const visible = (instanceId: string) => access.instances.has(instanceId);
      const active = deps.pointAlarms?.alarms(visible).filter((a) => a.status === 'active');
      let point: Record<string, unknown> | null = null;
      if (active) {
        const bySeverity = { critical: 0, warning: 0, info: 0 };
        for (const alarm of active) bySeverity[alarm.severity]++;
        point = { active: active.length, unacknowledged: active.filter((a) => !a.acknowledgedAt).length, bySeverity };
      }
      const operations = deps.alerts ? { active: operationsAlerts(access, deps.alerts, OPERATIONS_WINDOW).active.length } : null;
      data['alarms'] = { point, operations };
      summary['pointActive'] = active?.length ?? 0;
    }
    return { data, summary };
  },
};

const FIND_POINTS: ToolDefinition = {
  name: 'find_points',
  title: '查找点位',
  description: '跨设备查找点位并带出当前值：query 按点位编码、名称、单位、设备编码、设备名称和服务编码做不区分大小写的包含匹配；'
    + `quality 只看 good / bad / unknown（bad 为质量不好，unknown 为从未收到或质量未知）；可按实例筛选。最多返回 limit 条（默认 100，最多 ${FIND_POINTS_MAX}），matched 为全部匹配数。`,
  scope: 'field:read',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', maxLength: 128 }, instanceId: ID,
      quality: { type: 'string', enum: [...QUALITIES] },
      limit: { type: 'integer', minimum: 1, maximum: FIND_POINTS_MAX },
    },
    additionalProperties: false,
  },
  async run(args, access, deps) {
    onlyKeys(args, ['query', 'instanceId', 'quality', 'limit']);
    const query = str(args, 'query')?.trim().toLowerCase() ?? '';
    const instanceId = str(args, 'instanceId');
    const quality = str(args, 'quality');
    if (quality !== undefined && !(QUALITIES as readonly string[]).includes(quality)) throw new ToolInputError(`quality 须为 ${QUALITIES.join(' / ')}`);
    const limit = intArg(args, 'limit', 100, FIND_POINTS_MAX);
    if (instanceId !== undefined) inScope(access, instanceId);
    const registry = new FieldRegistry(deps.db);
    const matches: Array<ReturnType<typeof point> & { deviceName: string }> = [];
    for (const id of instanceId !== undefined ? [instanceId] : [...access.instances].sort()) {
      const deviceNames = new Map(registry.devices(id).map((d) => [d.nodeId, d.name]));
      for (const t of registry.tags(id)) {
        const deviceName = deviceNames.get(t.nodeId) ?? '';
        if (quality !== undefined && qualityClass(t) !== quality) continue;
        if (query && ![t.tagId, t.name, t.unit, t.nodeId, deviceName, t.serviceCode].some((field) => field.toLowerCase().includes(query))) continue;
        matches.push({ ...point(t), deviceName });
      }
    }
    const points = matches.slice(0, limit);
    return {
      data: { points, matched: matches.length, truncated: matches.length > limit },
      summary: { matched: matches.length, returned: points.length },
      ...(instanceId ? { instanceId } : {}),
    };
  },
};

const SUMMARIZE_HISTORY: ToolDefinition = {
  name: 'summarize_history',
  title: '点位历史概况',
  description: '一个点位在时间范围内的概况（默认最近 24 小时），在边缘现算、不返回逐条样本：样本数、首末值、最小 / 最大值及出现时刻、'
    + '时间加权平均（只算质量 good 的数值时段），开关量和状态字给各状态累计秒数；goodSec / badSec / gapSec 是有好数据、质量不好、没有数据的秒数。'
    + '历史只在值变化或隔一段时间才存，一条样本最多被信 holdSec 秒，超出部分算空档而不是沿用旧值。需要逐条样本时用 query_history。',
  scope: 'field:read',
  inputSchema: {
    type: 'object',
    properties: {
      instanceId: ID, nodeId: ID, tagId: ID,
      serviceCode: { type: 'string', maxLength: 128 },
      since: { type: 'string', description: 'ISO 8601 开始时间，缺省为 until 前 24 小时' },
      until: { type: 'string', description: 'ISO 8601 结束时间，缺省为现在' },
    },
    required: ['instanceId', 'nodeId', 'tagId'], additionalProperties: false,
  },
  async run(args, access, deps) {
    onlyKeys(args, ['instanceId', 'nodeId', 'tagId', 'serviceCode', 'since', 'until']);
    const instanceId = str(args, 'instanceId', true);
    const nodeId = str(args, 'nodeId', true);
    const tagId = str(args, 'tagId', true);
    inScope(access, instanceId);
    const until = isoOrUndefined(args, 'until') ?? new Date(deps.now?.() ?? Date.now()).toISOString();
    const since = isoOrUndefined(args, 'since') ?? new Date(Date.parse(until) - DAY_MS).toISOString();
    if (since >= until) throw new ToolInputError('since 须早于 until');
    if (!deps.history || !deps.history.enabled) {
      return { data: { enabled: false, reason: '这台网关没有开启点位历史' }, summary: { enabled: false }, instanceId };
    }
    const serviceCode = resolveService(deps, instanceId, nodeId, tagId, str(args, 'serviceCode'));
    try {
      const result = deps.history.summary({ instanceId, nodeId, tagId, serviceCode, since, until });
      return { data: { enabled: true, serviceCode, ...result }, summary: { samples: result.samples, valueType: result.valueType }, instanceId };
    } catch (error) {
      if (error instanceof HistoryRangeError) throw new ToolInputError(error.message);
      throw error;
    }
  },
};

const LIST_ALARM_RULES: ToolDefinition = {
  name: 'list_alarm_rules',
  title: '点位告警规则',
  description: '列出此令牌可访问实例上的点位告警规则及当前状态：作用点位、类型（threshold 阈值 / rate 变化率 / stale 失联 / anomaly 异常检测）、比较符与阈值、回差、'
    + '每分钟变化上限、失联秒数、触发与恢复延时、严重程度、是否启用，以及 normal / pending / active 状态、是否已确认、抑制到何时。'
    + '异常检测规则另有灵敏度、启用的检测器（spike 突变 / stuck 卡死 / profile 时段偏离）和学习状态（learning 字段）；学到的正常范围用 get_point_baseline 查。可按实例筛选。',
  scope: 'alerts:read',
  inputSchema: { type: 'object', properties: { instanceId: ID }, additionalProperties: false },
  async run(args, access, deps) {
    onlyKeys(args, ['instanceId']);
    const instanceId = str(args, 'instanceId');
    if (instanceId !== undefined) inScope(access, instanceId);
    if (!deps.pointAlarms) return { data: { enabled: false, rules: [] }, summary: { enabled: false } };
    const visible = (id: string) => access.instances.has(id) && (instanceId === undefined || id === instanceId);
    const states = new Map(deps.pointAlarms.alarms(visible).map((a) => [a.ruleId, a]));
    const rules = deps.pointAlarms.rules().filter((r) => visible(r.instanceId)).map((r) => {
      const state = states.get(r.id);
      return {
        id: r.id, name: r.name, enabled: r.enabled, instanceId: r.instanceId, nodeId: r.nodeId, serviceCode: r.serviceCode, tagId: r.tagId,
        kind: r.kind, operator: r.operator, threshold: r.threshold, deadband: r.deadband, ratePerMinute: r.ratePerMinute, staleSec: r.staleSec,
        delaySec: r.delaySec, recoverySec: r.recoverySec, severity: r.severity, updatedAt: r.updatedAt,
        status: state?.status ?? 'normal', triggeredAt: state?.triggeredAt ?? null,
        acknowledged: Boolean(state?.acknowledgedAt), suppressedUntil: state?.suppressedUntil ?? null,
        ...(r.kind === 'anomaly' ? { sensitivity: r.sensitivity, detectors: r.detectors, learning: state?.anomaly ?? null } : {}),
      };
    });
    return { data: { enabled: true, rules }, summary: { rules: rules.length }, ...(instanceId ? { instanceId } : {}) };
  },
};

const DIAGNOSE: ToolDefinition = {
  name: 'diagnose',
  title: '自动诊断',
  description: '用离线规则库检查现场的已知问题，按可能性排序给出根因、依据和处理步骤：实例被内存杀掉、网络保护未就绪、缺节点类型、凭据解不开、'
    + '节点安装失败、端口冲突、现场设备离线的原因等；有 alerts:read 时还检查 Manager 级项目（出网代理、磁盘、时钟、云链路、断网缓存）。'
    + 'effects 是被这条根因解释掉的症状；gaps 是没能检查的项目，测不到不等于正常。只覆盖规则库记录过的问题，不含日志与错误原文。',
  scope: 'health:read',
  inputSchema: {
    type: 'object',
    properties: { instanceId: ID, language: { type: 'string', enum: ['zh-CN', 'en-US'], description: '结论语言，默认 zh-CN' } },
    additionalProperties: false,
  },
  async run(args, access, deps) {
    onlyKeys(args, ['instanceId', 'language']);
    const instanceId = str(args, 'instanceId');
    if (instanceId !== undefined) inScope(access, instanceId);
    const language = str(args, 'language') ?? 'zh-CN';
    if (language !== 'zh-CN' && language !== 'en-US') throw new ToolInputError('language 只能是 zh-CN 或 en-US');
    if (!deps.diagnose) return { data: { enabled: false, findings: [], gaps: [] }, summary: { enabled: false }, ...(instanceId ? { instanceId } : {}) };
    const report = await deps.diagnose({
      locale: language, visible: (id) => access.instances.has(id), manager: access.scopes.has('alerts:read'),
      ...(instanceId !== undefined ? { instanceId } : {}),
    });
    return {
      data: { ...report },
      summary: { findings: report.findings.length, first: report.findings[0]?.ruleId ?? null, gaps: report.gaps.length },
      ...(instanceId ? { instanceId } : {}),
    };
  },
};

const GET_POINT_BASELINE: ToolDefinition = {
  name: 'get_point_baseline',
  title: '点位学到的正常范围',
  description: '查看异常检测规则为某个点位学到的基线：点位类别（learning 学习中 / analog 模拟量 / counter 累计量 / discrete 开关或枚举 / constant 恒定，'
    + '后两类不做检测）、学了多久、各检测器是否已可用，以及最近 24 个钟点每小时的正常范围（hours，按本地钟点 0–23；时段偏离学满 7 天后才有）。'
    + '累计量的范围是每分钟增量。用来判断一条异常告警是真实偏离还是基线还没学好。点位上没有异常检测规则时 items 为空。',
  scope: 'field:read',
  inputSchema: {
    type: 'object',
    properties: { instanceId: ID, nodeId: ID, tagId: ID, serviceCode: { ...ID, minLength: 0, description: '服务编码；不填匹配任何服务' } },
    required: ['instanceId', 'nodeId', 'tagId'], additionalProperties: false,
  },
  async run(args, access, deps) {
    onlyKeys(args, ['instanceId', 'nodeId', 'tagId', 'serviceCode']);
    const instanceId = str(args, 'instanceId', true), nodeId = str(args, 'nodeId', true), tagId = str(args, 'tagId', true);
    const serviceCode = str(args, 'serviceCode');
    inScope(access, instanceId);
    if (!deps.pointAlarms) return { data: { enabled: false, items: [] }, summary: { enabled: false }, instanceId };
    const items = deps.pointAlarms.rules()
      .filter((r) => r.kind === 'anomaly' && r.instanceId === instanceId && r.nodeId === nodeId && r.tagId === tagId && (serviceCode === undefined || r.serviceCode === serviceCode))
      .map((r) => ({
        rule: { id: r.id, name: r.name, enabled: r.enabled, serviceCode: r.serviceCode, sensitivity: r.sensitivity, detectors: r.detectors },
        baseline: deps.pointAlarms!.baselineSummary(r),
      }));
    return { data: { enabled: true, items }, summary: { rules: items.length, learned: items.filter((i) => i.baseline !== null).length }, instanceId };
  },
};

export const TOOLS: ToolDefinition[] = [
  SITE_OVERVIEW,
  {
    name: 'list_instances',
    title: '列出实例',
    description: '列出此令牌可访问的 Node-RED 采集实例，包含运行状态；令牌有 health:read 时附带最近一次健康判定（healthy / degraded / down / unknown）。',
    scope: 'any',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(args, access, deps) {
      onlyKeys(args, []);
      const names = instanceNames(deps.db);
      let views: InstanceView[] | undefined;
      try { views = await deps.listInstances(); } catch { views = undefined; }
      const latest = access.scopes.has('health:read') ? deps.latestMetrics?.() : undefined;
      const items = [...access.instances].filter((id) => names.has(id)).sort().map((id) => {
        const view = views?.find((v) => v.id === id);
        return {
          id, name: names.get(id)!, state: view?.state ?? 'unknown', running: view?.running ?? null,
          ...(access.scopes.has('health:read') ? { verdict: latest?.instances[id]?.verdict ?? 'unknown' } : {}),
        };
      });
      return { data: { instances: items, statusAvailable: views !== undefined }, summary: { instances: items.length } };
    },
  },
  {
    name: 'get_instance_health',
    title: '实例健康',
    description: '实时探测一台实例的三层健康：容器（运行、重启次数、CPU、内存）、应用（HTTP 可达与延迟）、流程（是否启动、近期错误数、采集中的设备有几台读不到数据），并给出综合判定。',
    scope: 'health:read',
    inputSchema: { type: 'object', properties: { instanceId: ID }, required: ['instanceId'], additionalProperties: false },
    async run(args, access, deps) {
      onlyKeys(args, ['instanceId']);
      const instanceId = str(args, 'instanceId', true);
      inScope(access, instanceId);
      const h = await deps.health(instanceId);
      const data = {
        instanceId, verdict: h.verdict,
        container: h.container,
        app: { ok: h.app.ok, status: h.app.status, latencyMs: h.app.latencyMs },
        flow: { started: h.flow.started, recentErrors: h.flow.recentErrors },
        ...(h.acquisition ? { acquisition: { devices: h.acquisition.devices, failing: h.acquisition.failing } } : {}),
      };
      return { data, summary: { verdict: h.verdict }, instanceId };
    },
  },
  {
    name: 'list_devices',
    title: '列出现场设备',
    description: '列出现场设备台账：名称、协议、型号、在线状态（online / offline / unknown）和最后上报时间。不含设备地址。可按实例筛选。',
    scope: 'field:read',
    inputSchema: { type: 'object', properties: { instanceId: ID }, additionalProperties: false },
    async run(args, access, deps) {
      onlyKeys(args, ['instanceId']);
      const instanceId = str(args, 'instanceId');
      if (instanceId !== undefined) inScope(access, instanceId);
      const ids = instanceId !== undefined ? [instanceId] : [...access.instances].sort();
      const devices = ids.flatMap((id) => devicesOf(deps, id));
      return { data: { devices }, summary: { devices: devices.length }, ...(instanceId ? { instanceId } : {}) };
    },
  },
  {
    name: 'list_points',
    title: '列出设备点位',
    description: '列出一台设备的点位及当前值：服务编码、点位编码、名称、单位、数据类型、当前值、质量码（good / bad / unknown 等）和更新时间。',
    scope: 'field:read',
    inputSchema: {
      type: 'object',
      properties: { instanceId: ID, nodeId: ID, serviceCode: { type: 'string', maxLength: 128 } },
      required: ['instanceId', 'nodeId'], additionalProperties: false,
    },
    async run(args, access, deps) {
      onlyKeys(args, ['instanceId', 'nodeId', 'serviceCode']);
      const instanceId = str(args, 'instanceId', true);
      const nodeId = str(args, 'nodeId', true);
      const serviceCode = str(args, 'serviceCode');
      inScope(access, instanceId);
      let tags: FieldTagRecord[];
      try { tags = new FieldRegistry(deps.db).tags(instanceId, nodeId, serviceCode); }
      catch (error) { throw new ToolInputError((error as Error).message); }
      const points = tags.map(point);
      return { data: { points }, summary: { points: points.length }, instanceId };
    },
  },
  FIND_POINTS,
  {
    name: 'read_points',
    title: '读取点位当前值',
    description: `按点位批量读取当前值（每次最多 ${READ_POINTS_MAX} 个）。每项给 instanceId、nodeId、tagId，点位编码在多个服务下重名时还要给 serviceCode。读的是边缘最近一次收到的值，不会向设备发请求。`,
    scope: 'field:read',
    inputSchema: {
      type: 'object',
      properties: {
        points: {
          type: 'array', minItems: 1, maxItems: READ_POINTS_MAX,
          items: {
            type: 'object',
            properties: { instanceId: ID, nodeId: ID, tagId: ID, serviceCode: { type: 'string', maxLength: 128 } },
            required: ['instanceId', 'nodeId', 'tagId'], additionalProperties: false,
          },
        },
      },
      required: ['points'], additionalProperties: false,
    },
    async run(args, access, deps) {
      onlyKeys(args, ['points']);
      const list = args['points'];
      if (!Array.isArray(list) || list.length === 0 || list.length > READ_POINTS_MAX) throw new ToolInputError(`points 须为 1–${READ_POINTS_MAX} 项的数组`);
      const wanted = list.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ToolInputError('points 的每一项须为对象');
        const entry = item as Record<string, unknown>;
        onlyKeys(entry, ['instanceId', 'nodeId', 'tagId', 'serviceCode']);
        return { instanceId: str(entry, 'instanceId', true), nodeId: str(entry, 'nodeId', true), tagId: str(entry, 'tagId', true), serviceCode: str(entry, 'serviceCode') };
      });
      for (const w of wanted) inScope(access, w.instanceId);
      const registry = new FieldRegistry(deps.db);
      const cache = new Map<string, FieldTagRecord[]>();
      const values = wanted.map((w) => {
        const key = `${w.instanceId}\0${w.nodeId}`;
        if (!cache.has(key)) cache.set(key, registry.tags(w.instanceId, w.nodeId));
        const matches = cache.get(key)!.filter((t) => t.tagId === w.tagId && (w.serviceCode === undefined || t.serviceCode === w.serviceCode));
        if (matches.length === 1) return { found: true, ...point(matches[0]!) };
        if (matches.length > 1) return { found: false, ...w, error: `点位在多个服务下重名（${matches.map((m) => m.serviceCode).join('、')}），请指定 serviceCode` };
        return { found: false, ...w, error: '没有找到该点位' };
      });
      const instances = [...new Set(wanted.map((w) => w.instanceId))];
      return {
        data: { points: values },
        summary: { requested: wanted.length, found: values.filter((v) => v.found).length },
        ...(instances.length === 1 ? { instanceId: instances[0]! } : {}),
      };
    },
  },
  {
    name: 'query_history',
    title: '查询点位历史',
    description: `查询一个点位在时间范围内的历史样本（时间升序）。边缘只在值或质量变化、或间隔足够久时才存一条，所以样本是稀疏的；没有降采样。范围内样本超过 limit（默认 200，最多 ${LIMIT_MAX}）时只返回最新的 limit 条，并标记 truncated。`,
    scope: 'field:read',
    inputSchema: {
      type: 'object',
      properties: {
        instanceId: ID, nodeId: ID, tagId: ID,
        serviceCode: { type: 'string', maxLength: 128 },
        since: { type: 'string', description: 'ISO 8601 开始时间（含）' },
        until: { type: 'string', description: 'ISO 8601 结束时间（含）' },
        limit: { type: 'integer', minimum: 1, maximum: LIMIT_MAX },
      },
      required: ['instanceId', 'nodeId', 'tagId'], additionalProperties: false,
    },
    async run(args, access, deps) {
      onlyKeys(args, ['instanceId', 'nodeId', 'tagId', 'serviceCode', 'since', 'until', 'limit']);
      const instanceId = str(args, 'instanceId', true);
      const nodeId = str(args, 'nodeId', true);
      const tagId = str(args, 'tagId', true);
      inScope(access, instanceId);
      const since = isoOrUndefined(args, 'since');
      const until = isoOrUndefined(args, 'until');
      if (since && until && since > until) throw new ToolInputError('since 不能晚于 until');
      const limit = args['limit'] === undefined ? 200 : args['limit'];
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > LIMIT_MAX) throw new ToolInputError(`limit 须为 1–${LIMIT_MAX} 的整数`);
      if (!deps.history || !deps.history.enabled) {
        return { data: { enabled: false, points: [], reason: '这台网关没有开启点位历史' }, summary: { enabled: false }, instanceId };
      }
      const serviceCode = resolveService(deps, instanceId, nodeId, tagId, str(args, 'serviceCode'));
      const result = deps.history.series({ instanceId, nodeId, tagId, serviceCode, ...(since ? { since } : {}), ...(until ? { until } : {}), limit: limit as number });
      const data = { enabled: true, serviceCode, points: result.points, truncated: result.points.length === limit, oldestStored: result.oldest };
      return { data, summary: { points: result.points.length, truncated: data.truncated }, instanceId };
    },
  },
  SUMMARIZE_HISTORY,
  GET_POINT_BASELINE,
  {
    name: 'list_alerts',
    title: '告警',
    description: '列出告警。operations：最近的运维告警事件（云端断连、缓存将满、写盘异常、磁盘不足、实例反复重启、证书将到期）及其中仍未恢复的告警；'
      + 'pointAlarms：现场点位告警规则当前处于告警的条目（含是否已确认、是否被抑制）和最近的点位告警事件。实例相关的内容只含此令牌可访问的实例。',
    scope: 'alerts:read',
    inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false },
    async run(args, access, deps) {
      onlyKeys(args, ['limit']);
      const limit = args['limit'] === undefined ? 50 : args['limit'];
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100) throw new ToolInputError('limit 须为 1–100 的整数');
      const visible = (instanceId: string) => access.instances.has(instanceId);
      const point = deps.pointAlarms ? {
        active: deps.pointAlarms.alarms(visible).filter((a) => a.status === 'active').map((a) => ({
          ruleId: a.ruleId, ruleName: a.ruleName, instanceId: a.instanceId, nodeId: a.nodeId, serviceCode: a.serviceCode, tagId: a.tagId,
          kind: a.kind, severity: a.severity, triggeredAt: a.triggeredAt, acknowledgedBy: a.acknowledgedBy, suppressedUntil: a.suppressedUntil, lastValue: a.lastValue,
        })),
        events: deps.pointAlarms.events({ limit: limit as number, visible }).items.map((e) => ({
          id: e.id, incidentId: e.incidentId, ruleName: e.ruleName, instanceId: e.instanceId, nodeId: e.nodeId, tagId: e.tagId,
          severity: e.severity, phase: e.phase, message: e.message, value: e.value, occurredAt: e.occurredAt,
          ...(e.anomaly ? { anomaly: e.anomaly } : {}),
        })),
      } : undefined;
      if (!deps.alerts) {
        return { data: { enabled: false, events: [], active: [], ...(point ? { pointAlarms: point } : {}) }, summary: { enabled: false, pointActive: point?.active.length ?? 0 } };
      }
      const { events, active } = operationsAlerts(access, deps.alerts, limit as number);
      return {
        data: { events, active, window: events.length, ...(point ? { pointAlarms: point } : {}) },
        summary: { events: events.length, active: active.length, pointActive: point?.active.length ?? 0 },
      };
    },
  },
  LIST_ALARM_RULES,
  DIAGNOSE,
];

export const TOPOLOGY_URI = 'thinglinks://site/topology';

export const RESOURCES = [
  {
    uri: TOPOLOGY_URI,
    name: 'site-topology',
    title: '站点拓扑',
    description: '此令牌可访问的实例 → 现场设备 → 服务 → 点位（名称、单位、数据类型），用来理解现场有哪些数据。不含当前值。',
    mimeType: 'application/json',
    scope: 'field:read' as AgentScope,
  },
];

export function readTopology(access: AgentAccess, deps: McpToolDeps): { data: Record<string, unknown>; summary: Record<string, unknown> } {
  const names = instanceNames(deps.db);
  const registry = new FieldRegistry(deps.db);
  let budget = TOPOLOGY_POINTS_MAX;
  let truncated = false;
  const instances = [...access.instances].filter((id) => names.has(id)).sort().map((id) => {
    const tags = registry.tags(id);
    const devices = new Map<string, { nodeId: string; name: string; protocol: string; services: Map<string, Array<Record<string, string>>> }>();
    for (const d of registry.devices(id)) devices.set(d.nodeId, { nodeId: d.nodeId, name: d.name, protocol: d.protocol, services: new Map() });
    for (const t of tags) {
      if (budget === 0) { truncated = true; break; }
      budget--;
      // 有点位没有设备行（例如网关自身的 _gateway）也要显示出来
      const device = devices.get(t.nodeId) ?? { nodeId: t.nodeId, name: '', protocol: '', services: new Map() };
      devices.set(t.nodeId, device);
      const list = device.services.get(t.serviceCode) ?? [];
      list.push({ tagId: t.tagId, name: t.name, unit: t.unit, dataType: t.dataType });
      device.services.set(t.serviceCode, list);
    }
    return {
      id, name: names.get(id)!,
      devices: [...devices.values()].map((d) => ({
        nodeId: d.nodeId, name: d.name, protocol: d.protocol,
        services: [...d.services.entries()].map(([serviceCode, points]) => ({ serviceCode, points })),
      })),
    };
  });
  const points = TOPOLOGY_POINTS_MAX - budget;
  return { data: { instances, truncated, pointLimit: TOPOLOGY_POINTS_MAX }, summary: { instances: instances.length, points, truncated } };
}
