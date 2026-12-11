import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localTime } from './datetime.ts';
import { setLocale, setTimeZonePreference } from '../i18n/index.ts';

// 断言里写死东八区的结果，所以先钉住时区；跑测试的机器时区不该影响结论
process.env.TZ = 'Asia/Shanghai';
setLocale('zh-CN');
setTimeZonePreference('browser');

test('SQLite 的无时区时间戳按 UTC 解析，不是本地', () => {
  // datetime('now') 存的是 UTC。当成本地会得到 2026/8/27 17:31:26 —— 差 8 小时，
  // 而且格式完全正常，不对着真实时间看根本发现不了
  assert.equal(localTime('2026-08-27 17:31:26'), '2026/08/28 01:31:26');
});

test('带 Z 的 ISO 串照常处理', () => {
  assert.equal(localTime('2026-08-28T01:31:26.000Z'), '2026/08/28 09:31:26');
});

test('空值给破折号而不是 Invalid Date', () => {
  for (const v of ['', null, undefined]) assert.equal(localTime(v), '—');
});

test('解析不出来时原样回显，保住原始信息', () => {
  assert.equal(localTime('不是时间'), '不是时间');
});

test('显示时区与界面语言切换后，同一时刻按新的时区和语言输出', () => {
  setTimeZonePreference('UTC');
  setLocale('en-US');
  try {
    assert.equal(localTime('2026-08-27 17:31:26'), '08/27/2026, 17:31:26');
  } finally {
    setLocale('zh-CN');
    setTimeZonePreference('browser');
  }
});
