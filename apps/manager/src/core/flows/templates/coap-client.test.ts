import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { buildCoapPlan } from './coap-address.ts';
import { COAP_FINALIZE, COAP_INITIALIZE, coapScript } from './coap-client.ts';

const HOST = '192.0.2.90';
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
/** Encodes a CoAP message the way a device would send it. */
function coap({ type, code, mid, token = Buffer.alloc(0), options = [], payload }: { type: number; code: number; mid: number; token?: Buffer; options?: [number, number[] | string][]; payload?: string | Buffer }) {
  const bytes = [0x40 | (type << 4) | token.length, code, mid >> 8, mid & 0xff, ...token];
  let last = 0;
  for (const [number, raw] of [...options].sort((a, b) => a[0] - b[0])) {
    const value = typeof raw === 'string' ? [...Buffer.from(raw)] : raw;
    const nibble = (n: number) => n < 13 ? [n, []] as const : n < 269 ? [13, [n - 13]] as const : [14, [(n - 269) >> 8, (n - 269) & 0xff]] as const;
    const [d, dx] = nibble(number - last), [l, lx] = nibble(value.length);
    bytes.push((d << 4) | l, ...dx, ...lx, ...value);
    last = number;
  }
  if (payload !== undefined) bytes.push(0xff, ...Buffer.from(payload));
  return Buffer.from(bytes);
}
const uint = (value: number) => value === 0 ? [] : value < 256 ? [value] : value < 65536 ? [value >> 8, value & 0xff] : [value >> 16, (value >> 8) & 0xff, value & 0xff];

function harness(sources: [string, string, string?][], timeoutMs = 5000) {
  const plan = buildCoapPlan(sources.map(([source, property, dataType = 'number']) => ({ source, property, dataType, scale: 1, offset: 0 })), 't');
  const script = coapScript({ host: HOST, timeoutMs, resources: plan.resources });
  const timers = new Map<number, [() => void, number]>(); let nextTimer = 1;
  const errors: string[] = [], sent: unknown[] = [], statuses: string[] = [];
  const context = createContext({
    Buffer, Math, setTimeout: (fn: () => void, ms: number) => { const id = nextTimer++; timers.set(id, [fn, ms]); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    node: { error: (text: string) => errors.push(text), send: (out: unknown) => sent.push(out), status: (s: { text?: string }) => statuses.push(String(s.text ?? '')) },
  });
  runInContext(`(function(){${COAP_INITIALIZE}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${script}})(msg)`, context); };
  /** Fires pending timers and returns their delays. */
  const fire = () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(([fn]) => fn()); return pending.map(([, ms]) => ms); };
  const reply = (frame: Buffer, ip = HOST) => run({ payload: frame, ip, port: 5683 });
  return { plan, run, fire, reply, timers, errors, sent, statuses, context, poll: () => run({ _tleCoapPoll: true }) };
}
const request = (out: unknown) => {
  const frame = ((out as unknown[])[0] as { payload: Buffer }).payload;
  const tkl = frame[0]! & 15;
  return { frame, type: frame[0]! >> 4 & 3, code: frame[1], mid: frame.readUInt16BE(2), token: frame.subarray(4, 4 + tkl), options: frame.subarray(4 + tkl) };
};

test('confirmable GET carries a token and the Uri-Path / Uri-Query options in order', () => {
  const h = harness([['/sensors/temperature?unit=c', 'temp']]);
  const sent = request(h.poll());
  assert.deepEqual([sent.type, sent.code, sent.token.length], [0, 0x01, 4]);
  assert.equal(sent.options.toString('hex'), 'b7' + Buffer.from('sensors').toString('hex') + '0b' + Buffer.from('temperature').toString('hex') + '46' + Buffer.from('unit=c').toString('hex'));
  assert.equal(h.poll(), null, 'a tick during a round is skipped, never queued');
  assert.throws(() => harness([['/a', 'a']], 50), /超时/);
});

test('piggybacked JSON and text responses, separate responses and block-wise transfer form one sample', () => {
  const h = harness([['/env#temperature', 'temp'], ['/env#data.humidity', 'hum'], ['/env#ok', 'ok', 'boolean'], ['/power', 'watts'], ['/log', 'log', 'string']]);
  let sent = request(h.poll());
  assert.equal(h.reply(coap({ type: 2, code: 0x45, mid: sent.mid, token: Buffer.from('xxxx'), payload: '{}' })), null, 'a foreign token is ignored');
  assert.equal(h.reply(coap({ type: 2, code: 0x45, mid: sent.mid, token: sent.token, payload: '{}' }), '192.0.2.99'), null, 'another host is ignored');
  let out = h.reply(coap({ type: 2, code: 0x45, mid: sent.mid, token: sent.token, options: [[12, uint(50)]], payload: '{"temperature":21.5,"data":{"humidity":40},"ok":true}' }));
  sent = request(out);
  assert.deepEqual([...sent.options.subarray(1)].map(b => String.fromCharCode(b)).join(''), 'power');
  assert.equal(h.reply(coap({ type: 2, code: 0x00, mid: sent.mid })), null, 'an empty ACK announces a separate response');
  assert.equal(h.timers.size, 1);
  out = h.reply(coap({ type: 0, code: 0x45, mid: 0x9000, token: sent.token, options: [[12, uint(0)]], payload: ' 1520.5 ' }));
  assert.equal(((h.sent.at(-1) as unknown[])[0] as { payload: Buffer }).payload.toString('hex'), '60009000', 'the separate CON response is acknowledged');
  sent = request(out);
  out = h.reply(coap({ type: 2, code: 0x45, mid: sent.mid, token: sent.token, options: [[23, uint((0 << 4) | 8 | 2)]], payload: 'a'.repeat(64) }));
  const next = request(out);
  assert.notEqual(next.mid, sent.mid);
  assert.deepEqual([...next.token], [...sent.token]);
  assert.equal(next.options.subarray(-2).toString('hex'), 'c1' + '12', 'Block2 asks for block 1 with the server size');
  const done = h.reply(coap({ type: 2, code: 0x45, mid: next.mid, token: next.token, options: [[23, uint((1 << 4) | 2)]], payload: 'bc' }));
  assert.deepEqual(plain(done), [null, { payload: { raw_0: 21.5, raw_1: 40, raw_2: true, raw_3: '1520.5', raw_4: 'a'.repeat(64) + 'bc' } }]);
  assert.deepEqual(h.errors, []); assert.equal(h.timers.size, 0); assert.equal(h.statuses.at(-1), '采集成功');
});

test('error codes, resets, missing fields and unsupported formats skip only their reads', () => {
  const h = harness([['/a', 'a'], ['/b', 'b'], ['/c#x', 'c'], ['/c#y.z', 'cz'], ['/d', 'd'], ['/e#v', 'e'], ['/f', 'f']]);
  let sent = request(h.poll());
  sent = request(h.reply(coap({ type: 2, code: 0x84, mid: sent.mid, token: sent.token })));
  sent = request(h.reply(coap({ type: 3, code: 0, mid: sent.mid })));
  sent = request(h.reply(coap({ type: 2, code: 0x45, mid: sent.mid, token: sent.token, payload: '{"x":3,"y":{"z":{"deep":1}}}' })));
  sent = request(h.reply(coap({ type: 2, code: 0x45, mid: sent.mid, token: sent.token, options: [[12, uint(60)]], payload: Buffer.from([0xa1]) })));
  sent = request(h.reply(coap({ type: 2, code: 0x45, mid: sent.mid, token: sent.token, options: [[12, uint(0)]], payload: 'plain' })));
  const done = h.reply(coap({ type: 2, code: 0x45, mid: sent.mid, token: sent.token, payload: '{"nested":{}}' }));
  assert.deepEqual(plain(done), [null, { payload: { raw_2: 3 } }]);
  assert.equal(h.errors.length, 1);
  assert.match(h.errors[0]!, /^COAP_ERROR: 6 项读取失败：\/a 返回 4\.04；\/b 设备复位了请求（RST）；\/c#y\.z 不是标量；\/d 内容格式 60 不受支持；\/e#v 文本内容不能按 JSON 路径读取；\/f 内容不是标量/);
  assert.match(h.statuses.at(-1)!, /6 项失败/);
});

test('retransmission with exponential back-off, then a timeout ends the round', () => {
  const h = harness([['/a', 'a']], 5000);
  const first = request(h.poll());
  assert.deepEqual(h.fire(), [1000]);
  assert.ok((h.sent.at(-1) as { payload: Buffer }[])[0]!.payload.equals(first.frame), 'the same message is retransmitted');
  assert.deepEqual(h.fire(), [2000]);
  assert.deepEqual(h.fire(), [2000], 'the last wait ends at the configured timeout');
  assert.match(h.errors[0]!, /^COAP_TIMEOUT: \/a 在 5000 毫秒内无应答/);
  assert.equal(h.sent.length, 2);
  const late = h.reply(coap({ type: 2, code: 0x45, mid: first.mid, token: first.token, payload: '1' }));
  assert.equal(late, null, 'a late answer after the timeout is ignored');
  assert.ok(request(h.poll()), 'the next cycle starts again');
});

test('send failures, duplicate separate responses and finalize', () => {
  const h = harness([['/a', 'a']]);
  h.poll();
  assert.equal(h.run({ error: { message: 'send EHOSTUNREACH 192.0.2.90:5683' } }), null);
  assert.match(h.errors[0]!, /^COAP_SEND_FAILED: send EHOSTUNREACH/);
  assert.equal(h.timers.size, 0);
  const sent = request(h.poll());
  h.reply(coap({ type: 2, code: 0, mid: sent.mid }));
  const separate = coap({ type: 0, code: 0x45, mid: 0x2222, token: sent.token, payload: '7' });
  assert.deepEqual(plain(h.reply(separate)), [null, { payload: { raw_0: 7 } }]);
  assert.equal(h.reply(separate), null);
  assert.equal(h.sent.length, 2);
  assert.equal(((h.sent.at(-1) as unknown[])[0] as { payload: Buffer }).payload.toString('hex'), '60002222', 'a retransmitted separate response is acknowledged again');
  const early = request(h.poll());
  const reordered = h.reply(coap({ type: 0, code: 0x45, mid: 0x3333, token: early.token, payload: '8' }));
  assert.deepEqual(plain(reordered), [null, { payload: { raw_0: 8 } }], 'a separate response that overtakes the empty ACK completes the request');
  assert.equal(h.reply(coap({ type: 2, code: 0, mid: early.mid })), null, 'the late empty ACK is ignored');
  assert.equal(h.reply(coap({ type: 1, code: 0x45, mid: 0x3334, token: early.token, payload: '9' })), null, 'a stale NON response is ignored');
  h.poll(); assert.equal(h.timers.size, 1);
  runInContext(`(function(){${COAP_FINALIZE}})()`, h.context);
  assert.equal(h.timers.size, 0);
});
