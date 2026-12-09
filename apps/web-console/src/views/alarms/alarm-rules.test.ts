import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  alarmDisplay, emptyRule, generateSecret, learningState, pointPath, rangeText, ruleProblem, sortAlarms, switchKind, toInput, type RuleForm,
} from './alarm-rules.ts';

const ready = (patch: Partial<RuleForm> = {}): RuleForm => ({ ...emptyRule('line-a'), name: 'High pressure', nodeId: 'pump-1', tagId: 'pressure', threshold: 1.6, ...patch });

test('form problems are reported in the order an operator fills the form', () => {
  assert.equal(ruleProblem(ready()), null);
  assert.equal(ruleProblem(ready({ name: '  ' })), 'name');
  assert.equal(ruleProblem(ready({ tagId: '' })), 'point');
  assert.equal(ruleProblem(ready({ threshold: null })), 'threshold');
  assert.equal(ruleProblem(ready({ deadband: -1 })), 'deadband');
  assert.equal(ruleProblem(ready({ operator: '==', deadband: null })), null, 'equality ignores deadband');
  assert.equal(ruleProblem(ready({ delaySec: 1.5 })), 'delay');
  assert.equal(ruleProblem(ready({ recoverySec: null })), 'delay');
  assert.equal(ruleProblem(ready({ kind: 'rate', ratePerMinute: 0 })), 'rate');
  assert.equal(ruleProblem(ready({ kind: 'rate', ratePerMinute: 0.5 })), null);
  assert.equal(ruleProblem(ready({ kind: 'stale', staleSec: 2 })), 'stale');
  assert.equal(ruleProblem(ready({ kind: 'stale', staleSec: 60, delaySec: null })), null, 'stale has no trigger delay');
});

test('submitted rules only carry the fields their kind uses', () => {
  assert.deepEqual(toInput(ready({ name: ' High ', deadband: 0.1 })), {
    name: 'High', enabled: true, instanceId: 'line-a', nodeId: 'pump-1', serviceCode: '', tagId: 'pressure', kind: 'threshold', operator: '>',
    threshold: 1.6, deadband: 0.1, ratePerMinute: null, staleSec: null, sensitivity: null, detectors: null, delaySec: 10, recoverySec: 10, severity: 'warning',
  });
  assert.equal(toInput(ready({ operator: '!=', deadband: 3 })).deadband, 0);
  const rate = toInput(ready({ kind: 'rate', ratePerMinute: 2 }));
  assert.deepEqual([rate.operator, rate.threshold, rate.ratePerMinute, rate.staleSec], [null, null, 2, null]);
  const stale = toInput(ready({ kind: 'stale', staleSec: 90 }));
  assert.deepEqual([stale.staleSec, stale.delaySec, stale.threshold], [90, 0, null]);
});

test('display state and ordering put unacknowledged alarms first', () => {
  const base = { enabled: true, acknowledgedAt: null, suppressedUntil: null, triggeredAt: null, severity: 'warning' as const, ruleName: 'r' };
  assert.equal(alarmDisplay({ ...base, status: 'active' }), 'active');
  assert.equal(alarmDisplay({ ...base, status: 'active', acknowledgedAt: 'x' }), 'acknowledged');
  assert.equal(alarmDisplay({ ...base, status: 'active', suppressedUntil: 'x' }), 'suppressed');
  assert.equal(alarmDisplay({ ...base, status: 'pending', enabled: false }), 'disabled');
  const sorted = sortAlarms([
    { ...base, ruleName: 'normal', status: 'normal' as const },
    { ...base, ruleName: 'acked', status: 'active' as const, acknowledgedAt: 'x', severity: 'critical' as const },
    { ...base, ruleName: 'warn', status: 'active' as const, triggeredAt: '2026-12-08T01:00:00Z' },
    { ...base, ruleName: 'crit', status: 'active' as const, severity: 'critical' as const, triggeredAt: '2026-12-08T02:00:00Z' },
    { ...base, ruleName: 'pending', status: 'pending' as const },
  ]);
  assert.deepEqual(sorted.map((a) => a.ruleName), ['crit', 'warn', 'acked', 'pending', 'normal']);
});

test('generated secrets are base64url with a recognisable prefix', () => {
  const secret = generateSecret((bytes) => bytes.fill(255));
  assert.equal(secret, `whsec_${'_'.repeat(42)}8`);
  assert.match(generateSecret(), /^whsec_[A-Za-z0-9_-]{43}$/);
});

test('point path hides the default service', () => {
  assert.equal(pointPath({ nodeId: 'pump-1', serviceCode: 'default', tagId: 'p' }), 'pump-1 / p');
  assert.equal(pointPath({ nodeId: 'pump-1', serviceCode: 'main', tagId: 'p' }), 'pump-1 / main / p');
  assert.equal(pointPath({ nodeId: 'pump-1', serviceCode: '', tagId: 'p' }), 'pump-1 / p');
});

test('anomaly rules carry sensitivity and detectors only, and default to no trigger delay', () => {
  const form = switchKind(ready({ threshold: 5, deadband: 1 }), 'anomaly');
  assert.deepEqual([form.delaySec, form.recoverySec], [0, 300]);
  const input = toInput({ ...form, sensitivity: 'high', detectors: ['profile', 'spike'] });
  assert.deepEqual([input.kind, input.operator, input.threshold, input.deadband, input.sensitivity, input.detectors], ['anomaly', null, null, 0, 'high', ['spike', 'profile']]);
  assert.equal(ruleProblem({ ...form, threshold: null }), null, '异常检测不要阈值');
  assert.equal(ruleProblem({ ...form, detectors: [] }), 'detectors');
  assert.deepEqual([switchKind(form, 'threshold').delaySec, switchKind(form, 'threshold').recoverySec], [10, 10], '没改过的默认值切回去');
  assert.equal(switchKind({ ...ready(), delaySec: 30 }, 'anomaly').delaySec, 30, '改过的延时不动');
});

test('learning state reads as one line per stage', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const status = (patch: object) => ({ pointClass: 'analog' as const, learnedSince: '2026-12-01T00:00:00Z', learnedDays: 9, ready: { spike: true, stuck: true, profile: true }, band: null, ...patch });
  assert.deepEqual(learningState(null, null, now), { state: 'none' });
  assert.deepEqual(learningState(status({ pointClass: 'learning', learnedSince: '2026-12-10T00:00:00Z' }), null, now), { state: 'learning', percent: 50 });
  assert.deepEqual(learningState(status({ pointClass: 'discrete' }), null, now), { state: 'unsupported', pointClass: 'discrete' });
  assert.deepEqual(learningState(status({ learnedDays: 2, ready: { spike: true, stuck: true, profile: false } }), null, now), { state: 'partial', daysLeft: 5 });
  assert.deepEqual(learningState(status({ learnedDays: 2, ready: { spike: true, stuck: true, profile: false } }), ['spike'], now), { state: 'ready' }, '没启用时段偏离就不用等');
  assert.deepEqual(learningState(status({}), null, now), { state: 'ready' });
  assert.equal(rangeText({ low: 18.234, high: 24.5 }), '18.23 — 24.50');
  assert.equal(rangeText({ low: -0.2, high: 0.25 }), '-0.200 — 0.250');
  assert.equal(rangeText({ low: 1200, high: 1850 }), '1200 — 1850');
});
