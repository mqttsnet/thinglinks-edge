import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import * as validation from './sample-validation.ts';
import { buildSampleDiagnosticFlow } from './sample-flow.ts';

const s7 = { host: '192.0.2.1', port: 102, rack: 0, slot: 1, timeoutMs: 1000, points: [{ source: 'DB1,REAL0', dataType: 'number' }] };
const opc = { endpoint: 'opc.tcp://192.0.2.2:4840', driver: 'tier0', timeoutMs: 1000, points: [{ source: 'ns=2;s=Temperature', dataType: 'Double' }] };
function harness(protocol: 's7' | 'opcua', input = protocol === 's7' ? s7 : opc) {
  const connection = validation.validateSampleConnection(protocol, input);
  const built = buildSampleDiagnosticFlow({ protocol, connection, taskId: 'task1', readerId: 'reader1', expiresAt: 60000 });
  const fn = built.flow.nodes.find(node => node.type === 'function')!;
  let now = 1000;
  const sandbox = vm.createContext({ Date: { now: () => now }, env: { get: (key: string) => key === 'TLE_MANAGER_URL' ? 'http://manager:9100' : 'fixture-ingest' }, msg: {} });
  vm.runInContext(String(fn.initialize), sandbox);
  const run = (msg: Record<string, unknown>) => { sandbox.msg = structuredClone(msg); return vm.runInContext(`(function(){${String(fn.func)}})()`, sandbox) as (Record<string, unknown> | null)[] | null; };
  return { built, run, advance: (ms: number) => { now += ms; } };
}

test('sample validation does not require cloud identity and rejects unknown credentials or security downgrade', () => {
  assert.equal(validation.validateSampleConnection('s7', s7).points.length, 1);
  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ source: `DB1,REAL${index * 4}`, dataType: 'number' }));
  assert.equal(validation.validateSampleConnection('s7', { ...s7, points: many(50) }).points.length, 50);
  assert.throws(() => validation.validateSampleConnection('s7', { ...s7, points: many(51) }), /1–50/);
  assert.throws(() => validation.validateSampleConnection('s7', { ...s7, points: [s7.points[0], s7.points[0]] }), /重复/);
  assert.throws(() => validation.validateSampleConnection('opcua', { ...opc, password: 'must-not-persist' }));
  assert.throws(() => validation.validateSampleConnection('opcua', { ...opc, driver: 'compat', securityPolicy: 'Basic256Sha256', securityMode: 'SignAndEncrypt' }));
  assert.throws(() => validation.validateSampleConnection('opcua', { ...opc, securityPolicy: 'Basic256Sha256', securityMode: 'SignAndEncrypt' }));
  const secure = validation.validateSampleConnection('opcua', { ...opc, securityPolicy: 'Basic256Sha256', securityMode: 'SignAndEncrypt', certificateFile: '/data/certs/client.der', privateKeyFile: '/data/certs/client.pem', trustedCertificates: '/data/certs/ca.der', applicationUri: 'urn:thinglinks:edge:opcua' });
  assert.equal(secure.securityMode, 'SignAndEncrypt');
});

test('S7 disables cyclic reads and issues exactly one native trigger only after lease and ready state', () => {
  const h = harness('s7');
  assert.equal(h.built.flow.configs![0]!.cycletime, 0);
  const trigger = h.built.flow.nodes.find(node => node.type === 's7 control')!;
  assert.equal(trigger.function, 'trigger');
  assert.equal(h.run({ _tleDiagnosticTick: true }), null);
  const claim = h.run({ status: { source: { id: 'reader1' }, fill: 'green', shape: 'dot', text: 'online' } })![0]!;
  const read = h.run({ ...claim, statusCode: 200, payload: { leaseToken: 'a'.repeat(43), deadline: 10000 } })![1]!;
  assert.equal(read.payload, true);
  assert.equal(h.run({ ...claim, statusCode: 200, payload: { leaseToken: 'a'.repeat(43), deadline: 10000 } }), null);
  const report = h.run({ payload: { raw_0: 12.5 } })![2]!;
  assert.deepEqual(JSON.parse(JSON.stringify((report.payload as Record<string, unknown>).points)), [{ source: 'DB1,REAL0', dataType: 'number', raw: 12.5, quality: 'good' }]);
  assert.equal(h.run({ payload: { raw_0: 99 } }), null);
});

test('OPC UA requests only native reads, rejects bad quality and never reports partial results', () => {
  const h = harness('opcua');
  const claim = h.run({ _tleDiagnosticTick: true })![0]!;
  const read = h.run({ ...claim, statusCode: 200, payload: { leaseToken: 'b'.repeat(43), deadline: 15000 } })![1]!;
  const report = h.run({ ...read, payload: [{ nodeId: 'ns=2;s=Temperature', alias: 'raw_0', value: 5, statusCode: 'BadNodeIdUnknown' }], opcua: { operation: 'read', total: 1, good: 0, resultDetail: 'compact' } })![2]!;
  assert.equal((report.payload as Record<string, unknown>).errorCode, 'INVALID_RESPONSE');
  assert.ok(!h.built.flow.nodes.some(node => /write|out|exec/.test(node.type)));
});

test('expired lease and timed out read never trigger a second native read', () => {
  const h = harness('opcua');
  const claim = h.run({ _tleDiagnosticTick: true })![0]!;
  h.run({ ...claim, statusCode: 200, payload: { leaseToken: 'b'.repeat(43), deadline: 15000 } });
  h.advance(14000);
  const result = h.run({ _tleDiagnosticTick: true });
  assert.ok(!result?.[1]);
  assert.equal(h.run({ _tleDiagnosticTick: true }), null);
});

test('compatibility OPC UA serially reads only requested NodeIds and requires Good numeric status', () => {
  const h = harness('opcua', { ...opc, driver: 'compat', points: [opc.points[0]!, { source: 'ns=2;s=Pressure', dataType: 'Double' }] });
  const claim = h.run({ _tleDiagnosticTick: true })![0]!;
  let read = h.run({ ...claim, statusCode: 200, payload: { leaseToken: 'c'.repeat(43), deadline: 20000 } })![1]!;
  assert.equal(read.topic, 'ns=2;s=Temperature;datatype=Double');
  const first = { ...read, topic: 'ns=2;s=Temperature', payload: 10, statusCode: { value: 0 } };
  read = h.run(first)![1]!;
  assert.equal(read.topic, 'ns=2;s=Pressure;datatype=Double');
  assert.equal(h.run(first), null);
  const report = h.run({ ...read, topic: 'ns=2;s=Pressure', payload: 20, statusCode: { value: 0 } })![2]!;
  assert.deepEqual(JSON.parse(JSON.stringify((report.payload as Record<string, unknown>).points)), [
    { source: 'ns=2;s=Temperature', dataType: 'Double', raw: 10, quality: 'good' },
    { source: 'ns=2;s=Pressure', dataType: 'Double', raw: 20, quality: 'good' },
  ]);
  assert.match(String(report.url), /\/sample-result$/);
});

test('secure trial keeps configured verification files and never introduces trust bypasses or a write node', () => {
  const connection = validation.validateSampleConnection('opcua', { ...opc, securityPolicy: 'Basic256Sha256', securityMode: 'SignAndEncrypt', certificateFile: '/data/certs/client.der', privateKeyFile: '/data/certs/key.pem', trustedCertificates: '/data/certs/ca.der', revocationList: '/data/certs/ca.crl' });
  const built = buildSampleDiagnosticFlow({ protocol: 'opcua', connection, taskId: 'secure', readerId: 'secure-reader', expiresAt: 60000 });
  const node = built.flow.configs![0]!;
  assert.equal(node.securityPolicy, 'Basic256Sha256'); assert.equal(node.securityMode, 'SignAndEncrypt');
  assert.equal(node.privateKey, '/data/certs/key.pem'); assert.deepEqual(node.trustedCertificates, ['/data/certs/ca.der']);
  assert.deepEqual(node.revocationList, ['/data/certs/ca.crl']);
  assert.doesNotMatch(JSON.stringify(built.flow), /skipCertificate|acceptUnknown|automaticallyAccept|password/);
});

test('manager validates all sample identities, qualities, ranges and scalar types before accepting callback', () => {
  const connection = validation.validateSampleConnection('opcua', { ...opc, points: [{ source: 'ns=2;s=Counter', dataType: 'UInt16' }] });
  const sample = { source: 'ns=2;s=Counter', dataType: 'UInt16', raw: 42, quality: 'good' };
  assert.equal(validation.validateSampleResult('opcua', connection, [sample])[0]!.raw, 42);
  for (const patch of [{ source: 'ns=2;s=Other' }, { quality: 'bad' }, { raw: -1 }, { raw: 65536 }, { raw: NaN }, { raw: [1] }, { raw: 1.5 }]) {
    assert.throws(() => validation.validateSampleResult('opcua', connection, [{ ...sample, ...patch }]));
  }
});
test('sample S7 reads cap native text width and reject conversions that deployment cannot accept', () => {
  assert.throws(() => validation.validateSampleConnection('s7', { ...s7, points: [{ source: 'DB1,C0.65536', dataType: 'string' }] }));
  assert.throws(() => validation.validateSampleConnection('s7', { ...s7, points: [{ source: 'DB1,X0.0', dataType: 'number' }] }));
});

test('S7 range errors from the endpoint are reported as a rejection; other read errors end the read', () => {
  const two = { ...s7, points: [{ source: 'DB1,REAL0', dataType: 'number' }, { source: 'DB1,REAL100', dataType: 'number' }] };
  const start = () => {
    const h = harness('s7', two);
    const claim = h.run({ status: { source: { id: 'reader1' }, fill: 'green', shape: 'dot', text: 'online' } })![0]!;
    h.run({ ...claim, statusCode: 200, payload: { leaseToken: 'a'.repeat(43), deadline: 10000 } });
    return h;
  };
  let h = start();
  const message = 'NodeS7Error: Error returned from request of Area [132] DB [1] Addr [100] Len [4]: "Invalid address"';
  const report = h.run({ error: { message, source: { id: 'tld-task1-client' } } })![2]!;
  assert.deepEqual(JSON.parse(JSON.stringify((report.payload as Record<string, unknown>).rejected)), { area: 132, db: '1', address: 100, length: 4, reason: 'Invalid address' });
  const points = validation.validateSampleConnection('s7', two).points;
  assert.equal((report.payload as Record<string, unknown>).points, undefined);
  h = start();
  const failed = h.run({ error: { message: 'Error: read ECONNRESET', source: { id: 'tld-task1-client' } } })![2]!;
  assert.equal((failed.payload as Record<string, unknown>).errorCode, 'READ_FAILED');
  assert.equal(points.length, 2);
});

test('compatibility OPC UA records Bad status and type mismatches on the point and keeps reading', () => {
  const three = { ...opc, driver: 'compat', points: [{ source: 'ns=2;s=Missing', dataType: 'Double' }, { source: 'ns=2;s=Text', dataType: 'Int16' }, { source: 'ns=2;s=Pressure', dataType: 'Double' }] };
  const h = harness('opcua', three);
  const claim = h.run({ _tleDiagnosticTick: true })![0]!;
  let read = h.run({ ...claim, statusCode: 200, payload: { leaseToken: 'c'.repeat(43), deadline: 40000 } })![1]!;
  read = h.run({ ...read, topic: 'ns=2;s=Missing', payload: null, statusCode: { value: 0x80340000, name: 'BadNodeIdUnknown' } })![1]!;
  assert.equal(read.topic, 'ns=2;s=Text;datatype=Int16');
  read = h.run({ ...read, topic: 'ns=2;s=Text', payload: 'abc', statusCode: { value: 0 } })![1]!;
  const report = h.run({ ...read, topic: 'ns=2;s=Pressure', payload: 2.5, statusCode: { value: 0 } })![2]!;
  const rows = JSON.parse(JSON.stringify((report.payload as Record<string, unknown>).points));
  assert.deepEqual(rows, [
    { source: 'ns=2;s=Missing', dataType: 'Double', quality: 'bad', status: 'BadNodeIdUnknown' },
    { source: 'ns=2;s=Text', dataType: 'Int16', quality: 'bad', status: 'BadTypeMismatch' },
    { source: 'ns=2;s=Pressure', dataType: 'Double', raw: 2.5, quality: 'good' },
  ]);
  const connection = validation.validateSampleConnection('opcua', three);
  const result = validation.validateSampleResult('opcua', connection, rows);
  assert.deepEqual(result.map(point => point.error?.code ?? point.quality), ['address', 'type', 'good']);
});

test('only the compatibility OPC UA driver may report a bad point row', () => {
  const bad = { source: 'ns=2;s=Temperature', dataType: 'Double', quality: 'bad', status: 'BadNodeIdUnknown' };
  assert.throws(() => validation.validateSampleResult('opcua', validation.validateSampleConnection('opcua', opc), [bad]), 'tier0 keeps all-or-nothing results');
  assert.throws(() => validation.validateSampleResult('s7', validation.validateSampleConnection('s7', s7), [{ ...bad, source: 'DB1,REAL0', dataType: 'number' }]));
  const compat = validation.validateSampleConnection('opcua', { ...opc, driver: 'compat' });
  assert.throws(() => validation.validateSampleResult('opcua', compat, [{ ...bad, status: 'Good' }]));
  assert.throws(() => validation.validateSampleResult('opcua', compat, [{ ...bad, raw: 5 }]));
});

test('accepted samples report S7 REAL and OPC UA Float as their shortest float32 decimal', () => {
  const s7Connection = validation.validateSampleConnection('s7', { ...s7, points: [{ source: 'DB1,REAL0', dataType: 'number' }, { source: 'DB1,DINT4', dataType: 'number' }] });
  const s7Values = validation.validateSampleResult('s7', s7Connection, [
    { source: 'DB1,REAL0', dataType: 'number', raw: Math.fround(21.3), quality: 'good' },
    { source: 'DB1,DINT4', dataType: 'number', raw: 123456789, quality: 'good' }]);
  assert.deepEqual(s7Values.map(value => value.raw), [21.3, 123456789]);
  const opcConnection = validation.validateSampleConnection('opcua', { ...opc, points: [{ source: 'ns=2;s=Temp', dataType: 'Float' }, { source: 'ns=2;s=Flow', dataType: 'Double' }] });
  const opcValues = validation.validateSampleResult('opcua', opcConnection, [
    { source: 'ns=2;s=Temp', dataType: 'Float', raw: Math.fround(-0.1), quality: 'good' },
    { source: 'ns=2;s=Flow', dataType: 'Double', raw: 0.1 + 0.2, quality: 'good' }]);
  assert.deepEqual(opcValues.map(value => value.raw), [-0.1, 0.1 + 0.2]);
});
