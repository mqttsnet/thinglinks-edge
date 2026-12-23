import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FieldRegistry } from '../registry.ts';
import { openDb } from '../../db.ts';
import { PresenceObservers, PresenceObserverError } from './index.ts';

const scope = { instanceId: 'i', nodeId: 'device', observerId: 'collector-a' };
function fixture(limits: NonNullable<ConstructorParameters<typeof PresenceObservers>[1]> = {}) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('i','I','test',512,0.5,'/red/i/','test')").run();
  let now = 1000;
  const observers = new PresenceObservers(db, { now: () => now, ...limits });
  return { db, observers, time: (value: number) => { now = value; } };
}
function activate(observers: PresenceObservers, s = scope, runNonce = 'run-a') {
  return observers.activate(s, { runNonce, ticket: observers.challenge(s, runNonce).ticket });
}
const sample = (runNonce: string, generation: number, sequence: number) => ({ kind: 'sample' as const, runNonce, generation, sequence });
const offline = (runNonce: string, generation: number, sequence: number) => ({ kind: 'status' as const, online: false as const, runNonce, generation, sequence });

test('new observers are unknown, sample commits and presence advances together, late false and old data are rejected', () => {
  const f = fixture(); try {
    const run = activate(f.observers); assert.equal(f.observers.aggregate('i', 'device'), undefined);
    let commits = 0;
    const first = f.observers.accept(scope, sample('run-a', run.generation, 2), () => { commits++; });
    assert.equal(first.accepted, true); assert.equal(first.state, true); assert.equal(first.freshData, true);
    assert.equal(f.observers.accept(scope, offline('run-a', run.generation, 1)).accepted, false);
    assert.equal(f.observers.aggregate('i', 'device'), true);
    assert.equal(f.observers.accept(scope, sample('run-a', run.generation, 2), () => { commits++; }).accepted, false);
    assert.equal(commits, 1);
    assert.equal(f.observers.accept(scope, offline('run-a', run.generation, 3)).state, false);
    assert.equal(f.observers.accept(scope, sample('run-a', run.generation, 2), () => { commits++; }).accepted, false);
    assert.equal(f.observers.aggregate('i', 'device'), false); assert.equal(commits, 1);
  } finally { f.db.close(); }
});

test('two collectors in one instance aggregate conservatively and one may retire without disabling its peer', () => {
  const f = fixture(); try {
    const b = { ...scope, observerId: 'collector-b' };
    const aRun = activate(f.observers), bRun = activate(f.observers, b, 'run-b');
    f.observers.accept(scope, sample('run-a', aRun.generation, 1));
    f.observers.accept(b, sample('run-b', bRun.generation, 1));
    assert.equal(f.observers.accept(scope, offline('run-a', aRun.generation, 2)).state, true);
    f.observers.markUnknown(b); assert.equal(f.observers.aggregate('i', 'device'), undefined);
    f.observers.accept(b, sample('run-b', bRun.generation, 2));
    assert.equal(f.observers.retireObserver(scope).state, true);
    assert.equal(f.observers.retireObserver(b).state, false);
  } finally { f.db.close(); }
});

test('ticket activation uses CAS; old nonce cannot get a new revision or revive after a newer activation', () => {
  const f = fixture(); try {
    const old = f.observers.challenge(scope, 'old'), next = f.observers.challenge(scope, 'new');
    const current = f.observers.activate(scope, { runNonce: 'new', ticket: next.ticket });
    assert.throws(() => f.observers.activate(scope, { runNonce: 'old', ticket: old.ticket }), PresenceObserverError);
    assert.throws(() => f.observers.challenge(scope, 'old'), PresenceObserverError);
    assert.equal(f.observers.activate(scope, { runNonce: 'new', ticket: next.ticket }).generation, current.generation);
    const newer = activate(f.observers, scope, 'newer');
    assert.ok(newer.generation > current.generation);
    assert.throws(() => f.observers.activate(scope, { runNonce: 'new', ticket: next.ticket }), PresenceObserverError);
    assert.equal(f.observers.accept(scope, sample('new', current.generation, 100)).accepted, false);
  } finally { f.db.close(); }
});

test('expired ticket renewal retains the original CAS revision and cannot steal a newer run', () => {
  const f = fixture(); try {
    const first = f.observers.challenge(scope, 'one'); f.time(40000);
    assert.throws(() => f.observers.activate(scope, { runNonce: 'one', ticket: first.ticket }), PresenceObserverError);
    const renewed = f.observers.challenge(scope, 'one');
    assert.equal(renewed.expectedRevision, first.expectedRevision); assert.notEqual(renewed.ticket, first.ticket);
    activate(f.observers, scope, 'two');
    assert.throws(() => f.observers.activate(scope, { runNonce: 'one', ticket: renewed.ticket }), PresenceObserverError);
    assert.throws(() => f.observers.challenge(scope, 'one'), PresenceObserverError);
  } finally { f.db.close(); }
});

test('recreating the service preserves run generation and sequence; explicit unknown requires a newer live event', () => {
  const f = fixture(); try {
    const run = activate(f.observers); f.observers.accept(scope, sample('run-a', run.generation, 4));
    const restarted = new PresenceObservers(f.db, { now: () => 1100 });
    assert.equal(activate(restarted).nextSequence, 5);
    restarted.markAllUnknown(); assert.equal(restarted.aggregate('i', 'device'), undefined);
    assert.equal(restarted.accept(scope, sample('run-a', run.generation, 4)).accepted, false);
    assert.equal(restarted.accept(scope, sample('run-a', run.generation, 5)).state, true);
  } finally { f.db.close(); }
});

test('stopping an instance fences all previous requests; restart handshake needs a new nonce', () => {
  const f = fixture(); try {
    const run = activate(f.observers); f.observers.accept(scope, sample('run-a', run.generation, 1));
    const stopped = f.observers.stopInstance('i'); assert.equal(stopped[0]?.state, false);
    assert.equal(f.observers.accept(scope, sample('run-a', run.generation, 2)).accepted, false);
    assert.throws(() => f.observers.challenge(scope, 'run-a'), PresenceObserverError);
    f.observers.stopInstance('i');
    const next = activate(f.observers, scope, 'next'); assert.equal(next.generation, run.generation + 2);
    assert.equal(f.observers.aggregate('i', 'device'), undefined);
    assert.equal(f.observers.accept(scope, sample('next', next.generation, 1)).state, true);
  } finally { f.db.close(); }
});

test('a failing collector still counts as running; stopping, retiring or a lapsed lease does not', () => {
  const f = fixture(); try {
    assert.equal(f.observers.hasLiveObserver('i', 'device'), false);
    const run = activate(f.observers);
    f.observers.accept(scope, offline('run-a', run.generation, 1));
    assert.equal(f.observers.aggregate('i', 'device'), false);
    assert.equal(f.observers.hasLiveObserver('i', 'device'), true, '读取失败的采集节点仍在续约');
    f.time(run.leaseExpiresAt);
    assert.equal(f.observers.hasLiveObserver('i', 'device'), false);
    f.observers.renew(scope, { runNonce: 'run-a', generation: run.generation });
    assert.equal(f.observers.hasLiveObserver('i', 'device'), true);
    f.observers.retireObserver(scope);
    assert.equal(f.observers.hasLiveObserver('i', 'device'), false);
  } finally { f.db.close(); }
});

test('failure or invalid async sample commit does not advance observer sequence', () => {
  const f = fixture(); try {
    const run = activate(f.observers);
    assert.throws(() => f.observers.accept(scope, sample('run-a', run.generation, 1), () => { throw new Error('sample rejected'); }));
    assert.equal(f.observers.aggregate('i', 'device'), undefined);
    assert.equal(f.observers.accept(scope, sample('run-a', run.generation, 1)).accepted, true);
  } finally { f.db.close(); }
});

test('capacity rejection persists an unknown guard instead of losing an untracked peer and reporting offline', () => {
  const f = fixture({ maxObservers: 1 }); try {
    const a = activate(f.observers); f.observers.accept(scope, sample('run-a', a.generation, 1));
    assert.throws(() => f.observers.challenge({ ...scope, observerId: 'rejected-b' }, 'b'), PresenceObserverError);
    assert.equal(f.observers.aggregate('i', 'device'), true);
    assert.equal(f.observers.accept(scope, offline('run-a', a.generation, 2)).state, undefined);
    assert.equal(new PresenceObservers(f.db).aggregate('i', 'device'), undefined);
    assert.equal(f.observers.hasObservers('i', 'device'), true);
  } finally { f.db.close(); }
});

test('run tombstone capacity is bounded and invalid identities never cross instance or observer scopes', () => {
  const f = fixture({ maxRuns: 1 }); try {
    const run = activate(f.observers);
    assert.throws(() => f.observers.challenge(scope, 'second'), PresenceObserverError);
    const different = { ...scope, observerId: 'wrong' };
    assert.equal(f.observers.accept(different, sample('run-a', run.generation, 1)).accepted, false);
    for (const sequence of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => f.observers.accept(scope, sample('run-a', run.generation, sequence)), PresenceObserverError);
    }
    assert.throws(() => f.observers.challenge({ ...scope, nodeId: '' }, 'x'), PresenceObserverError);
  } finally { f.db.close(); }
});

test('heartbeat is neutral, expiry is bounded, and renewed generation rejects all previous data', () => {
  const f = fixture(); try {
    const run = activate(f.observers); f.observers.accept(scope, sample('run-a', run.generation, 4));
    f.time(2000); const renewed = f.observers.renew(scope, { runNonce: 'run-a', generation: run.generation });
    assert.equal(renewed.generation, run.generation); assert.equal(renewed.nextSequence, 5);
    assert.equal(f.observers.aggregate('i', 'device'), true);
    f.time(renewed.leaseExpiresAt + 1);
    assert.equal(f.observers.expireLeases()[0]?.state, false); assert.deepEqual(f.observers.expireLeases(), []);
    assert.equal(f.observers.accept(scope, sample('run-a', run.generation, 5)).accepted, false);
    const next = f.observers.renew(scope, { runNonce: 'run-a', generation: run.generation });
    assert.equal(next.generation, run.generation + 1); assert.equal(next.nextSequence, 1);
    assert.equal(f.observers.aggregate('i', 'device'), undefined);
    const retry = f.observers.renew(scope, { runNonce: 'run-a', generation: run.generation });
    assert.deepEqual(retry, next, 'lost renewal response cannot rotate twice');
    assert.equal(f.observers.accept(scope, sample('run-a', run.generation, 999)).accepted, false);
    assert.equal(f.observers.accept(scope, sample('run-a', next.generation, 1)).state, true);
  } finally { f.db.close(); }
});

test('status cannot fabricate a positive observation and report:false samples still count as fresh data', () => {
  const f = fixture(); try {
    const run = activate(f.observers);
    assert.throws(() => f.observers.accept(scope, { ...offline('run-a', run.generation, 1), online: true } as never), PresenceObserverError);
    assert.equal(f.observers.aggregate('i', 'device'), undefined);
    const result = f.observers.accept(scope, { ...sample('run-a', run.generation, 1), report: false });
    assert.equal(result.state, true); assert.equal(result.freshData, true);
  } finally { f.db.close(); }
});

test('successful observer activity changes only its instance counter; rejected data cannot fake new activity', () => {
  const f = fixture(); try {
    assert.equal(f.observers.activityVersion('i'), 0); assert.equal(f.observers.activityVersion('j'), 0);
    const challenge = f.observers.challenge(scope, 'run-a'); assert.equal(f.observers.activityVersion('i'), 1);
    const run = f.observers.activate(scope, { runNonce: 'run-a', ticket: challenge.ticket });
    assert.equal(f.observers.activityVersion('i'), 2);
    f.observers.renew(scope, { runNonce: 'run-a', generation: run.generation });
    assert.equal(f.observers.activityVersion('i'), 3);
    f.observers.accept(scope, sample('run-a', run.generation, 1)); assert.equal(f.observers.activityVersion('i'), 4);
    f.observers.accept(scope, sample('run-a', run.generation, 1));
    f.observers.accept(scope, sample('old', run.generation, 2));
    assert.equal(f.observers.activityVersion('i'), 4); assert.equal(f.observers.activityVersion('j'), 0);
  } finally { f.db.close(); }
});

for (const budget of ['maxDevicesPerInstance', 'maxObserversPerInstance', 'maxRunsPerInstance'] as const) {
  test(`${budget} rejection stays within its instance while peers can start and existing collectors keep running`, () => {
    const f = fixture({ [budget]: 1, maxDevices: 10, maxObservers: 10, maxRuns: 10 });
    try {
      f.db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('j','J','test',512,0.5,'/red/j/','test')").run();
      const own = activate(f.observers);
      const rejected = budget === 'maxDevicesPerInstance' ? { ...scope, nodeId: 'another-device' }
        : budget === 'maxObserversPerInstance' ? { ...scope, observerId: 'another-observer' } : scope;
      assert.throws(() => f.observers.challenge(rejected, 'second-run'), PresenceObserverError);
      const peerScope = { ...scope, instanceId: 'j' };
      const peer = activate(f.observers, peerScope);
      const registry = new FieldRegistry(f.db);
      registry.upsertDevice('j', { nodeId: 'device', name: 'Peer device' });
      const result = f.observers.accept(peerScope, sample('run-a', peer.generation, 1), () => {
        registry.recordValues('j', [{ nodeId: 'device', tagId: 'temperature', value: 26 }], { updateOnline: false });
      });
      assert.equal(result.accepted, true); assert.equal(result.state, true);
      assert.equal(registry.tags('j', 'device')[0]?.lastValue, 26);
      assert.equal(f.observers.accept(peerScope, offline('run-a', peer.generation, 2)).state, false, 'A cannot set the unknown-source guard on B');
      assert.equal(f.observers.renew(scope, { runNonce: 'run-a', generation: own.generation }).generation, own.generation);
      assert.equal(f.observers.accept(scope, sample('run-a', own.generation, 1)).accepted, true, 'existing work is not rejected by new-start quotas');
    } finally { f.db.close(); }
  });
}

test('deploy retirement fences removed collectors, keeps one offline witness and frees their capacity', () => {
  const f = fixture({ maxObserversPerInstance: 3 }); try {
    f.db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('j','J','test',512,0.5,'/red/j/','test')").run();
    const replaced = { ...scope, observerId: 'old-tab' }, current = { ...scope, observerId: 'new-tab' };
    const removed = { ...scope, nodeId: 'removed-device', observerId: 'removed-tab' };
    const peer = { ...scope, instanceId: 'j', observerId: 'old-tab' };
    const old = activate(f.observers, replaced, 'old'); f.observers.accept(replaced, sample('old', old.generation, 1));
    activate(f.observers, current, 'new');
    const gone = activate(f.observers, removed, 'gone'); f.observers.accept(removed, sample('gone', gone.generation, 1));
    const other = activate(f.observers, peer, 'peer'); f.observers.accept(peer, sample('peer', other.generation, 1));
    assert.equal(f.observers.aggregate('i', 'device'), true, 'the replaced collector still holds its lease');
    const seen: unknown[] = [];
    const result = f.observers.retireObservers('i', observer => {
      seen.push(observer); return observer.observerId !== 'new-tab';
    });
    assert.deepEqual(seen.map(item => (item as { observerId: string }).observerId).sort(), ['new-tab', 'old-tab', 'removed-tab']);
    assert.ok(seen.every(item => (item as { live: boolean }).live));
    assert.deepEqual(result.sort((a, b) => a.nodeId.localeCompare(b.nodeId)), [
      { instanceId: 'i', nodeId: 'device', state: undefined },
      { instanceId: 'i', nodeId: 'removed-device', state: false },
    ]);
    assert.equal(f.observers.accept(replaced, sample('old', old.generation, 2)).accepted, false);
    assert.throws(() => f.observers.renew(replaced, { runNonce: 'old', generation: old.generation }), PresenceObserverError);
    assert.throws(() => f.observers.renew(removed, { runNonce: 'gone', generation: gone.generation }), PresenceObserverError);
    const rows = () => f.db.prepare("SELECT node_id,observer_id,lifecycle FROM presence_observer WHERE instance_id='i' ORDER BY node_id,observer_id").all();
    assert.deepEqual(rows(), [
      { node_id: 'device', observer_id: 'new-tab', lifecycle: 'active' },
      { node_id: 'removed-device', observer_id: 'removed-tab', lifecycle: 'retired' },
    ], 'a device with a remaining collector drops retired rows; an unobserved device keeps one offline witness');
    assert.equal(f.observers.aggregate('j', 'device'), true, 'another instance with the same ids is untouched');
    activate(f.observers, { ...scope, observerId: 'third-tab' }, 'third');
    assert.deepEqual(f.observers.retireObservers('i', () => false), [], 'nothing selected, nothing compacted');
  } finally { f.db.close(); }
});

test('deploy retirement compacts repeated undeploys to one witness and lets the same node id start again', () => {
  const f = fixture(); try {
    for (const [index, observerId] of ['first', 'second', 'third'].entries()) {
      const s = { ...scope, observerId };
      const run = activate(f.observers, s, `run-${index}`); f.observers.accept(s, sample(`run-${index}`, run.generation, 1));
      assert.deepEqual(f.observers.retireObservers('i', observer => observer.observerId === observerId), [{ instanceId: 'i', nodeId: 'device', state: false }]);
    }
    assert.deepEqual(f.db.prepare("SELECT observer_id,lifecycle,state FROM presence_observer WHERE instance_id='i'").all(),
      [{ observer_id: 'third', lifecycle: 'retired', state: 'offline' }]);
    assert.equal((f.db.prepare("SELECT count(*) n FROM presence_observer_run WHERE instance_id='i'").get() as { n: number }).n, 1, 'runs of compacted collectors go with them');
    const again = { ...scope, observerId: 'third' };
    const restarted = activate(f.observers, again, 'restored');
    assert.equal(f.observers.accept(again, sample('restored', restarted.generation, 1)).state, true);
  } finally { f.db.close(); }
});

test('deploy retirement reports lease liveness so silent collectors absent from the flow can be cleared', () => {
  const f = fixture(); try {
    activate(f.observers, { ...scope, observerId: 'silent' }, 'silent');
    f.observers.stopInstance('i');
    f.time(1000 + 60000);
    const live = new Map<string, boolean>();
    f.observers.retireObservers('i', observer => { live.set(observer.observerId, observer.live); return false; });
    assert.deepEqual([...live], [['silent', false]], 'stopped and lapsed leases are not live');
    f.time(1000); const fresh = activate(f.observers, { ...scope, observerId: 'fresh' }, 'fresh');
    assert.ok(fresh.leaseExpiresAt > 1000);
    f.observers.retireObservers('i', observer => { live.set(observer.observerId, observer.live); return false; });
    assert.equal(live.get('fresh'), true);
  } finally { f.db.close(); }
});

const runNonces = (db: ReturnType<typeof openDb>, observerId = 'collector-a') => (db.prepare(
  "SELECT run_nonce FROM presence_observer_run WHERE instance_id='i' AND observer_id=? ORDER BY rowid").all(observerId) as { run_nonce: string }[]).map(row => row.run_nonce);

test('restarts keep the current run and its three newest fences; older nonces are pruned', () => {
  const f = fixture({ maxRunsPerInstance: 4 }); try {
    for (let restart = 0; restart < 10; restart++) {
      const run = activate(f.observers, scope, `run-${restart}`);
      assert.equal(f.observers.accept(scope, sample(`run-${restart}`, run.generation, 1)).state, true);
    }
    assert.deepEqual(runNonces(f.db), ['run-6', 'run-7', 'run-8', 'run-9'], 'restarts never reach the run budget');
    for (const fenced of ['run-6', 'run-7', 'run-8']) assert.throws(() => f.observers.challenge(scope, fenced), PresenceObserverError);
    const pending = f.observers.challenge(scope, 'pending');
    assert.deepEqual(runNonces(f.db), ['run-7', 'run-8', 'run-9', 'pending'], 'a new run counts as one of the three newest');
    assert.equal(f.observers.renew(scope, { runNonce: 'run-9', generation: 10 }).runNonce, 'run-9', 'the current run is never pruned');
    const next = f.observers.activate(scope, { runNonce: 'pending', ticket: pending.ticket });
    assert.equal(f.observers.accept(scope, sample('pending', next.generation, 1)).state, true);
  } finally { f.db.close(); }
});

test('a new run prunes excess fences of every collector in its instance only', () => {
  const f = fixture(); try {
    f.db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('j','J','test',512,0.5,'/red/j/','test')").run();
    const other = { ...scope, observerId: 'collector-b' }, peer = { ...scope, instanceId: 'j' };
    for (let restart = 0; restart < 6; restart++) activate(f.observers, other, `b-${restart}`);
    f.observers.stopInstance('i');
    // Rows written before pruning existed: a stopped collector with six old runs.
    f.db.prepare("INSERT INTO presence_observer_run(instance_id,node_id,observer_id,run_nonce,expected_revision,ticket,ticket_expires_at) VALUES('i','device','collector-b','legacy',0,'legacy-ticket',0)").run();
    activate(f.observers, peer, 'j-current');
    for (let legacy = 0; legacy < 6; legacy++) {
      f.db.prepare("INSERT INTO presence_observer_run(instance_id,node_id,observer_id,run_nonce,expected_revision,ticket,ticket_expires_at) VALUES('j','device','collector-a',?,0,?,0)").run(`j-legacy-${legacy}`, `j-ticket-${legacy}`);
    }
    activate(f.observers, scope, 'a-0');
    assert.deepEqual(runNonces(f.db, 'collector-b'), ['b-4', 'b-5', 'legacy'], 'a stopped collector has no current run: three fences');
    assert.equal((f.db.prepare("SELECT count(*) n FROM presence_observer_run WHERE instance_id='j'").get() as { n: number }).n, 7, 'other instances are untouched');
  } finally { f.db.close(); }
});

test('a confirmed stop clears the unknown-source guard; a restart over capacity sets it again', () => {
  const f = fixture({ maxObserversPerInstance: 1 }); try {
    const a = activate(f.observers); f.observers.accept(scope, sample('run-a', a.generation, 1));
    const before = f.observers.activityVersion('i');
    assert.throws(() => f.observers.challenge({ ...scope, observerId: 'rejected-b' }, 'b'), PresenceObserverError);
    assert.ok(f.observers.activityVersion('i') > before, 'a capacity rejection is instance activity, so a stale stop snapshot cannot clear its guard');
    assert.equal(f.observers.accept(scope, offline('run-a', a.generation, 2)).state, undefined);
    assert.deepEqual(f.observers.stopInstance('i'), [{ instanceId: 'i', nodeId: 'device', state: false }]);
    const restarted = activate(f.observers, scope, 'restart');
    assert.equal(f.observers.accept(scope, offline('restart', restarted.generation, 1)).state, false);
    assert.throws(() => f.observers.challenge({ ...scope, observerId: 'rejected-b' }, 'b-again'), PresenceObserverError);
    assert.equal(f.observers.aggregate('i', 'device'), undefined);
  } finally { f.db.close(); }
});

test('a reported reason lives with the collector: renewed, cleared by it, by data after an outage and by a replaced run', () => {
  const f = fixture(); try {
    let run = activate(f.observers);
    const renew = (failure?: unknown) => f.observers.renew(scope, { runNonce: 'run-a', generation: run.generation, ...(failure === undefined ? {} : { failure }) });
    f.time(5000); renew({ message: ' Timed out ', ageMs: 1500 });
    assert.deepEqual(f.observers.failure('i', 'device'), { message: 'Timed out', lastAt: 3500, since: 3500 });
    f.time(6000); renew({ message: 'refused', ageMs: 0 });
    assert.deepEqual(f.observers.failure('i', 'device'), { message: 'refused', lastAt: 6000, since: 3500 }, '换了一种错误仍是同一次故障');
    renew(); assert.equal(f.observers.failure('i', 'device')?.message, 'refused', '旧流程的续约不带原因，不影响已有的');
    renew(null); assert.equal(f.observers.failure('i', 'device'), undefined);
    renew({ message: 'refused', ageMs: 0 });
    f.observers.accept(scope, sample('run-a', run.generation, 1));
    assert.equal(f.observers.failure('i', 'device')?.message, 'refused', '在线时的部分失败不被另一组的数据抹掉');
    f.observers.accept(scope, offline('run-a', run.generation, 2)); f.observers.accept(scope, sample('run-a', run.generation, 3));
    assert.equal(f.observers.failure('i', 'device'), undefined, '断开后恢复出数据，原因随即结束');
    renew({ message: 'again', ageMs: 0 }); run = activate(f.observers, scope, 'run-b');
    assert.equal(f.observers.failure('i', 'device'), undefined);
  } finally { f.db.close(); }
});

test('malformed reasons never cost a collector its lease, and a lapsed collector has no current reason', () => {
  const f = fixture(); try {
    const run = activate(f.observers);
    for (const failure of ['text', 7, [], { message: 5 }, { message: '' }, { message: 'x'.repeat(5000), ageMs: Number.NaN }]) {
      assert.equal(f.observers.renew(scope, { runNonce: 'run-a', generation: run.generation, failure }).generation, run.generation);
    }
    assert.equal(f.observers.failure('i', 'device')?.message.length, 400);
    f.time(run.leaseExpiresAt); assert.equal(f.observers.failure('i', 'device'), undefined);
  } finally { f.db.close(); }
});
