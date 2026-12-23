import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listBuiltinTemplates, getBuiltinTemplate, renderBuiltinTemplate } from './catalog.ts';
import { parameterDefaults } from './parameters.ts';

test('disabled catalogue examples do not become configured device defaults', () => {
  const template = getBuiltinTemplate('builtin:modbus-tcp')!;
  assert.equal(template.parameters?.find(field => field.key === 'host')?.default, '');
  assert.equal(template.flows.find(node => node.type === 'modbus-client')?.tcpHost, '192.0.2.1');
  assert.equal(template.flows.find(node => node.type === 'tab')?.disabled, true);
  assert.throws(() => renderBuiltinTemplate(template.id, { nodeId: 'meter', serviceCode: 'telemetry' }), /设备地址/);
});

test('categorized recipes preserve existing templates and add independent controlled OPC UA and sparse Modbus templates', () => {
  const list = listBuiltinTemplates();
  assert.equal(list.length, 19);
  assert.equal(new Set(list.map((t) => t.id)).size, list.length);
  assert.deepEqual(
    new Set(list.flatMap((t) => t.protocols ?? [])),
    new Set(['tcp', 'udp', 'http', 'mqtt', 'modbus-tcp', 'opcua', 's7', 'mc', 'fins', 'enip', 'snmp', 'bacnet', 'dlt645', 'iec104', 'coap', 'hj212']),
  );
  for (const template of list) {
    assert.equal(template.origin, 'builtin');
    const example = getBuiltinTemplate(template.id)!;
    assert.ok(example.flows.filter((n) => n.type === 'tab').every((n) => n.disabled === true));
    assert.ok(example.requirements?.some((r) => r.nodeTypes.includes('tl-uplink')));
    example.flows[0]!.label = 'modified';
    assert.notEqual(getBuiltinTemplate(template.id)!.flows[0]!.label, 'modified');
  }
});
test('all recipes render cloud identity and actual upstream node configuration', () => {
  for (const t of listBuiltinTemplates()) {
    const parameters = {
      ...parameterDefaults(t.parameters ?? []),
      nodeId: 'plc-1',
      serviceCode: 'telemetry',
    };
    if ('host' in parameters) Object.assign(parameters, { host: '192.168.1.10' });
    if ('meterAddress' in parameters) Object.assign(parameters, { meterAddress: '000000000001' });
    if ('url' in parameters) Object.assign(parameters, { url: 'http://192.0.2.10/data' });
    if ('endpoint' in parameters) Object.assign(parameters, { endpoint: 'opc.tcp://192.0.2.10:4840' });
    if ('topic' in parameters) Object.assign(parameters, { topic: 'devices/plc-1/telemetry' });
    const result = renderBuiltinTemplate(t.id, parameters)!;
    assert.equal(result.flows.find((n) => n.type === 'tab')!.disabled, false);
    if (t.id === 'builtin:http-receive') {
      assert.equal(result.flows.find(n => n.type === 'tl-device')!.deviceId, 'plc-1');
      assert.ok(result.flows.find(n => n.id === 'presence-uplink-http'));
    } else {
      assert.equal(result.flows.find(n => n.type === 'tl-device')!.deviceId, 'plc-1');
      assert.match(String(result.flows.find(n => n.id === 'uplink')!.func), /^const config=\{"nodeId":"plc-1",/);
      assert.match(String(result.flows.find(n => n.id === 'decode')!.func), /"serviceCode":"telemetry"/);
      assert.equal(result.flows.some(n => n.type === 'tl-uplink'), false, 'the published node drops readings while the Manager is stopped');
    }
    const reasons = result.flows.find((n) => n.id === 'presence-read-errors')!;
    assert.ok((reasons.scope as string[]).includes('decode'), `${t.id} reports why reads fail`);
    assert.equal((reasons.scope as string[]).some((id) => /^(?:uplink|device|presence)/.test(id)), false, 'Manager errors say nothing about the device');
    assert.deepEqual(result.flows.find((n) => n.id === 'presence-failure')!.wires, [['presence']]);
    const ids = new Set(result.flows.map((n) => n.id));
    assert.equal(ids.size, result.flows.length);
    for (const n of result.flows)
      for (const wire of (n.wires ?? []) as string[][]) {
        for (const id of wire) assert.ok(ids.has(id), `dangling ${t.id} wire ${id}`);
      }
  }
});
test('required cloud identity, duplicate mappings and unsafe endpoints are rejected', () => {
  assert.throws(() => renderBuiltinTemplate('builtin:tcp', {}));
  const t = getBuiltinTemplate('builtin:http-poll')!;
  const p: Record<string, unknown> = {
    ...parameterDefaults(t.parameters ?? []),
    nodeId: 'plc-1',
    serviceCode: 'telemetry',
  };
  assert.throws(() => renderBuiltinTemplate(t.id, { ...p, url: 'file:///etc/passwd' }));
  assert.throws(() => renderBuiltinTemplate(t.id, { ...p, url: 'https://user:password@example.com' }));
  const row = (p.points as Record<string, unknown>[])[0]!;
  assert.throws(() => renderBuiltinTemplate(t.id, { ...p, points: [row, row] }));
});

test('configured renders expose an isolated normalized parameter archive including control mappings', () => {
  const input = { nodeId: '  saved-device  ', serviceCode: 'telemetry', downlinkEnabled: true,
    commands: [{ cmd: 'setTemperature', param: 'value', property: 'temperature' }] };
  const rendered = renderBuiltinTemplate('builtin:tcp', input)!;
  assert.equal(rendered.parameterValues?.nodeId, 'saved-device');
  assert.equal(rendered.parameterValues?.port, 15001);
  assert.equal(rendered.parameterValues?.downlinkEnabled, true);
  assert.deepEqual(rendered.parameterValues?.commands, input.commands.map(command => ({ ...command, serviceCode: '', targetServiceCode: '' })));
  input.commands[0]!.cmd = 'changed-outside';
  assert.equal((rendered.parameterValues?.commands as { cmd: string }[])[0]?.cmd, 'setTemperature');
});
