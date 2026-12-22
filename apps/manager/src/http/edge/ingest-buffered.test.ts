import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { openDb } from '../../core/db.ts';
import { ValueHistory } from '../../core/edge/history.ts';
import { registerIngest } from './ingest.ts';
import type { HttpContext } from '../context.ts';
import type { DataReportPayload } from '../../core/cloud/batch.ts';

type Service = { serviceCode: string; values: Record<string, unknown> };
async function fixture(extra: { sink?: (payload: DataReportPayload) => Promise<void>; granted?: boolean; minGapSec?: number } = {}) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('i','I','test',512,0.5,'/red/i/','test')").run();
  const app = Fastify(); const batches: DataReportPayload[] = []; const observed: { state: boolean | undefined; fresh: boolean }[] = []; const alarms: unknown[] = [];
  registerIngest(app, { db, config: { basePath: '' }, repo: { allIngestTokens: () => new Map([['token', 'i']]), ingestToken: () => 'token' },
    guard: () => ({ username: 'admin' }), valueHistory: new ValueHistory(db, { maxRows: 1000, minGapSec: extra.minGapSec ?? 0 }),
    presence: { observeAggregate: (_i: string, _d: string, state: boolean | undefined, fresh: boolean) => observed.push({ state, fresh }) },
    pointAlarms: { observe: (_i: string, values: unknown[]) => alarms.push(...values) },
    ...(extra.granted === false ? { deviceIdentities: { use: () => false } } : {}),
    cloudSink: extra.sink ?? (async (payload: DataReportPayload) => { batches.push(payload); }),
  } as unknown as HttpContext);
  const post = (path: string, payload: object, token = 'token') => app.inject({ method: 'POST', url: `/api/edge/${path}`, payload, headers: { authorization: `Bearer ${token}` } });
  await post('devices', { nodeId: 'd', name: 'Device' });
  const scope = { nodeId: 'd', observerId: 'collector', runNonce: 'run' };
  const challenge = await post('observers/challenge', scope);
  const generation = (await post('observers/activate', { ...scope, ticket: challenge.json().ticket })).json().generation as number;
  const live = (sequence: number, t: number, collectedAt?: number) => post('uplink', { nodeId: 'd', serviceId: 's', ...(collectedAt === undefined ? {} : { collectedAt }), data: { __tlePresence: { version: 1, observerId: 'collector', runNonce: 'run', generation, sequence, kind: 'sample' }, values: { t } } });
  const sample = (at: number, t: unknown, more: object = {}) => ({ observerId: 'collector', runNonce: 'run', at, services: [{ serviceCode: 's', values: { t } }] as Service[], ...more });
  const replay = (samples: object[], more: object = {}) => post('uplink/buffered', { nodeId: 'd', samples, ...more });
  const history = () => (db.prepare("SELECT at,value FROM field_value_history WHERE tag_id='t' ORDER BY at").all() as { at: string; value: string }[]).map(r => [Date.parse(r.at), JSON.parse(r.value)]);
  const current = () => { const row = db.prepare("SELECT last_value v,last_at at FROM field_tag WHERE tag_id='t'").get() as { v: string; at: string }; return [JSON.parse(row.v), Date.parse(row.at)]; };
  const device = () => db.prepare("SELECT online,last_seen FROM field_device WHERE node_id='d'").get() as { online: number; last_seen: string | null };
  return { db, app, post, live, sample, replay, history, current, device, batches, observed, alarms, close: async () => { await app.close(); db.close(); } };
}
const times = (batches: DataReportPayload[]) => batches.flatMap(b => b.devices.flatMap(d => d.services.map(s => [s.eventTime, s.data['t']])));

test('replayed samples fill the gap at their own time and leave the newer live value, presence and alarms alone', async () => {
  const f = await fixture(), now = Date.now();
  try {
    assert.equal((await f.live(1, 1, now - 20000)).statusCode, 202);
    assert.equal((await f.live(2, 9, now)).statusCode, 202);
    const seen = f.device(), notices = f.observed.length, alarms = f.alarms.length;
    const response = await f.replay([f.sample(now - 15000, 2), f.sample(now - 10000, 3)]);
    assert.equal(response.statusCode, 202, response.body);
    assert.deepEqual({ accepted: response.json().accepted, skipped: response.json().skipped }, { accepted: 2, skipped: 0 });
    assert.deepEqual(f.history(), [[now - 20000, 1], [now - 15000, 2], [now - 10000, 3], [now, 9]]);
    assert.deepEqual(f.current(), [9, now]);
    assert.deepEqual(f.device(), seen); assert.equal(f.observed.length, notices); assert.equal(f.alarms.length, alarms);
    assert.equal((f.db.prepare('SELECT last_sequence n FROM presence_observer').get() as { n: number }).n, 2);
  } finally { await f.close(); }
  assert.deepEqual(times(f.batches).sort((a, b) => Number(a[0]) - Number(b[0])), [[now - 20000, 1], [now - 15000, 2], [now - 10000, 3], [now, 9]], 'the cloud receives the original collection times');
});

test('a replay newer than the last live value updates the current value but never claims the device is online', async () => {
  const f = await fixture(), now = Date.now();
  try {
    await f.live(1, 1, now - 20000);
    f.db.prepare("UPDATE field_device SET online=0").run();
    await f.replay([f.sample(now - 1000, 5)]);
    assert.deepEqual(f.current(), [5, now - 1000]);
    assert.equal(f.device().online, 0); assert.equal(f.device().last_seen, new Date(now - 1000).toISOString());
  } finally { await f.close(); }
});

test('repeating a replay whose answer was lost does not duplicate local history', async () => {
  const f = await fixture(), now = Date.now();
  try {
    await f.live(1, 1, now - 5000);
    const samples = [f.sample(now - 5000, 1), f.sample(now - 4000, 2)];
    await f.replay(samples); await f.replay(samples);
    assert.deepEqual(f.history(), [[now - 5000, 1], [now - 4000, 2]]);
  } finally { await f.close(); }
});

test('replayed history follows the local sampling interval', async () => {
  const f = await fixture({ minGapSec: 60 }), now = Date.now();
  try {
    await f.replay([0, 1, 2, 70].map(s => f.sample(now - 100000 + s * 1000, 4)));
    assert.deepEqual(f.history().map(row => row[0]), [now - 100000, now - 30000]);
  } finally { await f.close(); }
});

test('samples of a superseded run or with an impossible time are skipped, the rest is kept', async () => {
  const f = await fixture(), now = Date.now();
  try {
    const response = await f.replay([f.sample(now - 3000, 1), f.sample(now - 2000, 2, { runNonce: 'old-run' }), f.sample(now - 2000, 2, { observerId: 'unknown' }), f.sample(now + 3600000, 3), f.sample(now - 30 * 86400000, 4)]);
    assert.equal(response.statusCode, 202); assert.equal(response.json().accepted, 1); assert.equal(response.json().skipped, 4);
    assert.deepEqual(f.history(), [[now - 3000, 1]]);
  } finally { await f.close(); }
});

test('replay needs the instance token and a bounded, well-formed body', async () => {
  const f = await fixture(), now = Date.now();
  try {
    assert.equal((await f.post('uplink/buffered', { nodeId: 'd', samples: [f.sample(now, 1)] }, 'other')).statusCode, 401);
    const wide = { serviceCode: 's', values: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`p${i}`, i])) };
    for (const body of [{}, { samples: [] }, { samples: 'x' }, { nodeId: '', samples: [f.sample(now, 1)] }, { samples: [f.sample(now, 1, { at: 'soon' })] },
      { samples: [f.sample(now, 1, { services: [] })] }, { samples: [f.sample(now, 1, { services: [{ serviceCode: 's', values: { ['__proto__x'.slice(0, 9)]: 1 } }] })] },
      { samples: Array.from({ length: 201 }, () => f.sample(now, 1)) }, { samples: Array.from({ length: 4 }, () => f.sample(now, 1, { services: [wide] })) }]) {
      const response = await f.post('uplink/buffered', { nodeId: 'd', ...body });
      assert.equal(response.statusCode, 400, JSON.stringify(body).slice(0, 80));
    }
    assert.deepEqual(f.history(), []);
  } finally { await f.close(); }
});

test('replay yields to live data: a half-full cloud queue answers 503 before anything is stored', async () => {
  let release!: () => void; const blocked = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ sink: () => blocked }), now = Date.now();
  try {
    let sequence = 0;
    for (let i = 0; i < 4; i++) { await f.live(++sequence, i, now + i); await new Promise(resolve => setTimeout(resolve, 230)); }
    const response = await f.replay([f.sample(now - 5000, 7)]);
    assert.equal(response.statusCode, 503); assert.equal(response.json().cloud, 'saturated');
    assert.equal(f.history().some(row => row[1] === 7), false);
    assert.equal((await f.live(++sequence, 50)).statusCode, 202, 'live data still has room');
  } finally { release(); await f.close(); }
});

test('a device id owned by another instance is recorded locally and refused for the cloud', async () => {
  const f = await fixture({ granted: false }), now = Date.now();
  try {
    const response = await f.replay([f.sample(now - 1000, 1)]);
    assert.equal(response.statusCode, 409); assert.equal(response.json().code, 'DEVICE_ID_NOT_GRANTED');
    assert.deepEqual(f.history(), [[now - 1000, 1]]);
  } finally { await f.close(); }
  assert.deepEqual(f.batches, []);
});

test('live uplink uses a recent collection time and ignores an implausible one', async () => {
  const f = await fixture(), now = Date.now();
  try {
    await f.live(1, 1, now - 3000); assert.deepEqual(f.current(), [1, now - 3000]);
    for (const [i, bad] of [now - 3600000, now + 3600000, 1.5].entries()) {
      await f.live(i + 2, i, bad); assert.ok(Math.abs(Number(f.current()[1]) - Date.now()) < 2000, String(bad));
    }
    const stale = await f.live(2, 3); assert.equal(stale.statusCode, 409); assert.equal(stale.json().code, 'OBSERVER_STALE');
  } finally { await f.close(); }
});

test('data accepted just before the Manager stops still reaches the cloud or the outage buffer', async () => {
  const f = await fixture(), now = Date.now();
  await f.live(1, 42, now);
  assert.deepEqual(f.batches, []);
  await f.close();
  assert.deepEqual(times(f.batches), [[now, 42]]);
});
