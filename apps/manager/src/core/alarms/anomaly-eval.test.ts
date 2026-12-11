/**
 * 异常检测评测集（固定随机种子，纳入 pnpm test）。
 *
 * 50 个合成点位 × 30 天、每 2 分钟一个样本，五类信号各 10 个：
 *   温度（日周期 + 噪声 + 0.1 量化 + 每天偏移 + 缓慢漂移）、
 *   设备电流（工作日 8—20 点运行、启停时刻每天抖动、周末停机）、
 *   电度累计量（运行时快、停机时慢，0.1 kWh 量化）、
 *   压力（围绕设定值的均值回复随机游走）、
 *   液位（4—8 小时一个周期的灌放锯齿，整数）。
 * 每个点位注入：两次单点突变（第 12、21 天）、一次 4 小时卡死（第 15 天运行时段）、
 * 一次 3 小时时段偏离（第 25 天凌晨 1—4 点）。
 *
 * 判定沿用告警状态机的口径：异常即触发，连续 5 分钟正常才恢复；告警期间不学习。
 * 指标：每类故障的召回（任一检测器在故障窗口内触发即算检出）、
 * 故障窗口之外的误报（每点每天）、检出延时。合成数据不能替代现场数据，门槛要拿真实数据再校准。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LEARN_MS, PointModel, newBaseline, utcClock, type AnomalyDetector } from './anomaly.ts';

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 5); // 周一
const STEP = 2 * MIN, DAYS = 30;

function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, normal: () => Math.sqrt(-2 * Math.log(next() || 1e-12)) * Math.cos(2 * Math.PI * next()), range: (lo: number, hi: number) => lo + (hi - lo) * next() };
}
const q = (v: number, step: number) => Math.round(v / step) * step;
const hourOf = (at: number) => ((at % DAY) + DAY) % DAY / HOUR;
const dayOf = (at: number) => Math.floor((at - T0) / DAY);
const weekday = (at: number) => dayOf(at) % 7 < 5;

type Kind = 'temperature' | 'machine' | 'counter' | 'pressure' | 'level';
interface Fault { type: 'spike' | 'stuck' | 'profile'; from: number; to: number }
interface Point { kind: Kind; next: (at: number) => number; faults: Fault[] }

/** 生成一个点位：返回按时间顺序调用的取值函数（含注入的故障） */
function point(kind: Kind, seed: number): Point {
  const r = rng(seed);
  const spikeHour = () => 9 + Math.floor(r.range(0, 9)); // 运行时段内
  const faults: Fault[] = [
    { type: 'spike', from: T0 + 12 * DAY + spikeHour() * HOUR + Math.floor(r.range(0, 30)) * STEP, to: 0 },
    { type: 'spike', from: T0 + 21 * DAY + spikeHour() * HOUR + Math.floor(r.range(0, 30)) * STEP, to: 0 },
    { type: 'stuck', from: T0 + 15 * DAY + 9 * HOUR, to: T0 + 15 * DAY + 13 * HOUR },
    { type: 'profile', from: T0 + 25 * DAY + 1 * HOUR, to: T0 + 25 * DAY + 4 * HOUR },
  ];
  for (const f of faults) if (f.type === 'spike') f.to = f.from + STEP;
  const active = (at: number, type: Fault['type']) => faults.find((f) => f.type === type && at >= f.from && at < f.to);
  const sign = () => (r.next() < 0.5 ? -1 : 1);
  let frozen: number | null = null;
  let clean: (at: number) => number;
  let spike: (value: number) => number;
  let profile: (at: number, value: number) => number;

  if (kind === 'temperature') {
    const base = r.range(18, 26), amp = r.range(3, 6), noise = r.range(0.15, 0.3), drift = r.range(-0.05, 0.05);
    const offsets = Array.from({ length: DAYS + 2 }, () => 0.4 * r.normal());
    // 每天的偏移在相邻两天之间线性过渡：天气是连续变的，零点不会跳一下
    const offset = (at: number) => { const x = (at - T0) / DAY, i = Math.floor(x); return offsets[i]! + (offsets[i + 1]! - offsets[i]!) * (x - i); };
    clean = (at) => q(base + drift * dayOf(at) + offset(at) + amp * Math.sin((2 * Math.PI * (hourOf(at) - 9)) / 24) + noise * r.normal(), 0.1);
    spike = (v) => q(v + sign() * 0.8 * 2 * amp, 0.1);
    profile = (_at, v) => q(v + 1.4 * amp, 0.1);
  } else if (kind === 'machine') {
    const level = r.range(30, 80), noise = r.range(0.02, 0.04) * level;
    const starts = Array.from({ length: DAYS + 1 }, () => 8 + r.range(-0.33, 0.33)), stops = Array.from({ length: DAYS + 1 }, () => 20 + r.range(-0.33, 0.33));
    const running = (at: number) => weekday(at) && hourOf(at) >= starts[dayOf(at)]! && hourOf(at) < stops[dayOf(at)]!;
    clean = (at) => (running(at) ? q(level + noise * r.normal(), 0.1) : 0);
    spike = (v) => q(v + r.range(1.2, 1.6) * level, 0.1);
    profile = () => q(level + noise * r.normal(), 0.1);
  } else if (kind === 'counter') {
    const fast = r.range(0.5, 1.5), slow = r.range(0.01, 0.03);
    let total = r.range(1000, 50_000), extra = 0;
    const running = (at: number) => weekday(at) && hourOf(at) >= 8 && hourOf(at) < 20;
    clean = (at) => { total += (running(at) || extra > 0 ? fast : slow) * (STEP / MIN); return q(total, 0.1); };
    spike = (v) => q(v + 200 * fast, 0.1);
    profile = (at) => { extra = 1; const v = clean(at); extra = 0; return v; };
  } else if (kind === 'pressure') {
    const target = r.range(3, 8), sigma = r.range(0.01, 0.03) * target;
    let x = target;
    clean = (at) => { x += 0.05 * (target - x) + sigma * r.normal(); return q(x + 0.03 * target * Math.sin((2 * Math.PI * hourOf(at)) / 24), 0.01); };
    spike = (v) => q(v + sign() * r.range(0.5, 0.8) * target, 0.01);
    profile = (_at, v) => q(v - 0.5 * target, 0.01);
  } else {
    const period = r.range(4, 8) * HOUR, phase = r.range(0, period);
    clean = (at) => { const p = ((at + phase) % period) / period; const tri = p < 0.5 ? p * 2 : 2 - p * 2; return q(30 + 50 * tri + 0.5 * r.normal(), 1); };
    spike = (v) => (v > 55 ? 0 : 100);
    profile = () => 95 + Math.round(r.range(-1, 1));
  }

  const next = (at: number) => {
    const value = clean(at);
    if (active(at, 'stuck')) { frozen ??= value; return frozen; }
    frozen = null;
    if (active(at, 'spike')) return spike(value);
    if (active(at, 'profile')) return profile(at, value);
    return value;
  };
  return { kind, next, faults };
}

interface Incident { at: number; detector: AnomalyDetector }

function run(p: Point): Incident[] {
  const model = new PointModel(newBaseline(T0), utcClock);
  const incidents: Incident[] = [];
  let active = false, goodSince: number | null = null;
  for (let at = T0; at < T0 + DAYS * DAY; at += STEP) {
    const verdict = model.observe(at, p.next(at), { learn: !active, detectors: ['spike', 'stuck', 'profile'], sensitivity: 'medium' });
    if (verdict.bad === true) {
      goodSince = null;
      if (!active) { active = true; incidents.push({ at, detector: verdict.detector! }); }
    } else if (verdict.bad === false && active) {
      goodSince ??= at;
      if (at - goodSince >= 5 * MIN) { active = false; goodSince = null; }
    }
  }
  return incidents;
}

test('evaluation set: recall per fault type ≥ 80%, false alarms ≤ 1 per point per day', (t) => {
  const kinds: Kind[] = ['temperature', 'machine', 'counter', 'pressure', 'level'];
  const points = Array.from({ length: 50 }, (_, i) => point(kinds[i % 5]!, 1000 + i));
  const started = performance.now();
  const results = points.map((p) => ({ p, incidents: run(p) }));
  const elapsed = performance.now() - started;

  const recall: Record<Fault['type'], { hit: number; total: number; delays: number[]; by: Record<string, number> }> = {
    spike: { hit: 0, total: 0, delays: [], by: {} }, stuck: { hit: 0, total: 0, delays: [], by: {} }, profile: { hit: 0, total: 0, delays: [], by: {} },
  };
  const missed: string[] = [];
  let falseAlarms = 0;
  const falseBy: Record<string, number> = {};
  const examples: string[] = [];
  for (const { p, incidents } of results) {
    for (const f of p.faults) {
      const grace = f.type === 'spike' ? 10 * MIN : 30 * MIN;
      const hit = incidents.find((i) => i.at >= f.from && i.at <= f.to + grace);
      const r = recall[f.type];
      r.total++;
      if (hit) { r.hit++; r.delays.push((hit.at - f.from) / MIN); r.by[hit.detector] = (r.by[hit.detector] ?? 0) + 1; }
      else missed.push(`${p.kind} ${f.type} ${new Date(f.from).toISOString()}`);
    }
    for (const i of incidents) {
      if (i.at < T0 + LEARN_MS) continue;
      if (p.faults.some((f) => i.at >= f.from && i.at <= f.to + HOUR)) continue;
      falseAlarms++;
      falseBy[`${p.kind}/${i.detector}`] = (falseBy[`${p.kind}/${i.detector}`] ?? 0) + 1;
      if (examples.length < 8) examples.push(`${p.kind}/${i.detector} ${new Date(i.at).toISOString()}`);
    }
  }
  const pointDays = points.length * (DAYS - LEARN_MS / DAY);
  const medianOf = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1]! : NaN; };
  t.diagnostic(`样本 ${points.length * DAYS * DAY / STEP}，耗时 ${Math.round(elapsed)} ms`);
  for (const [type, r] of Object.entries(recall)) {
    t.diagnostic(`${type}: 召回 ${r.hit}/${r.total}，检出延时中位数 ${medianOf(r.delays)} 分钟，检测器 ${JSON.stringify(r.by)}`);
  }
  t.diagnostic(`误报 ${falseAlarms} 次 / ${pointDays} 点·天 = ${(falseAlarms / pointDays).toFixed(4)}；${JSON.stringify(falseBy)}`);
  if (missed.length) t.diagnostic(`漏检：${missed.slice(0, 10).join('；')}`);
  if (examples.length) t.diagnostic(`误报示例：${examples.join('；')}`);

  for (const [type, r] of Object.entries(recall)) assert.ok(r.hit / r.total >= 0.8, `${type} 召回 ${r.hit}/${r.total}`);
  assert.ok(falseAlarms / pointDays <= 1, `误报 ${falseAlarms}`);
  // 计划门槛是每点每天 1 次；按当前合成数据实测远低于此，收紧一档防止回退
  assert.ok(falseAlarms / pointDays <= 0.05, `误报 ${(falseAlarms / pointDays).toFixed(4)} 每点每天`);
});
