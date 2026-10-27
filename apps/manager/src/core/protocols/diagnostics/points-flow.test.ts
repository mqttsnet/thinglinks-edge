import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { validatePointsConnection, diagnosticPointsPlan, buildPointsDiagnosticFlow, validatePointsResult } from './points-flow.ts';
const connection = { host: '192.0.2.1', port: 502, unitId: 1, interval: 1, clientTimeout: 1000, reconnectTimeout: 100, points: [
  { source: '0', dataType: 'uint16be', functionCode: '3' }, { source: '200', dataType: 'uint16be', functionCode: '3' },
  { source: '15', dataType: 'boolean', functionCode: '1', unitId: 2 },
] };
test('diagnostic plan accepts unmapped points and rejects an over-budget full table without silently truncating', () => {
  const c = validatePointsConnection(connection); const plan = diagnosticPointsPlan(c);
  assert.equal(plan.groups.length, 2); assert.equal(plan.groups[0]!.blocks.length, 2);
  const large = validatePointsConnection({ ...connection, clientTimeout: 60000, points: Array.from({ length: 10 }, (_, index) => ({ source: String(index * 10), dataType: 'uint16be', functionCode: '3' })) });
  assert.throws(() => buildPointsDiagnosticFlow({ taskId: 'a', readerId: 'b', expiresAt: Date.now() + 370000, connection: large }), /370|预算/);
});
test('all sparse groups use one lease and each configured block once, with native padding accepted only for bits', () => {
  const c = validatePointsConnection(connection), built = buildPointsDiagnosticFlow({ taskId: 'a', readerId: 'b', expiresAt: 60000, connection: c });
  const fn = built.flow.nodes.find(n => n.type === 'function')!;
  const sandbox = vm.createContext({ Date: { now: () => 1000 }, env: { get: (key: string) => key === 'TLE_MANAGER_URL' ? 'http://manager' : 'fixture-ingest' }, msg: {} });
  vm.runInContext(String(fn.initialize), sandbox);
  const run = (msg: Record<string, unknown>) => { sandbox.msg = structuredClone(msg); return vm.runInContext(`(function(){${String(fn.func)}})()`, sandbox) as (Record<string, unknown> | null)[]; };
  const claim = run({ status: { source: { id: 'b' }, text: 'active', fill: 'green', shape: 'dot' } })[0]!;
  let request = run({ ...claim, statusCode: 200, payload: { leaseToken: 'a'.repeat(43), deadline: 15000 } })[1]!;
  assert.deepEqual(JSON.parse(JSON.stringify(request.payload)), { fc: 3, unitid: 1, address: 0, quantity: 1 });
  request = run({ ...request, modbusRequest: request.payload, payload: [21] })[1]!;
  assert.equal((request.payload as Record<string, unknown>).address, 200);
  request = run({ ...request, modbusRequest: request.payload, payload: [22] })[1]!;
  assert.equal((request.payload as Record<string, unknown>).fc, 1);
  const report = run({ ...request, modbusRequest: request.payload, payload: [true, false, false, false, false, false, false, false] })[2]!;
  const blocks = (report.payload as Record<string, unknown>).blocks;
  const result = validatePointsResult(c, blocks);
  assert.deepEqual(result.points.map(p => p.raw), [21, 22, true]);
  assert.equal(result.blocks[2]!.values.length, 1);
  assert.throws(() => validatePointsResult(c, []));
  const malformed = structuredClone(result.blocks); malformed[2]!.values = [2];
  assert.throws(() => validatePointsResult(c, malformed));
});
test('trial defaults match the template and null scale cannot pass trial then fail deployment', () => {
  const defaults = validatePointsConnection({ ...connection, interval: undefined, clientTimeout: undefined, reconnectTimeout: undefined });
  assert.equal(defaults.interval, 5); assert.equal(defaults.clientTimeout, 2000); assert.equal(defaults.reconnectTimeout, 5000);
  assert.throws(() => validatePointsConnection({ ...connection, points: [{ source: '0', dataType: 'uint16be', scale: null }] }));
});
