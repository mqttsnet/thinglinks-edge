import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NAV_GROUPS, breadcrumbFor } from './navigation.ts';

test('导航页面的位置显示为「分组 / 页面」', () => {
  assert.deepEqual(breadcrumbFor(NAV_GROUPS, 'instances'), [{ title: 'nav.groups.run' }, { title: 'nav.instances' }]);
  assert.deepEqual(breadcrumbFor(NAV_GROUPS, 'audit'), [{ title: 'nav.groups.system' }, { title: 'nav.audit' }]);
  assert.deepEqual(breadcrumbFor(NAV_GROUPS, 'agents'), [{ title: 'nav.groups.connect' }, { title: 'nav.agents' }]);
  assert.deepEqual(breadcrumbFor(NAV_GROUPS, 'alarms'), [{ title: 'nav.groups.run' }, { title: 'nav.alarms' }]);
});

test('实例日志挂在实例下，并能点回实例列表', () => {
  assert.deepEqual(breadcrumbFor(NAV_GROUPS, 'logs'), [
    { title: 'nav.groups.run' },
    { title: 'nav.instances', name: 'instances' },
    { title: 'nav.logs' },
  ]);
});

test('不在导航里的页面只显示自身名称或不显示', () => {
  assert.deepEqual(breadcrumbFor(NAV_GROUPS, 'about'), [{ title: 'nav.about' }]);
  assert.deepEqual(breadcrumbFor(NAV_GROUPS, 'login'), []);
  assert.deepEqual(breadcrumbFor(NAV_GROUPS, undefined), []);
});

test('每个导航文案键在中英文里都有译文', async () => {
  const { setLocale, t } = await import('../i18n/index.ts');
  const keys = [...NAV_GROUPS.flatMap((g) => [g.label, ...g.items.map((i) => i.title)]), 'nav.logs', 'nav.about'] as const;
  for (const locale of ['zh-CN', 'en-US'] as const) {
    setLocale(locale);
    for (const key of keys) assert.notEqual(t(key), key, `${locale} 缺少 ${key}`);
  }
  setLocale('zh-CN');
});
