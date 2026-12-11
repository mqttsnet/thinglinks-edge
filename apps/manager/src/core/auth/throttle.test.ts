import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FailureCounter } from './throttle.ts';

const limit = { max: 3, lockMs: 60_000 };

test('预占把在途的尝试算进上限', () => {
  const c = new FailureCounter();
  assert.equal(c.begin('k', 3, 0), true);
  assert.equal(c.begin('k', 3, 0), true);
  assert.equal(c.begin('k', 3, 0), true);
  assert.equal(c.begin('k', 3, 0), false, '三次都还没出结果时第四次不放行');
  c.end('k', 'failed', limit, 1);
  c.end('k', 'failed', limit, 1);
  c.end('k', 'failed', limit, 1);
  assert.equal(c.remaining('k', 2), 60_000 - 1);
});

test('aborted 不计数，passed 之后没有残留', () => {
  const c = new FailureCounter();
  c.begin('k', 3, 0); c.end('k', 'aborted', limit, 0);
  c.begin('k', 3, 0); c.end('k', 'passed', limit, 0);
  assert.equal(c.size, 0);
});

test('锁定期内的失败不顺延锁定', () => {
  const c = new FailureCounter();
  for (let i = 0; i < 3; i += 1) c.fail('k', limit, 0);
  c.fail('k', limit, 50_000);
  assert.equal(c.remaining('k', 60_000), 0);
});

test('表满时先丢没锁的，再丢最快解锁的，新失败一定落账', () => {
  const c = new FailureCounter({ capacity: 3 });
  c.fail('free', limit, 0);
  for (const key of ['a', 'b']) for (let i = 0; i < 3; i += 1) c.fail(key, limit, key === 'a' ? 0 : 10);
  for (let i = 0; i < 3; i += 1) c.fail('new', limit, 20);
  assert.equal(c.remaining('new', 21) > 0, true, '新键被锁');
  assert.equal(c.remaining('free', 21), 0);
  assert.equal(c.size, 3);
  for (let i = 0; i < 3; i += 1) c.fail('newer', limit, 30);
  assert.equal(c.remaining('newer', 31) > 0, true);
  assert.equal(c.remaining('a', 31), 0, '最快解锁的 a 被挤掉');
  assert.equal(c.remaining('b', 31) > 0, true);
});

test('计数窗口过期后重新计', () => {
  const c = new FailureCounter({ windowMs: 1_000 });
  c.fail('k', limit, 0); c.fail('k', limit, 0);
  c.fail('k', limit, 2_000);
  assert.equal(c.remaining('k', 2_001), 0, '窗口过了，前两次不再算');
});
