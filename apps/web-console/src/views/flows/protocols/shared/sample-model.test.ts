import test from 'node:test';
import assert from 'node:assert/strict';
import { protocolSampleRequest, sampleBatches, sampleBatchSize, sampleValues, sameSampleRequest, templateSampleRequest, templateTrialListens, templateTrialSupported } from './sample-model.ts';
test('sampling excludes Cloud identity and covers every S7 point across budgeted batches', () => {
  const values = { host: 'plc', port: 102, nodeId: 'private-cloud-id', serviceCode: 'boiler', points: Array.from({ length: 12 }, (_, i) => ({ source: `DB1,INT${i * 2}`, dataType: 'number', property: `p${i}` })) };
  const request = protocolSampleRequest('s7', values);
  assert.equal((request.points as unknown[]).length, 12); assert.equal(request.nodeId, undefined); assert.equal(request.serviceCode, undefined);
  const many = { ...values, points: Array.from({ length: 120 }, (_, i) => ({ source: `DB1,INT${i * 2}`, dataType: 'number' })) };
  assert.deepEqual(sampleBatches('s7', many).map(batch => batch.length), [50, 50, 20]);
  const batch = sampleBatches('s7', many)[2]!;
  assert.deepEqual(protocolSampleRequest('s7', many, undefined, batch).points, batch);
  // Each batch must stay inside the Manager's 370 s budget: S7 counts one timeout per point.
  assert.equal(sampleBatchSize('s7', { timeoutMs: 10000 }), 35);
  assert.equal(sampleBatchSize('opcua', { timeoutMs: 8000 }), 43);
  assert.equal(sampleBatchSize('opcua', { timeoutMs: 60000 }), 5);
  assert.equal(sameSampleRequest('s7', request, { ...values, host: 'different' }), false);
  assert.equal(sameSampleRequest('s7', request, { ...values, serviceCode: 'other' }), true);
});
test('sample conversions use current mapping without certifying unrelated points', () => {
  const rows = sampleValues([{ source: 'ns=2;s=T', dataType: 'number', raw: 100, quality: 'good' }], { points: [{ source: 'ns=2;s=T', property: 'temp', scale: .1, offset: 1 }, { source: 'ns=2;s=other', property: 'other' }] });
  assert.equal(rows[0]?.value, 11); assert.equal(rows[0]?.property, 'temp'); assert.equal(rows.length, 1);
});
test('modbus sample identity includes point grouping, but excludes cloud mapping', () => {
  const values = { host: 'meter', unitId: 1, interval: 5, serviceCode: 's', points: [{ source: '0', functionCode: '3', dataType: 'int16be', property: 'temp' }] };
  const request = protocolSampleRequest('modbus-points', values, 'group-0');
  assert.equal(sameSampleRequest('modbus-points', request, { ...values, unitId: 2 }, 'group-0'), false);
  assert.equal(sameSampleRequest('modbus-points', request, { ...values, serviceCode: 'new' }, 'group-0'), true);
});
test('duplicate physical addresses keep their own service mapping and conversion', () => {
  const rows = sampleValues([{ source: '0', dataType: 'int16be', raw: 10, quality: 'good', pointIndex: 1, unitId: 1, functionCode: '3' }], {
    points: [{ source: '0', property: 'first', scale: 1 }, { source: '0', property: 'second', scale: 2 }],
  });
  assert.equal(rows[0]?.property, 'second'); assert.equal(rows[0]?.value, 20);
});
test('S7 and OPC UA read each distinct physical source once before fanning out service mappings', () => {
  for (const protocol of ['s7', 'opcua'] as const) {
    const points = Array.from({ length: 12 }, (_, i) => ['a', 'b'].map(serviceCode => ({ source: protocol === 's7' ? `DB1,INT${i * 2}` : `ns=2;s=P${i}`, property: 'temperature', dataType: protocol === 's7' ? 'number' : 'Double', scale: serviceCode === 'a' ? 1 : 2, serviceCode }))).flat();
    const request = protocolSampleRequest(protocol, { points });
    const reads = request.points as { source: string; dataType: string }[];
    assert.equal(reads.length, 12); assert.equal(new Set(reads.map(point => point.source)).size, 12); assert.equal(reads[11]?.source, points[22]?.source);
    const mapped = sampleValues([{ ...reads[0]!, raw: 12, quality: 'good' }], { points });
    assert.deepEqual(mapped.map(point => [point.serviceCode, point.value]), [['a', 12], ['b', 24]]);
  }
});
test('sample conversion matches scalar production transformations and reports invalid values', () => {
  for (const [raw, dataType, scale, offset, expected] of [
    ['12', 'number', 2, 3, 27], [1, 'boolean', 1, 0, true], [12, 'string', 1, 0, '12'],
    [true, 'boolean', 1, 0, true], ['12', 'string', 1, 0, '12'],
  ] as const) {
    const mapped = sampleValues([{ source: 'source', dataType, raw, quality: 'good' }], { points: [{ source: 'source', dataType, scale, offset }] });
    assert.equal(mapped[0]?.value, expected); assert.equal(mapped[0]?.error, undefined);
  }
  for (const [raw, dataType] of [['abc', 'number'], ['', 'number'], [2, 'boolean'], ['true', 'boolean'], [Number.MAX_SAFE_INTEGER + 1, 'string']] as const) {
    const mapped = sampleValues([{ source: 'source', dataType, raw, quality: 'good' }], { points: [{ source: 'source', dataType }] });
    assert.ok(mapped[0]?.error); assert.equal(mapped[0]?.value, undefined);
  }
});

test('equivalent OPC UA NodeIds share one read and preserve every scaled service mapping', () => {
  for (const [first, second, canonical] of [
    ['i=123', 'ns=0;i=123', 'ns=0;i=123'],
    ['ns=0002;i=00123', 'ns=2;i=123', 'ns=2;i=123'],
    ['g=01234567-89ab-cdef-0123-456789abcdef', 'ns=0;g=01234567-89AB-CDEF-0123-456789ABCDEF', 'ns=0;g=01234567-89AB-CDEF-0123-456789ABCDEF'],
  ]) {
    const values = { points: [{ source: first, dataType: 'Double', property: 'value', serviceCode: 'a', scale: 2, offset: 3 },
      { source: second, dataType: 'Double', property: 'value', serviceCode: 'b', scale: 3, offset: 4 }] };
    const request = protocolSampleRequest('opcua', values);
    assert.deepEqual(request.points, [{ source: canonical, dataType: 'Double' }]);
    const mapped = sampleValues([{ source: canonical!, dataType: 'Double', raw: 12, quality: 'good' }], values);
    assert.deepEqual(mapped.map(row => [row.serviceCode, row.value, row.error]), [['a', 27, undefined], ['b', 40, undefined]]);
  }
});
test('unmatched samples and explicit invalid conversion values cannot count as verified mappings', () => {
  const missing = sampleValues([{ source: 'ns=0;i=123', dataType: 'Double', raw: 12, quality: 'good' }], { points: [{ source: 'ns=0;i=124', dataType: 'Double' }] });
  assert.ok(missing[0]?.error); assert.equal(missing[0]?.value, undefined);
  for (const [dataType, raw, scale, offset] of [
    ['number', 12, null, 0], ['number', 12, 1, null],
    ['boolean', 1, 2, 0], ['string', 12, 1, 3], ['Boolean', true, 2, 3], ['String', 'text', null, 0],
  ] as const) {
    const mapped = sampleValues([{ source: 'source', dataType, raw, quality: 'good' }], { points: [{ source: 'source', dataType, scale, offset }] });
    assert.ok(mapped[0]?.error, String(dataType)); assert.equal(mapped[0]?.value, undefined);
  }
});

test('points the device rejected or did not reach show why instead of a value', () => {
  const values = { points: [{ source: 'DB1,REAL0', dataType: 'number', property: 'a' }, { source: 'DB1,REAL4', dataType: 'number', property: 'b' }] };
  const rows = sampleValues([
    { source: 'DB1,REAL0', dataType: 'number', quality: 'bad', error: { code: 'address', detail: 'Invalid address' } },
    { source: 'DB1,REAL4', dataType: 'number', quality: 'unread' },
  ], values);
  assert.equal(rows[0]?.value, undefined); assert.match(rows[0]!.error!, /Invalid address/);
  assert.equal(rows[1]?.value, undefined); assert.ok(rows[1]?.error);
});

test('point-table trial sends RTU framing only when chosen', () => {
  const values = { host: '192.0.2.10', points: [{ source: '0', dataType: 'uint16be' }] };
  assert.equal('framing' in protocolSampleRequest('modbus-points', values), false);
  assert.equal('framing' in protocolSampleRequest('modbus-points', { ...values, framing: 'tcp' }), false);
  assert.equal(protocolSampleRequest('modbus-points', { ...values, framing: 'rtu-over-tcp' }).framing, 'rtu-over-tcp');
});

test('sample previews drop the same binary floating-point tails as the deployed flow', () => {
  const rows = sampleValues([{ source: 'ns=2;s=T', dataType: 'number', raw: 237, quality: 'good' }], { points: [{ source: 'ns=2;s=T', property: 'temp', dataType: 'number', scale: 0.1, offset: 0 }] });
  assert.equal((rows[0] as { value?: unknown }).value, 23.7);
});

test('native templates trial-read their whole parameter set; rows map back by point index', () => {
  const polled = ['builtin:mc', 'builtin:fins', 'builtin:enip', 'builtin:bacnet', 'builtin:dlt645', 'builtin:iec104', 'builtin:coap', 'builtin:snmp', 'builtin:http-poll'];
  assert.deepEqual(polled.map(templateTrialSupported), Array(9).fill(true));
  assert.deepEqual(polled.map(templateTrialListens), Array(9).fill(false));
  // Devices that push: the trial receives their first message instead of reading.
  assert.deepEqual(['builtin:mqtt', 'builtin:tcp', 'builtin:udp', 'builtin:hj212'].map(id => [templateTrialSupported(id), templateTrialListens(id)]), Array(4).fill([true, true]));
  assert.equal(templateTrialSupported('builtin:http-receive'), false, 'a pushed HTTP request needs an answer the trial cannot give');
  const values = { nodeId: 'sub-01', host: '192.0.2.80', points: [{ source: '1001', property: 'uaKv', dataType: 'number', scale: 1, offset: 0 },
    { source: '1001', property: 'uaV', dataType: 'number', scale: 1000, offset: 0 }, { source: '1', property: 'breaker', dataType: 'boolean', scale: 1, offset: 0 }] };
  // The cloud mapping (step 3) stays out: filling it in later does not make the trial result stale.
  assert.deepEqual(templateSampleRequest('builtin:iec104', { ...values, serviceCode: 'power', productIdentification: 'p', versionNo: 'v1', downlinkEnabled: false, commands: [] }),
    { templateId: 'builtin:iec104', parameters: { host: '192.0.2.80', points: [{ source: '1001', dataType: 'number', scale: 1, offset: 0 },
      { source: '1001', dataType: 'number', scale: 1000, offset: 0 }, { source: '1', dataType: 'boolean', scale: 1, offset: 0 }] } });
  assert.deepEqual(templateSampleRequest('builtin:iec104', values), templateSampleRequest('builtin:iec104', { ...values, nodeId: 'other', points: values.points.map(point => ({ ...point, property: 'renamed', serviceCode: 'x' })) }));
  const rows = sampleValues([
    { source: '1001', dataType: 'number', pointIndex: 0, raw: 10.52, quality: 'good' },
    { source: '1001', dataType: 'number', pointIndex: 1, raw: 10.52, quality: 'good' },
    { source: '1', dataType: 'boolean', pointIndex: 2, quality: 'bad', error: { code: 'device', detail: '信息对象 1 品质无效（IV）' } },
  ], values);
  assert.deepEqual(rows.map(row => [row.property, row.value]), [['uaKv', 10.52], ['uaV', 10520], ['breaker', undefined]]);
  assert.match(rows[2]!.error!, /品质无效/);
});
