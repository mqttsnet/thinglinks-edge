import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLocale, formatInstant, interpolate, parseServerTime, resolveTimeZone, translate, availableTimeZones,
  type Dictionary,
} from './core.ts';

const dicts: Record<'zh-CN' | 'en-US', Dictionary> = {
  'zh-CN': { nav: { dashboard: '仪表盘', only: '仅中文' }, greet: '你好，{name}' },
  'en-US': { nav: { dashboard: 'Dashboard' }, greet: 'Hello, {name}' },
};

test('translate looks up nested keys, falls back to the source language, then to the key itself', () => {
  assert.equal(translate(dicts, 'en-US', 'nav.dashboard'), 'Dashboard');
  assert.equal(translate(dicts, 'en-US', 'nav.only'), '仅中文');
  assert.equal(translate(dicts, 'en-US', 'nav.missing'), 'nav.missing');
  assert.equal(translate(dicts, 'zh-CN', 'greet', { name: 'admin' }), '你好，admin');
});

test('interpolation keeps unknown placeholders visible instead of printing undefined', () => {
  assert.equal(interpolate('{a} / {b}', { a: 1 }), '1 / {b}');
  assert.equal(interpolate('no params'), 'no params');
});

test('locale detection prefers the saved choice, then any Chinese or English browser language', () => {
  assert.equal(detectLocale('en-US', ['zh-CN']), 'en-US');
  assert.equal(detectLocale(null, ['zh-TW', 'en']), 'zh-CN');
  assert.equal(detectLocale(null, ['de-DE', 'en-GB']), 'en-US');
  assert.equal(detectLocale('fr', ['fr-FR']), 'zh-CN');
});

test('server timestamps without a zone are SQLite UTC, ISO strings keep their own zone', () => {
  assert.equal(parseServerTime('2026-08-27 17:31:26')?.toISOString(), '2026-08-27T17:31:26.000Z');
  assert.equal(parseServerTime('2026-08-28T01:31:26.000Z')?.toISOString(), '2026-08-28T01:31:26.000Z');
  assert.equal(parseServerTime('not a time'), null);
  assert.equal(parseServerTime(''), null);
  assert.equal(parseServerTime(null), null);
});

test('the same instant is shown in the chosen zone and language, always on a 24-hour clock', () => {
  const instant = new Date('2026-08-27T17:31:26.000Z');
  assert.equal(formatInstant(instant, 'zh-CN', 'Asia/Shanghai'), '2026/08/28 01:31:26');
  assert.equal(formatInstant(instant, 'en-US', 'UTC'), '08/27/2026, 17:31:26');
  assert.equal(formatInstant(instant, 'en-US', 'America/New_York', 'clock'), '13:31');
  assert.equal(formatInstant(instant, 'zh-CN', 'Asia/Shanghai', 'date'), '2026/08/28');
});

test('time zone preference resolves to the gateway zone, an explicit zone, or the browser', () => {
  assert.equal(resolveTimeZone('browser', 'Asia/Shanghai'), undefined);
  assert.equal(resolveTimeZone('gateway', 'Asia/Shanghai'), 'Asia/Shanghai');
  assert.equal(resolveTimeZone('gateway', undefined), undefined);
  assert.equal(resolveTimeZone('Europe/Berlin', 'Asia/Shanghai'), 'Europe/Berlin');
  assert.equal(resolveTimeZone('Not/AZone', 'Asia/Shanghai'), undefined);
  assert.ok(availableTimeZones().includes('UTC'));
});
