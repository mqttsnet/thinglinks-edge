import { test } from 'node:test';
import assert from 'node:assert/strict';
import { available, percent, sectionNotice, healthLabel, orderedInstances } from './format.ts';
import type { DashboardInstances } from '../../api/dashboard-types.ts';
import { setLocale } from '../../i18n/index.ts';

test('unknown and forbidden data never becomes zero or healthy, even if a response includes data', () => {
  assert.equal(percent(null), '未知');
  assert.equal(available({ state: 'forbidden', data: { active: 7 }, updatedAt: null, error: '' }), null);
  assert.equal(sectionNotice({ state: 'forbidden', data: null, updatedAt: null, error: '' }), '仅管理员可见');
  assert.equal(healthLabel('unknown'), '待确认');
});

test('known faults precede unknown, stopped and healthy instances without changing source order', () => {
  const items = [
    { id: 'ok', name: 'OK', state: 'running', running: true, health: 'healthy' },
    { id: 'off', name: 'Off', state: 'exited', running: false, health: 'stopped' },
    { id: 'bad', name: 'Bad', state: 'running', running: true, health: 'down' },
    { id: 'unknown', name: 'Unknown', state: 'running', running: true, health: 'unknown' },
  ] satisfies DashboardInstances['items'];
  assert.deepEqual(orderedInstances(items).map((item) => item.id), ['bad', 'unknown', 'off', 'ok']);
  assert.equal(items[0]?.id, 'ok');
});

test('English locale translates labels without turning unknown into a value', () => {
  setLocale('en-US');
  try {
    assert.equal(percent(null), 'Unknown');
    assert.equal(healthLabel('unknown'), 'Unconfirmed');
    assert.equal(sectionNotice({ state: 'forbidden', data: null, updatedAt: null, error: '' }), 'Visible to administrators only');
  } finally {
    setLocale('zh-CN');
  }
});
