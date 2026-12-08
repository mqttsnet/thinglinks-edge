import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changesFrom, actionLabel, resultLabel } from './audit-format.ts';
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
