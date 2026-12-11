import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conditionText, numeric, ratePerMinute, thresholdBad, validateRule } from './rules.ts';

const base = { name: '出口压力过高', enabled: true, instanceId: 'line-a', nodeId: 'pump-1', serviceCode: 'default', tagId: 'pressure', severity: 'critical' };

test('threshold rules keep only the fields their kind uses', () => {
  const rule = validateRule({ ...base, kind: 'threshold', operator: '>', threshold: 1.6, deadband: 0.1, delaySec: 10, recoverySec: 5 });
  assert.deepEqual(rule, { ...base, kind: 'threshold', operator: '>', threshold: 1.6, deadband: 0.1, ratePerMinute: null, staleSec: null, sensitivity: null, detectors: null, delaySec: 10, recoverySec: 5 });
  const rate = validateRule({ ...base, kind: 'rate', ratePerMinute: 0.5 });
  assert.equal(rate.operator, null);
  assert.equal(rate.threshold, null);
  assert.equal(rate.deadband, 0);
  const stale = validateRule({ ...base, kind: 'stale', staleSec: 60, serviceCode: undefined });
  assert.equal(stale.serviceCode, '');
  assert.equal(stale.staleSec, 60);
});

test('anomaly rules default to all detectors at medium sensitivity and keep them in a fixed order', () => {
  const rule = validateRule({ ...base, kind: 'anomaly' });
  assert.equal(rule.sensitivity, 'medium');
  assert.deepEqual(rule.detectors, ['spike', 'stuck', 'profile']);
  assert.equal(rule.operator, null);
  assert.equal(rule.threshold, null);
  const picked = validateRule({ ...base, kind: 'anomaly', sensitivity: 'high', detectors: ['profile', 'spike'], delaySec: 60 });
  assert.equal(picked.sensitivity, 'high');
  assert.deepEqual(picked.detectors, ['spike', 'profile']);
  assert.equal(picked.delaySec, 60);
});

test('rule validation rejects unknown fields, bad identities and impossible combinations', () => {
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...base, kind: 'threshold', operator: '>', threshold: 1, extra: 1 }, /未知字段/],
    [{ ...base, name: ' ', kind: 'threshold', operator: '>', threshold: 1 }, /名称/],
    [{ ...base, instanceId: '../x', kind: 'threshold', operator: '>', threshold: 1 }, /实例编号/],
    [{ ...base, nodeId: '', kind: 'threshold', operator: '>', threshold: 1 }, /设备编号/],
    [{ ...base, serviceCode: '__proto__', kind: 'threshold', operator: '>', threshold: 1 }, /服务编码/],
    [{ ...base, kind: 'threshold', operator: '~', threshold: 1 }, /比较方式/],
    [{ ...base, kind: 'threshold', operator: '>', threshold: Number.NaN }, /阈值/],
    [{ ...base, kind: 'threshold', operator: '==', threshold: 1, deadband: 0.5 }, /回差/],
    [{ ...base, kind: 'threshold', operator: '>', threshold: 1, deadband: -1 }, /回差/],
    [{ ...base, kind: 'rate', ratePerMinute: 0 }, /大于 0/],
    [{ ...base, kind: 'stale', staleSec: 1 }, /失联判定/],
    [{ ...base, kind: 'stale', staleSec: 60, delaySec: 10 }, /触发持续时间/],
    [{ ...base, kind: 'threshold', operator: '>', threshold: 1, delaySec: 1.5 }, /整数/],
    [{ ...base, kind: 'threshold', operator: '>', threshold: 1, severity: 'fatal' }, /严重级别/],
    [{ ...base, kind: 'counter' }, /规则类型/],
    [{ ...base, kind: 'anomaly', threshold: 1 }, /不使用阈值/],
    [{ ...base, kind: 'anomaly', operator: '>' }, /不使用阈值/],
    [{ ...base, kind: 'anomaly', deadband: 0.5 }, /不使用阈值/],
    [{ ...base, kind: 'anomaly', staleSec: 60 }, /不使用阈值/],
    [{ ...base, kind: 'anomaly', sensitivity: 'max' }, /灵敏度/],
    [{ ...base, kind: 'anomaly', detectors: [] }, /检测器/],
    [{ ...base, kind: 'anomaly', detectors: ['spike', 'spike'] }, /检测器/],
    [{ ...base, kind: 'anomaly', detectors: ['drift'] }, /检测器/],
    [{ ...base, kind: 'anomaly', detectors: 'spike' }, /检测器/],
    [{ ...base, kind: 'threshold', operator: '>', threshold: 1, sensitivity: 'high' }, /只有异常检测/],
    [{ ...base, kind: 'stale', staleSec: 60, detectors: ['stuck'] }, /只有异常检测/],
  ];
  for (const [input, error] of cases) assert.throws(() => validateRule(input), error, JSON.stringify(input));
  assert.throws(() => validateRule([]), /对象/);
});

test('values compare as numbers, booleans as 1 and 0, everything else is unknown', () => {
  assert.equal(numeric(1.5), 1.5);
  assert.equal(numeric(true), 1);
  assert.equal(numeric(false), 0);
  for (const value of ['1.5', null, undefined, Number.NaN, Number.POSITIVE_INFINITY, { v: 1 }]) assert.equal(numeric(value), null);
});

test('deadband only applies while the alarm is active', () => {
  const high = { operator: '>' as const, threshold: 1.6, deadband: 0.1 };
  assert.equal(thresholdBad(high, 1.65, false), true);
  assert.equal(thresholdBad(high, 1.55, false), false);
  assert.equal(thresholdBad(high, 1.55, true), true, 'still above 1.6 - 0.1');
  assert.equal(thresholdBad(high, 1.49, true), false);
  const low = { operator: '<=' as const, threshold: 10, deadband: 2 };
  assert.equal(thresholdBad(low, 10, false), true);
  assert.equal(thresholdBad(low, 11, true), true);
  assert.equal(thresholdBad(low, 12.5, true), false);
  assert.equal(thresholdBad({ operator: '==', threshold: 1, deadband: 0 }, 1, false), true);
  assert.equal(thresholdBad({ operator: '!=', threshold: 1, deadband: 0 }, 1, true), false);
});

test('rate is the absolute change per minute and needs time to move forward', () => {
  assert.equal(ratePerMinute({ value: 10, at: 0 }, 13, 30_000), 6);
  assert.equal(ratePerMinute({ value: 10, at: 0 }, 7, 60_000), 3);
  assert.equal(ratePerMinute({ value: 10, at: 1000 }, 11, 1000), null);
  assert.equal(ratePerMinute({ value: 10, at: 2000 }, 11, 1000), null);
});

test('condition text describes each kind', () => {
  assert.equal(conditionText({ kind: 'threshold', operator: '>=', threshold: 3, ratePerMinute: null, staleSec: null }), '不低于 3');
  assert.equal(conditionText({ kind: 'rate', operator: null, threshold: null, ratePerMinute: 0.5, staleSec: null }), '每分钟变化超过 0.5');
  assert.equal(conditionText({ kind: 'stale', operator: null, threshold: null, ratePerMinute: null, staleSec: 90 }), '90 秒无新值');
  assert.equal(conditionText({ kind: 'anomaly', operator: null, threshold: null, ratePerMinute: null, staleSec: null, sensitivity: 'high', detectors: ['spike', 'stuck'] }), '异常检测（突变、卡死，高灵敏度）');
});
