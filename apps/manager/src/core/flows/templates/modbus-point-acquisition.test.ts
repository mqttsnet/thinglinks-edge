import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script, createContext } from 'node:vm';
import { buildModbusPointPlan } from './modbus-point-plan.ts';
import { modbusPointRoundProgram, modbusPointAcquisitionScript, MODBUS_POINT_INITIALIZE, MODBUS_POINT_FINALIZE } from './modbus-point-acquisition.ts';

type Message = Record<string, any>;
const point = (source: number, overrides: Record<string, unknown> = {}) => ({ source: String(source), property: `p${source}`, dataType: 'uint16be', scale: 1, offset: 0, ...overrides });
function fixture(points = [point(0), point(100), point(200, { unitId: 2, pollInterval: 10 })]) {
  const plan = buildModbusPointPlan(points, { unitId: 1, interval: 1, serviceCode: 'data' });
  const timers = new Map<number, { at: number; fn: () => void }>(), errors: string[] = [], sent: Message[][] = [];
  let now = 1000, timerId = 0;
  const sandbox = createContext({ Date: { now: () => now }, Math,
    node: { error: (text: string) => errors.push(text), send: (output: Message[][]) => sent.push(output), status: () => {} },
    setTimeout: (fn: () => void, delay: number) => { const id = ++timerId; timers.set(id, { at: now + delay, fn }); return id; },
    clearTimeout: (id: number) => timers.delete(id),
    context: { get: () => { throw new Error('persistent state forbidden'); }, set: () => { throw new Error('persistent state forbidden'); } },
  });
  const execute = (source: string, message: Message = {}) => { sandbox.msg = structuredClone(message); return new Script(`(function(msg){${source}})(msg)`).runInContext(sandbox) as [Message | null, Message | null] | null; };
  const run = (message: Message) => execute(modbusPointAcquisitionScript(plan, 1000), message);
  execute(MODBUS_POINT_INITIALIZE);
  const ready = () => run({ _tleModbusPointStatus: true, status: { text: 'active', fill: 'green', shape: 'dot' } });
  ready();
  return { plan, run, poll: () => run({ _tleModbusPointPoll: true }),
    reply: (request: Message, values?: unknown[]) => ({ ...structuredClone(request), modbusRequest: { ...request.payload }, payload: values ?? Array(request.payload.quantity).fill(request.payload.address + 1) }),
    timers, errors, sent, ready, reset: () => { execute(MODBUS_POINT_INITIALIZE); ready(); }, close: () => execute(MODBUS_POINT_FINALIZE),
    elapseWithoutTimers(ms: number) { now += ms; },
    advance(ms: number) { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } },
  };
}

test('one native request is active across sparse blocks and stations; only complete groups are emitted', () => {
  const f = fixture(), first = f.poll()![0]!;
  assert.equal(first.payload.address, 0); assert.equal(f.poll(), null); assert.equal(f.timers.size, 1);
  const second = f.run(f.reply(first))!;
  assert.equal(second[0]?.payload.address, 100); assert.equal(second[1], null);
  const completed = f.run(f.reply(second[0]!))!;
  assert.deepEqual(JSON.parse(JSON.stringify(completed[1]?.payload)), { groupIndex: 0, blocks: [[1], [101]] });
  assert.equal(completed[0]?.payload.unitid, 2); assert.equal(f.timers.size, 1);
  const last = f.run(f.reply(completed[0]!))!;
  assert.equal(last[0], null); assert.equal(last[1]?.payload.groupIndex, 1); assert.equal(f.timers.size, 0);
  assert.equal(f.poll(), null);
});

test('failed groups never emit partial or old values; independent stations continue', () => {
  const f = fixture(), first = f.poll()![0]!, second = f.run(f.reply(first))![0]!;
  const next = f.run({ ...second, error: { message: 'read failure' } })!;
  assert.equal(next[1], null); assert.equal(next[0]?.payload.unitid, 2); assert.equal(f.errors.length, 1);
  assert.equal(f.run(f.reply(second)), null, 'late response cannot pollute another station');
  f.run(f.reply(next[0]!)); f.advance(1000);
  const fresh = f.poll()![0]!; assert.equal(fresh.payload.address, 0);
  const freshSecond = f.run(f.reply(fresh, [9]))![0]!;
  assert.deepEqual(JSON.parse(JSON.stringify(f.run(f.reply(freshSecond, [8]))?.[1]?.payload.blocks)), [[9], [8]]);
});

test('watchdogs terminate stalled groups and preserve the next due group until the native client is active', () => {
  const f = fixture(), old = f.poll()![0]!;
  f.advance(1300);
  assert.equal(f.errors.length, 1); assert.equal(f.sent.length, 0);
  assert.equal(f.poll(), null); assert.equal(f.timers.size, 0);
  f.ready(); assert.equal(f.poll()?.[0]?.payload.unitid, 2); assert.equal(f.timers.size, 1);
  assert.equal(f.run(f.reply(old)), null, 'late data cannot affect the newly active group');
  f.close(); assert.equal(f.timers.size, 0); f.advance(5000); assert.equal(f.errors.length, 1);
});

test('overdue fast groups cannot starve slow groups and do not accumulate missed polls', () => {
  const f = fixture([point(0, { pollInterval: 0.1 }), point(10, { unitId: 2, pollInterval: 5 })]);
  let request = f.poll()![0]!;
  for (let i = 0; i < 100; i++) assert.equal(f.poll(), null);
  f.advance(200); let output = f.run(f.reply(request))!;
  assert.equal(output[0]?.payload.unitid, 2); request = output[0]!;
  output = f.run(f.reply(request))!; assert.equal(output[0]?.payload.unitid, 1);
  output = f.run(f.reply(output[0]!))!; assert.equal(output[0], null);
  assert.equal(f.poll(), null); assert.equal(f.timers.size, 0);
});

test('matching request identity and word/bit values are validated before completing a group', () => {
  for (const mutate of [
    (m: Message) => { m.modbusRequest.fc = 4; }, (m: Message) => { m.modbusRequest.unitid = 2; },
    (m: Message) => { m.modbusRequest.address++; }, (m: Message) => { m.modbusRequest.quantity++; },
    (m: Message) => { m.payload = []; }, (m: Message) => { m.payload = [65536]; },
  ]) {
    const f = fixture([point(0)]), request = f.poll()![0]!, response = f.reply(request); mutate(response);
    assert.equal(f.run(response), null); assert.equal(f.errors.length, 1); assert.equal(f.timers.size, 0);
  }
  const f = fixture([point(0, { functionCode: '1', dataType: 'boolean' })]);
  const request = f.poll()![0]!;
  assert.deepEqual(JSON.parse(JSON.stringify(f.run(f.reply(request, [true, 0, 0, 0, 0, 0, 0, 0]))?.[1]?.payload.blocks)), [[true]]);
});

test('redeploy clears watchdogs and fences delayed replies even in the same millisecond', () => {
  const f = fixture(), old = f.poll()![0]!; f.reset(); assert.equal(f.timers.size, 0);
  const fresh = f.poll()![0]!; assert.equal(f.run(f.reply(old)), null);
  assert.equal(f.run(f.reply(fresh))?.[0]?.payload.address, 100);
  f.close(); assert.equal(f.poll(), null); assert.equal(f.timers.size, 0);
});

test('leased group rounds respect an absolute deadline and group identity', () => {
  const f = fixture(), group = f.plan.groups[0]!;
  const advance = new Script(`${modbusPointRoundProgram(group, 1000)};advanceModbusPointRound`).runInNewContext();
  const first = advance(null, { kind: 'start', nonce: 'lease', deadline: 1600 }, 1000);
  const second = advance(first.state, { kind: 'reply', message: f.reply(first.request) }, 1500);
  assert.equal(second.state.deadline, 1600);
  const expired = advance(second.state, { kind: 'reply', message: f.reply(second.request) }, 1600);
  assert.equal(expired.failure, 'READ_TIMEOUT'); assert.equal(expired.complete, undefined);
});

test('300 two-word points finish in bounded blocks with no value split between native reads', () => {
  const f = fixture(Array.from({ length: 300 }, (_, i) => point(i * 2, { dataType: 'float32be' })));
  let output = f.poll(), requests = 0, words = 0;
  while (output?.[0]) {
    const request = output[0]; requests++; words += request.payload.quantity;
    assert.ok(request.payload.quantity <= 125); assert.equal(request.payload.quantity % 2, 0);
    assert.equal(f.timers.size, 1); output = f.run(f.reply(request));
  }
  assert.equal(requests, 5); assert.equal(words, 600);
  assert.equal(output?.[1]?.payload.blocks.flat().length, 600); assert.equal(f.timers.size, 0);
});

test('duplicate reader and Catch failures, reordered groups and stale watchdogs cannot cancel a newer request', () => {
  const f = fixture(), first = f.poll()![0]!, expiredTimer = [...f.timers.values()][0]!;
  const failure = { ...first, error: { message: 'read failed' } };
  const independent = f.run(failure)![0]!;
  assert.equal(f.run(failure), null, 'native empty output and Catch may both return the same failed request');
  const forged: Message = f.reply(independent); forged._tleModbusPointCycle.groupIndex = 0;
  assert.equal(f.run(forged), null);
  f.advance(10); expiredTimer.fn();
  assert.equal(f.errors.length, 1); assert.equal(f.sent.length, 0); assert.equal(f.timers.size, 1);
  assert.equal(f.run(f.reply(independent))?.[1]?.payload.groupIndex, 1);
});

test('a watchdog queued before redeploy cannot mutate or send after a new Function generation starts', () => {
  const f = fixture(); f.poll(); const previousTimer = [...f.timers.values()][0]!;
  f.reset(); const next = f.poll()![0]!; previousTimer.fn();
  assert.equal(f.sent.length, 0); assert.equal(f.errors.length, 0); assert.equal(f.timers.size, 1);
  assert.equal(f.run(f.reply(next))?.[0]?.payload.address, 100);
  f.close(); previousTimer.fn(); assert.equal(f.sent.length, 0); assert.equal(f.timers.size, 0);
});

test('native reconnect never burns healthy groups turns or lets the failing first station starve them', () => {
  const f = fixture([point(0), point(100), point(200, { unitId: 2, pollInterval: 1 }), point(300, { unitId: 3 })]);
  const first = f.poll()![0]!, failedBlock = f.run(f.reply(first))![0]!;
  assert.equal(f.run({ ...failedBlock, error: { message: 'Timed out' } }), null);
  for (let i = 0; i < 10; i++) {
    f.advance(200); assert.equal(f.poll(), null, 'reconnecting clients must not consume healthy group turns');
  }
  f.ready(); const healthy = f.poll()![0]!;
  assert.equal(healthy.payload.unitid, 2, 'resume the group following the timed-out station');
  assert.equal(f.run(f.reply(healthy))?.[1]?.payload.groupIndex, 1);
});

test('not-ready native response preserves that group for retry after a confirmed active status', () => {
  const f = fixture([point(0), point(100, { unitId: 2 })]), first = f.poll()![0]!;
  const healthy = f.run(f.reply(first))![0]!;
  assert.equal(f.run({ ...healthy, error: { message: 'Client Not Ready To Read At State activated' } }), null);
  f.advance(2000); assert.equal(f.poll(), null);
  f.ready(); const retry = f.poll()![0]!;
  assert.equal(retry.payload.unitid, 2); assert.equal(f.run(f.reply(healthy)), null);
  assert.equal(f.run(f.reply(retry))?.[1]?.payload.groupIndex, 1);
});

test('reading-done statuses do not pause the reader, while native lifecycle failures do', () => {
  const f = fixture([point(0)]);
  f.run({ _tleModbusPointStatus: true, status: { text: 'reading done', fill: 'yellow', shape: 'ring' } });
  const request = f.poll()![0]!; f.run(f.reply(request));
  f.run({ _tleModbusPointStatus: true, status: { text: 'retrying after 500 msec. (attempt 1)', fill: 'yellow', shape: 'ring' } });
  f.advance(5000); assert.equal(f.poll(), null);
  f.run({ _tleModbusPointStatus: true, status: { text: 'active', fill: 'green', shape: 'ring' } });
  assert.equal(f.poll(), null, 'native default activity ring does not prove the client is active');
  f.ready(); assert.ok(f.poll()?.[0]);
});

test('a valid native completion after the coordinator deadline resumes scheduling without publishing its expired values', () => {
  const f = fixture(), request = f.poll()![0]!;
  f.advance(1300); assert.equal(f.poll(), null);
  f.run({ _tleModbusPointStatus: true, status: { text: 'reading done', fill: 'yellow', shape: 'ring' } });
  assert.equal(f.run(f.reply(request)), null, 'late data is never published');
  assert.equal(f.poll()?.[0]?.payload.unitid, 2, 'native completion proves the request is finished even without a reconnect active event');
});

test('wrong-identity late replies and old generation completions do not restore readiness', () => {
  const f = fixture(), old = f.poll()![0]!;
  f.advance(1300);
  const wrong: Message = f.reply(old); wrong.modbusRequest.address++;
  assert.equal(f.run(wrong), null); assert.equal(f.poll(), null);
  f.reset(); const current = f.poll()![0]!; f.advance(1300);
  assert.equal(f.run(f.reply(old)), null); assert.equal(f.poll(), null);
  assert.equal(f.run(f.reply(current)), null); assert.equal(f.poll()?.[0]?.payload.unitid, 2);
});

test('late connection timeouts keep waiting, while a completed native protocol exception frees its finished request', () => {
  const f = fixture(), first = f.poll()![0]!; f.advance(1300);
  assert.equal(f.run({ ...first, error: { message: 'Timed out' } }), null);
  assert.equal(f.poll(), null); f.ready(); const second = f.poll()![0]!; f.advance(1300);
  assert.equal(f.run({ ...second, error: { message: 'Modbus exception 2: Illegal data address' } }), null);
  assert.ok(f.poll()?.[0]); assert.equal(f.sent.length, 0, 'expired completion never produces telemetry');
});

test('a delayed valid reply before its overdue watchdog discards the round but immediately advances the free native client', () => {
  const f = fixture(), first = f.poll()![0]!;
  f.elapseWithoutTimers(1300);
  const next = f.run(f.reply(first))!;
  assert.equal(next[1], null); assert.equal(next[0]?.payload.unitid, 2);
  assert.equal(f.errors.length, 1); assert.equal(f.timers.size, 1);
});
