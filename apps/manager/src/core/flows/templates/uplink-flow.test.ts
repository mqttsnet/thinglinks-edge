import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Script, createContext } from 'node:vm';
import { uplinkFlow, UPLINK_BACKLOG } from './uplink-flow.ts';

type Msg = Record<string, any>; // Fixture messages model the dynamic Node-RED message boundary.
const START = 1_800_000_000_000;

function fixture() {
  const nodes = uplinkFlow('plc');
  const uplink = nodes.find(n => n.id === 'uplink')!;
  let now = START;
  const statuses: Msg[] = [], warnings: string[] = [];
  class FixtureDate extends Date {
    constructor() { super(now); }
    static override now() { return now; }
  }
  const sandbox = createContext({ Date: FixtureDate, node: { id: 'uplink.1', status: (s: Msg) => statuses.push(s), warn: (s: string) => warnings.push(s) }, env: { get: (key: string) => key === 'TLE_MANAGER_URL' ? 'http://manager:9100/' : 'fixture-token' } });
  const execute = (source: unknown, msg: Msg = {}) => { sandbox.msg = msg; return new Script(`(function(msg){${String(source)}})(msg)`).runInContext(sandbox); };
  execute(uplink.initialize);
  const run = (msg: Msg) => JSON.parse(JSON.stringify(execute(uplink.func, msg) ?? null)) as Msg | null;
  let sequence = 0;
  const envelope = (value: number, report = true) => ({ nodeId: 'plc', serviceId: 'telemetry', payload: { __tlePresence: { version: 1, observerId: 'o', runNonce: 'r', generation: 1, sequence: ++sequence, kind: 'sample', report }, values: { t: value } } });
  return {
    nodes, run, statuses, warnings,
    sample: (value: number, report = true) => run(envelope(value, report)),
    offline: () => run({ nodeId: 'plc', serviceId: 'telemetry', payload: { __tlePresence: { version: 1, observerId: 'o', runNonce: 'r', generation: 1, sequence: ++sequence, kind: 'status', online: false } } }),
    held: (value: number) => run({ nodeId: 'plc', serviceId: 'telemetry', _tleBacklog: { observerId: 'o', runNonce: 'r' }, payload: { values: { t: value } } }),
    reply: (request: Msg, statusCode: unknown, payload: unknown = {}) => run({ ...request, statusCode, payload }),
    tick: () => run({ _tleUplinkTick: true }),
    advance: (ms: number) => { now += ms; },
    now: () => now,
    finalize: () => execute(uplink.finalize), initialize: () => execute(uplink.initialize),
  };
}
const buffered = (request: Msg | null) => {
  assert.ok(request, 'a buffered delivery is expected');
  assert.match(request.url, /\/api\/edge\/uplink\/buffered$/);
  return JSON.parse(request.payload) as { nodeId: string; samples: { observerId: string; runNonce: string; at: number; services: { serviceCode: string; values: Record<string, number> }[] }[] };
};
const values = (request: Msg | null) => buffered(request).samples.map(s => s.services[0]!.values.t);

test('live samples keep the observer envelope, carry their collection time and wait for each receipt', () => {
  const f = fixture();
  const first = f.sample(1)!;
  assert.equal(first.url, 'http://manager:9100/api/edge/uplink');
  assert.equal(first.method, 'POST'); assert.equal(first.headers.authorization, 'Bearer fixture-token');
  assert.equal(first.payload.collectedAt, START); assert.equal(first.payload.serviceId, 'telemetry');
  assert.equal(first.payload.data.__tlePresence.sequence, 1);
  f.advance(5); assert.equal(f.sample(2), null, 'observer sequences must not overtake each other');
  f.advance(5); const second = f.reply(first, 202, { accepted: 1 })!;
  assert.deepEqual(second.payload.data.values, { t: 2 });
  assert.equal(second.payload.collectedAt, START + 5, 'waiting in the queue does not move the collection time');
  assert.equal(f.reply(second, 202, { accepted: 1 }), null);
  assert.equal(f.tick(), null, 'nothing is left to replay');
  assert.equal(JSON.stringify(f.statuses).includes('fixture-token'), false);
});

test('samples collected while the Manager is stopped are kept and replayed in order with their original time', () => {
  const f = fixture();
  const lost = f.sample(1)!;
  assert.equal(f.reply(lost, 'ECONNREFUSED', 'Error: connect ECONNREFUSED'), null);
  assert.equal(f.reply(lost, 'ECONNREFUSED'), null, 'the HTTP node reports one failure to both its output and the catch node');
  for (let i = 2; i <= 45; i++) { f.advance(1000); assert.equal(f.sample(i), null, 'known outage: no request per sample'); }
  const probe = f.tick();
  assert.equal(values(probe).length, 45);
  assert.equal(f.reply(probe!, 'ENOTFOUND'), null);
  assert.equal(f.tick(), null, 'a failed probe backs off');
  f.advance(2000); const replay = f.tick()!, body = buffered(replay);
  assert.deepEqual(body.samples.map(s => s.services[0]!.values.t), Array.from({ length: 45 }, (_, i) => i + 1));
  assert.deepEqual(body.samples.map(s => s.at), Array.from({ length: 45 }, (_, i) => START + i * 1000));
  assert.deepEqual([body.nodeId, body.samples[0]!.observerId, body.samples[0]!.runNonce], ['plc', 'o', 'r']);
  assert.equal(f.reply(replay, 202, { accepted: 45 }), null);
  assert.equal(f.tick(), null);
  assert.match(f.sample(46)!.url, /\/uplink$/, 'live delivery resumes after the replay succeeded');
});

test('samples the observer could not submit are held and go out without waiting for another failure', () => {
  const f = fixture();
  assert.equal(f.held(7), null);
  assert.deepEqual(values(f.tick()), [7]);
});

test('offline observations and unchanged samples are never replayed', () => {
  const f = fixture();
  f.reply(f.offline()!, 'ETIMEDOUT'); f.offline(); f.sample(1, false);
  f.advance(3000); assert.equal(f.tick(), null, 'an empty backlog only reopens the live path');
  assert.match(f.sample(2)!.url, /\/uplink$/);
});

test('a saturated cloud queue postpones the replay without blocking live readings', () => {
  const f = fixture();
  const first = f.sample(1)!; f.sample(2);
  const next = f.reply(first, 503, { cloud: 'saturated', accepted: 1 })!;
  assert.deepEqual(next.payload.data.values, { t: 2 });
  f.reply(next, 202, { accepted: 1 });
  assert.equal(f.tick(), null); f.advance(5000);
  const replay = f.tick(); assert.deepEqual(values(replay), [1]);
  f.reply(replay!, 503, { cloud: 'saturated' }); assert.equal(f.tick(), null);
  f.advance(5000); assert.deepEqual(values(f.tick()), [1], 'kept until the Manager takes it');
});

test('expired observer sequences are replayed while refused data is dropped', () => {
  const f = fixture();
  f.reply(f.sample(1)!, 409, { code: 'OBSERVER_STALE' }); assert.deepEqual(values(f.tick()), [1]);
  const g = fixture();
  for (const [status, body] of [[409, { code: 'DEVICE_ID_NOT_GRANTED' }], [400, {}], [401, {}], [413, {}]] as const) g.reply(g.sample(1)!, status, body);
  g.advance(10000); assert.equal(g.tick(), null);
  const h = fixture(); h.held(1); h.reply(h.tick()!, 409, { code: 'DEVICE_ID_NOT_GRANTED' });
  h.advance(10000); assert.equal(h.tick(), null, 'a refused replay is not repeated for ever');
});

test('the backlog is bounded by samples and characters, drops the oldest and says so once', () => {
  const f = fixture(); f.reply(f.sample(0)!, 'ECONNREFUSED');
  for (let i = 1; i <= UPLINK_BACKLOG.maxSamples + 9; i++) f.sample(i);
  f.advance(3000); assert.equal(values(f.tick())[0], 10);
  assert.equal(f.warnings.length, 1);
  assert.match(String(f.statuses.at(-1)?.text), /丢弃/);
  const g = fixture(); g.reply(g.sample(0)!, 'ECONNREFUSED');
  const large = 'x'.repeat(UPLINK_BACKLOG.maxRequestChars - 1000);
  const fits = Math.floor(UPLINK_BACKLOG.maxChars / UPLINK_BACKLOG.maxRequestChars);
  for (let i = 0; i < fits + 4; i++) g.run({ nodeId: 'plc', serviceId: 'telemetry', _tleBacklog: { observerId: 'o', runNonce: 'r' }, payload: { values: { i, large } } });
  g.advance(3000); const first = buffered(g.tick());
  assert.equal(first.samples.length, 1, 'one request stays below the Manager body limit');
  assert.ok(first.samples[0]!.services[0]!.values.i! >= 1);
});

test('a replay request is limited to the points one Manager request accepts', () => {
  const f = fixture(); f.reply(f.sample(0)!, 'ECONNREFUSED');
  const services = [{ serviceCode: 'a', values: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`p${i}`, i])) }];
  for (let i = 0; i < 8; i++) f.run({ nodeId: 'plc', serviceId: 'a', _tleBacklog: { observerId: 'o', runNonce: 'r' }, payload: { services } });
  f.advance(3000); const points = buffered(f.tick()).samples.reduce((n, s) => n + s.services.reduce((m, g) => m + Object.keys(g.values).length, 0), 0);
  assert.ok(points <= UPLINK_BACKLOG.maxRequestPoints, String(points));
});

test('a request that never answers is retried, and answers from an earlier deployment are ignored', () => {
  const f = fixture(); const silent = f.sample(1)!; f.sample(2);
  f.advance(6000); f.tick(); f.advance(2000);
  const replay = f.tick()!; assert.deepEqual(values(replay), [1, 2]);
  assert.equal(f.reply(silent, 202, { accepted: 1 }), null);
  f.finalize(); assert.equal(f.sample(3), null); f.initialize();
  const fresh = f.sample(4)!; assert.equal(f.reply(silent, 'ECONNREFUSED'), null);
  assert.equal(f.reply(fresh, 202, { accepted: 1 }), null); assert.equal(f.tick(), null);
});

test('the generated group uses standard nodes only and never stores data outside its own function', () => {
  const { nodes } = fixture();
  assert.deepEqual(nodes.map(n => n.type).sort(), ['catch', 'function', 'http request', 'inject']);
  assert.equal(/context\.|flow\.|global\.(?:get|set)|require\(/.test(String(nodes.find(n => n.id === 'uplink')!.func)), false);
});
