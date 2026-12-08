import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modbusExceptionError, opcuaStatusError, parseS7Rejection, pointSummary, s7PointSpan, s7RejectedPoints } from './point-status.ts';

test('S7 point spans follow the nodes7 area codes and byte widths', () => {
  assert.deepEqual(s7PointSpan('DB1,REAL4'), { area: 132, db: 1, start: 4, end: 8 });
  assert.deepEqual(s7PointSpan('DB2,X3.1'), { area: 132, db: 2, start: 3, end: 4 });
  assert.deepEqual(s7PointSpan('DB1,STRING10.20'), { area: 132, db: 1, start: 10, end: 32 });
  assert.deepEqual(s7PointSpan('MW10'), { area: 131, db: 0, start: 10, end: 12 });
  assert.deepEqual(s7PointSpan('I0.1'), { area: 129, db: 0, start: 0, end: 1 });
  assert.deepEqual(s7PointSpan('QB2'), { area: 130, db: 0, start: 2, end: 3 });
  assert.deepEqual(s7PointSpan('PIW256'), { area: 128, db: 0, start: 256, end: 258 });
});

test('an S7 range rejection marks overlapping points bad and leaves the rest unread', () => {
  const points = [{ source: 'DB1,REAL0', dataType: 'number' }, { source: 'DB1,REAL100', dataType: 'number' }, { source: 'DB2,REAL100', dataType: 'number' }, { source: 'MW100', dataType: 'number' }];
  const rejection = parseS7Rejection({ area: 132, db: 1, address: 100, length: 4, reason: 'Invalid address' });
  const result = s7RejectedPoints(points, rejection);
  assert.deepEqual(result.map(point => point.quality), ['unread', 'bad', 'unread', 'unread']);
  assert.deepEqual(result[1]!.error, { code: 'address', detail: 'Invalid address' });
  assert.equal(result[1]!.raw, undefined);
  // nodes7 leaves the DB number undefined outside data blocks.
  const flags = s7RejectedPoints(points, parseS7Rejection({ area: 131, db: 'undefined', address: 98, length: 4, reason: 'Accessing the object not allowed' }));
  assert.deepEqual(flags.map(point => point.error?.code ?? point.quality), ['unread', 'unread', 'unread', 'access']);
});

test('S7 rejections accept only the driver vocabulary and must implicate a requested point', () => {
  for (const reason of ['Object does not exist', 'Data type inconsistent', 'Data type not supported', 'Hardware fault', 'Reserved', '<Unknown error code 17>']) {
    assert.equal(parseS7Rejection({ area: 132, db: 1, address: 0, length: 2, reason }).reason, reason);
  }
  for (const bad of [{ reason: 'connect ECONNREFUSED 10.0.0.1' }, { reason: 'Invalid address', address: -1 }, { reason: 'Invalid address', length: 0 }, { reason: 'Invalid address', extra: 1 }]) {
    assert.throws(() => parseS7Rejection({ area: 132, db: 1, address: 0, length: 2, ...bad }), /试读回报/);
  }
  assert.throws(() => s7RejectedPoints([{ source: 'DB1,REAL0', dataType: 'number' }], parseS7Rejection({ area: 132, db: 9, address: 0, length: 4, reason: 'Invalid address' })), /试读回报/);
});

test('OPC UA status names map to point error codes without free text', () => {
  assert.deepEqual(opcuaStatusError('BadNodeIdUnknown'), { code: 'address', detail: 'BadNodeIdUnknown' });
  assert.deepEqual(opcuaStatusError('BadUserAccessDenied'), { code: 'access', detail: 'BadUserAccessDenied' });
  assert.deepEqual(opcuaStatusError('BadTypeMismatch'), { code: 'type', detail: 'BadTypeMismatch' });
  assert.deepEqual(opcuaStatusError('UncertainLastUsableValue'), { code: 'device', detail: 'UncertainLastUsableValue' });
  assert.deepEqual(opcuaStatusError('BadNodeIdUnknown (0x80340000)'), { code: 'address', detail: 'BadNodeIdUnknown' });
  assert.throws(() => opcuaStatusError('Good'), /试读回报/);
  assert.throws(() => opcuaStatusError('<script>'), /试读回报/);
});

test('Modbus exception codes map to point error codes', () => {
  assert.deepEqual(modbusExceptionError(2), { code: 'address', detail: 'Modbus exception 2' });
  assert.equal(modbusExceptionError(1).code, 'address');
  assert.equal(modbusExceptionError(3).code, 'address');
  assert.equal(modbusExceptionError(4).code, 'device');
  assert.equal(modbusExceptionError(11).code, 'device');
  for (const bad of [0, 256, 2.5, '2']) assert.throws(() => modbusExceptionError(bad), /试读回报/);
});

test('summary counts each quality', () => {
  assert.deepEqual(pointSummary([{ quality: 'good' }, { quality: 'bad' }, { quality: 'unread' }, { quality: 'good' }]), { good: 2, bad: 1, unread: 1 });
});
