import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { buildIec104Plan } from './iec104-address.ts';
import { IEC104_FINALIZE, IEC104_INITIALIZE, iec104Script } from './iec104-client.ts';

const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const hex = (value: unknown) => ((value as { payload: Buffer }).payload).toString('hex');
const U = (code: number) => Buffer.from([0x68, 4, code, 0, 0, 0]);
const S = (nr: number) => { const b = Buffer.from([0x68, 4, 1, 0, 0, 0]); b.writeUInt16LE(nr << 1, 4); return b; };
/** Station I-frame: ASDU with 2-octet COT and CA, 3-octet IOAs. */
function I(ns: number, nr: number, type: number, cot: number, objects: [number, number[]][], { ca = 1, sq = false, negative = false } = {}) {
  const body = [type, (sq ? 0x80 : 0) | objects.length, cot | (negative ? 0x40 : 0), 0, ca & 0xff, ca >> 8];
  objects.forEach(([ioa, element], i) => { if (!sq || i === 0) body.push(ioa & 0xff, (ioa >> 8) & 0xff, ioa >> 16); body.push(...element); });
  const head = Buffer.alloc(6); head[0] = 0x68; head[1] = 4 + body.length; head.writeUInt16LE(ns << 1, 2); head.writeUInt16LE(nr << 1, 4);
  return Buffer.concat([head, Buffer.from(body)]);
}
const f32 = (value: number) => { const b = Buffer.alloc(4); b.writeFloatLE(value); return [...b]; };
const i16 = (value: number) => { const b = Buffer.alloc(2); b.writeInt16LE(value); return [...b]; };
const i32 = (value: number) => { const b = Buffer.alloc(4); b.writeInt32LE(value); return [...b]; };
const TIME = [0, 0, 0, 0, 1, 1, 26];

function harness(sources: [string, string, string?][], options: Partial<{ giMs: number; ciMs: number; t1Ms: number; t3Ms: number }> = {}) {
  const plan = buildIec104Plan(sources.map(([source, property, dataType = 'number']) => ({ source, property, dataType, scale: 1, offset: 0 })), 't');
  const script = iec104Script({ commonAddress: 1, t1Ms: 15000, t3Ms: 20000, giMs: 600000, ciMs: 0, ...options, objects: plan.objects });
  const timers = new Map<number, () => void>(); let nextTimer = 1; const clock = { now: 1_000_000 };
  const errors: string[] = [], sent: unknown[] = [], statuses: string[] = [], marks: string[] = [];
  const context = createContext({
    Buffer, Date: { now: () => clock.now }, setTimeout: (fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    node: { error: (text: string) => errors.push(text), send: (out: unknown) => sent.push(out), status: (s: { text?: string; fill?: string; shape?: string }) => { statuses.push(String(s.text ?? '')); marks.push(`${s.fill}/${s.shape}`); } },
  });
  runInContext(`(function(){${IEC104_INITIALIZE}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${script}})(msg)`, context); };
  const fire = () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); };
  const tick = () => run({ _tleIec104Poll: true });
  /** Connects and completes STARTDT; returns the interrogation frames the client sent. */
  const start = () => { tick(); return run({ payload: U(0x0b) }); };
  return { plan, run, fire, tick, start, timers, errors, sent, statuses, marks, context, clock };
}

test('STARTDT, then general and counter interrogation with the standard encoding', () => {
  const h = harness([['1001', 'v']], { ciMs: 900000 });
  const first = h.tick();
  assert.equal(hex(first[0]), '680407000000');
  assert.equal(first[1], null);
  assert.equal(h.tick(), null, 'no second STARTDT while waiting for the confirmation');
  const started = h.run({ payload: U(0x0b) });
  assert.equal(hex(started[0]), '680e0000000064010600010000000014' + '680e0200000065010600010000000005');
  assert.equal(h.timers.size, 1, 'only the t1 acknowledgement timer is armed');
  assert.equal(h.statuses.at(-1), '数据传输已启动');
  assert.equal(h.marks.at(-1), 'green/ring', 'a dot is kept for a completed interrogation');
});

test('a completed interrogation sets a dot status: green when every object arrived, yellow otherwise', () => {
  const all = harness([['1', 'a'], ['2', 'b']]);
  all.start();
  all.run({ payload: Buffer.concat([I(0, 1, 100, 7, [[0, [20]]]), I(1, 1, 13, 20, [[1, [...f32(1), 0]], [2, [...f32(2), 0]]]), I(2, 1, 100, 10, [[0, [20]]])]) });
  assert.deepEqual([all.statuses.at(-1), all.marks.at(-1)], ['总召唤完成', 'green/dot']);
  const partial = harness([['1', 'a'], ['2', 'b'], ['3', 'c']], { ciMs: 900000 });
  partial.start();
  partial.run({ payload: Buffer.concat([I(0, 2, 100, 7, [[0, [20]]]), I(1, 2, 13, 20, [[1, [...f32(1), 0]]]), I(2, 2, 100, 10, [[0, [20]]])]) });
  assert.equal(partial.marks.at(-1), 'green/ring', 'counter interrogation is still outstanding');
  partial.run({ payload: Buffer.concat([I(3, 2, 101, 7, [[0, [5]]]), I(4, 2, 101, 10, [[0, [5]]])]) });
  assert.deepEqual([partial.statuses.at(-1), partial.marks.at(-1)], ['2 个信息对象未收到', 'yellow/dot']);
});

test('interrogation answers, SQ sequences, split and merged APDUs and every supported type form one snapshot', () => {
  const h = harness([['1', 'sp', 'boolean'], ['2', 'dp', 'boolean'], ['3', 'dpState'], ['10', 'step'], ['11', 'bits'], ['100', 'nva'], ['101', 'sva'],
    ['102', 'flow'], ['103', 'flowT'], ['200', 'energy'], ['201', 'noQ'], ['1', 'spNumber']]);
  h.start();
  const typed = Buffer.concat([
    I(0, 1, 100, 7, [[0, [20]]]),
    I(1, 1, 1, 20, [[1, [0x01]]]),
    I(2, 1, 3, 20, [[2, [0x02]], [3, [0x01]]]),
    I(3, 1, 5, 20, [[10, [0x7e, 0]]]),
    I(4, 1, 7, 20, [[11, [0x78, 0x56, 0x34, 0x12, 0]]]),
    I(5, 1, 9, 20, [[100, [...i16(16384), 0]]]),
    I(6, 1, 11, 20, [[101, [...i16(-1200), 0]]]),
    I(7, 1, 13, 20, [[102, [...f32(21.3), 0]], [103, [...f32(-0.1), 0]]], { sq: true }),
  ]);
  assert.equal(h.run({ payload: typed.subarray(0, 9) }), null, 'an incomplete APDU waits for the rest');
  const acked = h.run({ payload: typed.subarray(9) });
  assert.equal(hex(acked[0]), S(8).toString('hex'), 'eight I-frames are acknowledged once');
  const tail = Buffer.concat([I(8, 1, 15, 37, [[200, [...i32(-123456), 0x05]]]), I(9, 1, 21, 3, [[201, i16(-32768)]]),
    I(10, 1, 36, 3, [[102, [...f32(22.5), 0, ...TIME]]]), I(11, 1, 100, 10, [[0, [20]]])]);
  assert.equal(hex(h.run({ payload: tail })[0]), S(12).toString('hex'));
  assert.deepEqual(h.errors, []);
  const sample = h.tick()[1];
  assert.deepEqual(plain(sample.payload), { raw_0: true, raw_1: true, raw_2: 1, raw_3: -2, raw_4: 0x12345678, raw_5: 0.5, raw_6: -1200, raw_7: 22.5, raw_8: -0.1, raw_9: -123456, raw_10: -1, raw_11: 1 });
  assert.equal(h.timers.size, 0, 'the interrogation was acknowledged');
});

test('spontaneous changes update the snapshot; invalid quality and mismatched types are reported once', () => {
  const h = harness([['1', 'sp', 'boolean'], ['5', 'temp'], ['6', 'flag', 'boolean'], ['7', 'dp', 'boolean']]);
  h.start();
  h.run({ payload: Buffer.concat([I(0, 1, 100, 7, [[0, [20]]]), I(1, 1, 13, 20, [[5, [...f32(20), 0]]]), I(2, 1, 1, 20, [[1, [0]]])]) });
  assert.deepEqual(plain(h.tick()[1].payload), { raw_0: false, raw_1: 20 });
  h.run({ payload: Buffer.concat([I(3, 1, 30, 3, [[1, [1, ...TIME]]]), I(4, 1, 13, 3, [[5, [...f32(25), 0x80]]]), I(5, 1, 13, 3, [[6, [...f32(1), 0]]]),
    I(6, 1, 3, 3, [[7, [0x03]]])]) });
  h.run({ payload: I(7, 1, 13, 3, [[5, [...f32(26), 0x80]]]) });
  assert.deepEqual(plain(h.tick()[1].payload), { raw_0: true }, 'invalid and unusable values are not reported');
  assert.deepEqual(h.errors.map(e => e.replace(/: .*/, '')), ['IEC104_ERROR', 'IEC104_ERROR', 'IEC104_ERROR']);
  assert.match(h.errors.join('\n'), /信息对象 5 品质无效（IV）/);
  assert.match(h.errors.join('\n'), /信息对象 6 是测量值，不能映射为布尔/);
  assert.match(h.errors.join('\n'), /信息对象 7 双点状态不确定/);
});

test('missing objects, negative confirmation, unknown addresses and other stations', () => {
  const h = harness([['1', 'a'], ['2', 'b'], ['3', 'c']]);
  h.start();
  h.run({ payload: Buffer.concat([I(0, 1, 100, 7, [[0, [20]]]), I(1, 1, 13, 20, [[1, [...f32(1), 0]]]), I(2, 1, 13, 20, [[2, [...f32(9), 0]]], { ca: 2 }),
    I(3, 1, 100, 10, [[0, [20]]])]) });
  assert.match(h.errors[0]!, /^IEC104_ERROR: 总召唤结束后仍有 2 个信息对象未收到：2、3/);
  h.run({ payload: Buffer.concat([I(4, 1, 100, 7, [[0, [20]]], { negative: true }), I(5, 1, 13, 47, [[9, [...f32(1), 0]]])]) });
  assert.match(h.errors[1]!, /^IEC104_ERROR: 总召唤被子站否定确认/);
  assert.match(h.errors[2]!, /^IEC104_ERROR: 子站返回未知的信息对象地址（类型 13）/);
  assert.deepEqual(plain(h.tick()[1].payload), { raw_0: 1 });
  const counters = harness([['1', 'a'], ['2', 'energy'], ['3', 'c']], { ciMs: 900000 });
  counters.start();
  counters.run({ payload: Buffer.concat([I(0, 2, 100, 7, [[0, [20]]]), I(1, 2, 13, 20, [[1, [...f32(1), 0]]]), I(2, 2, 100, 10, [[0, [20]]])]) });
  assert.deepEqual(counters.errors, [], 'integrated totals may still follow the general interrogation');
  counters.run({ payload: Buffer.concat([I(3, 2, 101, 7, [[0, [5]]]), I(4, 2, 15, 37, [[2, [...i32(42), 0]]]), I(5, 2, 101, 10, [[0, [5]]]),
    I(6, 2, 100, 10, [[0, [20]]])]) });
  assert.deepEqual(counters.errors, ['IEC104_ERROR: 总召唤和累计量召唤结束后仍有 1 个信息对象未收到：3'], 'checked once per connection');
});

test('link supervision: station test frames, idle tests, t1 timeouts and sequence errors', () => {
  const h = harness([['1', 'a']]);
  h.tick(); h.fire();
  assert.match(h.errors[0]!, /^IEC104_TIMEOUT: STARTDT 在 15000 毫秒内未确认/);
  assert.deepEqual(plain(h.sent.at(-1)), [{ reset: true }, null]);
  h.start();
  assert.equal(hex(h.run({ payload: U(0x43) })[0]), '680483000000', 'station TESTFR act is confirmed');
  h.fire();
  assert.match(h.errors[1]!, /^IEC104_TIMEOUT: 召唤命令在 15000 毫秒内未被子站确认/);
  h.start();
  h.run({ payload: S(1) });
  assert.equal(h.timers.size, 0);
  h.clock.now += 20000;
  assert.equal(hex(h.tick()[0]), '680443000000', 'idle t3 sends TESTFR act');
  assert.equal(h.tick()[0], null, 'one test at a time');
  h.run({ payload: U(0x83) });
  assert.equal(h.timers.size, 0);
  h.clock.now += 20000; h.tick(); h.fire();
  assert.match(h.errors[2]!, /^IEC104_TIMEOUT: 链路测试在 15000 毫秒内未确认/);
  h.start();
  const out = h.run({ payload: I(3, 1, 13, 3, [[1, [...f32(1), 0]]]) });
  assert.match(h.errors[3]!, /^IEC104_RESPONSE: 接收序号不连续（收到 3，应为 0）/);
  assert.deepEqual(plain(out), [{ reset: true }, null]);
  h.start();
  h.run({ payload: S(5) });
  assert.match(h.errors[4]!, /^IEC104_RESPONSE: 子站确认序号无效/);
});

test('garbage, device close, socket errors and periodic interrogation', () => {
  for (const [label, msg, pattern] of [
    ['garbage', { payload: Buffer.from('HTTP/1.1 400') }, /^IEC104_RESPONSE: .*端口/],
    ['close', { status: { source: { id: 'transport', type: 'tcp request' }, fill: 'grey', shape: 'ring', text: 'closed' } }, /^IEC104_CONNECT_FAILED: 子站关闭了连接/],
    ['error', { error: { message: 'connect ECONNREFUSED 192.0.2.1:2404' } }, /^IEC104_CONNECT_FAILED: connect ECONNREFUSED/],
  ] as const) {
    const h = harness([['1', 'a']]);
    h.start();
    const out = h.run(msg as Record<string, unknown>);
    assert.match(h.errors[0] ?? '', pattern, label);
    assert.equal(h.timers.size, 0, label);
    assert.deepEqual(plain(out), label === 'close' ? null : [{ reset: true }, null], label);
    assert.equal(hex(h.tick()[0]), '680407000000', `${label}: the next cycle reconnects with STARTDT`);
  }
  const h = harness([['1', 'a']], { giMs: 60000, t3Ms: 100000 });
  h.start(); h.run({ payload: S(1) });
  h.clock.now += 30000; assert.equal(h.tick()[0], null);
  h.clock.now += 30000;
  assert.equal(hex(h.tick()[0]), '680e0200000064010600010000000014', 'the next general interrogation is due');
  const idle = harness([['1', 'a']]);
  assert.equal(idle.run({ payload: Buffer.from([0x68]) }), null, 'data without a link is dropped');
  assert.equal(idle.run({ error: { message: 'x' } }), null);
});

test('finalize clears pending timers', () => {
  const h = harness([['1', 'a']]);
  h.tick(); assert.equal(h.timers.size, 1);
  runInContext(`(function(){${IEC104_FINALIZE}})()`, h.context);
  assert.equal(h.timers.size, 0);
});
