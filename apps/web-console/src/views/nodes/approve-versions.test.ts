import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultVersion, versionChoices } from './approve-versions.ts';

const published = [{ version: '5.62.1', date: '2026-11-01' }, { version: '5.60.2', date: '2026-08-01' }];

test('离线主机查不到节点源时，本地库里的版本仍然可选，并默认选中', () => {
  const known = { versions: [], local: ['5.60.1', '5.60.2'] };
  assert.deepEqual(versionChoices(known).map((item) => [item.version, item.local]), [['5.60.2', true], ['5.60.1', true]]);
  assert.equal(defaultVersion(known), '5.60.2');
});

test('默认选模板使用的版本，不会变成源里最新的版本', () => {
  const known = { versions: published, local: [], recommended: '5.60.2' };
  assert.equal(defaultVersion(known), '5.60.2');
  assert.deepEqual(versionChoices(known).map((item) => item.recommended), [false, true]);
});

test('从已安装或本地库的条目批准时，选中那个版本', () => {
  assert.equal(defaultVersion({ versions: published, local: ['5.60.2'], recommended: '5.60.2' }, '5.59.0'), '5.59.0');
});

test('什么都不知道时留空，由用户自己选', () => {
  assert.equal(defaultVersion({ versions: published, local: [] }), null);
});

test('版本很多时，模板使用的和本地库已有的旧版本也能选到', () => {
  const versions = Array.from({ length: 80 }, (_, index) => ({ version: `1.${80 - index}.0`, date: '' }));
  const choices = versionChoices({ versions, local: ['1.3.0'], recommended: '1.2.0' });
  assert.equal(choices.length, 62);
  assert.ok(choices.some((item) => item.version === '1.3.0' && item.local) && choices.some((item) => item.version === '1.2.0' && item.recommended));
});
