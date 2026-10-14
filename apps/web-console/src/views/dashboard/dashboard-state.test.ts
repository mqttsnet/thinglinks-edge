import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDashboardState } from './dashboard-state.ts';
import type { DashboardSnapshot } from '../../api/dashboard-types.ts';

const snapshot = { generatedAt: '2026-10-10T10:00:00Z' } as DashboardSnapshot;
function fixture(load: (signal: AbortSignal) => Promise<DashboardSnapshot>) {
  let tick = () => {};
  let stopped = 0;
  let unauthorized = 0;
  const state = createDashboardState({ load, unauthorized: () => { unauthorized++; }, schedule: (fn) => {
    tick = fn; return () => { stopped++; };
  } });
  return { state, tick: () => tick(), stopped: () => stopped, unauthorized: () => unauthorized };
}

test('manual and automatic refresh share a request, while disposal aborts and prevents late commits', async () => {
  let complete!: (value: DashboardSnapshot) => void;
  let signal!: AbortSignal;
  let requests = 0;
  const f = fixture((s) => { signal = s; requests++; return new Promise((resolve) => { complete = resolve; }); });
  const first = f.state.refresh(); const second = f.state.refresh();
  assert.equal(first, second); assert.equal(requests, 1);
  f.state.dispose(); assert.equal(signal.aborted, true);
  complete(snapshot); await first;
  assert.equal(f.state.snapshot.value, null); assert.equal(f.state.busy.value, false);
});

test('hidden pages pause polling, visibility resumes once, and disabled auto refresh stays disabled', async () => {
  let calls = 0;
  const f = fixture(async () => { calls++; return snapshot; });
  f.state.start(); await f.state.refresh(); assert.equal(calls, 1);
  f.state.setVisible(false); f.tick(); assert.equal(calls, 1);
  f.state.setVisible(true); await f.state.refresh(); assert.equal(calls, 2);
  f.state.setAuto(false); f.tick(); assert.equal(calls, 2);
  f.state.setVisible(false); f.state.setVisible(true); assert.equal(calls, 2);
  await f.state.refresh(); assert.equal(calls, 3);
  f.state.dispose(); assert.equal(f.stopped(), 1);
});

test('refresh errors retain last values explicitly and auth failure stops polling', async () => {
  let fail: unknown;
  const f = fixture(async () => { if (fail) throw fail; return snapshot; });
  await f.state.refresh();
  fail = new Error('离线'); await f.state.refresh();
  assert.equal(f.state.snapshot.value, snapshot); assert.equal(f.state.error.value, '离线');
  fail = Object.assign(new Error('会话过期'), { status: 401 }); await f.state.refresh();
  assert.equal(f.unauthorized(), 1); assert.equal(f.state.snapshot.value, null);
  await f.state.refresh(); assert.equal(f.unauthorized(), 1);
});
