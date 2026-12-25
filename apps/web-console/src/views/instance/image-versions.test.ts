import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareImageTags, defaultUpgradeTag, sortImageTags } from './image-versions.ts';

const images = ['5.0.4-24-minimal', '4.1.13-22-minimal', '5.0.10-24-minimal'].map((tag) => ({ tag, present: true }));

test('按版本号比较，不按文字比较', () => {
  assert.ok(compareImageTags('5.0.10-24-minimal', '5.0.7-24-minimal') > 0);
  assert.ok(compareImageTags('4.1.13-22-minimal', '5.0.4-24-minimal') < 0);
  assert.equal(compareImageTags('5.0.7-24-minimal', '5.0.7-24-minimal'), 0);
  assert.deepEqual(sortImageTags(images).map((image) => image.tag), ['5.0.10-24-minimal', '5.0.4-24-minimal', '4.1.13-22-minimal']);
});

test('默认选更新的版本，没有更新的版本时不选，不会默认降级', () => {
  assert.equal(defaultUpgradeTag(images, '5.0.7-24-minimal'), '5.0.10-24-minimal');
  assert.equal(defaultUpgradeTag(images, '5.0.10-24-minimal'), null);
  assert.equal(defaultUpgradeTag([{ tag: '5.0.10-24-minimal', present: false }, ...images.slice(0, 2)], '5.0.7-24-minimal'), null);
});
