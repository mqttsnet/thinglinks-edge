import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.ts';
import { FieldRegistry } from './registry.ts';
import { ValueHistory, HistoryRangeError, shouldStore, limitsFromEnv, DEFAULT_LIMITS } from './history.ts';

const L = { maxRows: 1000, minGapSec: 300 };

// ── 写入策略（纯函数，这里是最该测透的地方）──────────

test('值变了就存', () => {
  assert.equal(shouldStore({ value: '1', quality: 'good', histAt: '2026-01-01T00:00:00Z' },
    { value: '2', quality: 'good', at: '2026-01-01T00:00:01Z' }, L), true);
});

test('质量码变了也存 —— 值没变但从 good 掉到 bad 是关键事件', () => {
  assert.equal(shouldStore({ value: '1', quality: 'good', histAt: '2026-01-01T00:00:00Z' },
    { value: '1', quality: 'bad', at: '2026-01-01T00:00:01Z' }, L), true);
});

test('值没变且刚存过就跳过 —— 这条是省 SD 卡的全部意义', () => {
  assert.equal(shouldStore({ value: '1', quality: 'good', histAt: '2026-01-01T00:00:00Z' },
    { value: '1', quality: 'good', at: '2026-01-01T00:01:00Z' }, L), false);
});

test('值没变但超过 minGapSec 要留锚点', () => {
  // 不留的话，恒定信号在图上是一条从远古拉过来的直线，
  // 区分不了「一直没变」和「早就没数据了」
  assert.equal(shouldStore({ value: '1', quality: 'good', histAt: '2026-01-01T00:00:00Z' },
    { value: '1', quality: 'good', at: '2026-01-01T00:05:00Z' }, L), true);
});

test('从没存过历史的点位，第一条必存', () => {
  assert.equal(shouldStore({ value: '1', quality: 'good' },
    { value: '1', quality: 'good', at: '2026-01-01T00:00:00Z' }, L), true);
});

test('时间戳解析不出来时宁可存 —— 漏存丢信息，多存只占空间', () => {
  assert.equal(shouldStore({ value: '1', quality: 'good', histAt: 'not-a-date' },
    { value: '1', quality: 'good', at: '2026-01-01T00:00:00Z' }, L), true);
});

test('maxRows 为 0 表示关闭记录，什么都不存', () => {
  assert.equal(shouldStore({}, { value: '1', quality: 'good', at: '2026-01-01T00:00:00Z' },
    { maxRows: 0, minGapSec: 300 }), false);
});

// ── 存取与裁剪 ────────────────────────────────────

function bed(limits = L) {
  const db = openDb(':memory:');
  db.prepare(
    `INSERT INTO instance (id, name, image_tag, mem_limit, cpu_limit, admin_root, cred_secret, notes)
     VALUES ('a','a','t',512,0.5,'/red/a/','s','')`,
  ).run();
  const history = new ValueHistory(db, limits);
  return { db, history, registry: new FieldRegistry(db, history) };
}

test('值变化时逐条入历史，取回来是时间正序', () => {
  const { registry, history } = bed();
  for (let i = 0; i < 5; i++) {
    registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: i,
      at: `2026-01-01T00:00:0${i}Z` }]);
  }
  const r = history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1' });
  assert.deepEqual(r.points.map((p) => p.value), [0, 1, 2, 3, 4]);
  assert.equal(r.points[0]!.at, '2026-01-01T00:00:00Z');
  assert.equal(r.rows, 5);
});

test('值不变时不重复入库（同一秒内连报）', () => {
  const { registry, history } = bed();
  for (let i = 0; i < 20; i++) {
    registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 42,
      at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z` }]);
  }
  // 只有第一条落库，其余都被判为「没变且没超 minGapSec」
  assert.equal(history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1' }).rows, 1);
});

test('当前值照常更新 —— 不存历史不等于不记当前值', () => {
  const { registry } = bed();
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 1, at: '2026-01-01T00:00:00Z' }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 1, at: '2026-01-01T00:00:01Z' }]);
  const tag = registry.tags('a').find((t) => t.tagId === 't1')!;
  assert.equal(tag.lastValue, 1);
  assert.equal(tag.lastAt, '2026-01-01T00:00:01Z');
});

test('超上限从最旧的开始丢', () => {
  const { registry, history } = bed({ maxRows: 10, minGapSec: 0 });
  for (let i = 0; i < 30; i++) {
    registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: i,
      at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }]);
  }
  history.prune(1);                       // 测试里立刻裁剪，不等攒批
  const r = history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1' });
  assert.equal(r.rows, 10);
  // 留下的是最新的 10 条
  assert.deepEqual(r.points.map((p) => p.value), [20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
});

test('series 回报最早时刻与容量 —— 界面要能说清「只有最近这些」', () => {
  const { registry, history } = bed({ maxRows: 5, minGapSec: 0 });
  for (let i = 0; i < 3; i++) {
    registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: i,
      at: `2026-01-01T00:00:0${i}Z` }]);
  }
  const r = history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1' });
  assert.equal(r.oldest, '2026-01-01T00:00:00Z');
  assert.equal(r.maxRows, 5);
});

test('时间范围过滤', () => {
  const { registry, history } = bed({ maxRows: 100, minGapSec: 0 });
  for (let i = 0; i < 6; i++) {
    registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: i,
      at: `2026-01-01T00:00:0${i}Z` }]);
  }
  const r = history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1',
    since: '2026-01-01T00:00:02Z', until: '2026-01-01T00:00:04Z' });
  assert.deepEqual(r.points.map((p) => p.value), [2, 3, 4]);
});

test('limit 有硬上限，不会因为传个大数就把浏览器压垮', () => {
  const { registry, history } = bed({ maxRows: 100000, minGapSec: 0 });
  for (let i = 0; i < 20; i++) {
    registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: i,
      at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }]);
  }
  assert.equal(history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1', limit: 5 })
    .points.length, 5);
  // 超上限的请求被夹到 5000，不报错
  assert.doesNotThrow(() =>
    history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1', limit: 999999 }));
});

test('关闭历史时一条都不写，但采集照常', () => {
  const { registry, history } = bed({ maxRows: 0, minGapSec: 300 });
  assert.equal(history.enabled, false);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 1 }]);
  assert.equal(history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1' }).rows, 0);
  assert.equal(registry.tags('a').find((t) => t.tagId === 't1')?.lastValue, 1);
});

test('删实例时历史跟着走，不留孤儿', () => {
  const { db, registry, history } = bed({ maxRows: 100, minGapSec: 0 });
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 1 }]);
  assert.equal(history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1' }).rows, 1);
  db.prepare("DELETE FROM instance WHERE id = 'a'").run();
  assert.equal(history.series({ instanceId: 'a', nodeId: 'n1', tagId: 't1' }).rows, 0);
});

test('环境变量非法时回落默认值而不是让进程起不来', () => {
  assert.deepEqual(limitsFromEnv({}), DEFAULT_LIMITS);
  assert.equal(limitsFromEnv({ EDGE_HISTORY_MAX_ROWS: '-1' }).maxRows, DEFAULT_LIMITS.maxRows);
  assert.equal(limitsFromEnv({ EDGE_HISTORY_MAX_ROWS: 'abc' }).maxRows, DEFAULT_LIMITS.maxRows);
  assert.equal(limitsFromEnv({ EDGE_HISTORY_MAX_ROWS: '0' }).maxRows, 0);
  assert.equal(limitsFromEnv({ EDGE_HISTORY_MIN_GAP_SEC: '60' }).minGapSec, 60);
});

// ── 区间概况（只在读取时算，不存聚合）────────────────

const at = (hms: string) => `2026-01-01T${hms}Z`;
const summaryOf = (history: ValueHistory, since: string, until: string, maxRows?: number) =>
  history.summary({ instanceId: 'a', nodeId: 'n1', tagId: 't1', since, until, ...(maxRows ? { maxRows } : {}) });

test('区间概况按时间加权：每个值一直有效到下一条，坏质量的时段不进平均', () => {
  const { registry, history } = bed();
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 10, at: at('00:00:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 20, at: at('00:01:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 0, quality: 'bad', at: at('00:03:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 30, at: at('00:04:00') }]);
  // 之后照常收到相同的值：不入历史，只更新最后收到的时刻
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 30, at: at('00:05:00') }]);
  const s = summaryOf(history, at('00:00:00'), at('00:05:00'));
  assert.equal(s.samples, 4);
  assert.equal(s.valueType, 'number');
  // 10 持续 60 s、20 持续 120 s、30 持续 60 s；坏质量那 60 s 单独计
  assert.equal(s.mean, 20);
  assert.deepEqual(s.min, { value: 10, at: at('00:00:00') });
  assert.deepEqual(s.max, { value: 30, at: at('00:04:00') });
  assert.deepEqual([s.goodSec, s.badSec, s.gapSec], [240, 60, 0]);
  assert.equal(s.first?.value, 10);
  assert.equal(s.last?.value, 30);
  assert.equal(s.carriedIn, null);
  assert.equal(s.holdSec, 450);
});

test('区间概况把开始前最后一个值带进来，超过保持时长的空档算作没有数据', () => {
  // minGapSec 300：值不变时也至少 300 s 存一条，所以一条样本最多被信 450 s
  const { registry, history } = bed();
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 5, at: at('00:00:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 7, at: at('00:15:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 7, at: at('00:20:00') }]);
  const s = summaryOf(history, at('00:02:00'), at('00:20:00'));
  // 00:20 那条隔了 300 s，作为锚点存下
  assert.equal(s.samples, 2);
  assert.deepEqual(s.carriedIn, { at: at('00:00:00'), value: 5, quality: 'good' });
  // 5：00:02 → 00:07:30（330 s）；空档 00:07:30 → 00:15（450 s）；7：00:15 → 00:20（300 s）
  assert.deepEqual([s.goodSec, s.badSec, s.gapSec], [630, 0, 450]);
  assert.ok(Math.abs(s.mean! - (5 * 330 + 7 * 300) / 630) < 1e-9);
  assert.deepEqual(s.min, { value: 5, at: at('00:00:00') });
  assert.deepEqual(s.max, { value: 7, at: at('00:15:00') });
});

test('开关量与状态字给出各状态累计时长，不算平均值', () => {
  const { registry, history } = bed();
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 'RUN', at: at('00:00:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 'STOP', at: at('00:10:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 'RUN', at: at('00:12:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 'RUN', at: at('00:15:00') }]);
  const s = summaryOf(history, at('00:00:00'), at('00:15:00'));
  assert.equal(s.valueType, 'string');
  assert.equal(s.mean, null);
  assert.equal(s.min, null);
  // 第一个 RUN 只信 450 s，之后 150 s 空档
  assert.deepEqual(s.states, [{ value: 'RUN', sec: 630 }, { value: 'STOP', sec: 120 }]);
  assert.equal(s.gapSec, 150);

  const b = bed();
  b.registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: true, at: at('00:00:00') }]);
  b.registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: false, at: at('00:01:00') }]);
  b.registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: false, at: at('00:04:00') }]);
  const flag = summaryOf(b.history, at('00:00:00'), at('00:04:00'));
  assert.equal(flag.valueType, 'boolean');
  assert.deepEqual(flag.states, [{ value: false, sec: 180 }, { value: true, sec: 60 }]);
});

test('每条都存时（minGapSec 0）一直信到下一条；最后一段不超过最后收到值的时刻', () => {
  const { registry, history } = bed({ maxRows: 100, minGapSec: 0 });
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 1, at: at('00:00:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 3, at: at('01:00:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: 3, at: at('01:30:00') }]);
  const s = summaryOf(history, at('00:00:00'), at('02:00:00'));
  assert.equal(s.holdSec, null);
  // 1 持续 1 h，3 持续 30 min；01:30 之后再没收到值，最后 30 min 是空档
  assert.ok(Math.abs(s.mean! - (1 * 3600 + 3 * 1800) / 5400) < 1e-9);
  assert.deepEqual([s.goodSec, s.gapSec], [5400, 1800]);

  // 设备早就不报了：区间里既没有样本，开头带进来的值也不延续进来
  const silent = summaryOf(history, at('03:00:00'), at('04:00:00'));
  assert.equal(silent.samples, 0);
  assert.deepEqual(silent.carriedIn, { at: at('01:30:00'), value: 3, quality: 'good' });
  assert.deepEqual([silent.mean, silent.min, silent.goodSec, silent.gapSec], [null, null, 0, 3600]);

  const none = history.summary({ instanceId: 'a', nodeId: 'n1', tagId: 'missing', since: at('00:00:00'), until: at('01:00:00') });
  assert.deepEqual([none.samples, none.valueType, none.mean, none.gapSec], [0, 'none', null, 3600]);

  // 全是坏质量：有样本，但说不出值的类型
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't2', value: 0, quality: 'bad', at: at('00:00:00') }]);
  registry.recordValues('a', [{ nodeId: 'n1', tagId: 't2', value: 0, quality: 'bad', at: at('00:10:00') }]);
  const bad = history.summary({ instanceId: 'a', nodeId: 'n1', tagId: 't2', since: at('00:00:00'), until: at('00:10:00') });
  assert.deepEqual([bad.samples, bad.valueType, bad.mean, bad.badSec], [2, 'none', null, 600]);
});

test('区间里样本太多时拒绝计算，提示缩小范围', () => {
  const { registry, history } = bed({ maxRows: 100, minGapSec: 0 });
  for (let i = 0; i < 5; i++) registry.recordValues('a', [{ nodeId: 'n1', tagId: 't1', value: i, at: at(`00:00:0${i}`) }]);
  assert.throws(() => summaryOf(history, at('00:00:00'), at('00:01:00'), 3), HistoryRangeError);
  assert.equal(summaryOf(history, at('00:00:00'), at('00:01:00'), 5).samples, 5);
});
