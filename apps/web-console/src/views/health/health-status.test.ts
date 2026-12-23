import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquisitionLabel, failingDevicesLabel, instanceUptimeLabel } from './health-status.ts';
import { setLocale } from '../../i18n/index.ts';

const base = (state: string, running: boolean, startedAt: string | null) => ({
  container: { state, running, restartCount: 0, startedAt, cpuPercent: null, memUsedMb: null, memLimitMb: null },
});

test('健康页不把已停止实例的旧 startedAt 当成连续运行', () => {
  assert.equal(instanceUptimeLabel(base('exited', false, '2020-01-01T00:00:00Z'), Date.now()), '实例已停止');
  assert.equal(instanceUptimeLabel(base('paused', false, '2020-01-01T00:00:00Z'), Date.now()), '实例已暂停');
  assert.equal(instanceUptimeLabel(base('unknown', false, '2020-01-01T00:00:00Z'), Date.now()), '实例未运行');
});

test('运行实例显示连续运行时长并处理缺失时间', () => {
  const now = Date.parse('2026-10-11T00:00:00Z');
  assert.equal(instanceUptimeLabel(base('running', true, '2026-10-10T23:30:00Z'), now), '连续运行 30 分钟');
  assert.equal(instanceUptimeLabel(base('running', true, null), now), '运行时间待确认');
});

test('英文界面下运行时长与停止状态使用英文', () => {
  const now = Date.parse('2026-10-11T00:00:00Z');
  setLocale('en-US');
  try {
    assert.equal(instanceUptimeLabel(base('exited', false, '2020-01-01T00:00:00Z'), now), 'Instance stopped');
    assert.equal(instanceUptimeLabel(base('running', true, '2026-10-09T22:30:00Z'), now), 'Up 1 d 1 h');
  } finally {
    setLocale('zh-CN');
  }
});

test('acquisition row counts devices that deliver no data and names a bounded list', () => {
  assert.equal(acquisitionLabel({ devices: 0, failing: 0, failingDevices: [] }), '没有');
  assert.equal(acquisitionLabel({ devices: 5, failing: 0, failingDevices: [] }), '5 台正常');
  assert.equal(acquisitionLabel({ devices: 5, failing: 2, failingDevices: ['meter-1', 'plc-2'] }), '2 / 5 台异常');
  assert.equal(failingDevicesLabel({ devices: 5, failing: 2, failingDevices: ['meter-1', 'plc-2'] }), '读不到数据的设备：meter-1、plc-2');
  assert.equal(failingDevicesLabel({ devices: 30, failing: 12, failingDevices: ['a', 'b'] }), '读不到数据的设备：a、b 等 12 台');
});
