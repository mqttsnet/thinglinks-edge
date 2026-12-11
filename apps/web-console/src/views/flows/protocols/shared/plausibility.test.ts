import test from 'node:test';
import assert from 'node:assert/strict';
import { byteOrderHint, checkPoint, decodeRegisters, registerWords, scaleCheck } from './plausibility.ts';

const floatWords = (value: number, order: 'be' | 'le' | 'swap') => {
  const bytes = Buffer.alloc(4); bytes.writeFloatBE(value, 0);
  const b = order === 'be' ? [...bytes] : order === 'le' ? [...bytes].reverse() : [bytes[2]!, bytes[3]!, bytes[0]!, bytes[1]!];
  return [(b[0]! << 8) | b[1]!, (b[2]! << 8) | b[3]!];
};

test('register decoding mirrors the Manager point decoder', () => {
  assert.equal(decodeRegisters('uint16be', [0x0019]), 25);
  assert.equal(decodeRegisters('uint16le', [0x0019]), 0x1900);
  assert.equal(decodeRegisters('int16be', [0xffff]), -1);
  assert.equal(decodeRegisters('uint32be', [0x0001, 0x0002]), 0x00010002);
  assert.equal(decodeRegisters('int32le', [0x0000, 0x0080]), -2147483648);
  assert.equal(decodeRegisters('float32be', floatWords(23.5, 'be')), 23.5);
  assert.equal(decodeRegisters('float32swap', floatWords(23.5, 'swap')), 23.5);
  assert.equal(decodeRegisters('float32le', floatWords(23.5, 'le')), 23.5);
  assert.equal(decodeRegisters('uint32be', [1]), null, 'a 32-bit point needs two words');
  assert.equal(decodeRegisters('unknown', [1]), null);
});

test('a float decoded with the wrong word order is flagged with the order that reads plausibly', () => {
  const words = floatWords(23.5, 'swap');
  const hint = byteOrderHint('float32be', words);
  assert.deepEqual(hint, { kind: 'byte-order', strength: 'strong', suggestions: ['float32swap'] });
  assert.equal(byteOrderHint('float32swap', words), null);
  assert.equal(byteOrderHint('float32be', floatWords(0, 'be')), null, 'zero is plausible in every order');
});

test('32-bit integers with swapped words are flagged; plausible values are left alone', () => {
  // 100 sent big-endian, read little-endian => 1677721600
  assert.deepEqual(byteOrderHint('uint32le', [0x0000, 0x0064]), { kind: 'byte-order', strength: 'strong', suggestions: ['uint32be'] });
  assert.equal(byteOrderHint('uint32be', [0x0000, 0x0064]), null);
  assert.equal(byteOrderHint('int32be', [0x00ff, 0xffff]), null, 'large but plausible counter stays unflagged');
});

test('16-bit values only get a weak hint when the low byte is zero', () => {
  assert.deepEqual(byteOrderHint('uint16le', [0x0019]), { kind: 'byte-order', strength: 'weak', suggestions: ['uint16be'] });
  assert.equal(byteOrderHint('uint16be', [0x0019]), null);
  assert.equal(byteOrderHint('int16be', [0x0000]), null);
  assert.equal(byteOrderHint('boolean', [1]), null);
});

test('scale check compares with the live value and recognises powers of ten', () => {
  assert.deepEqual(scaleCheck(235, 23.5), { kind: 'scale', factor: 10 });
  assert.deepEqual(scaleCheck(2.35, 235), { kind: 'scale', factor: 0.01 });
  assert.deepEqual(scaleCheck(23.6, 23.5), { kind: 'agrees' });
  assert.equal(scaleCheck(40, 23.5), null);
  assert.equal(scaleCheck(-235, 23.5), null);
  assert.equal(scaleCheck(0, 23.5), null);
  assert.equal(scaleCheck(235, null), null);
  assert.deepEqual(scaleCheck(true, true), { kind: 'agrees' });
  assert.equal(scaleCheck(true, false), null);
});

test('register words come from the block that contains the point', () => {
  const blocks = [{ unitId: 1, functionCode: '3', address: 10, values: [1, 2, 3, 4] }, { unitId: 2, functionCode: '3', address: 10, values: [9, 9] }];
  assert.deepEqual(registerWords({ source: '12', dataType: 'float32be', unitId: 1, functionCode: '3' }, blocks), [3, 4]);
  assert.deepEqual(registerWords({ source: '10', dataType: 'uint16be', unitId: 2, functionCode: '3' }, blocks), [9]);
  assert.equal(registerWords({ source: '13', dataType: 'float32be', unitId: 1, functionCode: '3' }, blocks), null);
  assert.equal(registerWords({ source: '10', dataType: 'boolean', unitId: 1, functionCode: '1' }, blocks), null);
});

test('confidence: none without a reading, low on a strong hint, high when it matches the live value', () => {
  assert.equal(checkPoint({ quality: 'bad' }).confidence, 'none');
  assert.equal(checkPoint({ quality: 'good', error: 'conversion failed' }).confidence, 'none');
  assert.equal(checkPoint({ quality: 'good', value: 12 }).confidence, 'medium');
  assert.equal(checkPoint({ quality: 'good', value: 23.5, reference: 23.5 }).confidence, 'high');
  const swapped = checkPoint({ quality: 'good', value: 1, dataType: 'float32be', words: floatWords(23.5, 'swap') });
  assert.equal(swapped.confidence, 'low'); assert.equal(swapped.hints[0]?.kind, 'byte-order');
  const scaled = checkPoint({ quality: 'good', value: 235, reference: 23.5 });
  assert.equal(scaled.confidence, 'low'); assert.deepEqual(scaled.hints, [{ kind: 'scale', factor: 10 }]);
  assert.equal(checkPoint({ quality: 'good', value: 6400, dataType: 'uint16le', words: [0x0019] }).confidence, 'medium', 'weak hints do not lower confidence');
});
