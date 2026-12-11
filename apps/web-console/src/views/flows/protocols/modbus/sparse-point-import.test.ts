import assert from 'node:assert/strict';
import test from 'node:test';
import { previewSparsePointImport, updateModbusPoint } from './sparse-point-import.ts';
const header = 'source,property,dataType,scale,offset';
test('sparse imports preserve absolute addresses and inherit unspecified station and interval', () => {
  const result = previewSparsePointImport(`${header}\n0,temp,int16be,.1,0\n60000,pressure,float32be,1,0`);
  assert.deepEqual(result.issues, []);
  assert.equal(result.points[1]?.source, '60000');
  assert.equal(result.points[0]?.functionCode, '3');
  assert.equal(Object.hasOwn(result.points[0]!, 'unitId'), false);
});
test('extended reordered columns support bit input, per-point station and frequency', () => {
  const result = previewSparsePointImport('functionCode,source,property,dataType,scale,offset,serviceCode,unitId,pollInterval\n2,9,alarm,boolean,1,0,safety,7,.5');
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.points[0], { source: '9', property: 'alarm', dataType: 'boolean', scale: 1, offset: 0, functionCode: '2', serviceCode: 'safety', unitId: 7, pollInterval: .5 });
});
test('invalid bit conversions, address width, optional numbers, excess points are rejected', () => {
  for (const row of ['1,0,a,boolean,2,0,,1,1', '3,65535,a,float32be,1,0,,1,1', '3,0,a,int16be,1,0,,256,1']) {
    assert.ok(previewSparsePointImport(`functionCode,${header},serviceCode,unitId,pollInterval\n${row}`).issues.length);
  }
  assert.ok(previewSparsePointImport(`${header}\n${Array.from({ length: 301 }, (_, i) => `${i},p${i},uint16be,1,0`).join('\n')}`).issues.length);
});
test('clearing optional point fields removes overrides; switching FC handles bit defaults', () => {
  assert.deepEqual(updateModbusPoint({ unitId: 7, pollInterval: .5 }, 'unitId', null), { pollInterval: .5 });
  assert.deepEqual(updateModbusPoint({ source: '0', dataType: 'int16be', scale: .1, offset: 3 }, 'functionCode', '1'),
    { source: '0', functionCode: '1', dataType: 'boolean', scale: 1, offset: 0 });
  assert.equal(updateModbusPoint({ dataType: 'boolean' }, 'functionCode', '4').dataType, 'uint16be');
});
