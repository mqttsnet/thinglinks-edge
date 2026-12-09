import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changesFrom, actionLabel, resultLabel, sourceLabel, moduleLabel, sourceOptions, moduleOptions } from './audit-format.ts';
import { setLocale } from '../../i18n/index.ts';
test('structured changes display only modified fields and safely handle missing/legacy details',()=>{
 assert.deepEqual(changesFrom('{"before":{"count":1,"enabled":true},"after":{"count":2,"enabled":true}}'),[{field:'count',before:'1',after:'2'}]);
 assert.deepEqual(changesFrom('legacy log'),[]);assert.deepEqual(changesFrom('{"after":{}}'),[]);
 assert.equal(resultLabel('unknown'),'结果未知');assert.equal(resultLabel('accepted'),'已受理');
 assert.equal(actionLabel('editor.post.flows'),'编辑器部署流程');
});
test('labels follow the interface language and unknown codes stay as-is',()=>{
 try {
  setLocale('en-US');
  assert.equal(resultLabel('unknown'),'Result unknown');
  assert.equal(actionLabel('editor.post.flows'),'Deploy flows in editor');
  assert.equal(actionLabel('POST /api/instances/:id/start'),'Start instance');
  assert.equal(actionLabel('toString'),'toString');
  assert.deepEqual(changesFrom('{"before":{"enabled":false},"after":{"enabled":true}}'),[{field:'Enabled',before:'Off',after:'On'}]);
 } finally { setLocale('zh-CN'); }
});
test('agent calls have their own source, module and action labels in both languages',()=>{
 assert.equal(sourceLabel('agent'),'AI Agent（MCP）');assert.equal(moduleLabel('agents'),'Agent 接入');
 assert.equal(actionLabel('mcp.tools/call'),'Agent 调用只读工具');assert.equal(actionLabel('agent-token-revoke'),'吊销 Agent 令牌');
 assert.equal(actionLabel('mcp.prompts/get'),'Agent 读取提示词模板');assert.equal(actionLabel('mcp.completion/complete'),'Agent 补全提示词参数');
 assert.ok(sourceOptions().some(o=>o.value==='agent'));assert.ok(moduleOptions().some(o=>o.value==='agents'));
 try {
  setLocale('en-US');
  assert.equal(sourceLabel('agent'),'AI agent (MCP)');assert.equal(actionLabel('mcp.auth-rejected'),'Agent token rejected');
  assert.equal(actionLabel('mcp.prompts/get'),'Agent fetched a prompt template');assert.equal(actionLabel('mcp.completion/complete'),'Agent completed a prompt argument');
 } finally { setLocale('zh-CN'); }
});
test('point alarm records have their own module and action labels in both languages',()=>{
 assert.equal(moduleLabel('alarms'),'点位告警');assert.equal(actionLabel('point-alarm-ack'),'确认点位告警');assert.equal(actionLabel('alarm-webhook-update'),'修改告警 Webhook');
 assert.ok(moduleOptions().some(o=>o.value==='alarms'));
 assert.equal(actionLabel('point-rule-relearn'),'重新学习异常检测基线');assert.equal(actionLabel('POST /api/alarms/anomaly/enable'),'为设备开启异常检测');
 try {
  setLocale('en-US');
  assert.equal(moduleLabel('alarms'),'Point alarms');assert.equal(actionLabel('point-rule-create'),'Create alarm rule');assert.equal(actionLabel('device-identity-grant'),'Grant device code');assert.equal(actionLabel('DELETE /api/device-identities/:nodeId/instances/:instanceId'),'Revoke device code grant');
  assert.equal(actionLabel('POST /api/alarms/rules/:id/relearn'),'Relearn anomaly baseline');
 } finally { setLocale('zh-CN'); }
});
