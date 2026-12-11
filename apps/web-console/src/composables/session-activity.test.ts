import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActivityReporter } from './session-activity.ts';

test('only trusted visible authenticated interaction renews, throttled without an idle timer', async () => {
  let now = 0; let active = true; let visible = true; let calls = 0;
  const reporter = createActivityReporter({ now: () => now, active: () => active, visible: () => visible,
    report: async () => { calls++; }, onExpired: () => {} });
  await reporter({ isTrusted: false }); assert.equal(calls, 0);
  visible = false; await reporter({ isTrusted: true }); assert.equal(calls, 0);
  visible = true; active = false; await reporter({ isTrusted: true }); assert.equal(calls, 0);
  active = true; await reporter({ isTrusted: true }); assert.equal(calls, 1);
  now = 29_999; await reporter({ isTrusted: true }); assert.equal(calls, 1);
  now = 30_000; await reporter({ isTrusted: true }); assert.equal(calls, 2);
  now = 900_000; assert.equal(calls, 2, 'time passing alone does not issue a renewal');
});

test('concurrent interactions do not duplicate requests and expired session is reported', async () => {
  let release!: () => void; let calls = 0; let expired = 0;
  const reporter = createActivityReporter({ now: () => 1, active: () => true, visible: () => true,
    report: async () => { calls++; await new Promise<void>(r => { release = r; }); throw { status: 401 }; },
    onExpired: () => { expired++; } });
  const pending = reporter({ isTrusted: true }); await reporter({ isTrusted: true });
  assert.equal(calls, 1); release(); await pending; assert.equal(expired, 1);
});
