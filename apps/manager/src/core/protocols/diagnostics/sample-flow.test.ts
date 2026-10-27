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
  assert.throws(() => validation.validateSampleConnection('s7', { ...s7, points: Array(11).fill(s7.points[0]) }));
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
