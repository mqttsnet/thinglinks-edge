import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHj212Plan, hj212Crc, hj212Frame, hj212Mn, hj212Source, MAX_HJ212_FIELDS } from './hj212-address.ts';

const point = (source: string, property: string, dataType = 'number') => ({ source, property, dataType, scale: 1, offset: 0 });
// HJ 212-2017 appendix example: setting the real-time upload interval
const SEGMENT = 'QN=20160801085857223;ST=32;CN=1062;PW=100000;MN=010000A8900016F000169DC0;Flag=5;CP=&&RtdInterval=30&&';

test('CRC and framing follow the HJ 212-2017 appendix example', () => {
  assert.equal(hj212Crc(SEGMENT), '1C80');
  assert.equal(hj212Frame(SEGMENT), `##0101${SEGMENT}1C80\r\n`);
  assert.equal(hj212Crc(''), 'FFFF');
});

test('a source is a CP field, optionally limited to one command', () => {
  assert.deepEqual(hj212Source('a34004-Rtd'), { cn: null, field: 'a34004-Rtd' });
  assert.deepEqual(hj212Source(' 2061:w01018-Avg '), { cn: '2061', field: 'w01018-Avg' });
  assert.deepEqual(hj212Source('SB1-RS'), { cn: null, field: 'SB1-RS' });
  assert.deepEqual(hj212Source('011-Rtd'), { cn: null, field: '011-Rtd' }, 'HJ/T 212-2005 numeric codes');
  assert.throws(() => hj212Source(''), /数据字段不能为空/);
  for (const bad of ['a01001 Rtd', 'a=b', 'a;b', 'a,b', '-Rtd', '20611:a01001-Rtd', 'abcd:a01001-Rtd', '2061:', `a${'1'.repeat(64)}`]) {
    assert.throws(() => hj212Source(bad), /数据字段|命令编码/, bad);
  }
});

test('MN is optional and at most 24 letters or digits', () => {
  assert.equal(hj212Mn(undefined), '');
  assert.equal(hj212Mn(' 010000A8900016F000169DC0 '), '010000A8900016F000169DC0');
  assert.throws(() => hj212Mn('010000A8900016F000169DC0X'), /MN/);
  assert.throws(() => hj212Mn('MN-01'), /MN/);
});

test('the plan reads each field once per command and gives every row its own output', () => {
  const plan = buildHj212Plan([
    point('a34004-Rtd', 'pm25'), point('2061:a34004-Avg', 'pm25Hour'), point('2051:a34004-Avg', 'pm25Minute'),
    point('a34004-Flag', 'pm25Flag', 'string'), point('a34004-Rtd', 'pm25Copy'), point('SB1-RS', 'running', 'boolean'),
  ], 'telemetry');
  assert.deepEqual(plan.reads.map(r => [r.cn, r.field, r.outputs.map(o => o.as)]), [
    [null, 'a34004-Rtd', ['number']],
    ['2061', 'a34004-Avg', ['number']],
    ['2051', 'a34004-Avg', ['number']],
    [null, 'a34004-Flag', ['string']],
    [null, 'SB1-RS', ['boolean']],
  ]);
  assert.equal(plan.points.length, 6);
  assert.equal(plan.points[4]!.source, plan.points[0]!.source, 'the same field and type share one raw value');
});

test('the plan names the row it cannot read', () => {
  assert.throws(() => buildHj212Plan([point('a01001-Rtd', 'a'), point('a01001 Rtd', 'b')], 'telemetry'), /点位第 2 行（b）：.*数据字段/);
  assert.throws(() => buildHj212Plan([point('a01001-Rtd', 'a', 'uint16be')], 'telemetry'), /数值、布尔或字符串/);
  assert.throws(() => buildHj212Plan([], 'telemetry'), /1–/);
  const many = Array.from({ length: MAX_HJ212_FIELDS + 1 }, (_, i) => point(`a${String(i).padStart(5, '0')}-Rtd`, `p${i}`));
  assert.throws(() => buildHj212Plan(many, 'telemetry'), new RegExp(`${MAX_HJ212_FIELDS}|1–`));
});
