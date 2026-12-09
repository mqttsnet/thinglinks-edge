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
  rejected({ templateId: 'builtin:tcp', parameters: { ...identity, host: '192.0.2.1', points: [point('a', 'a')] } }, /暂不支持部署前试读/);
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
