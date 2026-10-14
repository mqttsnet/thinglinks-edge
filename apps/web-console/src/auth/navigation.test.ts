import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loginDestination, safeReturnPath } from './navigation.ts';

test('normal login lands on the dashboard and preserves local editor and instance deep links', () => {
  assert.equal(loginDestination(undefined), '/dashboard');
  for (const path of ['/instances?editor=line-1', '/instances/line-1/logs', '/settings?tab=data', '/field#device']) {
    assert.equal(loginDestination(path), path);
  }
});

test('redirect rejects external, ambiguous, encoded and recursive login locations', () => {
  for (const path of ['//evil.invalid', 'https://evil.invalid', '/\\evil.invalid', '/%2fevil.invalid', '/%252fevil.invalid', '/%5cevil.invalid', '/\nevil', '/%0aevil', '/login?redirect=/field', '/LOGIN', '/LoGiN/', ['/field', '//evil'], ' /field', '/%E0%A4%A', '/foo/../login', '/foo/%2e%2e/login']) {
    assert.equal(safeReturnPath(path), null, String(path));
  }
});

test('a safe encoded local query remains intact and root resolves to dashboard', () => {
  assert.equal(safeReturnPath('/instances?editor=part%20one'), '/instances?editor=part%20one');
  assert.equal(loginDestination('/'), '/dashboard');
});
