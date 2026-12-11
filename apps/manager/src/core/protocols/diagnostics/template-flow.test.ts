import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import type { FlowNode } from '../../flows/types.ts';
import { buildTemplateDiagnosticFlow, templateDiagnosticResult, templateReadDurationMs, templateTrialRequirements, validateTemplateConnection, TEMPLATE_READ_CAP_MS } from './template-flow.ts';
import { DiagnosticError } from './types.ts';
import { modbusDiagnosticFingerprint } from './modbus-flow.ts';

const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const point = (source: string, property: string, dataType = 'number', scale = 1) => ({ source, property, dataType, scale, offset: 0 });
const identity = { nodeId: 'dev-01', serviceCode: 'telemetry' };
const samples: Record<string, Record<string, unknown>> = {
  'builtin:mc': { ...identity, host: '192.0.2.40', points: [point('D100', 'pressure', 'number', 0.1), point('M10', 'running', 'boolean')] },
  'builtin:fins': { ...identity, host: '192.0.2.50', points: [point('D100', 'temp')] },
  'builtin:bacnet': { ...identity, host: '192.0.2.60', points: [point('AI:1', 'supplyTemp')] },
  'builtin:enip': { ...identity, host: '192.0.2.110', slot: 1, points: [point('Tank.Level', 'level'), point('Status.3', 'running', 'boolean')] },
  'builtin:dlt645': { ...identity, host: 'serial-gw', port: 8899, meterAddress: '201912000123', points: [point('00010000', 'energy')] },
  'builtin:iec104': { ...identity, host: '192.0.2.80', points: [point('1001', 'voltage'), point('1002', 'breaker', 'boolean')] },
  'builtin:coap': { ...identity, host: '192.0.2.70', points: [point('/env#temperature', 'temp'), point('/env#humidity', 'humidity'), point('/status', 'status', 'string')] },
};
const coap = () => validateTemplateConnection({ templateId: 'builtin:coap', parameters: samples['builtin:coap'] });
const build = (templateId: string) => buildTemplateDiagnosticFlow({ taskId: 'task1', readerId: 'reader1', expiresAt: 400000,
  connection: validateTemplateConnection({ templateId, parameters: samples[templateId] }) });

test('only templates with a read state machine accept a trial read, with their own parameter validation', () => {
  for (const templateId of Object.keys(samples)) assert.equal(validateTemplateConnection({ templateId, parameters: samples[templateId] }).templateId, templateId);
  const rejected = (input: unknown, pattern: RegExp) => assert.throws(() => validateTemplateConnection(input), (error: unknown) => error instanceof DiagnosticError && pattern.test(error.message));
  rejected({ templateId: 'builtin:http-receive', parameters: { ...identity, path: '/push', points: [point('a', 'a')] } }, /暂不支持部署前试读/);
  rejected({ templateId: 'builtin:coap', parameters: samples['builtin:coap'], token: 'x' }, /只接受模板标识与模板参数/);
  rejected({ templateId: 'builtin:coap', parameters: [] }, /模板参数格式无效/);
  rejected({ templateId: 'builtin:coap', parameters: { ...samples['builtin:coap'], host: 'coap.example' } }, /IPv4/);
  const slow = { ...samples['builtin:coap'], timeoutMs: 200000, points: [point('/a', 'a'), point('/b', 'b')] };
  assert.throws(() => validateTemplateConnection({ templateId: 'builtin:coap', parameters: slow }), (error: unknown) => error instanceof DiagnosticError && error.code === 'READ_BUDGET_EXCEEDED' && /400 秒/.test(error.message));
});

test('the read window doubles the plan budget within the cap', () => {
  // two CoAP resources × 5 s
  assert.equal(templateReadDurationMs(coap()), 2 * 10000 + 5000);
  const slow = validateTemplateConnection({ templateId: 'builtin:coap', parameters: { ...samples['builtin:coap'], timeoutMs: 200000, points: [point('/a', 'a')] } });
  assert.equal(templateReadDurationMs(slow), TEMPLATE_READ_CAP_MS);
});

test('every trial flow keeps only the state machine and its transport, renamed into the temporary tab', () => {
  for (const templateId of Object.keys(samples)) {
    const { flow, nodeIds, fingerprint } = build(templateId);
    const nodes = flow.nodes as FlowNode[];
    const ids = new Set(nodes.map(node => node.id));
    assert.deepEqual([...ids].sort(), [...nodeIds].sort(), templateId);
    assert.ok(nodes.every(node => node.z === flow.id && (node.id.startsWith('tld-task1') || node.id === 'reader1')), templateId);
    assert.ok(!nodes.some(node => ['tl-device', 'tl-uplink', 'tl-presence'].includes(node.type)), templateId);
    assert.ok(!nodes.some(node => node.type === 'inject' && !(node.props as { p: string }[]).some(prop => prop.p === '_tleDiagnosticTick')), `${templateId}: no periodic poll`);
    const client = nodes.find(node => node.id === 'reader1')!;
    assert.equal(client.type, 'function');
    assert.deepEqual((client.wires as string[][])[1], ['tld-task1-control'], `${templateId}: samples go to the controller`);
    for (const node of nodes) {
      for (const port of (node.wires as string[][] | undefined) ?? []) for (const target of port) assert.ok(ids.has(target), `${templateId}: ${node.id} → ${target}`);
      for (const target of (node.scope as string[] | undefined) ?? []) assert.ok(ids.has(target), `${templateId}: ${node.id} scope ${target}`);
    }
    const transport = nodes.filter(node => ['tcp request', 'udp out', 'udp in'].includes(node.type));
    assert.ok(transport.length >= 1, templateId);
    assert.equal(fingerprint, build(templateId).fingerprint);
    const { configs: _configs, ...readBack } = flow;
    assert.equal(modbusDiagnosticFingerprint(readBack), fingerprint, `${templateId}: Node-RED omits empty configs when reading the tab back`);
  }
});

function controller(templateId = 'builtin:coap') {
  const built = build(templateId);
  const fn = (built.flow.nodes as FlowNode[]).find(node => node.id === 'tld-task1-control')!;
  let now = 1000;
  const sandbox = vm.createContext({ Date: { now: () => now }, env: { get: (key: string) => key === 'TLE_MANAGER_URL' ? 'http://manager:9100' : 'fixture-ingest' }, msg: {} });
  vm.runInContext(String(fn.initialize), sandbox);
  const run = (msg: Record<string, unknown>) => { sandbox.msg = structuredClone(msg); return vm.runInContext(`(function(){${String(fn.func)}})()`, sandbox) as (Record<string, unknown> | null)[] | null; };
  const claim = () => {
    const request = run({ _tleDiagnosticTick: true })![0]!;
    return run({ ...request, statusCode: 200, payload: { leaseToken: 'a'.repeat(43), deadline: 300000 } });
  };
  const status = (fill: string, shape: string) => run({ status: { source: { id: 'reader1' }, fill, shape, text: 'x' } });
  const error = (message: string) => run({ error: { message, source: { id: 'reader1' } } });
  const body = (out: (Record<string, unknown> | null)[] | null) => JSON.parse(JSON.stringify(out![2]!.payload)) as Record<string, unknown>;
  return { built, run, claim, status, error, body, advance: (ms: number) => { now += ms; } };
}

test('a polling read triggers one poll and reports the round once it ends with a dot status', () => {
  const h = controller();
  const started = h.claim()!;
  assert.deepEqual(plain(started[1]), { _tleCoapPoll: true });
  assert.equal(h.error('COAP_ERROR: 1 项读取失败：/status（4.04 Not Found）'), null, 'a device answer for some points does not end the read');
  assert.equal(h.run({ payload: { raw_0: 21.5, raw_1: '40', raw_9: 'ignored' } }), null);
  assert.equal(h.status('yellow', 'dot'), null);
  assert.equal(h.run({ _tleDiagnosticTick: true }), null, 'trailing messages may still arrive');
  h.advance(600);
  const report = h.body(h.run({ _tleDiagnosticTick: true }));
  assert.deepEqual(report.values, { raw_0: 21.5, raw_1: '40' });
  assert.deepEqual(report.failures, ['COAP_ERROR: 1 项读取失败：/status（4.04 Not Found）']);
  h.advance(3000);
  const retry = h.run({ _tleDiagnosticTick: true });
  assert.ok(!retry?.[1], 'never polls again');
});

test('transport failures end the read with the state machine text', () => {
  for (const [message, code] of [['COAP_TIMEOUT: /env 在 5000 毫秒内无应答', 'READ_TIMEOUT'], ['COAP_SEND_FAILED: 发送失败', 'CONNECT_FAILED'],
    ['COAP_RESPONSE: 应答过大', 'INVALID_RESPONSE'], ['意外的错误', 'READ_FAILED']] as const) {
    const h = controller();
    h.claim();
    const report = h.body(h.error(message));
    assert.deepEqual([report.errorCode, report.errorDetail, report.values], [code, message, undefined]);
  }
});

test('a streaming link is snapshotted after its interrogation completes, or at the soft deadline', () => {
  const h = controller('builtin:iec104');
  assert.deepEqual(plain(h.claim()![1]), { _tleIec104Poll: true });
  assert.equal(h.status('green', 'ring'), null, 'transfer started is not a complete read');
  const snapshot = h.status('green', 'dot')!;
  assert.deepEqual(plain(snapshot[1]), { _tleIec104Poll: true });
  h.run({ payload: { raw_0: 230.1, raw_1: true } });
  h.advance(600);
  assert.deepEqual(h.body(h.run({ _tleDiagnosticTick: true })).values, { raw_0: 230.1, raw_1: true });

  const late = controller('builtin:iec104');
  late.claim();
  late.advance(15000 + 30000 + 1999);
  assert.equal(late.run({ _tleDiagnosticTick: true }), null);
  late.advance(1);
  assert.deepEqual(plain(late.run({ _tleDiagnosticTick: true })![1]), { _tleIec104Poll: true });
  late.run({ payload: { raw_0: 1 } });
  late.advance(600);
  assert.deepEqual(late.body(late.run({ _tleDiagnosticTick: true })).values, { raw_0: 1 });
});

test('results map aliases back to every configured point, in order', () => {
  const connection = coap();
  const result = templateDiagnosticResult(connection, { durationMs: 40, values: { raw_0: 21.5, raw_1: { nested: 1 } },
    failures: ['COAP_ERROR: 2 项读取失败：/statusx 缺少字段；/status 返回 4.04 等'] });
  assert.deepEqual(result.points, [
    { source: '/env#temperature', dataType: 'number', pointIndex: 0, raw: 21.5, quality: 'good' },
    { source: '/env#humidity', dataType: 'number', pointIndex: 1, quality: 'bad', error: { code: 'type', detail: '返回值不是数值、布尔或文本' } },
    { source: '/status', dataType: 'string', pointIndex: 2, quality: 'bad', error: { code: 'device', detail: '/status 返回 4.04' } },
  ]);
  assert.deepEqual(result.summary, { good: 1, bad: 2, unread: 0 });
  // A resource-level item covers every field read from it; text naming no point stays whole.
  const resource = validateTemplateConnection({ templateId: 'builtin:coap', parameters: { ...samples['builtin:coap'], points: [point('/env#a', 'a'), point('/env?x=1#b', 'b'), point('/other', 'c')] } });
  assert.deepEqual(templateDiagnosticResult(resource, { durationMs: 1, values: {}, failures: ['COAP_ERROR: 2 项读取失败：/env 返回 5.00；/env?x=1（应答内容格式 60 不支持）', 'COAP_ERROR: 设备忙'] })
    .points.map(point => point.error?.detail), ['/env 返回 5.00', '/env?x=1（应答内容格式 60 不支持）', '2 项读取失败：/env 返回 5.00；/env?x=1（应答内容格式 60 不支持）；设备忙']);
  const quiet = templateDiagnosticResult(connection, { durationMs: 40, values: { raw_0: 1 } });
  assert.equal(quiet.points[2]!.quality, 'unread');
  const invalid = (body: Record<string, unknown>) => assert.throws(() => templateDiagnosticResult(connection, { durationMs: 1, ...body }), /试读回报/);
  invalid({ values: [] });
  invalid({ values: { raw_7: 1 } });
  invalid({ values: JSON.parse('{"__proto__":1}') as Record<string, unknown> });
  invalid({ values: {}, failures: 'x' });
  invalid({ values: {}, failures: Array.from({ length: 21 }, () => 'x') });
  invalid({ values: {}, failures: ['x'.repeat(301)] });
});

test('a trial never shares a local UDP port or a device TCP connection with deployed flows', () => {
  const udp = build('builtin:coap');
  const conflict = (built: ReturnType<typeof build>, existing: FlowNode[], code: string) =>
    assert.throws(() => built.preflight(existing), (error: unknown) => error instanceof DiagnosticError && error.code === code);
  udp.preflight([{ id: 'a', type: 'udp in', z: 'f', port: '5683' }, { id: 'b', type: 'tcp request', z: 'f', server: '192.0.2.70', port: '5683' }]);
  conflict(udp, [{ id: 'a', type: 'udp in', z: 'f', port: '56830' }], 'UDP_PORT_IN_USE');
  conflict(udp, [{ id: 'a', type: 'udp out', z: 'f', outport: '56830' }], 'UDP_PORT_IN_USE');
  const tcp = build('builtin:dlt645');
  tcp.preflight([{ id: 'a', type: 'tcp request', z: 'f', server: 'serial-gw', port: '502' }]);
  conflict(tcp, [{ id: 'a', type: 'tcp request', z: 'f', server: 'Serial-GW ', port: '8899' }], 'DEVICE_CONNECTED');
  conflict(tcp, [{ id: 'a', type: 'tcp in', z: 'f', server: 'client', host: 'serial-gw', port: 8899 }], 'DEVICE_CONNECTED');
  const logix = build('builtin:enip');
  logix.preflight([{ id: 'a', type: 'tcp request', z: 'f', server: '192.0.2.110', port: '502' }]);
  conflict(logix, [{ id: 'a', type: 'tcp request', z: 'f', server: '192.0.2.110', port: '44818' }], 'DEVICE_CONNECTED');
});

const chains: Record<string, Record<string, unknown>> = {
  'builtin:snmp': { ...identity, host: '192.0.2.90', points: [point('1.3.6.1.2.1.1.3.0', 'uptime', 'number', 0.01), point('1.3.6.1.2.1.1.5.0', 'name', 'string'),
    point('1.3.6.1.2.1.1.9.0', 'missing'), point('1.3.6.1.2.1.1.7.0', 'services')] },
  'builtin:http-poll': { ...identity, url: 'http://192.0.2.100:8080/data', points: [point('data.temperature', 'temp'), point('data.nested', 'nested'),
    point('data.missing', 'gone'), point('ok', 'ok', 'boolean')] },
};
const buildChain = (templateId: string, parameters = chains[templateId]) => buildTemplateDiagnosticFlow({ taskId: 'task1', readerId: 'reader1', expiresAt: 400000,
  connection: validateTemplateConnection({ templateId, parameters }) });
function chainController(templateId: string) {
  const built = buildChain(templateId);
  const fn = (built.flow.nodes as FlowNode[]).find(node => node.id === 'tld-task1-control')!;
  const config = JSON.parse(/^const config=(\{.*?\}),readDurationMs=/.exec(String(fn.func))![1]!) as { aliases: string[] };
  let now = 1000;
  const sandbox = vm.createContext({ Date: { now: () => now }, Buffer, env: { get: (key: string) => key === 'TLE_MANAGER_URL' ? 'http://manager:9100' : 'fixture-ingest' }, msg: {} });
  vm.runInContext(String(fn.initialize), sandbox);
  const run = (msg: Record<string, unknown>) => { sandbox.msg = msg; return vm.runInContext(`(function(){${String(fn.func)}})()`, sandbox) as (Record<string, unknown> | null)[] | null; };
  const request = run({ _tleDiagnosticTick: true })![0]!;
  const started = run({ ...request, statusCode: 200, payload: { leaseToken: 'a'.repeat(43), deadline: 300000 } });
  const body = (out: (Record<string, unknown> | null)[] | null) => plain(out![2]!.payload) as Record<string, unknown>;
  return { built, config, started, run, body, advance: (ms: number) => { now += ms; } };
}

test('SNMP and HTTP polling trial-read through a copy of their request chain', () => {
  for (const templateId of Object.keys(chains)) assert.equal(validateTemplateConnection({ templateId, parameters: chains[templateId] }).templateId, templateId);
  // SNMP: 5 s timeout and one retry; HTTP: the 10 s request timeout. Both doubled plus 5 s.
  assert.equal(templateReadDurationMs(validateTemplateConnection({ templateId: 'builtin:snmp', parameters: chains['builtin:snmp'] })), 2 * 10000 + 5000);
  assert.equal(templateReadDurationMs(validateTemplateConnection({ templateId: 'builtin:http-poll', parameters: chains['builtin:http-poll'] })), 2 * 10000 + 5000);

  const snmp = buildChain('builtin:snmp').flow.nodes as FlowNode[];
  const get = snmp.find(node => node.id === 'reader1')!;
  assert.equal(get.type, 'snmp');
  assert.equal(get.oids, '1.3.6.1.2.1.1.3.0,1.3.6.1.2.1.1.5.0,1.3.6.1.2.1.1.9.0,1.3.6.1.2.1.1.7.0');
  assert.deepEqual(get.wires, [['tld-task1-snmp-values']]);
  assert.deepEqual(snmp.find(node => node.id === 'tld-task1-snmp-values')!.wires, [['tld-task1-control']]);
  assert.deepEqual(snmp.find(node => node.type === 'catch')!.scope, ['reader1', 'tld-task1-snmp-values', 'tld-task1-claim', 'tld-task1-result']);

  const http = buildChain('builtin:http-poll').flow.nodes as FlowNode[];
  const ids = new Set(http.map(node => node.id));
  assert.deepEqual(http.find(node => node.id === 'reader1')!.wires, [['tld-task1-request']]);
  assert.equal(http.find(node => node.id === 'tld-task1-request')!.type, 'http request');
  assert.deepEqual(http.find(node => node.id === 'tld-task1-http-status')!.wires, [['tld-task1-control'], []], 'presence output dropped');
  // The native request reports its own error in the runtime's language; the status check repeats it with the error code.
  assert.deepEqual(http.find(node => node.type === 'catch')!.scope, ['reader1', 'tld-task1-http-status', 'tld-task1-claim', 'tld-task1-result']);
  for (const nodes of [snmp, http]) {
    assert.ok(!nodes.some(node => ['tl-device', 'tl-uplink', 'tl-presence', 'status'].includes(node.type) || (node.type === 'inject' && node.id !== 'tld-task1-tick')));
    for (const node of nodes) for (const port of (node.wires as string[][] | undefined) ?? []) for (const target of port) assert.ok(new Set(nodes.map(n => n.id)).has(target), `${node.id} → ${target}`);
  }
  assert.ok(ids.has('tld-task1-control'));
});

test('an SNMP trial names each OID the agent rejected and fails on a timeout', () => {
  const c = chainController('builtin:snmp');
  assert.deepEqual(plain(c.started![1]), { _tleTrialRead: true }, 'one trigger into the GET');
  assert.equal(c.run({ error: { message: 'NoSuchObject: 1.3.6.1.2.1.1.9.0', source: { id: 'reader1' } } }), null);
  const [uptime, name, , services] = c.config.aliases;
  assert.equal(c.run({ payload: { [uptime!]: 4711, [name!]: 'edge-sw', [services!]: 72 } }), null);
  c.advance(499);
  assert.equal(c.run({ _tleDiagnosticTick: true }), null);
  c.advance(1);
  const body = c.body(c.run({ _tleDiagnosticTick: true }));
  assert.deepEqual(body.failures, ['1.3.6.1.2.1.1.9.0（NoSuchObject）']);
  assert.deepEqual(body.values, { [uptime!]: 4711, [name!]: 'edge-sw', [services!]: 72 });
  const connection = validateTemplateConnection({ templateId: 'builtin:snmp', parameters: chains['builtin:snmp'] });
  const result = templateDiagnosticResult(connection, { ...body, durationMs: 40 });
  assert.deepEqual(plain(result.points.map(p => [p.source, p.quality, p.raw ?? p.error?.detail])), [
    ['1.3.6.1.2.1.1.3.0', 'good', 4711], ['1.3.6.1.2.1.1.5.0', 'good', 'edge-sw'],
    ['1.3.6.1.2.1.1.9.0', 'bad', '1.3.6.1.2.1.1.9.0（NoSuchObject）'], ['1.3.6.1.2.1.1.7.0', 'good', 72]]);
  assert.equal(result.points[2]!.error!.code, 'device');
  const quiet = templateDiagnosticResult(connection, { values: { [uptime!]: 1, [name!]: 'x', [services!]: 2 }, durationMs: 40 });
  assert.deepEqual(plain(quiet.points[2]!.error), { code: 'address', detail: '设备应答中没有这个 OID 的值' });

  const timeout = chainController('builtin:snmp');
  const failed = timeout.body(timeout.run({ error: { message: 'RequestTimedOutError: Request timed out', source: { id: 'reader1' } } }));
  assert.equal(failed.errorCode, 'READ_TIMEOUT');
  assert.equal(failed.errorDetail, 'RequestTimedOutError: Request timed out');
  const other = chainController('builtin:snmp');
  assert.equal(other.body(other.run({ error: { message: 'RequestFailedError: NoSuchName', source: { id: 'reader1' } } })).errorCode, 'READ_FAILED');
});

test('an HTTP trial maps socket codes and status codes, and picks values by path', () => {
  const failure = (statusCode: unknown) => {
    const c = chainController('builtin:http-poll');
    return c.body(c.run({ statusCode, error: { message: '设备接口未返回成功状态', source: { id: 'tld-task1-http-status' } } }));
  };
  assert.deepEqual(plain(failure('ECONNREFUSED')), { ...failure('ECONNREFUSED'), errorCode: 'CONNECT_FAILED', errorDetail: '设备接口未返回成功状态（ECONNREFUSED）' });
  assert.equal(failure('ETIMEDOUT').errorCode, 'READ_TIMEOUT');
  assert.equal(failure('ENOTFOUND').errorCode, 'CONNECT_FAILED');
  assert.deepEqual([failure(404).errorCode, failure(404).errorDetail], ['READ_FAILED', '设备接口未返回成功状态（HTTP 404）']);
  const text = chainController('builtin:http-poll');
  assert.deepEqual([text.body(text.run({ statusCode: 200, payload: '<html>' })).errorCode], ['INVALID_RESPONSE']);

  const c = chainController('builtin:http-poll');
  assert.deepEqual(c.config.aliases, ['data.temperature', 'data.nested', 'data.missing', 'ok']);
  c.run({ statusCode: 200, payload: { data: { temperature: '21.5', nested: { deep: 'x'.repeat(10000) } }, ok: 1, extra: 'ignored' } });
  c.advance(500);
  const body = c.body(c.run({ _tleDiagnosticTick: true }));
  assert.deepEqual(body.values, { 'data.temperature': '21.5', 'data.nested': {}, ok: 1 }, 'objects are not copied into the report');
  const result = templateDiagnosticResult(validateTemplateConnection({ templateId: 'builtin:http-poll', parameters: chains['builtin:http-poll'] }), { ...body, durationMs: 12 });
  assert.deepEqual(plain(result.points.map(p => [p.quality, p.raw ?? p.error?.code])), [['good', '21.5'], ['bad', 'type'], ['bad', 'address'], ['good', 1]]);
  assert.equal(result.points[2]!.error!.detail, '响应 JSON 中没有这个字段');
});

test('a trial needs the components its own nodes come from, not the platform nodes', () => {
  assert.deepEqual(templateTrialRequirements(validateTemplateConnection({ templateId: 'builtin:snmp', parameters: chains['builtin:snmp'] })),
    [{ module: 'node-red-node-snmp', version: '2.1.0', types: ['snmp'] }]);
  assert.deepEqual(templateTrialRequirements(validateTemplateConnection({ templateId: 'builtin:http-poll', parameters: chains['builtin:http-poll'] })), []);
  assert.deepEqual(templateTrialRequirements(coap()), []);
});

const pushes: Record<string, Record<string, unknown>> = {
  'builtin:mqtt': { ...identity, host: '192.0.2.110', topic: 'plant/meter01/telemetry', clientId: 'meter-gw', format: 'json',
    points: [point('data.voltage', 'voltage', 'number', 0.1), point('data.state', 'running', 'boolean'), point('data.missing', 'gone'),
      point('model', 'model', 'string'), point('data.text', 'text')] },
  'builtin:tcp': { ...identity, mode: 'server', port: 15001, framing: 'fixed', frameLength: 8, format: 'binary',
    points: [point('0', 'a', 'uint16be'), point('0', 'b', 'int16le'), point('2', 'c', 'float32be'), point('4', 'd', 'uint32le')] },
  'builtin:hj212': { ...identity, port: 9012, points: [point('a34004-Rtd', 'pm25'), point('a01002-Rtd', 'humidity'), point('SB1-RS', 'running', 'boolean'),
    point('a34004-Flag', 'flag', 'string'), point('2061:a34004-Avg', 'pm25Hour')] },
  'builtin:udp': { ...identity, port: 15002, format: 'binary', points: [point('0', 'a', 'uint16be'), point('2', 'b', 'float32swap'), point('8', 'c', 'uint32be')] },
};
const pushConnection = (templateId: string, parameters = pushes[templateId]) => validateTemplateConnection({ templateId, parameters });
const buildPush = (templateId: string, parameters = pushes[templateId]) => buildTemplateDiagnosticFlow({ taskId: 'task1', readerId: 'reader1', expiresAt: 400000,
  connection: pushConnection(templateId, parameters) });
function listenController(templateId: string, parameters = pushes[templateId], before: Record<string, unknown>[] = []) {
  const built = buildPush(templateId, parameters);
  const fn = (built.flow.nodes as FlowNode[]).find(node => node.id === 'tld-task1-control')!;
  let now = 1000;
  const sandbox = vm.createContext({ Date: { now: () => now }, Buffer, env: { get: (key: string) => key === 'TLE_MANAGER_URL' ? 'http://manager:9100' : 'fixture-ingest' }, msg: {} });
  vm.runInContext(String(fn.initialize), sandbox);
  const run = (msg: Record<string, unknown>) => { sandbox.msg = msg; return vm.runInContext(`(function(){${String(fn.func)}})()`, sandbox) as (Record<string, unknown> | null)[] | null; };
  const request = run({ _tleDiagnosticTick: true })![0]!;
  // While the claim is pending: link statuses count, and the first data message is kept for the start.
  for (const msg of before) assert.equal(run(msg), null);
  const started = run({ ...request, statusCode: 200, payload: { leaseToken: 'a'.repeat(43), deadline: 400000 } });
  const body = (out: (Record<string, unknown> | null)[] | null) => plain(out![2]!.payload) as Record<string, unknown>;
  return { built, started, run, body, advance: (ms: number) => { now += ms; } };
}
const linkUp = { status: { source: { id: 'reader1', type: 'mqtt in' }, fill: 'green', shape: 'dot', text: 'node-red:common.status.connected' } };

test('MQTT, TCP and UDP trials copy only their receiving nodes and listen for a window', () => {
  // One minute, or the silence limit plus 5 s, at most five minutes; no doubling, the window is the wait.
  assert.equal(templateReadDurationMs(pushConnection('builtin:mqtt')), 60000 + 5000);
  assert.equal(templateReadDurationMs(pushConnection('builtin:udp', { ...pushes['builtin:udp'], silenceTimeout: 120 })), 125000 + 5000);
  assert.equal(templateReadDurationMs(pushConnection('builtin:udp', { ...pushes['builtin:udp'], silenceTimeout: 3600 })), 300000 + 5000);

  const mqtt = buildPush('builtin:mqtt');
  const nodes = mqtt.flow.nodes as FlowNode[], configs = mqtt.flow.configs as FlowNode[];
  assert.deepEqual(plain(configs.map(node => [node.id, node.type, node.z, node.clientid, node.broker])), [['tld-task1-broker', 'mqtt-broker', 'tld-task1', '', '192.0.2.110']],
    'own broker connection with a generated client id: the configured one would push the deployed connection off');
  const input = nodes.find(node => node.id === 'reader1')!;
  assert.deepEqual([input.type, input.broker, input.topic, input.wires], ['mqtt in', 'tld-task1-broker', 'plant/meter01/telemetry', [['tld-task1-fresh']]]);
  assert.deepEqual(nodes.find(node => node.id === 'tld-task1-fresh')!.wires, [['tld-task1-control']], 'retained messages are still dropped');
  assert.deepEqual(nodes.find(node => node.type === 'status')!.scope, ['reader1']);
  assert.deepEqual(nodes.find(node => node.id === 'tld-task1-control')!.wires, [['tld-task1-claim'], [], ['tld-task1-result']], 'nothing is sent to the device');
  assert.deepEqual(nodes.find(node => node.type === 'catch')!.scope, ['reader1', 'tld-task1-fresh', 'tld-task1-claim', 'tld-task1-result']);
  assert.ok(!nodes.some(node => ['function'].includes(node.type) && /解析与物模型映射/.test(String(node.name))) && !nodes.some(node => ['tl-device', 'tl-uplink', 'tl-presence'].includes(node.type)));
  assert.deepEqual([...mqtt.nodeIds].sort(), [...nodes, ...configs].map(node => node.id).sort());
  assert.equal(modbusDiagnosticFingerprint(plain(mqtt.flow) as typeof mqtt.flow), mqtt.fingerprint);
  const retained = buildPush('builtin:mqtt', { ...pushes['builtin:mqtt'], acceptRetained: true }).flow.nodes as FlowNode[];
  assert.deepEqual(retained.find(node => node.id === 'reader1')!.wires, [['tld-task1-control']]);

  const tcp = buildPush('builtin:tcp').flow.nodes as FlowNode[];
  assert.deepEqual([tcp.find(node => node.id === 'reader1')!.type, tcp.find(node => node.id === 'reader1')!.wires], ['tcp in', [['tld-task1-frames']]]);
  assert.deepEqual(tcp.find(node => node.id === 'tld-task1-frames')!.wires, [['tld-task1-control']]);
  assert.ok(tcp.some(node => node.type === 'status'));
  const udp = buildPush('builtin:udp');
  assert.deepEqual((udp.flow.nodes as FlowNode[]).find(node => node.id === 'reader1')!.wires, [['tld-task1-control']]);
  assert.ok(!(udp.flow.nodes as FlowNode[]).some(node => node.type === 'status'), 'UDP has no link to watch');
  assert.deepEqual(udp.flow.configs, []);
  for (const templateId of Object.keys(pushes)) assert.deepEqual(templateTrialRequirements(pushConnection(templateId)), [], templateId);
});

test('an MQTT trial decodes each JSON point on its own and tells a dead broker from a quiet device', () => {
  // The broker connection comes up before the lease.
  const c = listenController('builtin:mqtt', pushes['builtin:mqtt'], [linkUp]);
  assert.equal(c.started, null, 'nothing to send');
  const message = { data: { voltage: '231.5', state: 'on', text: 'abc', extra: 1 }, model: { name: 'm' } };
  const body = c.body(c.run({ topic: 'plant/meter01/telemetry', payload: Buffer.from(JSON.stringify(message)) }));
  assert.deepEqual(body.values, { 0: '231.5', 1: 'on', 3: {}, 4: 'abc' });
  const result = templateDiagnosticResult(pushConnection('builtin:mqtt'), { ...body, durationMs: 800 });
  assert.deepEqual(plain(result.points.map(p => [p.source, p.quality, p.raw ?? null, p.error?.code ?? null, p.error?.detail ?? null])), [
    ['data.voltage', 'good', '231.5', null, null],
    ['data.state', 'bad', 'on', 'type', '值 "on" 不是布尔值（只接受 true、false、0、1）'],
    ['data.missing', 'bad', null, 'address', '收到的数据中没有这个字段'],
    ['model', 'bad', null, 'type', '返回值不是数值、布尔或文本'],
    ['data.text', 'bad', 'abc', 'type', '值 "abc" 不能按数值解析']]);

  const dead = listenController('builtin:mqtt');
  dead.advance(59999);
  assert.equal(dead.run({ _tleDiagnosticTick: true }), null);
  dead.advance(1);
  const unlinked = dead.body(dead.run({ _tleDiagnosticTick: true }));
  assert.equal(unlinked.errorCode, 'CONNECT_FAILED');
  assert.match(String(unlinked.errorDetail), /^60 秒内未连上 Broker 192\.0\.2\.110:1883；.*Broker 要求认证或按客户端 ID 授权时无法试读$/);
  const quiet = listenController('builtin:mqtt');
  quiet.run(linkUp);
  quiet.advance(60000);
  const silent = quiet.body(quiet.run({ _tleDiagnosticTick: true }));
  assert.deepEqual([silent.errorCode, silent.errorDetail], ['READ_TIMEOUT', '已连上 Broker，但 60 秒内主题 plant/meter01/telemetry 没有收到实时消息；请确认设备正在发布，主题与设备一致']);

  const text = listenController('builtin:mqtt');
  const garbled = text.body(text.run({ payload: Buffer.from('hello\u0001world') }));
  assert.deepEqual([garbled.errorCode, garbled.errorDetail, garbled.values], ['INVALID_RESPONSE', '收到的数据不是 JSON：hello world', undefined]);
  const list = listenController('builtin:mqtt');
  assert.equal(list.body(list.run({ payload: Buffer.from('[1,2]') })).errorCode, 'INVALID_RESPONSE');

  // An accepted retained message is replayed at subscribe, usually before the claim completes: it is the device's data all the same.
  const retained = listenController('builtin:mqtt', pushes['builtin:mqtt'], [
    { topic: 'plant/meter01/telemetry', retain: true, payload: Buffer.from('{"model":"MX-1","data":{"voltage":230}}') },
    { payload: Buffer.from('{"model":"later"}') },
    { _tleDiagnostic: { taskId: 'other', readerId: 'x', kind: 'claim', attempt: 1 }, payload: Buffer.from('{"model":"not data"}') },
    { error: { message: 'boom', source: { id: 'reader1' } }, payload: Buffer.from('{"model":"not data"}') }]);
  assert.deepEqual(retained.body(retained.started).values, { 0: 230, 3: 'MX-1' }, 'the first early message, decoded as the read starts');
});

test('an HJ 212 trial copies the receiver, parser and answer, and names each field', () => {
  const nodes = buildPush('builtin:hj212').flow.nodes as FlowNode[];
  const reader = nodes.find(node => node.id === 'reader1')!, parser = nodes.find(node => node.id === 'tld-task1-hj212-server')!;
  assert.deepEqual([reader.type, reader.server, reader.port, reader.wires], ['tcp in', 'server', '9012', [['tld-task1-hj212-server']]]);
  assert.deepEqual(parser.wires, [['tld-task1-ack'], ['tld-task1-control']]);
  assert.match(String(parser.initialize), /trial:true/);
  assert.deepEqual(nodes.find(node => node.id === 'tld-task1-ack')!.beserver, 'reply');
  assert.deepEqual(nodes.find(node => node.type === 'catch')!.scope, ['reader1', 'tld-task1-hj212-server', 'tld-task1-ack', 'tld-task1-claim', 'tld-task1-result']);
  assert.deepEqual(templateTrialRequirements(pushConnection('builtin:hj212')), []);

  const c = listenController('builtin:hj212');
  c.run({ status: { source: { id: 'reader1' }, text: '1', event: 'connect' } });
  const body = c.body(c.run({ payload: { raw_0: 35.2, raw_1: 'abc', raw_2: '2', raw_3: 'N' }, _session: { id: 's1' } }));
  const result = templateDiagnosticResult(pushConnection('builtin:hj212'), { ...body, durationMs: 4 });
  assert.deepEqual(result.points.map(p => [p.quality, p.raw, p.error?.detail]), [
    ['good', 35.2, undefined], ['bad', 'abc', '值 "abc" 不能按数值解析'], ['bad', '2', '值 "2" 不是布尔值（只接受 true、false、0、1）'], ['good', 'N', undefined],
    ['bad', undefined, '收到的数据中没有这个字段']]);
  const crc = listenController('builtin:hj212');
  const failed = crc.body(crc.run({ error: { message: 'HJ 212 数据包无效：CRC 校验失败（包内 0000，计算 1C80）', source: { id: 'tld-task1-hj212-server' } } }));
  assert.deepEqual([failed.errorCode, failed.errorDetail], ['INVALID_RESPONSE', 'HJ 212 数据包无效：CRC 校验失败（包内 0000，计算 1C80）']);
  const nobody = listenController('builtin:hj212');
  nobody.advance(60000);
  assert.match(String(nobody.body(nobody.run({ _tleDiagnosticTick: true })).errorDetail), /^60 秒内没有数采仪连接实例 TCP 9012 端口/);
});

test('TCP and UDP trials decode binary points by offset and name a short frame', () => {
  const c = listenController('builtin:tcp');
  c.run({ status: { source: { id: 'reader1' }, text: '1 connection', event: 'connect', ip: '192.0.2.9' } });
  const frame = Buffer.alloc(8);
  frame.writeUInt16BE(0x1234, 0);
  frame.writeFloatBE(21.3, 2);
  frame.writeUInt32LE(4000000000, 4);
  frame.writeFloatBE(21.3, 2);
  const body = c.body(c.run({ payload: frame, _session: { type: 'tcp', id: 's1' } }));
  assert.deepEqual(body, { ...body, values: { 0: 0x1234, 1: 0x3412, 2: 21.3, 3: frame.readUInt32LE(4) }, frameBytes: 8 });
  assert.deepEqual(templateDiagnosticResult(pushConnection('builtin:tcp'), { ...body, durationMs: 3 }).summary, { good: 4, bad: 0, unread: 0 });

  const nobody = listenController('builtin:tcp');
  nobody.advance(60000);
  const none = nobody.body(nobody.run({ _tleDiagnosticTick: true }));
  assert.deepEqual([none.errorCode, none.errorDetail], ['READ_TIMEOUT', '60 秒内没有设备连接实例 TCP 15001 端口；请确认设备的目标地址和端口，以及实例已映射该 TCP 端口']);
  const partial = listenController('builtin:tcp');
  partial.run({ status: { source: { id: 'reader1' }, text: '1', event: 'connect' } });
  partial.advance(60000);
  assert.match(String(partial.body(partial.run({ _tleDiagnosticTick: true })).errorDetail), /^设备已连接实例 TCP 15001 端口，但 60 秒内没有收到完整的一帧/);
  const oversized = listenController('builtin:tcp');
  const framing = oversized.body(oversized.run({ error: { message: 'TCP 分帧失败：TCP 单帧超过 64 KiB', source: { id: 'tld-task1-frames' } } }));
  assert.deepEqual([framing.errorCode, framing.errorDetail], ['INVALID_RESPONSE', 'TCP 分帧失败：TCP 单帧超过 64 KiB']);
  const client = listenController('builtin:tcp', { ...pushes['builtin:tcp'], mode: 'client', host: '192.0.2.120' });
  client.advance(60000);
  assert.deepEqual([client.body(client.run({ _tleDiagnosticTick: true })).errorCode], ['CONNECT_FAILED']);

  const udp = listenController('builtin:udp');
  const short = Buffer.from([0, 7, 0x66, 0x66, 0x41, 0xaa]);
  const decoded = udp.body(udp.run({ payload: short, fromip: '192.0.2.9:4000' }));
  // float32swap: word-swapped 0x41AA6666, reported as the shortest decimal for that float32.
  assert.deepEqual([decoded.values, decoded.frameBytes], [{ 0: 7, 1: 21.3 }, 6]);
  const result = templateDiagnosticResult(pushConnection('builtin:udp'), { ...decoded, durationMs: 2 });
  assert.deepEqual(plain(result.points[2]!.error), { code: 'address', detail: '收到的报文只有 6 字节，读不到偏移 8 起的 4 字节' });
  const silent = listenController('builtin:udp');
  silent.run(linkUp);
  silent.advance(60000);
  assert.deepEqual([silent.body(silent.run({ _tleDiagnosticTick: true })).errorDetail], ['60 秒内实例 UDP 15002 端口没有收到数据；请确认设备发送的目标地址和端口，以及实例已映射该 UDP 端口']);
});

test('a listening trial refuses a port a deployed flow already listens on, and keys results by row', () => {
  const conflict = (built: ReturnType<typeof buildPush>, existing: FlowNode[], code: string) =>
    assert.throws(() => built.preflight(existing), (error: unknown) => error instanceof DiagnosticError && error.code === code && error.status === 409);
  const udp = buildPush('builtin:udp');
  conflict(udp, [{ id: 'a', type: 'udp in', z: 'f', port: '15002' }], 'LISTEN_PORT_IN_USE');
  udp.preflight([{ id: 'a', type: 'udp in', z: 'f', port: '15003' }]);
  const tcp = buildPush('builtin:tcp');
  conflict(tcp, [{ id: 'a', type: 'tcp in', z: 'f', server: 'server', port: '15001' }], 'LISTEN_PORT_IN_USE');
  conflict(tcp, [{ id: 'a', type: 'tcp out', z: 'f', beserver: 'server', port: 15001 }], 'LISTEN_PORT_IN_USE');
  tcp.preflight([{ id: 'a', type: 'tcp in', z: 'f', server: 'client', host: '192.0.2.1', port: '15001' }, { id: 'b', type: 'tcp in', z: 'f', server: 'server', port: '15009' }]);
  const client = buildPush('builtin:tcp', { ...pushes['builtin:tcp'], mode: 'client', host: '192.0.2.120' });
  conflict(client, [{ id: 'a', type: 'tcp in', z: 'f', server: 'client', host: '192.0.2.120', port: '15001' }], 'DEVICE_CONNECTED');
  buildPush('builtin:mqtt').preflight([{ id: 'a', type: 'mqtt in', z: 'f', topic: 'plant/meter01/telemetry', broker: 'b' }]);

  const invalid = (connection: ReturnType<typeof pushConnection>, body: Record<string, unknown>) =>
    assert.throws(() => templateDiagnosticResult(connection, { durationMs: 1, ...body }), (error: unknown) => error instanceof DiagnosticError && error.code === 'INVALID_CALLBACK');
  invalid(pushConnection('builtin:mqtt'), { values: { 'data.voltage': 1 } });
  invalid(pushConnection('builtin:mqtt'), { values: { 5: 1 } });
  invalid(pushConnection('builtin:mqtt'), { values: { 0: 1 }, frameBytes: 4 });
  invalid(pushConnection('builtin:udp'), { values: { 0: 1 }, frameBytes: -1 });
  invalid(validateTemplateConnection({ templateId: 'builtin:http-poll', parameters: chains['builtin:http-poll'] }), { values: {}, frameBytes: 1 });
});

test('a polled JSON value that the decode node would reject is a type error on its own row', () => {
  const connection = validateTemplateConnection({ templateId: 'builtin:http-poll', parameters: chains['builtin:http-poll'] });
  const result = templateDiagnosticResult(connection, { values: { 'data.temperature': 'n/a', ok: 'yes' }, durationMs: 5 });
  assert.deepEqual(plain(result.points.map(p => [p.quality, p.error?.detail ?? null])), [
    ['bad', '值 "n/a" 不能按数值解析'], ['bad', '响应 JSON 中没有这个字段'], ['bad', '响应 JSON 中没有这个字段'], ['bad', '值 "yes" 不是布尔值（只接受 true、false、0、1）']]);
  const numbers = templateDiagnosticResult(connection, { values: { 'data.temperature': ' 21.5 ', ok: 0 }, durationMs: 5 });
  assert.deepEqual(numbers.points.map(p => p.quality), ['good', 'bad', 'bad', 'good']);
});

test('a trial reads before the cloud mapping exists: identity, properties, services and commands are placeholders', () => {
  // Step 2 of the wizard: no device identity, no properties, no services yet.
  const step2 = { host: '192.0.2.110', topic: 'plant/meter01/telemetry', nodeId: '', serviceCode: '',
    points: [{ source: 'data.voltage', dataType: 'number', scale: 0.1, offset: 0 }, { source: 'model', dataType: 'string', scale: 1, offset: 0, property: '', serviceCode: '' }] };
  const connection = validateTemplateConnection({ templateId: 'builtin:mqtt', parameters: step2 });
  assert.equal(connection.parameters.nodeId, 'example-device');
  assert.deepEqual((connection.parameters.points as Record<string, unknown>[]).map(point => [point.source, point.property, point.serviceCode ?? '']), [['data.voltage', 'p1', ''], ['model', 'p2', '']]);
  // A finished mapping, a different device and enabled commands change nothing the trial uses.
  const mapped = validateTemplateConnection({ templateId: 'builtin:tcp', parameters: { ...pushes['builtin:tcp'], nodeId: 'meter-7', serviceCode: 'power', productIdentification: 'p', versionNo: 'v1',
    downlinkEnabled: true, commands: [{ cmd: 'reset', param: 'x', property: 'missing' }] } });
  assert.deepEqual(mapped.parameters, pushConnection('builtin:tcp').parameters);
  assert.equal(mapped.parameters.downlinkEnabled, false);
  // What reading uses is still validated as for deployment.
  assert.throws(() => validateTemplateConnection({ templateId: 'builtin:mqtt', parameters: { ...step2, host: '' } }), (error: unknown) => error instanceof DiagnosticError && /Broker 地址不能为空/.test(error.message));
  assert.throws(() => validateTemplateConnection({ templateId: 'builtin:mqtt', parameters: { ...step2, points: [{ source: '__proto__.x', dataType: 'number', scale: 1, offset: 0 }] } }), DiagnosticError);
  const coapStep2 = validateTemplateConnection({ templateId: 'builtin:coap', parameters: { host: '192.0.2.70', points: [{ source: '/env#t', dataType: 'number', scale: 1, offset: 0 }] } });
  assert.equal(coapStep2.parameters.serviceCode, 'telemetry');
});

test('trial row errors name the row by position, never the placeholder property', () => {
  const meter = { host: 'serial-gw', meterAddress: '201912000123', points: [point('00010000', 'energy'), point('04000401', 'p1')] };
  assert.throws(() => validateTemplateConnection({ templateId: 'builtin:dlt645', parameters: meter }),
    (error: unknown) => error instanceof DiagnosticError && /^点位第 2 行：未内置数据标识 04000401/.test(error.message) && !/（p\d+）/.test(error.message));
});

test('a DL/T 645-1997 meter trial-reads with the 1997 frame and its own budget', () => {
  const parameters = { host: 'serial-gw', port: 8899, meterAddress: 'AAAA12345678', version: '1997', timeoutMs: 1500,
    points: [point('9010', 'energy'), point('B611', 'ua'), point('9010', 'energyMwh', 'number', 0.001)] };
  const connection = validateTemplateConnection({ templateId: 'builtin:dlt645', parameters });
  assert.equal(connection.parameters.version, '1997');
  const { flow } = buildTemplateDiagnosticFlow({ taskId: 'task1', readerId: 'reader1', expiresAt: 400000, connection });
  const client = flow.nodes.find(node => node.type === 'function' && /__tleDlt645Poll/.test(String(node.func)))!;
  assert.match(String(client.func), /"code":1,"diBytes":2,"v1997":true/);
  assert.equal(templateReadDurationMs(connection), 2 * (2 * 1500) + 5000, 'two identifiers, one timeout each, doubled for a round');
  assert.throws(() => validateTemplateConnection({ templateId: 'builtin:dlt645', parameters: { ...parameters, version: '2007', meterAddress: '12345678' } }),
    (error: unknown) => error instanceof DiagnosticError && /4 位标识属于 DL\/T 645-1997/.test(error.message));
});
