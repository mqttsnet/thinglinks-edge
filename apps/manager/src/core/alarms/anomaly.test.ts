import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LEARN_MS, PointModel, WINDOW, classify, gapP95, newBaseline, parseBaseline, utcClock,
  type AnomalyDetector, type AnomalyVerdict, type ObserveOptions,
} from './anomaly.ts';

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5); // 周一 00:00 UTC
const all: readonly AnomalyDetector[] = ['spike', 'stuck', 'profile'];
const opts = (over: Partial<ObserveOptions> = {}): ObserveOptions => ({ learn: true, detectors: all, sensitivity: 'medium', ...over });

/** 可复现的随机数：mulberry32 + Box-Muller */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, normal: () => Math.sqrt(-2 * Math.log(next() || 1e-12)) * Math.cos(2 * Math.PI * next()) };
}
const q = (v: number, step: number) => Math.round(v / step) * step;

/** 从 T0 起每 step 毫秒喂一个样本，返回所有判定为异常的时刻与结论 */
function feed(model: PointModel, from: number, to: number, step: number, signal: (at: number) => number | null, over: Partial<ObserveOptions> = {}) {
  const bad: Array<{ at: number; verdict: AnomalyVerdict }> = [];
  for (let at = from; at < to; at += step) {
    const verdict = model.observe(at, signal(at), opts(over));
    if (verdict.bad) bad.push({ at, verdict });
  }
  return bad;
}
const temperature = (seed = 1) => { const r = rng(seed); return (at: number) => q(20 + 5 * Math.sin((2 * Math.PI * ((at % DAY) / HOUR - 9)) / 24) + 0.2 * r.normal(), 0.1); };
/** 工作日 8—20 点运行约 50 A，其余时间停机为 0 */
const machine = (seed = 2) => { const r = rng(seed); return (at: number) => {
  const day = Math.floor((at - T0) / DAY) % 7, hour = (at % DAY) / HOUR;
  return day < 5 && hour >= 8 && hour < 20 ? q(50 + 2 * r.normal(), 0.1) : 0;
}; };

test('classification: learning first day, then constant, discrete, counter or analog', () => {
  const learn = (signal: (i: number) => number) => {
    const m = new PointModel(newBaseline(T0), utcClock);
    for (let i = 0; i < 1500; i++) m.observe(T0 + i * MIN, signal(i), opts({ detectors: [] }));
    return m;
  };
  const constant = learn(() => 5);
  assert.equal(classify(constant.baseline, T0 + HOUR), 'learning');
  assert.equal(constant.pointClass(T0 + LEARN_MS), 'constant');
  assert.equal(learn((i) => (i % 7 === 0 ? 1 : 0)).pointClass(T0 + LEARN_MS), 'discrete');
  assert.equal(learn((i) => Math.floor(i / 3) * 0.1).pointClass(T0 + LEARN_MS), 'counter');
  assert.equal(learn((i) => Math.sin(i / 10)).pointClass(T0 + LEARN_MS), 'analog');
});

test('spike: noise and daily cycle stay quiet, a glitch is flagged with the recent normal range', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  const signal = temperature();
  const at = T0 + 3 * DAY + 10 * HOUR;
  assert.deepEqual(feed(m, T0, at, MIN, signal, { detectors: ['spike'] }).filter((b) => b.at >= T0 + LEARN_MS), []);
  const verdict = m.observe(at, signal(at)! + 8, opts({ detectors: ['spike'] }));
  assert.equal(verdict.bad, true);
  assert.equal(verdict.detector, 'spike');
  assert.ok(verdict.expected && verdict.expected.high < signal(at)! + 8 && verdict.expected.low < verdict.expected.high);
  assert.match(verdict.message!, /^突变：现值 .+，近期正常 .+—.+$/);
  assert.equal(m.observe(at + MIN, signal(at + MIN), opts({ detectors: ['spike'] })).bad, false, '回到正常即恢复');
});

test('spike: daily machine start and stop are learned, not flagged', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  const signal = machine();
  const at = T0 + 4 * DAY + 12 * HOUR;
  const flagged = feed(m, T0, at, 2 * MIN, signal, { detectors: ['spike'] }).filter((b) => b.at >= T0 + 2 * DAY);
  assert.deepEqual(flagged.map((b) => new Date(b.at).toISOString()), []);
  assert.equal(m.observe(at, 115, opts({ detectors: ['spike'] })).bad, true, '运行中跳到 115 A 不是启停');
});

test('stuck: a frozen reading is flagged after the learned limit; the machine resting at 0 is not', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  const signal = machine(3);
  const from = T0 + 7 * DAY + 10 * HOUR; // 周一 10 点，正在运行
  assert.deepEqual(feed(m, T0, from, 2 * MIN, signal, { detectors: ['stuck'] }).filter((b) => b.at >= T0 + LEARN_MS), [], '夜里和周末停在 0 不算卡死');
  const frozen = signal(from)!;
  const flagged = feed(m, from, from + 4 * HOUR, 2 * MIN, () => frozen, { detectors: ['stuck'] });
  assert.ok(flagged.length > 0);
  const first = flagged[0]!;
  assert.ok(first.at - from >= 10 * MIN && first.at - from <= HOUR, `检出延时 ${(first.at - from) / MIN} 分钟`);
  assert.match(first.verdict.message!, /^卡死：平时约 .+ 内会变化，已 .+ 不变/);
  assert.equal(first.verdict.expected, undefined, '卡死没有正常范围可给');
  assert.ok(first.verdict.score! > 1);
  assert.equal(m.observe(from + 4 * HOUR, frozen + 0.3, opts({ detectors: ['stuck'] })).bad, false, '值动了就恢复');
});

test('stuck: downtime before the current start is not counted as frozen', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  const signal = temperature(4);
  feed(m, T0, T0 + 2 * DAY, MIN, signal, { detectors: [] });
  const value = m.baseline.lastValue!;
  const restart = T0 + 2 * DAY + 3 * HOUR; // 停机 3 小时后重启，第一个值恰好没变
  assert.equal(m.observe(restart, value, opts({ detectors: ['stuck'], since: restart })).bad, false);
  assert.equal(m.observe(restart + 2 * HOUR, value, opts({ detectors: ['stuck'], since: restart })).bad, true);
});

test('counter: increments are judged, night standstill is not stuck, a glitch is a spike', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  let total = 1000;
  const signal = (at: number) => { const hour = (at % DAY) / HOUR; total += hour >= 8 && hour < 20 ? 1.6 : 0; return q(total, 0.1); };
  const at = T0 + 4 * DAY + 10 * HOUR;
  assert.deepEqual(feed(m, T0, at, 2 * MIN, signal).filter((b) => b.at >= T0 + 2 * DAY), []);
  assert.equal(m.pointClass(at), 'counter');
  const verdict = m.observe(at, q(total + 500, 0.1), opts({ detectors: ['spike'] }));
  assert.equal(verdict.detector, 'spike');
  assert.match(verdict.message!, /每分钟增量/);
});

test('profile: needs 7 earlier days; then running at night is flagged with the hour range', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  const signal = machine(5);
  feed(m, T0, T0 + 6 * DAY, 2 * MIN, signal, { detectors: [] });
  assert.equal(m.envelope(T0 + 6 * DAY + 2 * HOUR), null, '之前只有 6 天');
  assert.equal(m.readiness(T0 + 6 * DAY).profile, false);
  feed(m, T0 + 6 * DAY, T0 + 14 * DAY, 2 * MIN, signal, { detectors: [] });
  const night = T0 + 14 * DAY + 2 * HOUR;
  const band = m.envelope(night)!;
  assert.ok(band.low <= 0 && band.high < 20 && band.days >= 5, JSON.stringify(band));
  const verdict = m.observe(night, 50, opts({ detectors: ['profile'] }));
  assert.equal(verdict.detector, 'profile');
  assert.match(verdict.message!, /^时段偏离：2 点前后平时 .+—.+，现值 50$/);
  assert.equal(m.observe(night + 2 * MIN, 0, opts({ detectors: ['profile'] })).bad, false);
});

test('no learning while alarmed: the anomaly does not widen the learned range', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  const signal = machine(6);
  feed(m, T0, T0 + 10 * DAY, 2 * MIN, signal, { detectors: [] });
  const night = T0 + 10 * DAY + 2 * HOUR;
  const before = [JSON.stringify(m.envelope(night + DAY)), JSON.stringify(m.envelope(night + HOUR + DAY))];
  feed(m, night, night + HOUR, 2 * MIN, () => 50, { learn: false });
  assert.equal(JSON.stringify(m.envelope(night + DAY)), before[0]);
  feed(m, night + HOUR, night + 90 * MIN, 2 * MIN, () => 50, { learn: true });
  assert.equal(JSON.stringify(m.envelope(night + HOUR + DAY)), before[1], '判为异常的样本即使 learn=true 也不学');
  feed(m, night + 90 * MIN, night + 2 * HOUR, 2 * MIN, () => 50, { learn: true, detectors: [] });
  assert.notEqual(JSON.stringify(m.envelope(night + HOUR + DAY)), before[1], '对照：不判定时学进去就会变宽');
});

test('unknown inputs: null values and time going backwards neither judge nor learn', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  feed(m, T0, T0 + 2 * DAY, MIN, temperature(7), { detectors: [] });
  const samples = m.baseline.samples;
  assert.deepEqual(m.observe(T0 + 2 * DAY, null, opts()), { bad: null });
  assert.deepEqual(m.observe(T0, 99, opts()), { bad: null });
  assert.equal(m.baseline.samples, samples);
});

test('baseline survives JSON; a corrupt baseline starts over; warm-up refills the spike window', () => {
  const m = new PointModel(newBaseline(T0), utcClock);
  const signal = temperature(8);
  feed(m, T0, T0 + 3 * DAY, MIN, signal, { detectors: [] });
  const text = JSON.stringify(m.baseline);
  assert.ok(text.length < 16_000, `基线 ${text.length} 字节`);
  const restored = new PointModel(parseBaseline(text, T0 + 3 * DAY), utcClock);
  assert.deepEqual(restored.baseline, m.baseline);
  assert.equal(gapP95(restored.baseline), gapP95(m.baseline));
  assert.equal(parseBaseline('{"v":1}', 42).startedAt, 42);
  assert.equal(parseBaseline('not json', 42).samples, 0);
  const at = T0 + 3 * DAY;
  assert.equal(restored.observe(at, signal(at)! + 8, opts({ detectors: ['spike'] })).bad, null, '窗口空着：不知道');
  restored.warm(Array.from({ length: WINDOW }, (_, i) => ({ at: at - (WINDOW - i) * MIN, value: signal(at - (WINDOW - i) * MIN)! })));
  assert.equal(restored.observe(at + MIN, signal(at + MIN)! + 8, opts({ detectors: ['spike'] })).bad, true);
});
