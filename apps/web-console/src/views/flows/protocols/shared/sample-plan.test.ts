import test from 'node:test';
import assert from 'node:assert/strict';
import { createSamplePlan } from './sample-plan.ts';
import type { ModbusPointPlan } from '../../../../api/types.ts';
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const plan: ModbusPointPlan = { points: [], groups: [] };
test('switching context while a plan is pending resets loading and ignores its late reply', async () => {
  const pending = deferred<ModbusPointPlan>(); const session = createSamplePlan(async () => pending.promise);
  const request = session.load('old', {}); assert.equal(session.state.pending, true);
  session.reset(); assert.equal(session.state.pending, false); assert.equal(session.state.error, '');
  pending.resolve(plan); assert.equal(await request, null); assert.equal(session.state.plan, null); assert.equal(session.state.pending, false);
});
test('a reset permits another plan; the previous request cannot clear the new loading state', async () => {
  const old = deferred<ModbusPointPlan>(), current = deferred<ModbusPointPlan>();
  const session = createSamplePlan(async id => id === 'old' ? old.promise : current.promise);
  const first = session.load('old', {}); session.reset(); const second = session.load('new', {});
  old.resolve(plan); await first; assert.equal(session.state.pending, true);
  current.resolve(plan); assert.deepEqual(await second, plan); assert.equal(session.state.pending, false);
});
