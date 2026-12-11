import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsDraft } from './draft-state.ts';

test('refresh updates actual values while preserving a dirty draft and original revision', () => {
 const draft=createSettingsDraft<{limit:number}>();
 draft.receive({limit:10},1); draft.value.value={limit:20};
 draft.receive({limit:30},2);
 assert.deepEqual(draft.value.value,{limit:20});assert.equal(draft.revision.value,1);assert.equal(draft.remoteRevision.value,2);assert.equal(draft.conflict.value,true);
 draft.discard();assert.deepEqual(draft.value.value,{limit:30});assert.equal(draft.dirty.value,false);assert.equal(draft.revision.value,2);
});

test('late responses cannot overwrite a newer save result or revive an unmounted panel', () => {
 const draft=createSettingsDraft<{limit:number}>();const first=draft.begin();const second=draft.begin();
 assert.equal(draft.receive({limit:2},2,second),true);assert.equal(draft.receive({limit:1},1,first),false);
 draft.dispose();assert.equal(draft.receive({limit:3},3,second),false);
});
