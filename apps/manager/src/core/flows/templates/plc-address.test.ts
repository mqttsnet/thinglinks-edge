import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPlcPlan, finsAddress, mcAddress, MAX_PLC_BLOCKS } from './plc-address.ts';

const point = (source: string, property: string, dataType = 'number', extra: Record<string, unknown> = {}) =>
  ({ source, property, dataType, scale: 1, offset: 0, ...extra });

test('MC addresses: word types, word bits and bit devices read as head-aligned words', () => {
  assert.deepEqual(mcAddress('D100'), { area: 'D', code: 0xa8, bitDevice: false, unit: 100, words: 1, type: 'INT', kind: 'number' });
  assert.equal(mcAddress('d100,real').words, 2);
  assert.equal(mcAddress('ZR1000,UDINT').code, 0xb0);
  assert.deepEqual(mcAddress('D100,STR11'), { area: 'D', code: 0xa8, bitDevice: false, unit: 100, words: 6, type: 'STR', length: 11, kind: 'string' });
  assert.deepEqual(mcAddress('D100.A'), { area: 'D', code: 0xa8, bitDevice: false, unit: 100, words: 1, type: 'BIT', bit: 10, kind: 'boolean' });
  assert.deepEqual(mcAddress('M17'), { area: 'M', code: 0x90, bitDevice: true, unit: 1, words: 1, type: 'BIT', bit: 1, kind: 'boolean' });
  assert.deepEqual([mcAddress('X1F').unit, mcAddress('X1F').bit], [1, 15]);
  assert.equal(mcAddress('W1F').unit, 0x1f);
  // iQ-F (FX5) numbers X/Y in octal: X17 is the 16th input.
  assert.deepEqual([mcAddress('X17', 'octal').unit, mcAddress('X17', 'octal').bit], [0, 15]);
  assert.throws(() => mcAddress('X18', 'octal'), /八进制/);
  assert.throws(() => mcAddress('D1F'), /十进制/);
  for (const bad of ['', 'DB1', 'D', 'D1.G', 'S100', 'D100,LREAL', 'D100,STR0', 'D100,STR257', 'D-1'])
    assert.throws(() => mcAddress(bad), /MC/, bad);
  assert.throws(() => mcAddress('M10,INT'), /位软元件/);
  assert.throws(() => mcAddress('D100.A,INT'), /位地址/);
  assert.throws(() => mcAddress('D16777215,DINT'), /3 字节/);
});

test('FINS addresses: CS/CJ word areas, counters, EM banks and decimal bit numbers', () => {
  assert.deepEqual(finsAddress('D100'), { area: 'D', code: 0x82, bitDevice: false, unit: 100, words: 1, type: 'INT', kind: 'number' });
  assert.deepEqual(finsAddress('cio0.01'), { area: 'CIO', code: 0xb0, bitDevice: false, unit: 0, words: 1, type: 'BIT', bit: 1, kind: 'boolean' });
  assert.equal(finsAddress('C10').unit, 0x8000 + 10);
  assert.equal(finsAddress('T10').unit, 10);
  assert.equal(finsAddress('E0_100').code, 0xa0);
  assert.equal(finsAddress('EC_1').code, 0xac);
  assert.equal(finsAddress('E10_5').code, 0x60);
  assert.equal(finsAddress('E18_5').code, 0x68);
  assert.equal(finsAddress('W10,STR4').words, 2);
  for (const bad of ['ED_1', 'E19_1']) assert.throws(() => finsAddress(bad), /EM/);
  assert.throws(() => finsAddress('T4096'), /0–4095/);
  assert.throws(() => finsAddress('D32768'), /0–32767/);
  assert.throws(() => finsAddress('D32767,DINT'), /超出/);
  assert.throws(() => finsAddress('D100.16'), /00–15/);
  assert.throws(() => finsAddress('D100.1,INT'), /位地址/);
  for (const bad of ['DM100', 'D', '100', 'X0', 'D100,LREAL']) assert.throws(() => finsAddress(bad), /FINS/, bad);
});

test('plan merges nearby reads per area, keeps bit devices apart and labels row errors', () => {
  const plan = buildPlcPlan('mc', [
    point('D100', 'temp'), point('D110,REAL', 'flow'), point('D200', 'far'), point('M10', 'run', 'boolean'),
    point('M40', 'alarm', 'boolean'), point('D100.3', 'bit', 'boolean'), point('D100', 'tempAgain'),
  ], 'telemetry');
  assert.deepEqual(plan.blocks.map(b => [b.area, b.bitDevice, b.start, b.words]), [['D', false, 100, 12], ['D', false, 200, 1], ['M', true, 0, 3]]);
  assert.deepEqual(plan.blocks[0]!.reads, [
    { alias: 'raw_0', offset: 0, type: 'INT' }, { alias: 'raw_5', offset: 0, type: 'BIT', bit: 3 }, { alias: 'raw_1', offset: 10, type: 'REAL' },
  ]);
  assert.deepEqual(plan.blocks[2]!.reads, [{ alias: 'raw_3', offset: 0, type: 'BIT', bit: 10 }, { alias: 'raw_4', offset: 2, type: 'BIT', bit: 8 }]);
  assert.deepEqual(plan.points.map(p => [p.property, p.source]), [['temp', 'raw_0'], ['flow', 'raw_1'], ['far', 'raw_2'], ['run', 'raw_3'], ['alarm', 'raw_4'], ['bit', 'raw_5'], ['tempAgain', 'raw_0']]);
  assert.throws(() => buildPlcPlan('mc', [point('D100', 'a'), point('M1', 'b')], 'telemetry'), /第 2 行（b）.*布尔或文本/);
  assert.throws(() => buildPlcPlan('mc', [point('D100,STR4', 'a')], 'telemetry'), /文本类型/);
  assert.throws(() => buildPlcPlan('fins', [point('D100', 'a', 'boolean')], 'telemetry'), /位地址/);
  assert.throws(() => buildPlcPlan('fins', [point('D100.1', 'a', 'boolean', { scale: 2 })], 'telemetry'), /倍率/);
  assert.throws(() => buildPlcPlan('fins', [], 'telemetry'), /1–300/);
});

test('blocks respect the per-request word limit and the per-round block budget', () => {
  const fins = buildPlcPlan('fins', [point('D0', 'a'), point('D499,DINT', 'b')], 't');
  assert.deepEqual(fins.blocks.map(b => [b.start, b.words]), [[0, 1], [499, 2]]);
  const chain = Array.from({ length: 34 }, (_, i) => point(`D${i * 30}`, `c${i}`));
  assert.deepEqual(buildPlcPlan('mc', chain, 't').blocks.map(b => [b.start, b.words]), [[0, 931], [960, 31]]);
  assert.equal(buildPlcPlan('mc', [point('D0', 'a'), point('D30', 'b')], 't').blocks.length, 1);
  assert.equal(buildPlcPlan('mc', [point('D0', 'a'), point('D34', 'b')], 't').blocks.length, 2);
  const scattered = Array.from({ length: MAX_PLC_BLOCKS + 1 }, (_, i) => point(`D${i * 100}`, `p${i}`));
  assert.throws(() => buildPlcPlan('mc', scattered, 't'), /读取块/);
  assert.equal(buildPlcPlan('mc', scattered.slice(0, MAX_PLC_BLOCKS), 't').blocks.length, MAX_PLC_BLOCKS);
});
