import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SecurityDraft } from './security-draft.ts';
import type { SystemSettings } from '../../../api/types.ts';

const initial: SystemSettings = { sessionIdleMin: 480, loginMaxFailures: 5, loginLockMin: 5,
  require2fa: false, updateCheckEnabled: true, updatedAt: '', updatedBy: '', revision: 'a' };

test('refresh retains edits and the original revision; rebase preserves only intentional changes', () => {
  const draft = new SecurityDraft(); draft.receive(initial);
  draft.form.sessionIdleMin = 30;
  draft.receive({ ...initial, loginLockMin: 9, revision: 'b' });
  assert.equal(draft.dirty, true); assert.equal(draft.form.sessionIdleMin, 30);
  assert.equal(draft.baseline?.revision, 'a'); assert.equal(draft.hasConflict, true);
  assert.deepEqual(draft.conflicts.map(row => row.key), ['loginLockMin']);
  draft.rebase();
  assert.equal(draft.form.sessionIdleMin, 30); assert.equal(draft.form.loginLockMin, 9);
  assert.equal(draft.baseline?.revision, 'b'); assert.equal(draft.dirty, true);
  assert.equal(draft.hasConflict, false);
});

test('clean refresh adopts latest values; explicit discard is the only refresh path dropping edits', () => {
  const draft = new SecurityDraft(); draft.receive(initial);
  draft.receive({ ...initial, loginLockMin: 9, revision: 'b' });
  assert.equal(draft.form.loginLockMin, 9); assert.equal(draft.dirty, false);
  draft.form.loginLockMin = 10; draft.discard();
  assert.equal(draft.form.loginLockMin, 9); assert.equal(draft.dirty, false);
});
