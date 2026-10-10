import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changesFrom, actionLabel, resultLabel } from './audit-format.ts';
test('structured changes display only modified fields and safely handle missing/legacy details',()=>{
 assert.deepEqual(changesFrom('{"before":{"count":1,"enabled":true},"after":{"count":2,"enabled":true}}'),[{field:'count',before:'1',after:'2'}]);
 assert.deepEqual(changesFrom('legacy log'),[]);assert.deepEqual(changesFrom('{"after":{}}'),[]);
 assert.equal(resultLabel('unknown'),'结果未知');assert.equal(resultLabel('accepted'),'已受理');
 assert.equal(actionLabel('editor.post.flows'),'编辑器部署流程');
});
