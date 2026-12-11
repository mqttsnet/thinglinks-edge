import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { buildDlt645Plan } from './dlt645-address.ts';
import { dlt645PollScript, dlt645ReadFrame, dlt645Requests, DLT645_POLL_FINALIZE, DLT645_POLL_INITIALIZE } from './dlt645-poll.ts';

const ADDRESS = '123456789012';
const point = (source: string, property: string) => ({ source, property, dataType: 'number', scale: 1, offset: 0 });
const pairs = (hex: string) => hex.match(/../g)!.map(pair => parseInt(pair, 16));
/** A meter or serial-server frame: address and DI low byte first, data +0x33, checksum over 68..data. */
function frame(control: number, data: number[], address = ADDRESS, preamble = 0) {
  const body = [0x68, ...pairs(address).reverse(), 0x68, control, data.length, ...data.map(byte => (byte + 0x33) & 0xff)];
  return Buffer.from([...Array(preamble).fill(0xfe), ...body, body.reduce((sum, byte) => sum + byte, 0) & 0xff, 0x16]);
}
const di = (value: string) => pairs(value).reverse();
const bcd = (digits: string, negative = false) => { const bytes = pairs(digits).reverse(); if (negative) bytes[bytes.length - 1]! |= 0x80; return bytes; };
const answer = (item: string, value: number[], address = ADDRESS) => frame(0x91, [...di(item), ...value], address);

test('read frames match the published DL/T 645-2007 layout', () => {
  assert.equal(dlt645ReadFrame('AAAAAAAAAAAA', '00010000', 4), 'fefefefe68aaaaaaaaaaaa68110433333433ae16');
  assert.equal(dlt645ReadFrame(ADDRESS, '02010100', 0), frame(0x11, di('02010100')).toString('hex'));
  assert.throws(() => dlt645PollScript({ timeoutMs: 50, address: ADDRESS, requests: [] }), /超时/);
  assert.throws(() => dlt645PollScript({ timeoutMs: 1000, address: ADDRESS, requests: [] }), /至少/);
});

function harness(sources: string[], address = ADDRESS, version: '2007' | '1997' = '2007') {
  const plan = buildDlt645Plan(sources.map((source, i) => point(source, `p${i}`)), 't', version);
  const script = dlt645PollScript({ timeoutMs: 1000, address, requests: dlt645Requests(plan, address, 4, version), version });
  const timers = new Map<number, () => void>(); let nextTimer = 1;
  const errors: string[] = [], sent: unknown[] = [], statuses: string[] = [];
  const context = createContext({
    Buffer, setTimeout: (fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    node: { error: (text: string) => errors.push(text), send: (out: unknown) => sent.push(out), status: (s: { text?: string }) => statuses.push(String(s.text ?? '')) },
  });
  runInContext(`(function(){${DLT645_POLL_INITIALIZE}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${script}})(msg)`, context); };
  const fire = () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); };
  return { plan, run, fire, timers, errors, sent, statuses, context, poll: () => run({ _tleDlt645Poll: true }) };
}
const requestDi = (out: unknown) => {
  const bytes = ((out as unknown[])[0] as { payload: Buffer }).payload;
  const start = bytes.indexOf(0x68);
  return [...bytes.subarray(start + 10, start + 14)].map(byte => ((byte - 0x33) & 0xff).toString(16).padStart(2, '0')).reverse().join('').toUpperCase();
};

test('one request at a time: preamble, split delivery, serial echo and signed BCD values form one sample', () => {
  const h = harness(['00010000', '02010100', '02020100', '02060000']);
  const first = h.poll();
  assert.equal(requestDi(first), '00010000');
  assert.ok((first[0].payload as Buffer).subarray(0, 4).equals(Buffer.from([0xfe, 0xfe, 0xfe, 0xfe])));
  assert.equal(h.poll(), null, 'a tick during a round is skipped, never queued');
  assert.equal(h.run({ payload: frame(0x11, di('00010000')) }), null, 'a serial server echoing the request is ignored');
  const energy = Buffer.concat([Buffer.from([0xfe, 0xfe]), answer('00010000', bcd('12345678'))]);
  assert.equal(h.run({ payload: energy.subarray(0, 7) }), null);
  const second = h.run({ payload: energy.subarray(7) });
  assert.equal(requestDi(second), '02010100');
  assert.equal(requestDi(h.run({ payload: answer('02010100', bcd('2201')) })), '02020100');
  assert.equal(requestDi(h.run({ payload: answer('02020100', bcd('001234', true)) })), '02060000');
  const done = h.run({ payload: answer('02060000', bcd('0987')) });
  assert.deepEqual(JSON.parse(JSON.stringify(done)), [null, { payload: { raw_0: 123456.78, raw_1: 220.1, raw_2: -1.234, raw_3: 0.987 } }]);
  assert.deepEqual(h.errors, []); assert.equal(h.statuses.at(-1), '采集成功'); assert.equal(h.timers.size, 0);
});

test('meter error answers skip only their item and prove the meter is reachable', () => {
  const h = harness(['00010000', '02010100', '02800002', '02020100', '02030000']);
  h.poll();
  h.run({ payload: frame(0xd1, [0x02]) });
  h.run({ payload: answer('02010100', [0xcc, 0x22]) });
  h.run({ payload: frame(0xb1, [...di('02800002'), ...bcd('5000')]) });
  h.run({ payload: answer('02020100', bcd('1234')) });
  const done = h.run({ payload: answer('02030000', bcd('012345')) });
  assert.deepEqual(JSON.parse(JSON.stringify(done)), [null, { payload: { raw_4: 1.2345 } }]);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!, /^DLT645_ERROR: 4 个数据项读取失败：正向有功总电能 无请求数据；A相电压 不是有效的 BCD 数据；电网频率 电表要求分帧应答，暂不支持；A相电流 数据长度 2 字节，应为 3/);
  assert.match(h.statuses.at(-1)!, /4 个数据项失败/);
});

test('foreign addresses and stale identifiers are ignored until the timeout ends the round', () => {
  const h = harness(['00010000']);
  h.poll();
  assert.equal(h.run({ payload: answer('00010000', bcd('00000100'), '000000000099') }), null);
  assert.equal(h.run({ payload: answer('02010100', bcd('2201')) }), null);
  h.fire();
  assert.match(h.errors[0]!, /^DLT645_TIMEOUT: 正向有功总电能 在 1000 毫秒内无应答/);
  assert.deepEqual(JSON.parse(JSON.stringify(h.sent)), [[{ reset: true }, null]]);
  const next = h.poll();
  assert.equal(requestDi(next), '00010000', 'the next cycle starts again');
  assert.deepEqual(JSON.parse(JSON.stringify(h.run({ payload: answer('00010000', bcd('00000100')) }))), [null, { payload: { raw_0: 1 } }]);
});

test('the wildcard address accepts the answering meter', () => {
  const h = harness(['02800002'], 'AAAAAAAAAAAA');
  h.poll();
  assert.deepEqual(JSON.parse(JSON.stringify(h.run({ payload: answer('02800002', bcd('5001')) }))), [null, { payload: { raw_0: 50.01 } }]);
});

test('bad checksums, wrong protocols, device close and socket errors end the round', () => {
  for (const [label, msg, pattern] of [
    ['checksum', { payload: Buffer.from(answer('00010000', bcd('00000100')).map((byte, i, all) => i === all.length - 2 ? byte ^ 1 : byte)) }, /^DLT645_RESPONSE: .*校验/],
    ['garbage', { payload: Buffer.from('HELLO') }, /^DLT645_RESPONSE: .*波特率/],
    ['end mark', { payload: Buffer.from(answer('00010000', bcd('00000100')).map((byte, i, all) => i === all.length - 1 ? 0x17 : byte)) }, /^DLT645_RESPONSE: /],
    ['close', { status: { source: { id: 'transport', type: 'tcp request' }, fill: 'grey', shape: 'ring', text: 'closed' } }, /^DLT645_CONNECT_FAILED: /],
    ['error', { error: { message: 'connect ECONNREFUSED' } }, /^DLT645_CONNECT_FAILED: connect ECONNREFUSED/],
  ] as const) {
    const h = harness(['00010000']);
    h.poll();
    const out = h.run(msg as Record<string, unknown>);
    assert.match(h.errors[0] ?? '', pattern, label);
    assert.equal(h.timers.size, 0, label);
    if (label === 'close') assert.equal(out, null, 'a closed socket is not reset');
    else assert.deepEqual(JSON.parse(JSON.stringify(out)), [{ reset: true }, null], label);
  }
  const idle = harness(['00010000']);
  assert.equal(idle.run({ payload: Buffer.from('late') }), null, 'data outside a round is dropped');
  assert.equal(idle.run({ error: { message: 'x' } }), null);
});

test('finalize clears the pending timer', () => {
  const h = harness(['00010000']);
  h.poll(); assert.equal(h.timers.size, 1);
  runInContext(`(function(){${DLT645_POLL_FINALIZE}})()`, h.context);
  assert.equal(h.timers.size, 0);
});

test('DL/T 645-1997 reads with control 01H and 2-byte identifiers; 81H answers decode and C1H fails one item', () => {
  // The frame published in countless meter manuals: broadcast-style AA address, 9010 total forward active energy.
  assert.equal(dlt645ReadFrame('AAAAAAAAAAAA', '9010', 4, '1997'), 'fefefefe68aaaaaaaaaaaa68010243c3d516');
  assert.equal(dlt645ReadFrame(ADDRESS, 'B611', 0, '1997'), frame(0x01, di('B611')).toString('hex'));
  const h = harness(['9010', 'B611', 'B621', 'C032/XXXXXXXXXXXX', 'B650'], ADDRESS, '1997');
  const answer97 = (item: string, value: number[]) => frame(0x81, [...di(item), ...value]);
  const first = h.poll();
  const sentDi = (out: unknown) => {
    const bytes = ((out as unknown[])[0] as { payload: Buffer }).payload, start = bytes.indexOf(0x68);
    assert.deepEqual([bytes[start + 8], bytes[start + 9]], [0x01, 0x02]);
    return [...bytes.subarray(start + 10, start + 12)].map(byte => ((byte - 0x33) & 0xff).toString(16).padStart(2, '0')).reverse().join('').toUpperCase();
  };
  assert.equal(sentDi(first), '9010');
  assert.equal(h.run({ payload: frame(0x01, di('9010')) }), null, 'the serial server echo is ignored');
  assert.equal(h.run({ payload: frame(0x91, [...di('00010000'), ...bcd('12345678')]) }), null, 'a 2007 answer is not ours');
  assert.equal(sentDi(h.run({ payload: answer97('9010', bcd('00456789')) })), 'B611');
  assert.equal(sentDi(h.run({ payload: answer97('B611', bcd('0229')) })), 'B621');
  assert.equal(sentDi(h.run({ payload: answer97('B621', bcd('0512')) })), 'C032');
  assert.equal(sentDi(h.run({ payload: frame(0xc1, [0x02]) })), 'B650', 'an abnormal answer fails only its item');
  const done = h.run({ payload: answer97('B650', bcd('0956')) });
  assert.deepEqual(JSON.parse(JSON.stringify(done[1].payload)), { raw_0: 4567.89, raw_1: 229, raw_2: 5.12, raw_4: 0.956 });
  assert.deepEqual(h.errors, ['DLT645_ERROR: 1 个数据项读取失败：DI C032 数据标识错（电表不支持该数据项）']);
  // Other 1997 error bits name the cause; unknown bits show the raw error byte.
  for (const [code, text] of [[0x04, '密码错'], [0x01, '非法数据'], [0x10, '错误字 0x10']] as const) {
    const g = harness(['9010'], ADDRESS, '1997');
    g.poll();
    g.run({ payload: frame(0xc1, [code]) });
    assert.match(g.errors.at(-1)!, new RegExp(`正向有功总电能 .*${text}`));
  }
});
