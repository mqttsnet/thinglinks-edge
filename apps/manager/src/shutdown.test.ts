import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stopOnSignals } from './shutdown.ts';

function harness(close: () => Promise<unknown>, graceMs = 50) {
  const handlers = new Map<string, () => void>();
  const exits: number[] = [];
  let closes = 0;
  stopOnSignals({ close: () => { closes++; return close(); } }, {
    graceMs, exit: (code) => { exits.push(code); }, on: (signal, handler) => { handlers.set(signal, handler); }, log: () => {},
  });
  return { handlers, exits, closes: () => closes };
}

test('SIGTERM and SIGINT run the server close hooks once, then exit 0', async () => {
  const h = harness(async () => {});
  assert.deepEqual([...h.handlers.keys()].sort(), ['SIGINT', 'SIGTERM']);
  h.handlers.get('SIGTERM')!();
  h.handlers.get('SIGINT')!();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.closes(), 1, '第二个信号不再关一遍');
  assert.deepEqual(h.exits, [0]);
});

test('a close that hangs past the grace period exits 1 instead of waiting for SIGKILL', async () => {
  const h = harness(() => new Promise(() => {}), 20);
  h.handlers.get('SIGTERM')!();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(h.exits, [1]);
});

test('a failing close exits 1', async () => {
  const h = harness(async () => { throw new Error('boom'); });
  h.handlers.get('SIGTERM')!();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(h.exits, [1]);
});
