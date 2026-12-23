import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETTLE_MS, acquisitionHealth } from './acquisition.ts';
import { judge } from './probes.ts';

const NOW = Date.parse('2026-12-23T00:30:00Z');
interface State { live?: boolean; online?: boolean | undefined; failing?: { since: number; last: number }; lastSeen?: number | null }
const check = (states: Record<string, State>) => acquisitionHealth(
  Object.entries(states).map(([nodeId, s]) => ({ instanceId: 'i', nodeId, lastSeen: s.lastSeen === null || s.lastSeen === undefined ? null : new Date(NOW - s.lastSeen).toISOString() })),
  {
    hasLiveObserver: (_i, id) => states[id]!.live !== false,
    aggregate: (_i, id) => states[id]!.online,
    failure: (_i, id) => { const f = states[id]!.failing; return f ? { message: 'x', since: NOW - f.since, lastAt: NOW - f.last } : undefined; },
  }, NOW);

test('an offline device counts as soon as it is judged offline; a removed or disabled flow never does', () => {
  assert.deepEqual(check({ ok: { online: true, lastSeen: 1000 }, off: { online: false }, removed: { live: false, online: false } }), { devices: 2, failing: 1, failingDevices: ['off'] });
});

test('devices that still count as online need failures that last, not one slow answer', () => {
  const settled = SETTLE_MS + 5000;
  assert.equal(check({ d: { online: true, lastSeen: 1000, failing: { since: 20_000, last: 6000 } } }).failing, 0, '偶尔一次超时');
  assert.equal(check({ d: { online: true, lastSeen: settled, failing: { since: settled, last: 1000 } } }).failing, 1, '设备一直回错误，之后再没有好的数据');
  assert.equal(check({ d: { online: true, lastSeen: 1000, failing: { since: settled, last: 3000 } } }).failing, 1, '一部分点位一直失败');
  assert.equal(check({ d: { online: true, lastSeen: 1000, failing: { since: 600_000, last: 600_000 } } }).failing, 0, '周期很长的采集：失败之后已经读到新数据');
  assert.equal(check({ d: { online: undefined, failing: { since: settled, last: 1000 } } }).failing, 1, '从来没有读到过');
  assert.equal(check({ d: { online: undefined, failing: { since: 5000, last: 1000 } } }).failing, 0, '刚部署，先等一等');
});

test('the listed names stay bounded while the count is exact', () => {
  const r = check(Object.fromEntries(Array.from({ length: 14 }, (_, n) => [`d${n}`, { online: false }])));
  assert.deepEqual([r.devices, r.failing, r.failingDevices.length], [14, 14, 10]);
});

test('devices without data degrade a running instance but never hide a worse state', () => {
  const c = { state: 'running', running: true, restartCount: 0, startedAt: null, cpuPercent: 1, memUsedMb: 100, memLimitMb: 512 };
  const app = { ok: true, status: 200, latencyMs: 5 }, flow = { started: true, recentErrors: 0, lastError: null };
  assert.equal(judge(c, app, flow, { devices: 3, failing: 0, failingDevices: [] }), 'healthy');
  assert.equal(judge(c, app, flow, { devices: 3, failing: 1, failingDevices: ['a'] }), 'degraded');
  assert.equal(judge(c, { ok: false, status: null, latencyMs: null }, flow, { devices: 3, failing: 3, failingDevices: [] }), 'down');
});
