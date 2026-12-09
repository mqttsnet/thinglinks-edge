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
