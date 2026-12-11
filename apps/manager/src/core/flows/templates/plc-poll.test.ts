import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { buildPlcPlan, type PlcFamily } from './plc-address.ts';
import { finsReadFrame, mcReadFrame, plcPollScript, PLC_POLL_FINALIZE, PLC_POLL_INITIALIZE } from './plc-poll.ts';

const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const point = (source: string, property: string, dataType = 'number') => ({ source, property, dataType, scale: 1, offset: 0 });

test('MC 3E and FINS read frames match the published binary layouts', () => {
  const plan = buildPlcPlan('mc', [point('D100', 'a'), point('D101', 'b'), point('M17', 'm', 'boolean')], 't');
  assert.equal(mcReadFrame(plan.blocks[0]!, 2000), '500000ffff03000c000800010400006400' + '00a80200');
  // Bit devices are read in word units from the 16-aligned head device: M16 here.
  assert.equal(mcReadFrame(plan.blocks[1]!, 100).slice(-12), '100000900100');
  assert.equal(mcReadFrame(plan.blocks[0]!, 60000).slice(18, 22), 'f000');
  const fins = buildPlcPlan('fins', [point('D100', 'a'), point('D101', 'b')], 't');
  assert.equal(finsReadFrame(fins.blocks[0]!, { dna: 0, da1: 10, da2: 0, sna: 0, sa1: 25, sa2: 0 }), '800002000a0000190000' + '0101820064000002');
});

function harness(family: PlcFamily, sources: [string, string, string?][], host = '192.0.2.7') {
  const plan = buildPlcPlan(family, sources.map(([source, property, type]) => point(source, property, type)), 't');
  const blocks = plan.blocks.map((block, i) => ({ ...block, label: `#${i + 1}`,
    frame: family === 'mc' ? mcReadFrame(block, 1000) : finsReadFrame(block, { dna: 0, da1: 0, da2: 0, sna: 0, sa1: 0, sa2: 0 }) }));
  const script = plcPollScript({ family, host, timeoutMs: 1000, blocks });
  const timers = new Map<number, () => void>(); let nextTimer = 1;
  const errors: string[] = [], sent: unknown[] = [], statuses: string[] = [];
  const context = createContext({
    Buffer, setTimeout: (fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    node: { error: (text: string) => errors.push(text), send: (out: unknown) => sent.push(out), status: (s: { text?: string }) => statuses.push(String(s.text ?? '')) },
  });
  runInContext(`(function(){${PLC_POLL_INITIALIZE}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${script}})(msg)`, context); };
  const fire = () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); };
  return { plan, blocks, run, fire, timers, errors, sent, statuses, context, poll: () => run({ _tlePlcPoll: true }) };
}

const mcReply = (data: Buffer, end = 0) => {
  const frame = Buffer.alloc(11 + (end ? 9 : data.length));
  frame.writeUInt16BE(0xd000, 0); frame[3] = 0xff; frame.writeUInt16LE(0x03ff, 4);
  frame.writeUInt16LE(2 + (end ? 9 : data.length), 7); frame.writeUInt16LE(end, 9);
  if (!end) data.copy(frame, 11);
  return frame;
};

test('MC: one request at a time, stream reassembly, little-endian decoding and a single sample per round', () => {
  const h = harness('mc', [['D100', 'temp'], ['D101,UINT', 'count'], ['D102,DINT', 'total'], ['D104,REAL', 'flow'], ['D106,STR5', 'code', 'string'], ['D109.F', 'flag', 'boolean'], ['M17', 'run', 'boolean']]);
  const first = h.poll();
  assert.equal(first[0].payload.toString('hex'), h.blocks[0]!.frame);
  assert.equal(h.poll(), null, 'a tick during a round is skipped, never queued');
  const words = Buffer.alloc(20);
  words.writeInt16LE(-5, 0); words.writeUInt16LE(65000, 2); words.writeInt32LE(-70000, 4); words.writeFloatLE(12.5, 8);
  words.write('AB12X', 12, 'latin1'); words.writeUInt16LE(0x8000, 18);
  const reply = mcReply(words);
  assert.equal(h.run({ payload: reply.subarray(0, 5) }), null);
  assert.equal(h.run({ payload: reply.subarray(5, 12) }), null);
  const second = h.run({ payload: reply.subarray(12) });
  assert.equal(second[0].payload.toString('hex'), h.blocks[1]!.frame);
  assert.equal(second[1], null);
  const bits = Buffer.alloc(2); bits.writeUInt16LE(1 << 1, 0);
  const done = h.run({ payload: mcReply(bits) });
  assert.equal(done[0], null);
  assert.deepEqual(JSON.parse(JSON.stringify(done[1].payload)), { raw_0: -5, raw_1: 65000, raw_2: -70000, raw_3: 12.5, raw_4: 'AB12X', raw_5: true, raw_6: true });
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.errors, []);
});

test('MC: end codes skip their block, malformed or excess data resets the connection, timeouts reset and recover', () => {
  const h = harness('mc', [['D100', 'a'], ['D500', 'b']]);
  h.poll();
  const next = h.run({ payload: mcReply(Buffer.alloc(0), 0xc056) });
  assert.match(h.errors[0]!, /^PLC_END_CODE: 读取块 #1 返回结束代码 0xC056/);
  const value = Buffer.alloc(2); value.writeInt16LE(7, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(h.run({ payload: mcReply(value) })[1].payload)), { raw_1: 7 });
  assert.ok(next[0].payload);

  h.poll();
  assert.deepEqual(plain(h.run({ payload: Buffer.from('HTTP/1.1 400') })), [{ reset: true }, null]);
  assert.match(h.errors.at(-1)!, /^PLC_RESPONSE: 应答不是 MC 3E 二进制帧/);
  assert.equal(h.run({ payload: mcReply(value) }), null, 'late bytes after a failed round are dropped');

  h.poll();
  assert.deepEqual(plain(h.run({ payload: Buffer.concat([mcReply(Buffer.alloc(2)), Buffer.from([0xd0])]) })), [{ reset: true }, null]);
  assert.match(h.errors.at(-1)!, /^PLC_RESPONSE: 收到多余/);

  h.poll();
  assert.deepEqual(plain(h.run({ payload: mcReply(Buffer.alloc(4)) })), [{ reset: true }, null]);
  assert.match(h.errors.at(-1)!, /^PLC_RESPONSE: 读取块 #1 应答长度 4 字节，应为 2/);

  h.poll(); h.fire();
  assert.deepEqual(plain(h.sent.at(-1)), [{ reset: true }, null]);
  assert.match(h.errors.at(-1)!, /^PLC_TIMEOUT: 读取块 #1 在 1000 毫秒内无应答/);
  assert.ok(h.poll()[0].payload, 'the next tick starts a fresh round');

  assert.deepEqual(plain(h.run({ error: { message: 'Connection failed 192.0.2.7:5001' } })), [{ reset: true }, null]);
  assert.match(h.errors.at(-1)!, /^PLC_CONNECT_FAILED: Connection failed/);
  assert.equal(h.run({ error: { message: 'closed while idle' } }), null);
});

test('MC: non-finite floats and an all-failed round produce no sample; stale timers after redeploy are inert', () => {
  const h = harness('mc', [['D0,REAL', 'f']]);
  h.poll();
  const nan = Buffer.alloc(4); nan.writeFloatLE(Number.NaN, 0);
  assert.equal(h.run({ payload: mcReply(nan) }), null);
  h.poll();
  assert.equal(h.run({ payload: mcReply(Buffer.alloc(0), 0xc051) }), null);
  h.poll();
  const stale = [...h.timers.values()];
  runInContext(`(function(){${PLC_POLL_INITIALIZE}})()`, h.context);
  stale.forEach(fn => fn());
  assert.equal(h.sent.length, 0);
  runInContext(`(function(){${PLC_POLL_FINALIZE}})()`, h.context);
  assert.equal(h.run({ _tlePlcPoll: true }), null);
});

const finsReply = (sid: number, data: Buffer, end = 0, icf = 0xc0) => {
  const frame = Buffer.alloc(14 + data.length);
  frame[0] = icf; frame[2] = 0x02; frame[9] = sid; frame.writeUInt16BE(0x0101, 10); frame.writeUInt16BE(end, 12);
  data.copy(frame, 14);
  return frame;
};

test('FINS: SID and source filtering, big-endian words with low word first, masked end codes', () => {
  const h = harness('fins', [['D100', 'temp'], ['D101,DINT', 'total'], ['D103,REAL', 'flow'], ['D105,STR4', 'code', 'string'], ['D107.15', 'flag', 'boolean']]);
  const first = h.poll();
  const sid = first[0].payload[9];
  assert.equal(sid, 1);
  const words = Buffer.alloc(16);
  words.writeInt16BE(-2, 0);
  const total = Buffer.alloc(4); total.writeInt32BE(-70000, 0); total.copy(words, 2, 2, 4); total.copy(words, 4, 0, 2);
  const flow = Buffer.alloc(4); flow.writeFloatBE(3.25, 0); flow.copy(words, 6, 2, 4); flow.copy(words, 8, 0, 2);
  words.write('OK1', 10, 'latin1'); words.writeUInt16BE(0x8000, 14);
  assert.equal(h.run({ payload: finsReply(sid + 1, words), ip: '192.0.2.7' }), null, 'other SID');
  assert.equal(h.run({ payload: finsReply(sid, words), ip: '192.0.2.8' }), null, 'other source');
  assert.equal(h.run({ payload: finsReply(sid, words, 0, 0x80), ip: '192.0.2.7' }), null, 'not a response');
  // SRES bit 6 only flags a non-fatal PLC condition; the command itself completed.
  const done = h.run({ payload: finsReply(sid, words, 0x0040), ip: '192.0.2.7' });
  assert.deepEqual(JSON.parse(JSON.stringify(done[1].payload)), { raw_0: -2, raw_1: -70000, raw_2: 3.25, raw_3: 'OK1', raw_4: true });
  const again = h.poll();
  assert.equal(again[0].payload[9], 2);
  assert.equal(h.run({ payload: finsReply(2, Buffer.alloc(0), 0x1103), ip: '192.0.2.7' }), null);
  assert.match(h.errors.at(-1)!, /^PLC_END_CODE: .*0x1103/);
  h.poll(); h.fire();
  assert.equal(h.sent.length, 0, 'FINS has no connection to reset');
  assert.match(h.errors.at(-1)!, /^PLC_TIMEOUT/);
});

test('MC: a device-side close fails the round at once and never resets the native node while it holds no socket', () => {
  const h = harness('mc', [['D100', 'a']]);
  const status = (fill: string, shape: string) => h.run({ status: { fill, shape, text: 'x', source: { id: 'transport', type: 'tcp request' } } });
  assert.equal(status('grey', 'ring'), null, 'an idle close is not a failure');
  assert.equal(h.errors.length, 0);
  h.poll();
  assert.equal(status('green', 'dot'), null);
  assert.equal(status('grey', 'ring'), null, 'no reset: the native node already dropped the socket');
  assert.match(h.errors.at(-1)!, /^PLC_CONNECT_FAILED: 设备关闭了连接/);
  assert.equal(h.timers.size, 0);
  assert.equal(h.run({ error: { message: 'late' } }), null);
  h.poll(); h.fire();
  assert.deepEqual(plain(h.sent.at(-1)), [{ reset: true }, null], 'a new request makes the native node open a socket, so a timeout may reset it');
  assert.equal(h.run({ status: { fill: 'grey', shape: 'ring', source: { type: 'udp in' } } }), null);
});

test('REAL values report the shortest decimal that is the same float32, not the binary tail', () => {
  const h = harness('mc', [['D0,REAL', 'a'], ['D2,REAL', 'b'], ['D4,REAL', 'c'], ['D6,REAL', 'd']]);
  h.poll();
  const words = Buffer.alloc(16);
  [21.3, -0.1, 123456.7, 16777215].forEach((value, i) => words.writeFloatLE(value, i * 4));
  assert.deepEqual(plain(h.run({ payload: mcReply(words) })[1].payload), { raw_0: 21.3, raw_1: -0.1, raw_2: 123456.7, raw_3: 16777215 });
  const f = harness('fins', [['D0,REAL', 'a']]);
  const sid = f.poll()[0].payload[9];
  const real = Buffer.alloc(4); real.writeFloatBE(0.3, 0);
  const swapped = Buffer.from([real[2]!, real[3]!, real[0]!, real[1]!]);
  assert.deepEqual(plain(f.run({ payload: finsReply(sid, swapped), ip: '192.0.2.7' })[1].payload), { raw_0: 0.3 });
});
