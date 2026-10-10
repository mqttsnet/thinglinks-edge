import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsPermissions } from './settings-permissions.ts';

test('failed permission reads are unknown, then an explicit retry restores the admin tabs', async () => {
  let permission: { actions: string[] } | null = null; let attempts = 0;
  const state = createSettingsPermissions({ read: () => permission, load: async () => {
    attempts++; if (attempts > 1) permission = { actions: ['system:view', 'system:manage'] };
  } });
  assert.equal(state.canManage.value, false);
  await state.refresh();
  assert.equal(state.unknown.value, true); assert.equal(state.canManage.value, false);
  await state.refresh();
  assert.equal(state.unknown.value, false); assert.equal(state.canManage.value, true);
});

test('a successful non-admin read is a known denial and never mounts operations alerts', async () => {
  const state = createSettingsPermissions({ read: () => ({ actions: ['system:view'] }), load: async () => {} });
  assert.equal(state.canManage.value, false, 'cached grants are not used before the page check completes');
  await state.refresh();
  assert.equal(state.unknown.value, false); assert.equal(state.canManage.value, false);
});

test('failed refresh cannot use a stale grant and concurrent retry clicks share the request', async () => {
  let release!: () => void; let calls = 0;
  const state = createSettingsPermissions({ read: () => ({ actions: ['system:manage'] }), load: async () => {
    calls++; await new Promise<void>(resolve => { release = resolve; }); throw new Error('network unavailable');
  } });
  const first = state.refresh(); const second = state.refresh();
  await Promise.resolve();
  assert.equal(calls, 1); assert.equal(state.loading.value, true); assert.equal(state.canManage.value, false);
  release(); await Promise.all([first, second]);
  assert.equal(state.unknown.value, true); assert.equal(state.canManage.value, false);
});
