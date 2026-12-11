import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { buildEnipPlan, enipTagPath } from './enip-address.ts';
import {
  ENIP_POLL_FINALIZE, ENIP_POLL_INITIALIZE, enipBatches, enipMultipleService, enipPollScript, enipRoundBudgetMs,
  enipSendRRData, enipUnconnectedSend,
} from './enip-poll.ts';

const point = (source: string, property: string, dataType = 'number') => ({ source, property, dataType, scale: 1, offset: 0 });

test('Multiple Service Packet to the Message Router wraps one Read Tag per tag', () => {
  // read "parts" and "ControlWord" (1 element each); offsets count from the service-count field
  assert.equal(enipMultipleService([enipTagPath('parts'), enipTagPath('ControlWord')]),
    '0a0220022401' + '0200' + '0600' + '1200'
    + '4c04' + '9105706172747300' + '0100'
    + '4c07' + '910b436f6e74726f6c576f726400' + '0100');
});

test('Unconnected Send routes through the backplane slot with a padded message', () => {
  const msp = enipMultipleService([enipTagPath('rate')]); // 20 bytes, even
  assert.equal(enipUnconnectedSend(msp, 0, 2000), `5202200624010a02` + '1400' + msp + '01000100');
  const odd = '0a0201';
  assert.equal(enipUnconnectedSend(odd, 3, 30000), `5202200624010a1e0300${odd}00` + '01000103');
  assert.equal(enipUnconnectedSend(odd, 1, 999999).slice(14, 16), 'ff', 'ticks are capped at 255');
  assert.equal(enipUnconnectedSend(odd, 1, 100).slice(14, 16), '01', 'at least one tick');
});

test('SendRRData carries a null address item and an unconnected data item', () => {
  assert.equal(enipSendRRData('0a02'), '00000000' + '0000' + '0200' + '00000000' + 'b2000200' + '0a02');
});

test('batches stay within one unconnected message and 20 reads', () => {
  const reads = (n: number, prefix = 'T', type = 'number') => buildEnipPlan(Array.from({ length: n }, (_, i) => point(`${prefix}${i}`, `p${i}`, type)), 'telemetry');
  assert.deepEqual(enipBatches(reads(45), { controller: 'logix', slot: 0, timeoutMs: 2000 }).map(b => b.reads.length), [20, 20, 5]);
  const strings = enipBatches(reads(10, 'Message', 'string'), { controller: 'logix', slot: 0, timeoutMs: 2000 });
  assert.ok(strings.length > 1, 'strings take ~96 bytes each in the reply');
  const long = buildEnipPlan(Array.from({ length: 20 }, (_, i) => point(`${'Long_Tag_Name_'.repeat(2)}${String(i).padStart(10, '0')}`, `p${i}`)), 'telemetry');
  for (const batch of enipBatches(long, { controller: 'logix', slot: 0, timeoutMs: 2000 })) assert.ok(batch.data.length / 2 <= 520);
  const micro = enipBatches(reads(1), { controller: 'micro800', slot: 0, timeoutMs: 2000 })[0]!;
  assert.match(micro.data, /^00000000000002000000000*b200....0a02200224010100/, 'Micro800 gets the request without routing');
  const logix = enipBatches(reads(1), { controller: 'logix', slot: 2, timeoutMs: 2000 })[0]!;
  assert.match(logix.data, /b200....5202200624010a02....0a02200224010100.*01000102$/);
  assert.equal(enipRoundBudgetMs(reads(45), { controller: 'logix', slot: 0, timeoutMs: 2000 }), 4 * 2000);
});

// ── 读取状态机 ─────────────────────────────────────────

function harness(points: Record<string, unknown>[], options: { controller?: 'logix' | 'micro800'; timeoutMs?: number } = {}) {
  const plan = buildEnipPlan(points, 'telemetry');
  const config = { controller: options.controller ?? 'logix', slot: 0, timeoutMs: options.timeoutMs ?? 2000 } as const;
  const func = enipPollScript({ timeoutMs: config.timeoutMs, controller: config.controller, batches: enipBatches(plan, config) });
  const errors: string[] = [], sent: unknown[] = [], statuses: string[] = [];
  let timer: (() => void) | undefined;
  const context = createContext({
    Buffer, setTimeout: (fn: () => void) => { timer = fn; return 1; }, clearTimeout: () => { timer = undefined; },
    node: { error: (s: string) => errors.push(s), warn() {}, status: (s: { text?: string }) => statuses.push(String(s.text ?? '')), send: (m: unknown) => sent.push(m) },
  });
  runInContext(`(function(){${ENIP_POLL_INITIALIZE}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${func}})(msg)`, context) as unknown; };
  return { plan, run, errors, sent, statuses, fire: () => { const fn = timer; timer = undefined; fn?.(); }, context };
}

const frameOf = (out: unknown) => (out as Array<{ payload: Buffer }>)[0]!.payload;
const header = (command: number, length: number, session: number, seq: number, status = 0) => {
  const h = Buffer.alloc(24);
  h.writeUInt16LE(command, 0); h.writeUInt16LE(length, 2); h.writeUInt32LE(session, 4); h.writeUInt32LE(status, 8);
  h.writeUInt32LE(seq, 12); h.write('tle', 16, 'latin1');
  return h;
};
const registered = (seq: number, session: number, status = 0) => Buffer.concat([header(0x65, 4, session, seq, status), Buffer.from('01000000', 'hex')]);
const rr = (seq: number, session: number, cip: Buffer, status = 0) => {
  const data = Buffer.concat([Buffer.from('00000000' + '0000' + '0200' + '00000000' + 'b2000000', 'hex'), cip]);
  data.writeUInt16LE(cip.length, 14);
  return Buffer.concat([header(0x6f, data.length, session, seq, status), data]);
};
const value = (type: number, bytes: number[]) => Buffer.from([0xcc, 0, 0, 0, type & 0xff, type >> 8, ...bytes]);
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const failed = (status: number, ext?: number) => Buffer.from([0xcc, 0, status, ext === undefined ? 0 : 1, ...(ext === undefined ? [] : [ext & 0xff, ext >> 8])]);
const msp = (replies: Buffer[], general?: number) => {
  const head = Buffer.alloc(2 + replies.length * 2);
  head.writeUInt16LE(replies.length, 0);
  let offset = head.length;
  replies.forEach((reply, i) => { head.writeUInt16LE(offset, 2 + i * 2); offset += reply.length; });
  const anyFailed = replies.some(r => r[2] !== 0);
  return Buffer.concat([Buffer.from([0x8a, 0, general ?? (anyFailed ? 0x1e : 0), 0]), head, ...replies]);
};
const f32 = (n: number) => { const b = Buffer.alloc(4); b.writeFloatLE(n); return [...b]; };
const i64 = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigInt64LE(n); return [...b]; };
const logixString = (text: string) => { const b = Buffer.alloc(4 + 82 + 2); b.writeInt32LE(text.length); b.write(text, 4, 'latin1'); return [0xce, 0x0f, ...b]; };
const microString = (text: string) => [text.length, ...Buffer.from(text, 'latin1')];

test('a round registers a session once, reads every tag and decodes Logix types', () => {
  const h = harness([
    point('Tank.Level', 'level'), point('Status.3', 'running', 'boolean'), point('Status.4', 'fault'),
    point('Total', 'total'), point('Recipe', 'recipe', 'string'), point('Missing', 'missing'), point('Valve', 'valve', 'boolean'), point('Valve', 'valveCount'),
  ]);
  const register = frameOf(h.run({ _tleEnipPoll: true }));
  assert.deepEqual([register.readUInt16LE(0), register.readUInt32LE(4), register.subarray(24).toString('hex')], [0x65, 0, '01000000']);
  const read = frameOf(h.run({ payload: registered(register.readUInt32LE(12), 0x01020304) }));
  assert.deepEqual([read.readUInt16LE(0), read.readUInt32LE(4), read.readUInt16LE(2)], [0x6f, 0x01020304, read.length - 24]);
  const reply = rr(read.readUInt32LE(12), 0x01020304,
    msp([value(0xca, f32(21.3)), value(0xc4, [8, 0, 0, 0]), value(0xc5, i64(-5000000000n)), value(0x02a0, logixString('BATCH-7')), failed(0x04), value(0xc1, [1])]));
  // TCP can split the reply anywhere
  assert.equal(h.run({ payload: reply.subarray(0, 30) }), null);
  const out = h.run({ payload: reply.subarray(30) }) as [null, { payload: Record<string, unknown> }];
  const values = Object.values(out[1].payload);
  assert.deepEqual(values, [21.3, true, 0, -5000000000, 'BATCH-7', true, 1]);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!, /^ENIP_ERROR: 1 个标签读取失败：Missing 标签不存在或路径无效（状态 0x04）/);

  // the next round keeps the session
  const again = frameOf(h.run({ _tleEnipPoll: true }));
  assert.deepEqual([again.readUInt16LE(0), again.readUInt32LE(4)], [0x6f, 0x01020304]);
});

test('stale replies, bits of negative integers and REAL tails', () => {
  const h = harness([point('Flags.15', 'sign', 'boolean'), point('Temp', 'temp'), point('Name', 'name', 'string')], { controller: 'micro800' });
  const register = frameOf(h.run({ _tleEnipPoll: true }));
  const read = frameOf(h.run({ payload: registered(register.readUInt32LE(12), 7) }));
  const seq = read.readUInt32LE(12);
  assert.equal(h.run({ payload: rr(seq - 1, 7, msp([value(0xc3, [0, 0]), value(0xca, f32(1)), value(0xda, microString(''))])) }), null, 'a reply to an older request is ignored');
  const out = h.run({ payload: rr(seq, 7, msp([value(0xc3, [0x00, 0x80]), value(0xca, f32(0.1)), value(0xda, microString('AB'))])) }) as [null, { payload: Record<string, unknown> }];
  assert.deepEqual(Object.values(out[1].payload), [true, 0.1, 'AB']);
  assert.deepEqual(h.errors, []);
});

test('unsupported structures, type mismatches and out-of-range indexes fail only their rows', () => {
  const h = harness([point('Udt', 'a'), point('Arr[99]', 'b'), point('Text', 'c'), point('Ok', 'd')]);
  const register = frameOf(h.run({ _tleEnipPoll: true }));
  const read = frameOf(h.run({ payload: registered(register.readUInt32LE(12), 9) }));
  const out = h.run({ payload: rr(read.readUInt32LE(12), 9, msp([
    value(0x02a0, [0x34, 0x12, 1, 2, 3, 4]), failed(0xff, 0x2105), value(0x02a0, logixString('x')), value(0xc2, [0xff]),
  ])) }) as [null, { payload: Record<string, unknown> }];
  assert.deepEqual(Object.values(out[1].payload), [-1]);
  assert.match(h.errors[0]!, /3 个标签读取失败/);
  assert.match(h.errors[0]!, /Udt 结构体.*0x1234.*原子成员/);
  assert.match(h.errors[0]!, /Arr\[99\] 数组下标超出范围（状态 0xFF\/0x2105）/);
  assert.match(h.errors[0]!, /Text 字符串标签只能映射为字符串类型/);
});

test('Logix BOOL arrays come back as 32-bit groups: a bare element is refused, a group bit is read', () => {
  const read = (controller: 'logix' | 'micro800', rows: Record<string, unknown>[], replies: Buffer[]) => {
    const h = harness(rows, { controller });
    const register = frameOf(h.run({ _tleEnipPoll: true }));
    const request = frameOf(h.run({ payload: registered(register.readUInt32LE(12), 2) }));
    const out = h.run({ payload: rr(request.readUInt32LE(12), 2, msp(replies)) }) as [null, { payload: Record<string, unknown> }] | null;
    return { values: out ? Object.values(out[1].payload) : [], errors: h.errors };
  };
  const group = value(0xd3, [0x20, 0, 0, 0x80]);
  const logix = read('logix', [point('Flags[1]', 'flag', 'boolean'), point('Flags[1].5', 'flag37', 'boolean'), point('Flags[1].31', 'flag63')], [group]);
  assert.deepEqual(logix.values, [true, 1]);
  assert.match(logix.errors[0]!, /Flags\[1\] BOOL 数组按 32 位分组返回.*Flags\[37\] 写成 Flags\[1\]\.5/);
  const micro = read('micro800', [point('Mask', 'mask')], [value(0xd3, [0x20, 0, 0, 0x80])]);
  assert.deepEqual([micro.values, micro.errors], [[2147483680], []], 'Micro800 DWORD is a value');
});

test('a timeout fails the round, resets the connection and registers again next time', () => {
  const h = harness([point('A', 'a')], { timeoutMs: 1500 });
  h.run({ _tleEnipPoll: true });
  h.fire();
  assert.match(h.errors[0]!, /^ENIP_TIMEOUT: 注册会话 在 1500 毫秒内无应答/);
  assert.deepEqual(plain(h.sent), [[{ reset: true }, null]]);
  const retry = frameOf(h.run({ _tleEnipPoll: true }));
  assert.equal(retry.readUInt16LE(0), 0x65);
  // a session that dies mid-round
  const read = frameOf(h.run({ payload: registered(retry.readUInt32LE(12), 5) }));
  h.fire();
  assert.match(h.errors[1]!, /^ENIP_TIMEOUT: 第 1 批标签 在 1500 毫秒内无应答/);
  assert.equal(read.readUInt16LE(0), 0x6f);
  assert.equal(frameOf(h.run({ _tleEnipPoll: true })).readUInt16LE(0), 0x65, 'the session is gone with the connection');
});

test('routing errors, rejected sessions, closed connections and foreign protocols are transport failures', () => {
  const routed = harness([point('A', 'a')]);
  const r1 = frameOf(routed.run({ _tleEnipPoll: true }));
  const r2 = frameOf(routed.run({ payload: registered(r1.readUInt32LE(12), 3) }));
  const out = routed.run({ payload: rr(r2.readUInt32LE(12), 3, Buffer.from([0xd2, 0, 0x01, 1, 0x04, 0x02])) });
  assert.deepEqual(plain(out), [{ reset: true }, null]);
  assert.match(routed.errors[0]!, /^ENIP_RESPONSE: 路由到控制器失败（目标无应答.*0x01\/0x0204）.*槽号/);

  const micro = harness([point('A', 'a')]);
  const m1 = frameOf(micro.run({ _tleEnipPoll: true }));
  const m2 = frameOf(micro.run({ payload: registered(m1.readUInt32LE(12), 3) }));
  micro.run({ payload: rr(m2.readUInt32LE(12), 3, Buffer.from([0xd2, 0, 0x08, 0])) });
  assert.match(micro.errors[0]!, /^ENIP_RESPONSE: 设备不支持经槽号路由（状态 0x08）；Micro800 请把控制器类型选为 Micro800/);

  const rejected = harness([point('A', 'a')]);
  const s1 = frameOf(rejected.run({ _tleEnipPoll: true }));
  rejected.run({ payload: registered(s1.readUInt32LE(12), 0, 0x69) });
  assert.match(rejected.errors[0]!, /^ENIP_RESPONSE: 注册会话被拒绝（封装状态 0x69）/);

  const invalid = harness([point('A', 'a')]);
  const i1 = frameOf(invalid.run({ _tleEnipPoll: true }));
  const i2 = frameOf(invalid.run({ payload: registered(i1.readUInt32LE(12), 4) }));
  const renew = frameOf(invalid.run({ payload: rr(i2.readUInt32LE(12), 4, Buffer.alloc(0), 0x64) }));
  assert.deepEqual([renew.readUInt16LE(0), renew.readUInt32LE(4)], [0x65, 0], 'an expired session is registered again within the round');
  const i3 = frameOf(invalid.run({ payload: registered(renew.readUInt32LE(12), 6) }));
  assert.deepEqual([i3.readUInt16LE(0), i3.readUInt32LE(4)], [0x6f, 6]);
  invalid.run({ payload: rr(i3.readUInt32LE(12), 6, Buffer.alloc(0), 0x64) });
  assert.match(invalid.errors[0]!, /^ENIP_RESPONSE: 会话已失效/);
  assert.equal(frameOf(invalid.run({ _tleEnipPoll: true })).readUInt16LE(0), 0x65);

  const closed = harness([point('A', 'a')]);
  const c1 = frameOf(closed.run({ _tleEnipPoll: true }));
  closed.run({ payload: registered(c1.readUInt32LE(12), 8) });
  assert.equal(closed.run({ status: { source: { type: 'tcp request' }, fill: 'grey', shape: 'ring' } }), null, 'the connection is already gone');
  assert.match(closed.errors[0]!, /^ENIP_CONNECT_FAILED: 控制器关闭了连接/);
  assert.equal(frameOf(closed.run({ _tleEnipPoll: true })).readUInt16LE(0), 0x65);

  const foreign = harness([point('A', 'a')]);
  foreign.run({ _tleEnipPoll: true });
  foreign.run({ payload: Buffer.from('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n') });
  assert.match(foreign.errors[0]!, /^ENIP_RESPONSE: 应答不是 EtherNet\/IP 封装/);

  const refused = harness([point('A', 'a')]);
  refused.run({ _tleEnipPoll: true });
  refused.run({ error: { message: 'connect ECONNREFUSED 10.0.0.5:44818' } });
  assert.match(refused.errors[0]!, /^ENIP_CONNECT_FAILED: connect ECONNREFUSED/);
});

test('an overlapping poll is skipped and finalize clears the timer', () => {
  const h = harness([point('A', 'a')]);
  h.run({ _tleEnipPoll: true });
  assert.equal(h.run({ _tleEnipPoll: true }), null);
  assert.equal(runInContext('globalThis.__tleEnipPoll.skipped', h.context), 1);
  runInContext(`(function(){${ENIP_POLL_FINALIZE}})()`, h.context);
  assert.equal(runInContext('globalThis.__tleEnipPoll', h.context), undefined);
});
