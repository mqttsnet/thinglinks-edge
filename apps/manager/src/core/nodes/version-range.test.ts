import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickApprovedVersion } from './version-range.ts';

const published = ['5.62.1', '5.60.2', '5.60.1', '6.0.0-beta.1', '5.9.0'];

test('下载的版本符合批准的范围，不会拿到更新但没批准的版本', () => {
  assert.equal(pickApprovedVersion(published, '5.60.2'), '5.60.2');
  assert.equal(pickApprovedVersion(published, '~5.60.0'), '5.60.2');
  assert.equal(pickApprovedVersion(published, '5.x'), '5.62.1');
});

test('不限版本时取最高的正式版', () => {
  assert.equal(pickApprovedVersion(published, undefined), '5.62.1');
});

test('没有符合的版本时说明原因', () => {
  assert.throws(() => pickApprovedVersion(published, '7.x'), /没有符合 7\.x 的版本/);
  assert.throws(() => pickApprovedVersion([], undefined), /没有可用版本/);
  assert.throws(() => pickApprovedVersion(['1.0.0-rc.1'], undefined), /预发布/);
});
