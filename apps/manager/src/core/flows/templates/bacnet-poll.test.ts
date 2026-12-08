import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { buildBacnetPlan } from './bacnet-address.ts';
import { BACNET_POLL_FINALIZE, BACNET_POLL_INITIALIZE, bacnetPollScript, bacnetRequests, rpmServiceData, rpServiceData } from './bacnet-poll.ts';

const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
const point = (source: string, property: string, dataType = 'number') => ({ source, property, dataType, scale: 1, offset: 0 });
const hex = (text: string) => Buffer.from(text.replace(/\s+/g, ''), 'hex');

test('ReadPropertyMultiple and ReadProperty service data match ASHRAE 135 Annex F encodings', () => {
  // Annex F: analog-input 16, present-value (85) and reliability (103).
  assert.equal(rpmServiceData([{ oid: 16, property: 85 }, { oid: 16, property: 103 }]), '0c000000101e095509671f');
  assert.equal(rpServiceData({ oid: 5, property: 85 }), '0c000000051955');
  // Two objects in one request, a two-byte property identifier and the largest instance number.
  assert.equal(rpmServiceData([{ oid: 1, property: 5000 }, { oid: 4194302, property: 85 }]), '0c000000011e0a13881f' + '0c003ffffe1e09551f');
  assert.equal(rpServiceData({ oid: 4194302, property: 70000 }), '0c003ffffe1b011170');
});

function harness(sources: [string, string, string?][], batch = 16, host = '192.0.2.9') {
  const plan = buildBacnetPlan(sources.map(([source, property, type]) => point(source, property, type)), 't', batch);
  const script = bacnetPollScript({ host, timeoutMs: 1000, requests: bacnetRequests(plan) });
  const timers = new Map<number, () => void>(); let nextTimer = 1;
  const errors: string[] = [], warnings: string[] = [], statuses: string[] = [];
  const context = createContext({
    Buffer, setTimeout: (fn: () => void) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout: (id: number) => { timers.delete(id); },
    node: { error: (text: string) => errors.push(text), warn: (text: string) => warnings.push(text), status: (s: { text?: string }) => statuses.push(String(s.text ?? '')) },
  });
  runInContext(`(function(){${BACNET_POLL_INITIALIZE}})()`, context);
  const run = (msg: Record<string, unknown>) => { context.msg = msg; return runInContext(`(function(msg){${script}})(msg)`, context); };
  const fire = () => { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); };
  const reply = (apdu: Buffer, extra: Record<string, unknown> = {}) => run({ payload: bvlc(apdu), ip: host, port: 47808, ...extra });
  return { plan, run, fire, timers, errors, warnings, statuses, context, reply, poll: () => run({ _tleBacnetPoll: true }) };
}

function bvlc(apdu: Buffer, npdu = hex('0100'), fn = 0x0a): Buffer {
  const head = Buffer.from([0x81, fn, 0, 0]), forwarded = fn === 0x04 ? hex('c0000201bac0') : Buffer.alloc(0);
  const frame = Buffer.concat([head, forwarded, npdu, apdu]);
  frame.writeUInt16BE(frame.length, 2);
  return frame;
}
const sent = (out: unknown) => (out as [{ payload: Buffer }, null])[0].payload;
const invokeOf = (out: unknown) => sent(out)[8]!;
const ack = (invoke: number, service: number, data: string) => Buffer.concat([Buffer.from([0x30, invoke, service]), hex(data)]);

test('one ReadPropertyMultiple per batch decodes every value type and reports property errors once per round', () => {
  const h = harness([['AI:16', 'temp'], ['AI:16/reliability', 'rel'], ['AI:16/status-flags', 'flags'], ['BI:1/out-of-service', 'oos', 'boolean'],
    ['BV:2', 'run', 'boolean'], ['CSV:3', 'name', 'string'], ['IV:4', 'delta'], ['PIV:5', 'count'], ['LAV:6', 'energy'], ['AI:99', 'missing']]);
  const first = h.poll();
  const frame = sent(first);
  assert.equal(frame.subarray(0, 2).toString('hex'), '810a');
  assert.equal(frame.readUInt16BE(2), frame.length);
  assert.equal(frame.subarray(4, 8).toString('hex'), '01040005', 'NPDU expects a reply; APDU accepts 1476 bytes, unsegmented');
  assert.equal(frame[9], 0x0e);
  assert.equal(h.poll(), null, 'a tick during a round is skipped, never queued');
  const id = invokeOf(first);
  const done = h.reply(ack(id, 0x0e, [
    '0c00000010 1e 2955 4e 444290999a 4f 2967 4e 9100 4f 296f 4e 820440 4f 1f', // 72.3, no-fault, fault flag
    '0c00c00001 1e 2951 4e 11 4f 1f', // out-of-service true
    '0c01400002 1e 2955 4e 9101 4f 1f', // active
    '0c0a000003 1e 2955 4e 7506 0048656c6c6f 4f 1f', // UTF-8 "Hello"
    '0c0b400004 1e 2955 4e 31fe 4f 1f', // signed -2
    '0c0c000005 1e 2955 4e 23 0186a0 4f 1f', // unsigned 100000
    '0c0b800006 1e 2955 4e 5508 4058c00000000000 4f 1f', // double 99
    '0c00000063 1e 2955 5e 9101 911f 5f 1f', // object / unknown-object
  ].join('')));
  assert.equal(done[0], null);
  assert.deepEqual(plain(done[1].payload), { raw_0: 72.3, raw_1: 0, raw_2: 2, raw_3: true, raw_4: 1, raw_5: 'Hello', raw_6: -2, raw_7: 100000, raw_8: 99 });
  assert.deepEqual(h.errors, ['BACNET_ERROR: 1 个属性读取失败：AI:99（object/unknown-object）']);
  assert.equal(h.timers.size, 0);
});

test('replies are matched by source address, invoke ID and service; routed and forwarded replies are accepted', () => {
  const h = harness([['AV:1', 'a']]);
  const id = invokeOf(h.poll());
  const value = ack(id, 0x0e, '0c00800001 1e 2955 4e 4441a80000 4f 1f');
  assert.equal(h.reply(value, { ip: '192.0.2.10' }), null, 'other device');
  assert.equal(h.reply(ack((id + 1) % 256, 0x0e, '')), null, 'other invoke ID');
  assert.equal(h.run({ payload: Buffer.from('hello'), ip: '192.0.2.9' }), null, 'not BACnet/IP');
  assert.equal(h.run({ payload: bvlc(hex('0001'), hex('0180')), ip: '192.0.2.9' }), null, 'network layer message');
  assert.equal(h.reply(Buffer.from([0x10, 0x00, 0xc4])), null, 'unconfirmed request such as I-Am');
  // SNET 1, SLEN 1, SADR 5: a reply routed from another network still carries our invoke ID.
  const routed = h.run({ payload: bvlc(value, hex('0108 0001 01 05')), ip: '192.0.2.9' });
  assert.deepEqual(plain(routed[1].payload), { raw_0: 21 });
  const again = invokeOf(h.poll());
  const forwarded = h.run({ payload: bvlc(ack(again, 0x0e, '0c00800001 1e 2955 4e 4441a80000 4f 1f'), hex('0100'), 0x04), ip: '192.0.2.9' });
  assert.deepEqual(plain(forwarded[1].payload), { raw_0: 21 });
  assert.notEqual(again, id);
});

test('ReadPropertyMultiple rejection falls back to ReadProperty: Reject 9 for the device, errors and aborts per request', () => {
  const h = harness([['AI:1', 'a'], ['AI:2', 'b'], ['AI:3', 'c']], 2);
  let out = h.poll();
  out = h.reply(Buffer.from([0x60, invokeOf(out), 9]));
  assert.match(h.warnings[0]!, /Reject 9.*unrecognized-service.*逐个属性/);
  assert.equal(sent(out)[9], 0x0c);
  assert.equal(sent(out).subarray(10).toString('hex'), '0c000000011955');
  out = h.reply(ack(invokeOf(out), 0x0c, '0c00000001 1955 3e 4441200000 3f'));
  assert.equal(sent(out).subarray(10).toString('hex'), '0c000000021955');
  out = h.reply(Buffer.from([0x50, invokeOf(out), 0x0c, 0x91, 0x02, 0x91, 0x20]));
  assert.equal(sent(out).subarray(10).toString('hex'), '0c000000031955', 'the second request also uses ReadProperty once the device rejected the service');
  out = h.reply(ack(invokeOf(out), 0x0c, '0c00000003 1955 3e 4441300000 3f'));
  assert.deepEqual(plain(out[1].payload), { raw_0: 10, raw_2: 11 });
  assert.deepEqual(h.errors, ['BACNET_ERROR: 1 个属性读取失败：AI:2（property/unknown-property）']);
  assert.equal(sent(h.poll())[9], 0x0c, 'later rounds keep using ReadProperty');

  const g = harness([['AI:1', 'a'], ['AI:2', 'b'], ['AI:3', 'c']], 2);
  out = g.reply(Buffer.from([0x50, invokeOf(g.poll()), 0x0e, 0x0e, 0x91, 0x01, 0x91, 0x1f, 0x0f, 0x1c, 0x00, 0x00, 0x00, 0x02]));
  assert.match(g.warnings[0]!, /object\/unknown-object.*此请求改为逐个属性/);
  out = g.reply(ack(invokeOf(out), 0x0c, '0c00000001 1955 3e 4441200000 3f'));
  out = g.reply(Buffer.from([0x71, invokeOf(out), 4]));
  assert.equal(sent(out)[9], 0x0e, 'the other request still uses ReadPropertyMultiple');
  out = g.reply(Buffer.from([0x71, invokeOf(out), 4]));
  assert.match(g.warnings[1]!, /Abort 4.*segmentation-not-supported/);
  out = g.reply(ack(invokeOf(out), 0x0c, '0c00000003 1955 3e 4441300000 3f'));
  assert.deepEqual(plain(out[1].payload), { raw_0: 10, raw_2: 11 });
  assert.match(g.errors[0]!, /^BACNET_ERROR: 1 个属性读取失败：AI:2（Abort 4 segmentation-not-supported）/);
  out = g.poll();
  assert.equal(sent(out)[9], 0x0c, 'a request that fell back stays on ReadProperty');
});

test('timeouts, malformed answers and send failures end the round; unsupported values only skip their point', () => {
  const h = harness([['AV:1', 'a'], ['AV:2', 'b'], ['AV:3', 'c']]);
  let id = invokeOf(h.poll());
  const done = h.reply(ack(id, 0x0e, '0c00800001 1e 2955 4e 00 4f 1f 0c00800002 1e 2955 4e 0e 4441a80000 0f 4f 1f 0c00800003 1e 2955 4e 4400000000 4f 1f'));
  assert.deepEqual(plain(done[1].payload), { raw_2: 0 });
  assert.match(h.errors.at(-1)!, /^BACNET_ERROR: 2 个属性读取失败：AV:1（值为 NULL）；AV:2（不支持的构造值或数组）/);

  id = invokeOf(h.poll());
  assert.equal(h.reply(ack(id, 0x0c, '')), null);
  assert.match(h.errors.at(-1)!, /^BACNET_RESPONSE: 请求 AV:1 等 3 个属性 收到其他服务的应答/);
  id = invokeOf(h.poll());
  assert.equal(h.reply(ack(id, 0x0e, '0c00800001 1e 2955 4e 44')), null);
  assert.match(h.errors.at(-1)!, /^BACNET_RESPONSE: 请求 AV:1 等 3 个属性 的应答格式无效/);
  assert.equal(h.reply(ack(id, 0x0e, '')), null, 'late replies after a failed round are dropped');

  h.poll(); h.fire();
  assert.match(h.errors.at(-1)!, /^BACNET_TIMEOUT: 请求 AV:1 等 3 个属性 在 1000 毫秒内无应答/);
  assert.equal(h.run({ error: { message: 'send EHOSTUNREACH 192.0.2.9:47808' } }), null);
  const failures = h.errors.length;
  h.poll();
  assert.equal(h.run({ error: { message: 'send EHOSTUNREACH 192.0.2.9:47808' } }), null);
  assert.match(h.errors.at(-1)!, /^BACNET_SEND_FAILED: send EHOSTUNREACH/);
  assert.equal(h.errors.length, failures + 1, 'an idle send error is not a failure');

  h.poll();
  const stale = [...h.timers.values()];
  runInContext(`(function(){${BACNET_POLL_INITIALIZE}})()`, h.context);
  stale.forEach(fn => fn());
  assert.equal(h.errors.length, failures + 1, 'timers of a replaced deployment are inert');
  runInContext(`(function(){${BACNET_POLL_FINALIZE}})()`, h.context);
  assert.equal(h.poll(), null);
  assert.equal(h.timers.size, 0);
});

test('character sets, bit strings, dates and float32 tails decode to plain values', () => {
  const h = harness([['CSV:1', 'utf8', 'string'], ['CSV:2', 'latin', 'string'], ['CSV:3', 'ucs2', 'string'], ['AI:4', 'real'], ['130:5/85', 'oid', 'string'], ['130:6/85', 'date', 'string']]);
  const id = invokeOf(h.poll());
  const done = h.reply(ack(id, 0x0e, [
    '0c0a000001 1e 2955 4e 7507 00e6b8a9e5baa6 4f 1f', // UTF-8 温度
    '0c0a000002 1e 2955 4e 74 05e9e8e0 4f 1f', // ISO-8859-1 éèà, length inline
    '0c0a000003 1e 2955 4e 7505 046e295ea6 4f 1f', // UCS-2 温度
    '0c00000004 1e 2955 4e 4441aa6666 4f 1f', // float32 21.3
    '0c20800005 1e 2955 4e c400000010 4f 1f', // object identifier AI:16
    '0c20800006 1e 2955 4e a47c0c0903 4f 1f', // 2024-12-09
  ].join('')));
  assert.deepEqual(plain(done[1].payload), { raw_0: '温度', raw_1: 'éèà', raw_2: '温度', raw_3: 21.3, raw_4: '0:16', raw_5: '2024-12-09' });
  assert.deepEqual(h.errors, []);
});
