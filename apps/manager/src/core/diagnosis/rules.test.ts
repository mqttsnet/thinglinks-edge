import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fieldErrors, flowStart, installCause, installFailures, missingTypes } from './rules.ts';
import { bootLog, health, instance, nr } from './diagnosis.fixtures.ts';

test('flow start state: started, stuck while starting or blocked, unknown when the log was cut', () => {
  assert.equal(flowStart(bootLog(), true), 'started');
  assert.equal(flowStart([...bootLog().slice(0, 5)], true), 'stuck', '有 Starting flows 没有 Started flows');
  assert.equal(flowStart([...bootLog(), nr('info', 'Stopping flows'), nr('info', 'Stopped flows'), nr('info', 'Waiting for missing types to be registered:')], true), 'stuck', '重启后卡在缺节点');
  assert.equal(flowStart([nr('info', 'poll')], false), 'unknown', '日志被截断时不下结论');
  assert.equal(flowStart([nr('info', 'poll')], true), 'stuck', '从启动起完整却没启动');
  assert.equal(flowStart([...bootLog(), nr('info', 'Started modified flows')], true), 'started');
  assert.equal(flowStart(null, true), 'unknown');
});

test('missing types come from the latest start only, with the providing module when Node-RED knows it', () => {
  const log = [
    nr('info', 'Waiting for missing types to be registered:'), nr('info', ' - old-type'),
    ...bootLog(),
    nr('info', 'Waiting for missing types to be registered:'), nr('info', ' - modbus-read (provided by npm module node-red-contrib-modbus)'), nr('info', ' - s7 endpoint'),
    nr('info', 'Server now running at http://127.0.0.1:1880/'),
  ];
  assert.deepEqual(missingTypes(log), [{ type: 'modbus-read', module: 'node-red-contrib-modbus' }, { type: 's7 endpoint' }]);
});

test('install failures capture the npm output between the separator lines, and classify the cause', () => {
  const log = [
    nr('warn', 'Installation of module node-red-contrib-x failed:'), nr('warn', '------------------------------------------'),
    nr('warn', 'npm error code E404'), nr('warn', '------------------------------------------'), nr('info', 'unrelated'),
    nr('warn', 'Installation of module node-red-contrib-y failed: module not found'),
  ];
  const failures = installFailures(log);
  assert.deepEqual(failures.map((f) => f.module), ['node-red-contrib-x', 'node-red-contrib-y']);
  assert.equal(failures[0]!.output.length, 1);
  const i = instance('a');
  assert.equal(installCause(failures[0]!.output, i), 'missing');
  assert.equal(installCause(failures[1]!.output, i), 'missing');
  assert.equal(installCause(['Killed'], i), 'killed');
  assert.equal(installCause(['Error: Command failed'], instance('b', { health: health({ container: { oomKilled: true } }) })), 'killed');
  assert.equal(installCause(['npm error code ENOSPC'], i), 'disk');
  assert.equal(installCause(['npm error code EAI_AGAIN'], i), 'network');
  assert.equal(installCause(['npm error gyp ERR! build error'], i), 'other');
});

test('field errors only count warn/error lines and pick the specific class over a generic timeout', () => {
  const errors = fieldErrors([
    nr('info', 'Timed out waiting is just chatter'),
    nr('error', '[modbus-read:m1] Error: Timed out'),
    nr('error', '[modbus-read:m1] Modbus exception 2: Illegal data address (register not supported by device)'),
    nr('warn', 'PLC_TIMEOUT: no reply'),
    nr('error', '[http request:读取设备数据] no response from server'),
  ]);
  assert.deepEqual([...errors.keys()].sort(), ['modbus-address', 'timeout']);
  assert.equal(errors.get('timeout')!.length, 3, 'http request 节点的超时也算');
});

test('a killed npm leaves an empty block: no blank excerpt, and its follow-up error is not a separate flow error', async () => {
  const { diagnose } = await import('./engine.ts');
  const { RULES } = await import('./rules.ts');
  const { facts, NOW } = await import('./diagnosis.fixtures.ts');
  const log = [
    ...bootLog(), nr('warn', 'Installation of module node-red-contrib-opcua failed:'), nr('warn', '------------------------------------------'),
    nr('warn', ''), nr('warn', '------------------------------------------'), nr('error', 'Error: Install failed'),
  ];
  assert.deepEqual(installFailures(log)[0]!.output, []);
  const report = diagnose(RULES, facts({ instances: [instance('opc', { memLimitMb: 256, log, health: health({ container: { oomKilled: true } }) })] }), { locale: 'en-US', now: NOW });
  assert.deepEqual(report.findings.map((f) => f.ruleId), ['npm-install-killed']);
  const evidence = report.findings[0]!.evidence;
  assert.ok(evidence.every((e) => e.excerpt === undefined));
  assert.match(evidence[0]!.text, /left no output/);
  assert.match(evidence[1]!.text, /OOMKilled/);
});

test('missing types are tied to a failed install by the module Node-RED names, or by matching names', async () => {
  const { providedByFailedInstall, guardSinceStart } = await import('./rules.ts');
  assert.equal(providedByFailedInstall({ type: 'OpcUa-Client' }, ['node-red-contrib-opcua']), true);
  assert.equal(providedByFailedInstall({ type: 's7 endpoint' }, ['node-red-contrib-s7']), true);
  assert.equal(providedByFailedInstall({ type: 'modbus-read', module: 'node-red-contrib-modbus' }, ['node-red-contrib-opcua']), false, '来源明确时只认来源');
  assert.equal(providedByFailedInstall({ type: 'bacnet-read' }, ['node-red-contrib-opcua']), false);
  assert.equal(providedByFailedInstall({ type: 'tl-device' }, ['@mqttsnet/thinglinks-edge-nodes']), false);

  assert.deepEqual(guardSinceStart(bootLog()), [], '正常启动后的等待行不算');
  const failed = ['[network-guard] waiting for verified network isolation', '[network-guard] network isolation unavailable; Node-RED was not started'];
  assert.equal(guardSinceStart([...bootLog(), ...failed]).length, 2, '重启后失败');
});

test('missing types from an unrelated package stay a finding of their own', async () => {
  const { diagnose } = await import('./engine.ts');
  const { RULES } = await import('./rules.ts');
  const { facts, NOW } = await import('./diagnosis.fixtures.ts');
  const log = [
    ...bootLog(), nr('warn', 'Installation of module node-red-contrib-opcua failed:'), nr('warn', '------------------------------------------'),
    nr('warn', 'Killed'), nr('warn', '------------------------------------------'),
    nr('info', 'Stopping flows'), nr('info', 'Waiting for missing types to be registered:'), nr('info', ' - bacnet-read'),
  ];
  const report = diagnose(RULES, facts({ instances: [instance('x', { memLimitMb: 256, log })] }), { locale: 'en-US', now: NOW });
  assert.deepEqual(report.findings.map((f) => f.ruleId).sort(), ['missing-node-types', 'npm-install-killed']);
});

test('a port clash or a credentials error from an earlier run is not reported once the instance moved on', async () => {
  const { diagnose } = await import('./engine.ts');
  const { RULES } = await import('./rules.ts');
  const { facts, NOW } = await import('./diagnosis.fixtures.ts');
  const ids = (log: string[]) => diagnose(RULES, facts({ instances: [instance('c3-a', { log })] }), { locale: 'en-US', now: NOW })
    .findings.map((f) => f.ruleId);
  // 真容器上的顺序（2026-12-10，c3-a）：部署后 EADDRINUSE 出在 Started flows 之后；凭据错误出在启动时 Starting flows 之前
  const clash = [nr('info', 'Stopping flows'), nr('info', 'Updated flows'), nr('info', 'Starting flows'), nr('info', 'Started flows'),
    nr('error', '[tcp in:listen on 1880] unable to listen on port 1880, error: Error: listen EADDRINUSE: address already in use :::1880')];
  const badCreds = [nr('warn', 'Error loading credentials: SyntaxError: Unexpected token \'\', "xx"... is not valid JSON'),
    nr('warn', 'Error loading flows: Error: Failed to decrypt credentials')];
  const start = [nr('info', 'Starting flows'), nr('info', 'Started flows')];

  assert.deepEqual(ids([...bootLog(), ...clash]), ['port-in-use']);
  assert.deepEqual(ids([...bootLog(), ...clash, nr('info', 'Stopping flows'), nr('info', 'Updated flows'), ...start]), [], '整体重新部署后不再冲突');
  assert.deepEqual(ids([...bootLog(), ...clash, nr('info', 'Stopping modified nodes'), nr('info', 'Starting modified nodes'), nr('info', 'Started modified nodes')]),
    ['port-in-use'], '只重启改过的节点时，冲突的节点没有重新监听，仍然算');
  assert.deepEqual(ids([...bootLog(), ...clash, nr('info', 'Stopping flows'), ...bootLog()]), [], '重启后没再报就是好了');

  assert.deepEqual(ids([...bootLog(), ...badCreds, ...start]), ['credentials-decrypt-failed']);
  assert.deepEqual(ids([...bootLog(), ...badCreds, ...start, nr('info', 'Stopping flows'), ...bootLog()]), [], '上一次启动的凭据错误不算');
});
