/**
 * `@thinglinks` 节点集的接入通道。
 *
 * 实例里的节点把设备、点位、点位值回报到这里，平台据此建立**可信台账**
 * （`06-功能可行性审视.md` 方案 B）。用原生 modbus/opcua 节点采的部分不会出现在这里，
 * 界面必须如实标注「未纳管」。
 *
 * 鉴权用**每实例独立的令牌**，不用管理会话：
 *   · 实例是长期运行的自动化流程，没有「登录」这一说
 *   · 实例 id **只从令牌反查**，绝不取自请求体 —— 否则实例 A 可以冒充实例 B 写台账
 */
import type { FastifyInstance } from 'fastify';
import { FieldRegistry, fieldServiceCode } from '../../core/edge/registry.ts';
import { PresenceObservers, PresenceObserverError, parsePresenceEnvelope } from '../../core/edge/presence-observers/index.ts';
import { DeviceIdentities } from '../../core/edge/device-identity.ts';
import { liveEventTime, parseBufferedUplink, plausibleTime } from '../../core/edge/buffered-uplink.ts';
import { BatchOverflowError, MicroBatcher, type UplinkPoint } from '../../core/cloud/batch.ts';
import { SpoolDrainer } from '../../core/spool/drainer.ts';
import type { HttpContext } from '../context.ts';

/** 单次上报的条数上限，防止一条请求把内存吃穿 */
const MAX_BATCH = 1000;
/** 停止时最多等这么久把已收下的点位送走；总的关闭时限见 shutdown.ts */
const CLOSE_FLUSH_MS = 3000;

export function registerIngest(api: FastifyInstance, ctx: HttpContext): void {
  const { config, repo, db, guard, cloudSink, spool, cloud } = ctx;

  /*
   * 台账类接口的鉴权（T4.4）。
   *
   * 指名了实例就按**实例级**判，落到授权矩阵上；没指名是聚合查询，
   * 按 `field:view` 放行再逐条过滤 —— 这两条缺一不可：
   * 只判 field:view 的话，任何登录用户都能读到别人那台实例的设备清单、
   * 点位当前值，乃至 flows.json 反推出来的设备 IP 与寄存器地址。
   */
  /*
   * 「云连接配没配」以运行期为准。
   *
   * 不能看 cloudSink 在不在：接上 CloudRuntime 之后它是一个恒定的转发闭包，
   * 永远为真，于是「未配置」这个状态就再也报不出来了 —— 界面会显示
   * 「已配置」而数据其实一条都发不出去。没有运行期时（单测直接注入 sink）
   * 才退回看 sink。
   */
  const cloudReady = () => (cloud ? cloud.configured : Boolean(cloudSink));
  // 历史由这里的写入顺手落盘 —— 忘了传就是「趋势永远是空的」，
  // 而采集与当前值一切正常，从现象上完全看不出少了什么
  // 点位告警同理：求值挂在唯一的写入口上，哪条上报路径都不会漏
  const alarms = ctx.pointAlarms;
  const registry = new FieldRegistry(db, ctx.valueHistory, alarms ? (instanceId, values) => alarms.observe(instanceId, values) : undefined);
  const observers = ctx.presenceObservers ?? new PresenceObservers(db);
  // 设备编码归属：没装配时就地建一个，上云前的归属检查不能因为装配漏了就跳过
  const identities = ctx.deviceIdentities ?? new DeviceIdentities(db);
  const aggregate = (instanceId: string, nodeId: string, freshData = false) => {
    const state = observers.aggregate(instanceId, nodeId);
    if (state !== undefined) registry.setObservedOnline(instanceId, nodeId, state);
    ctx.presence?.observeAggregate(instanceId, nodeId, state, freshData);
    return state;
  };

  /*
   * 微批。1.4k 点/秒的现场负载聚合后约 5 条消息/秒（08 号文第 2 节）。
   * 没配云连接时 flush 直接抛错并计数 —— 不能假装发出去了。
   */
  const metrics = { batches: 0, points: 0, failures: 0, spooled: 0, rejected: 0, identityRejected: 0, /** 管理台恢复后由流程补传的点位值 */ replayed: 0, lastError: '' };

  /*
   * 补传由 `SpoolDrainer` 统一调度（core/spool/drainer.ts）。
   *
   * 这里只保留「发送成功之后捅一下」这一个触发口 —— 链路刚证明可用，
   * 趁势追欠账，实时数据天然优先（它先发），补传拿的是剩下的余量。
   * 另外两个触发口（链路恢复、定时兜底）在 index.ts 里挂，
   * 因为只有那儿拿得到 CloudRuntime 的状态事件。
   */
  /*
   * 没装 drainer 时**就地兜一个**，而不是让补传静默失效。
   *
   * 这是被回归咬出来的：把 `drain()` 直接换成 `drainer?.trigger()` 之后，
   * 所有不带 drainer 装配服务的地方（验证脚本、单用途测试装配）补传全停了，
   * 而接口一切正常、没有任何报错 —— 正是这次审查要消灭的那类静默失效。
   *
   * 兜底的这个**不启定时器**：定时兜底的生命周期归 index.ts 管，
   * 这里只恢复「发送成功后补一轮」这一个原有行为。
   */
  const localDrainer = ctx.drainer ?? (spool && cloudSink
    ? new SpoolDrainer({ spool, send: cloudSink, ready: cloudReady })
    : undefined);
  const drain = () => { void localDrainer?.trigger('after-send'); };

  const batcher = new MicroBatcher({
    flush: async (payload, points) => {
      if (!cloudSink) throw new Error('云连接未配置');
      try {
        await cloudSink(payload);
      } catch (e) {
        // 发不出去就落缓存，**不静默丢**。缓存也没有时才计为失败
        if (spool) {
          const r = await spool.enqueue(payload);
          metrics.spooled += 1;
          if (r !== 'stored') metrics.lastError = `缓存写满：${r}`;
          return;
        }
        throw e;
      }
      metrics.batches += 1;
      metrics.points += points.length;
      void drain();
    },
    onFlushError: (e, points) => {
      metrics.failures += points.length;
      metrics.lastError = e.message;
    },
  });

  /*
   * 已经回了 202 的点位，流程不会再发第二遍。停止时先把还在微批窗口里的这一小批送走，
   * 送不出去就按平常的路径落断网缓存。云端卡住不回时只等有限时间，不拖住其余的关闭步骤。
   */
  api.addHook('onClose', async () => {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_FLUSH_MS); });
    await Promise.race([batcher.close(), expired]);
    clearTimeout(timer);
  });

  /*
   * 令牌缓存。点位值是高频路径，每次请求都全表解密是白扔 CPU。
   * 未命中时刷新一次再判 —— 新建实例不必重启 Manager 就能开始回报。
   */
  let tokens = repo.allIngestTokens();
  const instanceOf = (token: string): string | undefined => {
    let id = tokens.get(token);
    if (id === undefined) {
      tokens = repo.allIngestTokens();
      id = tokens.get(token);
    }
    // A cache hit must still belong to a current token; deleted/rotated instances cannot assert presence.
    if (id !== undefined && repo.ingestToken(id) !== token) {
      tokens = repo.allIngestTokens();
      id = tokens.get(token);
    }
    return id;
  };

  /** 取令牌并反查实例。失败时就地回 401 并返回 undefined */
  const authed = (req: any, reply: any): string | undefined => {
    const raw = String(req.headers['authorization'] ?? '');
    const token = raw.startsWith('Bearer ') ? raw.slice(7).trim() : '';
    if (token === '') {
      reply.code(401).send({ error: '缺少接入令牌' });
      return undefined;
    }
    const id = instanceOf(token);
    if (id === undefined) {
      // 定长比较对 Map 查找没有意义，这里的防护来自令牌本身是 32 字节随机值
      reply.code(401).send({ error: '接入令牌无效' });
      return undefined;
    }
    return id;
  };

  const asArray = <T>(body: unknown, key: string): T[] => {
    const b = (body ?? {}) as Record<string, unknown>;
    const v = b[key];
    if (Array.isArray(v)) return v as T[];
    if (v && typeof v === 'object') return [v as T];
    // 也接受直接把单个对象作为请求体，节点侧写起来更自然
    if (Object.keys(b).length > 0 && !(key in b)) return [b as T];
    return [];
  };

  const fail = (reply: any, e: unknown) =>
    reply.code(e instanceof PresenceObserverError ? e.status : 400).send({
      error: (e as Error).message, ...(e instanceof PresenceObserverError ? { code: e.code } : {}),
    });

  for (const operation of ['challenge', 'activate', 'renew'] as const) {
    api.post(`${config.basePath}/api/edge/observers/${operation}`, async (req, reply) => {
      const instanceId = authed(req, reply);
      if (!instanceId) return;
      const b = (req.body ?? {}) as { nodeId: string; observerId: string; runNonce: string; ticket: string; generation: number; failure?: unknown };
      const scope = { instanceId, nodeId: b.nodeId, observerId: b.observerId };
      try {
        const result = operation === 'challenge'
          ? observers.challenge(scope, b.runNonce)
          : operation === 'activate'
            ? observers.activate(scope, { runNonce: b.runNonce, ticket: b.ticket })
            : observers.renew(scope, { runNonce: b.runNonce, generation: b.generation, failure: b.failure });
        aggregate(instanceId, b.nodeId);
        return reply.send(result);
      } catch (e) {
        if (typeof b.nodeId === 'string' && observers.hasObservers(instanceId, b.nodeId)) aggregate(instanceId, b.nodeId);
        return fail(reply, e);
      }
    });
  }

  // ── 上报：设备 ────────────────────────────────────────────
  api.post(`${config.basePath}/api/edge/devices`, async (req, reply) => {
    const instanceId = authed(req, reply);
    if (!instanceId) return;
    const items = asArray<{ nodeId: string; name: string }>(req.body, 'devices');
    if (items.length === 0) return reply.code(400).send({ error: '没有可注册的设备' });
    if (items.length > MAX_BATCH) return reply.code(413).send({ error: `单次上限 ${MAX_BATCH} 条` });
    try {
      for (const d of items) registry.upsertDevice(instanceId, d);
      return reply.send({ accepted: items.length });
    } catch (e) { return fail(reply, e); }
  });

  // ── 上报：设备在线状态 ────────────────────────────────────
  api.post(`${config.basePath}/api/edge/devices/:nodeId/status`, async (req, reply) => {
    const instanceId = authed(req, reply);
    if (!instanceId) return;
    const { nodeId } = req.params as { nodeId: string };
    const { online } = (req.body ?? {}) as { online?: boolean };
    if (typeof online !== 'boolean') return reply.code(400).send({ error: 'online 必须是布尔值' });
    try {
      if (observers.hasObservers(instanceId, nodeId)) return reply.code(204).send();
      registry.setDeviceOnline(instanceId, nodeId, online === true);
      if (online === false && registry.devices(instanceId).some(device => device.nodeId === nodeId)) {
        ctx.presence?.observeOffline(instanceId, nodeId);
      }
      return reply.code(204).send();
    } catch (e) { return fail(reply, e); }
  });

  // ── 上报：点位定义 ────────────────────────────────────────
  api.post(`${config.basePath}/api/edge/tags`, async (req, reply) => {
    const instanceId = authed(req, reply);
    if (!instanceId) return;
    const items = asArray<{ nodeId: string; tagId: string }>(req.body, 'tags');
    if (items.length === 0) return reply.code(400).send({ error: '没有可定义的点位' });
    if (items.length > MAX_BATCH) return reply.code(413).send({ error: `单次上限 ${MAX_BATCH} 条` });
    try {
      for (const t of items) registry.upsertTag(instanceId, t);
      return reply.send({ accepted: items.length });
    } catch (e) { return fail(reply, e); }
  });

  // ── 上报：点位值 ──────────────────────────────────────────
  api.post(`${config.basePath}/api/edge/values`, async (req, reply) => {
    const instanceId = authed(req, reply);
    if (!instanceId) return;
    const items = asArray<{ nodeId: string; tagId: string; value: unknown }>(req.body, 'values');
    if (items.length === 0) return reply.code(400).send({ error: '没有可记录的值' });
    if (items.length > MAX_BATCH) return reply.code(413).send({ error: `单次上限 ${MAX_BATCH} 条` });
    try {
      const accepted = registry.recordValues(instanceId, items, { updateOnline: false });
      for (const nodeId of new Set(items.map(item => item.nodeId))) {
        if (!observers.hasObservers(instanceId, nodeId)) registry.setObservedOnline(instanceId, nodeId, true);
      }
      return reply.send({ accepted });
    } catch (e) { return fail(reply, e); }
  });

  const notGranted = (nodeId: string, accepted: number) => ({
    error: `设备编码 ${nodeId} 已归属其他实例：数据只记在本实例，没有发往云端。确需由多个实例采集同一设备时，请管理员在「设备编码归属」里授权本实例`,
    code: 'DEVICE_ID_NOT_GRANTED', accepted, cloud: 'conflict',
  });

  /*
   * ── 上行入口 ──
   *
   * `tl-uplink` 是上行的唯一出口（07 号文 6.2）：断网缓存、微批聚合、协议信封
   * 都需要一个汇聚点，散在各 flow 的 `mqtt out` 里这三件事全都落空。
   *
   * 收下后落进台账，同时进微批；攒够一批由 cloudSink 送云，送不出去落断网缓存。
   * 没配云连接时明确回 `cloud: "not-configured"` —— **不假装已经发出去了**。
   */
  api.post(`${config.basePath}/api/edge/uplink`, async (req, reply) => {
    const instanceId = authed(req, reply);
    if (!instanceId) return;
    const b = (req.body ?? {}) as { serviceId?: string; nodeId?: string; collectedAt?: unknown; data?: unknown };
    if ((b.nodeId !== undefined && typeof b.nodeId !== 'string') || (b.serviceId !== undefined && typeof b.serviceId !== 'string')) {
      return reply.code(400).send({ error: 'nodeId 和 serviceId 必须是文本' });
    }
    if (b.data === undefined || b.data === null) {
      return reply.code(400).send({ error: '缺少 data' });
    }

    const nodeId = (b.nodeId ?? '').trim() || '_gateway';
    let pointCount = 0;
    let recorded = 0;
    try {
      const envelope = parsePresenceEnvelope(b.data);
      if (envelope?.__tlePresence.kind === 'status') {
        const observation = envelope.__tlePresence;
        const result = observers.accept({ instanceId, nodeId, observerId: observation.observerId }, observation);
        if (!result.accepted) return reply.code(409).send({ error: '采集观察已过期，请检查当前流程运行代次' });
        const state = aggregate(instanceId, nodeId);
        return reply.code(202).send({ accepted: 0, presence: state === undefined ? 'unknown' : state ? 'online' : 'offline' });
      }
      const data = envelope && 'values' in envelope ? envelope.values : b.data;
      const eventTime = liveEventTime(b.collectedAt, Date.now()), at = new Date(eventTime).toISOString();
      const singleService = fieldServiceCode((b.serviceId ?? '').trim() || 'default');
      // Only unwrapped point values enter the telemetry batch/spool, never observation metadata.
      const values = envelope && 'services' in envelope
        ? envelope.services.flatMap(service => Object.entries(service.values).map(([tagId, value]) => ({ nodeId, serviceCode: service.serviceCode, tagId, value, at })))
        : (typeof data === 'object' && !Array.isArray(data))
          ? Object.entries(data as Record<string, unknown>).map(([tagId, value]) => ({ nodeId, serviceCode: singleService, tagId, value, at }))
          : [{ nodeId, serviceCode: singleService, tagId: b.serviceId || 'value', value: data, at }];
      pointCount = values.length;
      const managed = observers.hasObservers(instanceId, nodeId);
      let accepted = 0;
      if (envelope) {
        const observation = envelope.__tlePresence;
        const result = observers.accept({ instanceId, nodeId, observerId: observation.observerId }, observation, () => {
          accepted = registry.recordValues(instanceId, values, { updateOnline: false });
        });
        if (!result.accepted) return reply.code(409).send({ error: '采集数据已过期，请检查当前流程运行代次', code: 'OBSERVER_STALE' });
        aggregate(instanceId, nodeId, accepted > 0);
      } else {
        accepted = registry.recordValues(instanceId, values, { updateOnline: !managed });
        if (accepted > 0 && !managed) ctx.presence?.observeUplink(instanceId, nodeId);
      }
      recorded = accepted;
      if (envelope?.__tlePresence.kind === 'sample' && envelope.__tlePresence.report === false) {
        return reply.code(202).send({ accepted, batched: batcher.pending, cloud: 'unchanged' });
      }

      /*
       * 设备编码归属（core/edge/device-identity.ts）。
       *
       * 本机台账按实例分开存，上面已经照常记了；但云端按编码认设备，
       * 编码归别的实例时这批数据不能发出去 —— 否则一个实例就能冒充另一个实例的设备上报。
       * 与队列满时一样如实回 `accepted`，只拒收送云的部分。
       */
      if (!identities.use(instanceId, nodeId, 'uplink')) {
        metrics.identityRejected += values.length;
        metrics.lastError = `设备编码 ${nodeId} 已归属其他实例，未上云`;
        return reply.code(409).send(notGranted(nodeId, accepted));
      }

      /*
       * 上行队列满了就当场回 503，**不收下再说**。
       *
       * 微批是全平台共用的一条队列：云端卡住（TCP 不回，不是断开）时，
       * 一个狂灌点位的实例能把队列撑到几百兆，把同机其它实例一起拖垮。
       *
       * 台账照常记 —— 那是本地库、有界的，而且现场看当前值靠的就是它；
       * 只有送云的部分明确拒收，让节点自己决定缓存还是降采样。
       * `accepted` 如实回落库条数，不是 0：数据确实收下了。
       */
      if (batcher.saturated) {
        metrics.rejected += values.length;
        metrics.lastError = '上行队列已满，已拒收';
        return reply.code(503).header('retry-after', '5').send({
          error: '上行队列已满，云端发送跟不上，请稍后重试',
          accepted, cloud: 'saturated',
        });
      }

      /*
       * 时间戳用采集时刻（流程没带时取入队时刻），不是发送时（08 号文第 5 节）。
       * 发送时才打的话，断网补传的数据会带上补传那一刻的时间，
       * 云侧按 eventTime 排出来的顺序就是错的。
       */
      batcher.addMany(values.map(v => ({
          deviceId: v.nodeId, serviceCode: v.serviceCode, eventTime,
          data: { [v.tagId]: v.value },
        } as UplinkPoint)));

      return reply.code(202).send({
        accepted,
        batched: batcher.pending,
        cloud: cloudReady() ? 'queued' : 'not-configured',
      });
    } catch (e) {
      // 队列在收点的中途满了：同样是「稍后再来」，不是「这条数据有问题」
      if (e instanceof BatchOverflowError) {
        metrics.rejected += pointCount;
        metrics.lastError = e.message;
        return reply.code(503).header('retry-after', '5')
          .send({ error: e.message, accepted: recorded, cloud: 'saturated' });
      }
      return fail(reply, e);
    }
  });

  /*
   * ── 补传入口 ──
   *
   * Manager 停止或升级期间流程照常采集，模板流程把没送到的采样留在内存里，恢复后分批送到这里
   * （core/flows/templates/uplink-flow.ts）。与上行入口的区别：
   *   · 按每条采样自己的采集时刻补历史、上云，不改在线状态，也不触发点位告警；
   *   · 只收当前这次运行留下的采样，被新一次部署取代的旧运行不能再写数据；
   *   · 云端队列用到一半就回 503 让流程稍后再来 —— 许多流程会在恢复的同一刻一起补传，
   *     不能把实时数据挤掉。此时什么都没有记，重发不会重复。
   */
  api.post(`${config.basePath}/api/edge/uplink/buffered`, async (req, reply) => {
    const instanceId = authed(req, reply);
    if (!instanceId) return;
    let input: ReturnType<typeof parseBufferedUplink>;
    try { input = parseBufferedUplink(req.body); } catch (e) { return fail(reply, e); }
    const { nodeId, samples } = input;
    let accepted = 0;
    try {
      const granted = identities.use(instanceId, nodeId, 'uplink');
      const { maxQueuedBatches, maxQueuedBytes } = batcher.limits;
      if (granted && (batcher.queued * 2 >= maxQueuedBatches || batcher.queuedBytes * 2 >= maxQueuedBytes)) {
        return reply.code(503).header('retry-after', '5')
          .send({ error: '云端上行队列繁忙，请稍后补传', accepted, cloud: 'saturated' });
      }
      const now = Date.now();
      const usable = samples.filter(sample => plausibleTime(sample.at, now)
        && observers.isCurrentRun({ instanceId, nodeId, observerId: sample.observerId }, sample.runNonce));
      const values = usable.flatMap(sample => sample.services.flatMap(service => Object.entries(service.values)
        .map(([tagId, value]) => ({ nodeId, serviceCode: service.serviceCode, tagId, value, at: new Date(sample.at).toISOString(), eventTime: sample.at }))));
      if (values.length > 0) accepted = registry.recordBuffered(instanceId, values);
      if (!granted) {
        metrics.identityRejected += values.length;
        metrics.lastError = `设备编码 ${nodeId} 已归属其他实例，未上云`;
        return reply.code(409).send(notGranted(nodeId, accepted));
      }
      batcher.addMany(values.map(v => ({ deviceId: v.nodeId, serviceCode: v.serviceCode, eventTime: v.eventTime, data: { [v.tagId]: v.value } })));
      metrics.replayed += values.length;
      return reply.code(202).send({ accepted, skipped: samples.length - usable.length, cloud: cloudReady() ? 'queued' : 'not-configured' });
    } catch (e) {
      if (e instanceof BatchOverflowError) {
        metrics.lastError = e.message;
        return reply.code(503).header('retry-after', '5').send({ error: e.message, accepted, cloud: 'saturated' });
      }
      // 请求本身没问题：按 5xx 回，流程会留着这一批再来
      throw e;
    }
  });

  /** 数据面指标（08 号文第 8 节要求控制台可见） */
  api.get(`${config.basePath}/api/edge/metrics`, async (req, reply) => {
    if (!guard(req, reply, { csrf: false, need: 'field:view' })) return;
    return reply.send({
      cloud: cloudReady() ? 'configured' : 'not-configured',
      // 连接明细只有装了运行期才有；没装时如实给 null，不编一个假状态
      cloudStatus: cloud ? cloud.status() : null,
      batch: {
        limits: batcher.limits,
        pending: batcher.pending,
        pendingBytes: batcher.pendingBytes,
        // 队列水位与拒收数要看得见：现场「数据少了一段」时，
        // 这两个数字是区分「云端慢」和「节点没发」的唯一依据
        queued: batcher.queued,
        queuedBytes: batcher.queuedBytes,
        saturated: batcher.saturated,
        ...metrics,
      },
      spool: spool ? await spool.metrics() : null,
    });
  });

  /** 手动触发一轮补传。正常情况下由每次成功发送自动带动，这个口子是给现场排障用的 */
  api.post(`${config.basePath}/api/edge/replay`, async (req, reply) => {
    if (!guard(req, reply, { csrf: true, need: 'replay:run' })) return;
    if (!spool) return reply.code(400).send({ error: '未配置断网缓存' });
    if (!cloudSink || !cloudReady()) return reply.code(503).send({ error: '云连接未配置，无法补传' });
    if (!localDrainer) return reply.code(503).send({ error: '补传调度未装配' });
    /*
     * 走 drainer 而不是直接调 spool.replay —— 必须与自动补传共用同一个单飞闸门。
     * 早先这里直接调，与后台补传并发时两边从同一个进度开始读，
     * 会重复发送并把 pending 计数搞乱。
     * 限速放宽是有意的：这是人盯着的排障操作，不是后台任务。
     */
    const r = await localDrainer.trigger('manual', { ratePerSec: 200, maxRecords: 1000 });
    return reply.send({ ...r, running: localDrainer.running });
  });
}
