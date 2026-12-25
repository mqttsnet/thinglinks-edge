import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerText } from './server-text.ts';

const text = createServerText({
  '端口': 'Port', '从站地址': 'Slave address', '，请重试': ', try again',
  '{0}应为 {1}–{2} 的整数': '{0} must be an integer from {1} to {2}',
  '读取 {0} 失败{1}': 'Failed to read {0}{1}',
  '{0}：{1}': '{0}: {1}', '连接被拒绝': 'connection refused', '设备没有应答': 'The device did not answer',
  '收到 {1} 条，共 {0} 条': '{1} of {0} received',
});

test('整句直接对应；没有译文的原样返回；英文和数据不变', () => {
  assert.equal(text('端口'), 'Port');
  assert.equal(text('没有收录的句子'), '没有收录的句子');
  assert.equal(text('ECONNREFUSED 10.0.0.1:502'), 'ECONNREFUSED 10.0.0.1:502');
  assert.equal(text(''), '');
});

test('带值的句子按位置填回，填进去的文字也会转换', () => {
  assert.equal(text('从站地址应为 1–247 的整数'), 'Slave address must be an integer from 1 to 247');
  assert.equal(text('读取 plc-1 失败，请重试'), 'Failed to read plc-1, try again');
  assert.equal(text('读取 plc-1 失败'), 'Failed to read plc-1');
  assert.equal(text('收到 3 条，共 9 条'), '3 of 9 received');
});

test('固定文字多的写法优先，宽泛的写法只在最后使用', () => {
  assert.equal(text('端口：连接被拒绝'), 'Port: connection refused');
  assert.equal(text('一号泵：端口应为 1–2 的整数'), '一号泵: Port must be an integer from 1 to 2');
});

test('多条提示拼在一起时逐段转换，用户自己的名称保留', () => {
  assert.equal(text('设备没有应答；连接被拒绝'), 'The device did not answer; connection refused');
  assert.equal(text('端口、从站地址'), 'Port, Slave address');
  assert.equal(text('从站地址 / 端口应为 1–2 的整数'), 'Slave address / Port must be an integer from 1 to 2');
  assert.equal(text('设备没有应答。'), 'The device did not answer.');
});

test('原文里的正则字符和替换符不起作用', () => {
  const special = createServerText({ '匹配 (a+b)? {0}': 'match (a+b)? {0}' });
  assert.equal(special('匹配 (a+b)? $& $1'), 'match (a+b)? $& $1');
});
