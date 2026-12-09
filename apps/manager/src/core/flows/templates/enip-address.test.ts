import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEnipPlan, enipController, enipTag, enipTagPath, MAX_ENIP_TAGS } from './enip-address.ts';

const point = (source: string, property: string, dataType = 'number') => ({ source, property, dataType, scale: 1, offset: 0 });

test('tag paths use ANSI symbolic segments padded to words, as in the Logix data access manual', () => {
  // 1756-PM020 Read Tag example: tag "rate"
  assert.equal(enipTagPath('rate'), '910472617465');
  // odd-length names get one pad byte
  assert.equal(enipTagPath('parts'), '91057061727473' + '00');
  assert.equal(enipTagPath('ControlWord'), '910b436f6e74726f6c576f7264' + '00');
});

test('members, array elements and program scope become one segment each', () => {
  assert.equal(enipTagPath('Motor.Speed'), '91054d6f746f7200' + '9105537065656400');
  assert.equal(enipTagPath('Array[5]'), '910541727261790028' + '05');
  assert.equal(enipTagPath('Big[300]'), '9103426967' + '00' + '29002c01');
  assert.equal(enipTagPath('Huge[70000]'), '910448756765' + '2a0070110100');
  assert.equal(enipTagPath('Grid[1, 2]'), '910447726964' + '2801' + '2802');
  assert.equal(enipTagPath('Program:MainProgram.Speed'),
    '9113' + Buffer.from('Program:MainProgram').toString('hex') + '00' + '9105537065656400');
});

test('a trailing number is a bit of an integer tag', () => {
  assert.deepEqual(enipTag('Status.3'), { tag: 'Status', bit: 3, path: enipTagPath('Status') });
  assert.deepEqual(enipTag('Words[2].15'), { tag: 'Words[2]', bit: 15, path: enipTagPath('Words[2]') });
  assert.equal(enipTag(' Tank.Level ').tag, 'Tank.Level');
});

test('invalid tag references are rejected with the reason', () => {
  assert.throws(() => enipTag(''), /标签名不能为空/);
  assert.throws(() => enipTag('1abc'), /标签名/);
  assert.throws(() => enipTag('Tag..Member'), /标签名/);
  assert.throws(() => enipTag('Tag[]'), /下标/);
  assert.throws(() => enipTag('Tag[1,2,3,4]'), /下标/);
  assert.throws(() => enipTag('Tag[-1]'), /下标/);
  assert.throws(() => enipTag('Status.64'), /位号/);
  assert.throws(() => enipTag('5'), /标签名/);
  assert.throws(() => enipTag('Program:Main'), /程序标签/);
  assert.throws(() => enipTag('Tag.Program:Main.X'), /程序标签/);
  assert.throws(() => enipTag('Program:Main[1].X'), /程序标签/);
  assert.throws(() => enipTag(`T${'a'.repeat(40)}`), /40/);
  assert.throws(() => enipTag('温度'), /标签名/);
});

test('the plan reads each tag once and gives every row its own output', () => {
  const plan = buildEnipPlan([
    point('Tank.Level', 'level'),
    point('Status.3', 'running', 'boolean'),
    point('Status.4', 'fault', 'boolean'),
    point('Tank.Level', 'levelCopy'),
    point('Recipe', 'recipe', 'string'),
  ], 'telemetry');
  assert.deepEqual(plan.reads.map(r => [r.tag, r.outputs.map(o => [o.bit, o.as])]), [
    ['Tank.Level', [[null, 'number']]],
    ['Status', [[3, 'boolean'], [4, 'boolean']]],
    ['Recipe', [[null, 'string']]],
  ]);
  assert.equal(plan.reads[0]!.path, enipTagPath('Tank.Level'));
  assert.equal(plan.points.length, 5);
  assert.equal(plan.points[3]!.source, plan.points[0]!.source, 'the same tag and type share one raw value');
});

test('the plan rejects rows it cannot read and names the row', () => {
  assert.throws(() => buildEnipPlan([point('Ok', 'a'), point('Bad Tag', 'b')], 'telemetry'), /点位第 2 行（b）：.*标签名/);
  assert.throws(() => buildEnipPlan([point('Text.2', 'b', 'string')], 'telemetry'), /位.*数值或布尔/);
  assert.throws(() => buildEnipPlan([], 'telemetry'), /1–/);
  const many = Array.from({ length: MAX_ENIP_TAGS + 1 }, (_, i) => point(`T${i}`, `p${i}`));
  assert.throws(() => buildEnipPlan(many, 'telemetry'), new RegExp(`${MAX_ENIP_TAGS}|1–`));
});

test('controller type is logix or micro800', () => {
  assert.equal(enipController(), 'logix');
  assert.equal(enipController('micro800'), 'micro800');
  assert.throws(() => enipController('plc5'), /控制器类型/);
});
