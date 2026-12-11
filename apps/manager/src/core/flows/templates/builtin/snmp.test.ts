import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { snmpRecipe, snmpOid } from './snmp.ts';
import { getBuiltinTemplate, renderBuiltinTemplate } from '../catalog.ts';
import { getProtocol } from '../../../protocols/catalog.ts';
import { appendFlows } from '../../merge.ts';

const base = { nodeId: 'ups-01', serviceCode: 'telemetry', host: '192.0.2.30' };
const point = (source: string, property: string, dataType = 'number', scale = 1) => ({ source, property, dataType, scale, offset: 0 });
const render = (values: Record<string, unknown> = {}) => renderBuiltinTemplate(snmpRecipe.id, { ...base, ...values })!;
const byId = (flows: ReturnType<typeof render>['flows'], id: string) => flows.find(node => node.id === id)!;

test('SNMP polls one GET per cycle with the pinned read-only node and no write, walk or table nodes', () => {
  const { flows, requirements } = render({ version: '1', community: 'plant-ro', timeout: 3, interval: 15,
    points: [point('1.3.6.1.2.1.1.3.0', 'uptime'), point('1.3.6.1.2.1.33.1.2.4.0', 'charge')] });
  const get = flows.find(node => node.type === 'snmp')!;
  assert.equal(get.host, '192.0.2.30'); assert.equal(get.version, '1'); assert.equal(get.community, 'plant-ro');
  assert.equal(get.timeout, 3); assert.equal(get.oids, '1.3.6.1.2.1.1.3.0,1.3.6.1.2.1.33.1.2.4.0');
  assert.equal(flows.find(node => node.type === 'inject')?.repeat, '15');
  assert.equal(flows.some(node => ['snmp set', 'snmp walker', 'snmp subtree', 'snmp table', 'exec'].includes(node.type)), false);
  assert.ok(requirements?.some(r => r.module === 'node-red-node-snmp' && r.version === '2.1.0' && r.nodeTypes.includes('snmp')));
  assert.equal(byId(flows, 'device').address, '192.0.2.30:161');
});

test('an OID read by several points is requested once and each point keeps its own conversion', () => {
  const { flows } = render({ points: [point('1.3.6.1.2.1.1.3.0', 'uptimeTicks'), point('1.3.6.1.2.1.1.3.0', 'uptimeSeconds', 'number', 0.01)] });
  assert.equal(flows.find(node => node.type === 'snmp')?.oids, '1.3.6.1.2.1.1.3.0');
});

test('OIDs must be numeric dotted form and the request stays within one PDU budget', () => {
  for (const oid of ['1.3.6.1.2.1.1.3.0', '0.0', '2.999.1']) assert.equal(snmpOid(oid), oid);
  for (const oid of ['', '.1.3.6', 'sysUpTime.0', '1', '3.1.2', '1.3..6', '1.3.6.1.' , '1.03.6']) assert.throws(() => snmpOid(oid), /OID/);
  const many = Array.from({ length: 41 }, (_, i) => point(`1.3.6.1.4.1.9999.${i}`, `p${i}`));
  assert.throws(() => render({ points: many }), /40/);
  assert.doesNotThrow(() => render({ points: many.slice(0, 40) }));
  assert.throws(() => render({ community: 'has space' }), /团体名/);
  assert.throws(() => render({ version: '3' }));
});

test('varbinds are converted into private aliases: text, counters, missing OIDs and agent errors', () => {
  const flows = render({ points: [point('1.3.6.1.2.1.1.1.0', 'descr', 'string'), point('1.3.6.1.2.1.1.3.0', 'uptime'),
    point('1.3.6.1.2.1.31.1.1.1.6.1', 'inOctets'), point('1.3.6.1.2.1.31.1.1.1.6.2', 'bigOctets', 'string')] }).flows;
  const values = byId(flows, 'snmp-values');
  const run = (payload: unknown) => runInNewContext(`(function(msg){${String(values.func)}})(msg)`, { msg: { payload }, Buffer });
  const counter = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(n); return b; };
  const out = run([
    { oid: '1.3.6.1.2.1.1.1.0', type: 4, value: Buffer.from('UPS 3000\u0000') },
    { oid: '1.3.6.1.2.1.1.3.0', type: 67, value: 123456 },
    { oid: '1.3.6.1.2.1.31.1.1.1.6.1', type: 70, value: counter(5000n) },
    { oid: '1.3.6.1.2.1.31.1.1.1.6.2', type: 70, value: counter(2n ** 60n) },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(out.payload)), { raw_0: 'UPS 3000', raw_1: 123456, raw_2: 5000, raw_3: String(2n ** 60n) });
  const partial = run([{ oid: '1.3.6.1.2.1.1.1.0', type: 4, value: Buffer.from('x') }, { oid: '1.3.6.1.2.1.1.3.0', type: 129, value: null, _error: 'NoSuchInstance' }]);
  assert.equal('raw_1' in partial.payload, false);
  assert.equal(run('not varbinds'), null);
  const decode = byId(flows, 'decode'), errors: string[] = [];
  const decoded = runInNewContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, { msg: { payload: JSON.parse(JSON.stringify(out.payload)) }, Buffer, node: { error: (s: string) => errors.push(s) } });
  assert.deepEqual(errors, []);
  assert.equal(decoded.payload.descr, 'UPS 3000'); assert.equal(decoded.payload.inOctets, 5000);
  assert.equal(decoded.payload.bigOctets, '1152921504606846976');
  const decodePartial = (payload: unknown) => {
    const failures: string[] = [];
    const result = runInNewContext(`(function(msg,node){${String(decode.func)}})(msg,node)`, { msg: { payload }, Buffer, node: { error: (s: string) => failures.push(s) } });
    return { result, failures };
  };
  const missingOne = decodePartial(JSON.parse(JSON.stringify(partial.payload)));
  assert.deepEqual(missingOne.failures, []);
  assert.deepEqual(JSON.parse(JSON.stringify(missingOne.result.payload)), { descr: 'x' });
  assert.match(decodePartial({}).failures[0]!, /没有返回任何已配置的点位/);
});

test('SNMP is a pinned driver protocol, appends safely and keeps control disabled', () => {
  const protocol = getProtocol('snmp')!;
  assert.equal(protocol.status, 'available'); assert.equal(protocol.category, 'network');
  assert.deepEqual(protocol.requirements.map(r => `${r.module}@${r.version}`), ['node-red-node-snmp@2.1.0']);
  assert.equal(getBuiltinTemplate(snmpRecipe.id)?.flows.find(node => node.type === 'tab')?.disabled, true);
  assert.equal(snmpRecipe.controlSupported, false);
  const merged = appendFlows([{ id: 'tab', type: 'tab', label: 'Existing' }], render().flows);
  assert.ok(merged.find(node => node.type === 'snmp'));
  assert.match(snmpRecipe.notes.join(' '), /161/);
  assert.match(snmpRecipe.notes.join(' '), /明文/);
});

test('Counter64 buffers are minimal BER content of any length, not fixed 8-byte words', () => {
  const flows = render({ points: [point('1.3.6.1.2.1.31.1.1.1.6.1', 'a'), point('1.3.6.1.2.1.31.1.1.1.6.2', 'b'), point('1.3.6.1.2.1.31.1.1.1.6.3', 'c')] }).flows;
  const values = byId(flows, 'snmp-values');
  const out = runInNewContext(`(function(msg){${String(values.func)}})(msg)`, { msg: { payload: [
    { oid: '1.3.6.1.2.1.31.1.1.1.6.1', type: 70, value: Buffer.from([0x01, 0x00]) },
    { oid: '1.3.6.1.2.1.31.1.1.1.6.2', type: 70, value: Buffer.from([0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]) },
    { oid: '.1.3.6.1.2.1.31.1.1.1.6.3', type: 70, value: Buffer.alloc(0) },
  ] }, Buffer });
  assert.deepEqual(JSON.parse(JSON.stringify(out.payload)), { raw_0: 256, raw_1: '18446744073709551615', raw_2: 0 });
});
