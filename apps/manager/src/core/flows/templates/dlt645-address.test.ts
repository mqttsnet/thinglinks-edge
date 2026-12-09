import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDlt645Plan, dlt645Item, meterAddress, MAX_DLT645_REQUESTS } from './dlt645-address.ts';

const point = (source: string, property: string, extra: Record<string, unknown> = {}) => ({ source, property, dataType: 'number', scale: 1, offset: 0, ...extra });

test('common DL/T 645-2007 data identifiers carry their standard formats', () => {
  const cases: [string, number, number, boolean, string][] = [
    ['00010000', 4, 2, false, '正向有功总电能'],
    ['00000000', 4, 2, true, '组合有功总电能'],
    ['00020300', 4, 2, false, '反向有功费率3电能'],
    ['00010001', 4, 2, false, '正向有功总电能（上1结算日）'],
    ['02010100', 2, 1, false, 'A相电压'],
    ['02010300', 2, 1, false, 'C相电压'],
    ['02020200', 3, 3, true, 'B相电流'],
    ['02030000', 3, 4, true, '总有功功率'],
    ['02040100', 3, 4, true, 'A相无功功率'],
    ['02050000', 3, 4, true, '总视在功率'],
    ['02060000', 2, 3, true, '总功率因数'],
    ['02800001', 3, 3, true, '零线电流'],
    ['02800002', 2, 2, false, '电网频率'],
  ];
  for (const [di, bytes, decimals, signed, label] of cases) {
    assert.deepEqual(dlt645Item(di), { di, format: { bytes, decimals, signed }, label }, di);
  }
  assert.deepEqual(dlt645Item(' 0001 0000 ').di, '00010000', 'spaces are ignored');
});

test('other identifiers need an explicit data format; blocks and malformed values are rejected', () => {
  assert.deepEqual(dlt645Item('02800007/-XXX.X'), { di: '02800007', format: { bytes: 2, decimals: 1, signed: true }, label: 'DI 02800007' });
  assert.deepEqual(dlt645Item('04000409/xxxxxx'), { di: '04000409', format: { bytes: 3, decimals: 0, signed: false }, label: 'DI 04000409' });
  assert.deepEqual(dlt645Item('02010100/XXXX.XX').format, { bytes: 3, decimals: 2, signed: false }, 'an explicit format overrides the table');
  for (const [source, message] of [
    ['0201FF00', /数据块/], ['FFFFFFFF', /数据块/], ['04000401', /DI\/XXX/], ['0001000', /8 位十六进制/], ['G0010000', /8 位十六进制/],
    ['02800002/XXX.XX', /偶数/], ['02800002/X', /偶数/], ['02800002/XXXXXXXXXXXXXX', /1–6 字节/], ['02800002/XX.X.X', /格式/], ['02800002/XX.', /格式/], ['', /8 位十六进制/],
  ] as const) assert.throws(() => dlt645Item(source), message, String(source));
});

test('meter addresses are 1–12 BCD digits padded to 12, or the AA wildcard', () => {
  assert.equal(meterAddress('123456789012'), '123456789012');
  assert.equal(meterAddress(' 1 '), '000000000001');
  assert.equal(meterAddress('aaaaaaaaaaaa'), 'AAAAAAAAAAAA');
  for (const value of ['', '1234567890123', '12345A', 'AAAAAA', '999999999999', 12, null]) assert.throws(() => meterAddress(value), /表地址/, String(value));
});

test('plan reads each identifier once, keeps table order and names rows in errors', () => {
  const plan = buildDlt645Plan([point('00010000', 'energy'), point('02010100', 'ua'), point('0001 0000', 'energyKwh', { scale: 1000 }), point('02800007/-XXX.X', 'temp')], 'telemetry');
  assert.deepEqual(plan.requests.map(request => [request.di, request.aliases, request.label]), [
    ['00010000', ['raw_0'], '正向有功总电能'], ['02010100', ['raw_1'], 'A相电压'], ['02800007', ['raw_2'], 'DI 02800007']]);
  assert.deepEqual(plan.points.map(p => [p.property, p.source]), [['energy', 'raw_0'], ['ua', 'raw_1'], ['energyKwh', 'raw_0'], ['temp', 'raw_2']]);
  assert.throws(() => buildDlt645Plan([point('00010000', 'a'), point('0201FF00', 'block')], 't'), /点位第 2 行（block）：.*数据块/);
  assert.throws(() => buildDlt645Plan([point('00010000', 'flag', { dataType: 'boolean' })], 't'), /点位第 1 行（flag）：.*数值/);
  const many = [...Array.from({ length: MAX_DLT645_REQUESTS }, (_, i) => point(`0001${i.toString(16).padStart(2, '0')}00`, `p${i}`)), point('00020000', 'extra')];
  assert.throws(() => buildDlt645Plan(many, 't'), /超过 64 个/);
});

test('DL/T 645-1997 identifiers are 4 hex digits DI1 DI0 with the 1997 formats', () => {
  const cases: [string, number, number, string][] = [
    ['9010', 4, 2, '正向有功总电能'],
    ['9020', 4, 2, '反向有功总电能'],
    ['9013', 4, 2, '正向有功费率3电能'],
    ['9410', 4, 2, '正向有功总电能（上月）'],
    ['9810', 4, 2, '正向有功总电能（上上月）'],
    ['9110', 4, 2, '正向无功总电能'],
    ['9130', 4, 2, '一象限无功总电能'],
    ['A010', 3, 4, '正向有功总最大需量'],
    ['A410', 3, 4, '正向有功总最大需量（上月）'],
    ['B611', 2, 0, 'A相电压'],
    ['B613', 2, 0, 'C相电压'],
    ['B622', 2, 2, 'B相电流'],
    ['B630', 3, 4, '总有功功率'],
    ['B631', 3, 4, 'A相有功功率'],
    ['B640', 2, 2, '总无功功率'],
    ['B650', 2, 3, '总功率因数'],
  ];
  for (const [di, bytes, decimals, label] of cases) {
    assert.deepEqual(dlt645Item(di, '1997'), { di, format: { bytes, decimals, signed: false }, label }, di);
  }
  assert.equal(dlt645Item(' b6 11 ', '1997').di, 'B611', 'spaces and case are normalized');
  assert.deepEqual(dlt645Item('B214/XXXXXX', '1997'), { di: 'B214', format: { bytes: 3, decimals: 0, signed: false }, label: 'DI B214' });
  assert.deepEqual(dlt645Item('B630/-XX.XXXX', '1997').format, { bytes: 3, decimals: 4, signed: true }, 'a sign bit is the user\'s call');
  for (const [source, message] of [
    ['901F', /数据块/], ['9FFF', /数据块/], ['C032', /DI\/XXX/], ['B614', /DI\/XXX/], ['9070', /DI\/XXX/], ['00010000', /4 位.*2007/], ['901', /4 位/], ['', /4 位/],
  ] as const) assert.throws(() => dlt645Item(source, '1997'), message, String(source));
  assert.throws(() => dlt645Item('9010'), /8 位.*1997/, 'a 1997 identifier in a 2007 template points at the version');
  assert.throws(() => dlt645Item('9010', '2003' as never), /规约版本/);
});

test('DL/T 645-1997 addresses may keep the AA padding the meter stores', () => {
  assert.equal(meterAddress('AAAA12345678', '1997'), 'AAAA12345678');
  assert.equal(meterAddress('12345678', '1997'), '000012345678');
  assert.equal(meterAddress('AAAAAAAAAAAA', '1997'), 'AAAAAAAAAAAA');
  for (const value of ['AA12345678', '12AA34567890', 'AAAA1234567A', '999999999999']) assert.throws(() => meterAddress(value, '1997'), /表地址/, value);
  assert.throws(() => meterAddress('AAAA12345678'), /表地址/, '2007 keeps zero padding only');
});

test('a 1997 plan reads 2-byte identifiers and keeps aliases per identifier', () => {
  const plan = buildDlt645Plan([point('9010', 'energy'), point('B611', 'ua'), point('9010', 'energyMwh', { scale: 0.001 })], 'telemetry', '1997');
  assert.deepEqual(plan.requests.map(request => [request.di, request.aliases, request.format.bytes]), [['9010', ['raw_0'], 4], ['B611', ['raw_1'], 2]]);
  assert.throws(() => buildDlt645Plan([point('9010', 'a'), point('00010000', 'b')], 't', '1997'), /点位第 2 行（b）：.*2007/);
});
