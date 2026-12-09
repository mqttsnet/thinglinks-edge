import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProtocolReadPoint, ProtocolReadTask } from '../../../../api/types.ts';
import { createReadAll, type ReadAllProgress } from './read-all.ts';

const good = (source: string, raw = 1): ProtocolReadPoint => ({ source, dataType: 'number', raw, quality: 'good' });
const bad = (source: string): ProtocolReadPoint => ({ source, dataType: 'number', quality: 'bad', error: { code: 'address', detail: 'Invalid address' } });
const unread = (source: string): ProtocolReadPoint => ({ source, dataType: 'number', quality: 'unread' });
const task = (id: string, points: ProtocolReadPoint[] | null, patch: Partial<ProtocolReadTask> = {}): ProtocolReadTask => ({
  id, instanceId: 'a', protocol: 's7', state: 'succeeded', cleanup: 'done', deadline: 0, connection: {},
  ...(points ? { result: { durationMs: 1, points } } : {}), ...patch,
});
const tick = () => new Promise(resolve => setImmediate(resolve));

function harness(protocol: 's7' | 'opcua' | 'modbus-points' | 'template', replies: ((request: Record<string, unknown>) => ProtocolReadTask | null)[]) {
  const requests: Record<string, unknown>[] = [];
  const seen: ReadAllProgress[] = [];
  let index = 0;
  const runner = createReadAll({
    protocol,
    // Tasks come back still running; completion arrives through observe(), like the session's polling.
    start: async request => { requests.push(request); const reply = replies[index++]!(request); return reply && { ...reply, cleanup: 'pending', state: 'reading' }; },
    changed: progress => seen.push(progress),
  });
  return { runner, requests, seen, finish: async (done: ProtocolReadTask) => { await tick(); runner.observe(done); await tick(); } };
}

test('batches run one after another and results accumulate in request order', async () => {
  const h = harness('opcua', [() => task('t1', [good('a'), good('b')]), () => task('t2', [good('c')])]);
  const run = h.runner.run([{ points: [{ source: 'a' }, { source: 'b' }] }, { points: [{ source: 'c' }] }]);
  await h.finish(task('t1', [good('a'), good('b')]));
  assert.equal(h.requests.length, 2, 'the second batch starts only after the first settles');
  await h.finish(task('t2', [good('c')]));
  await run;
  const last = h.runner.progress;
  assert.equal(last.running, false); assert.equal(last.complete, true); assert.equal(last.error, '');
  assert.deepEqual(last.points.map(point => point.source), ['a', 'b', 'c']);
  assert.ok(h.seen.some(progress => progress.batch === 2 && progress.total === 2));
});

test('S7 re-reads the points left unread after excluding the rejected ones', async () => {
  const h = harness('s7', [() => task('t1', null), () => task('t2', null)]);
  const run = h.runner.run([{ host: 'plc', points: [{ source: 'DB1,REAL0' }, { source: 'DB1,REAL100' }, { source: 'DB1,REAL4' }] }]);
  await h.finish(task('t1', [unread('DB1,REAL0'), bad('DB1,REAL100'), unread('DB1,REAL4')]));
  assert.deepEqual(h.requests[1], { host: 'plc', points: [{ source: 'DB1,REAL0' }, { source: 'DB1,REAL4' }] });
  await h.finish(task('t2', [good('DB1,REAL0', 5), good('DB1,REAL4', 6)]));
  await run;
  assert.deepEqual(h.runner.progress.points.map(point => [point.source, point.quality]), [['DB1,REAL0', 'good'], ['DB1,REAL100', 'bad'], ['DB1,REAL4', 'good']]);
  assert.equal(h.runner.progress.complete, true);
});

test('S7 splits nearby addresses rejected together until each verdict is exact', async () => {
  // The S7 driver merges nearby addresses into one request; the PLC rejects that request as a whole.
  const h = harness('s7', Array.from({ length: 4 }, (_, index) => () => task(`t${index}`, null)));
  const points = ['DB1,REAL56', 'DB1,REAL60', 'DB1,REAL64', 'DB1,REAL0'].map(source => ({ source, dataType: 'number' }));
  const run = h.runner.run([{ host: 'plc', points }]);
  await h.finish(task('t0', [bad('DB1,REAL56'), bad('DB1,REAL60'), bad('DB1,REAL64'), unread('DB1,REAL0')]));
  await h.finish(task('t1', [good('DB1,REAL0')]));
  await h.finish(task('t2', [good('DB1,REAL56'), good('DB1,REAL60')]));
  await h.finish(task('t3', [bad('DB1,REAL64')]));
  await run;
  assert.deepEqual(h.requests.slice(1).map(request => (request.points as { source: string }[]).map(point => point.source)),
    [['DB1,REAL0'], ['DB1,REAL56', 'DB1,REAL60'], ['DB1,REAL64']]);
  assert.equal(h.requests[2]!.host, 'plc');
  assert.deepEqual(h.runner.progress.points.map(point => [point.source, point.quality]),
    [['DB1,REAL56', 'good'], ['DB1,REAL60', 'good'], ['DB1,REAL64', 'bad'], ['DB1,REAL0', 'good']]);
  assert.ok(h.seen.some(progress => progress.retry === 3));
  assert.equal(h.runner.progress.complete, true);
});

test('S7 does not re-check points whose whole data block is missing or locked', async () => {
  const h = harness('s7', [() => task('t0', null)]);
  const missing = (source: string): ProtocolReadPoint => ({ source, dataType: 'number', quality: 'bad', error: { code: 'address', detail: 'Object does not exist' } });
  const run = h.runner.run([{ points: [{ source: 'DB2,REAL0' }, { source: 'DB2,REAL4' }] }]);
  await h.finish(task('t0', [missing('DB2,REAL0'), missing('DB2,REAL4')]));
  await run;
  assert.equal(h.requests.length, 1);
  assert.equal(h.runner.progress.complete, true);
});

test('S7 keeps re-reading until every point has its own verdict', async () => {
  const replies = Array.from({ length: 6 }, (_, index) => () => task(`t${index}`, null));
  const h = harness('s7', replies);
  const points = Array.from({ length: 6 }, (_, index) => ({ source: `DB1,REAL${index * 4}` }));
  const run = h.runner.run([{ points }]);
  for (let attempt = 0; attempt < 6; attempt++) {
    const remaining = points.slice(attempt);
    await h.finish(task(`t${attempt}`, [bad(remaining[0]!.source), ...remaining.slice(1).map(point => unread(point.source))]));
  }
  await run;
  assert.equal(h.requests.length, 6);
  assert.equal(h.runner.progress.points.filter(point => point.quality === 'unread').length, 0);
});

test('S7 re-reads stop at twice the batch size even if the server never settles', async () => {
  const replies = Array.from({ length: 10 }, (_, index) => () => task(`t${index}`, null));
  const h = harness('s7', replies);
  const run = h.runner.run([{ points: [{ source: 'DB1,REAL4' }, { source: 'DB1,REAL8' }] }]);
  // A misbehaving reply that blames a point outside the request and never reads the rest.
  for (let attempt = 0; attempt < 4; attempt++) await h.finish(task(`t${attempt}`, [bad('DB1,REAL0'), unread('DB1,REAL4'), unread('DB1,REAL8')]));
  await run;
  assert.equal(h.requests.length, 4);
  assert.equal(h.runner.progress.complete, true);
});

test('a failed batch stops the run and keeps what was read', async () => {
  const h = harness('opcua', [() => task('t1', null), () => task('t2', null), () => task('t3', null)]);
  const run = h.runner.run([{ points: [] }, { points: [] }, { points: [] }]);
  await h.finish(task('t1', [good('a')]));
  await h.finish(task('t2', null, { state: 'failed', error: { code: 'CONNECT_FAILED', message: 'cannot connect' } }));
  await run;
  assert.equal(h.requests.length, 2);
  assert.equal(h.runner.progress.error, 'cannot connect'); assert.equal(h.runner.progress.complete, false);
  assert.deepEqual(h.runner.progress.points.map(point => point.source), ['a']);
});

test('stop ends the run without starting another batch; a lost start ends it too', async () => {
  const h = harness('modbus-points', [() => task('t1', null), () => task('t2', null)]);
  const run = h.runner.run([{ groupKey: 'g1' }, { groupKey: 'g2' }]);
  await tick();
  h.runner.stop();
  await run;
  assert.equal(h.requests.length, 1); assert.equal(h.runner.progress.stopped, true); assert.equal(h.runner.progress.running, false);
  const lost = harness('opcua', [() => null]);
  await lost.runner.run([{ points: [] }]);
  assert.equal(lost.runner.progress.running, false); assert.equal(lost.runner.progress.complete, false);
});

test('Modbus results merge by point index so duplicate addresses keep their own rows', async () => {
  const h = harness('modbus-points', [() => task('t1', null), () => task('t2', null)]);
  const run = h.runner.run([{ groupKey: 'g1' }, { groupKey: 'g2' }]);
  await h.finish(task('t1', [{ ...good('0'), pointIndex: 0 }, { ...good('0'), pointIndex: 2 }]));
  await h.finish(task('t2', [{ ...good('5'), pointIndex: 1 }]));
  await run;
  assert.deepEqual(h.runner.progress.points.map(point => point.pointIndex), [0, 2, 1]);
});

test('native template results also merge by point index', async () => {
  const h = harness('template', [() => task('t1', null)]);
  const run = h.runner.run([{ templateId: 'builtin:iec104', parameters: {} }]);
  await h.finish(task('t1', [{ ...good('1001'), pointIndex: 0 }, { ...good('1001', 2), pointIndex: 1 }, { ...unread('9999'), pointIndex: 2 }]));
  await run;
  assert.deepEqual(h.runner.progress.points.map(point => [point.pointIndex, point.raw]), [[0, 1], [1, 2], [2, undefined]]);
  assert.equal(h.runner.progress.complete, true, 'unread template points are not re-read');
});
