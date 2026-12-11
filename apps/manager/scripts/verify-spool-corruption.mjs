/**
 * Real-process spool damage acceptance, using production dist by default.
 *
 *   pnpm --filter @thinglinks-edge/manager build
 *   node apps/manager/scripts/verify-spool-corruption.mjs
 *
 * --source is for development only. TLE_VERIFY_DATA_PARENT may select an evidence
 * parent; this script always creates a NEW child directory and never removes it.
 * Each phase starts a fresh Node process. The local TCP broker checks official
 * datas envelopes and returns real MQTT QoS 1 PUBACKs. No Cloud account, Docker
 * socket, existing spool, hardware device, or external network is used.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = process.argv.includes('--source');
const moduleRoot = new URL(source ? '../src/' : '../dist/', import.meta.url);
const extension = source ? 'ts' : 'js';
const managerModule = (path) => import(new URL(`${path}.${extension}`, moduleRoot));
const require = createRequire(new URL('../package.json', import.meta.url));
const mqttPacket = createRequire(require.resolve('mqtt'))('mqtt-packet');
const Database = require('better-sqlite3');
const script = fileURLToPath(import.meta.url);
const signKey = 'isolated-spool-wire-fixture-signing-key';
const deviceId = 'spool-corruption-fixture';
const topic = `/v1/devices/${deviceId}/datas`;
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const input = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
};
const waitFor = async (check, label, timeout = 5000) => {
  const until = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= until) throw new Error(`Timed out: ${label}`);
    await new Promise((done) => setTimeout(done, 10));
  }
};

function readProgress(dir) {
  const db = new Database(join(dir, 'index.db'), { readonly: true });
  try { return db.prepare('SELECT segment, offset FROM progress WHERE id=1').get() ?? null; }
  finally { db.close(); }
}

async function reportCrashReady(snapshot) {
  process.stdout.write(JSON.stringify({ ...snapshot, crashReady: true }) + '\n');
  await new Promise(() => { setInterval(() => {}, 1000); });
}

async function worker(spec) {
  const { Spool } = await managerModule('core/spool/spool');
  let cloud;
  const spool = await Spool.open({
    dir: spec.dir,
    maxSegmentBytes: spec.active ? 1000 : 100,
    maxBytes: spec.capacity ? 1 : 10_000,
    fullPolicy: spec.capacity ? 'drop-oldest' : 'stop-accepting',
  });
  const result = { pid: process.pid, stage: spec.stage, before: await spool.metrics() };
  if (spec.crashBeforeReplay) {
    // The parent kills this exact child process after it reports open recovery.
    // No close/finally runs: SQLite WAL and spool files must survive abrupt exit.
    await reportCrashReady(result);
  }
  try {
    if (spec.stage === 'prepare') {
      for (let n = 1; n <= (spec.records ?? (spec.active ? 3 : 4)); n++) {
        assert.equal(await spool.enqueue({ n, value: '11111' }), 'stored');
      }
    } else if (spec.capacity) {
      try { result.enqueue = await spool.enqueue({ n: 99, value: 'capacity-probe' }); }
      catch (error) { result.enqueueError = { name: error.name, code: error.code ?? null }; }
      assert.ok(result.enqueue === 'rejected' || result.enqueueError,
        'damage must prevent drop-oldest from discarding unacknowledged segments');
    } else {
      const { CloudRuntime } = await managerModule('core/cloud/runtime');
      const { DEFAULT_TLS } = await managerModule('core/cloud/tls');
      const { DEFAULT_CONNECTION } = await managerModule('core/cloud/connection');
      cloud = new CloudRuntime();
      await cloud.apply({
        tenantId: '1', enabled: true, brokerUrl: spec.brokerUrl,
        clientId: `spool-fixture-${process.pid}@1`, deviceIdentification: deviceId,
        username: 'isolated-fixture', password: 'isolated-fixture-password',
        cipher: { cipherFlag: 0, signKey }, tls: { ...DEFAULT_TLS },
        connection: { ...DEFAULT_CONNECTION, mqttVersion: 5, reconnectPeriodMs: 100,
          connectTimeoutSec: 2 }, protocolVersion: 'v1', qos: 1,
        updatedAt: new Date().toISOString(), updatedBy: 'isolated-verifier',
      });
      await waitFor(() => cloud.state === 'online', 'MQTT connection');
      result.replay = await spool.replay(async (record) => {
        await cloud.publish({ devices: [{ deviceId, services: [{ serviceCode: 'fixture',
          eventTime: Date.now(), data: { sequence: record.n, value: record.value } }] }] });
      });
      result.cloudPublished = cloud.status().published;
    }
    result.after = await spool.metrics();
    if (spec.crashAfterReplay) await reportCrashReady({ ...result, progress: readProgress(spec.dir) });
  } finally {
    await cloud?.close();
    await spool.close();
  }
  result.progress = readProgress(spec.dir);
  return result;
}

async function child(spec) {
  return new Promise((done, fail) => {
    const childProcess = spawn(process.execPath,
      [...process.execArgv, script, '--worker', ...(source ? ['--source'] : [])],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env } });
    const stdout = [], stderr = [];
    let crashSnapshot;
    const crashRequested = spec.crashBeforeReplay || spec.crashAfterReplay;
    const timer = setTimeout(() => {
      childProcess.kill('SIGKILL');
      fail(new Error(`Worker timed out: ${spec.stage}`));
    }, 15_000);
    childProcess.stdout.on('data', (chunk) => {
      stdout.push(chunk);
      if (crashRequested && !crashSnapshot) {
        const line = Buffer.concat(stdout).toString();
        if (line.endsWith('\n')) {
          crashSnapshot = JSON.parse(line);
          assert.equal(crashSnapshot.crashReady, true);
          childProcess.kill('SIGKILL');
        }
      }
    });
    childProcess.stderr.on('data', (chunk) => stderr.push(chunk));
    childProcess.once('error', (error) => { clearTimeout(timer); fail(error); });
    childProcess.once('close', (code, signal) => {
      clearTimeout(timer);
      if (crashRequested && crashSnapshot && signal === 'SIGKILL') {
        done({ ...crashSnapshot, signal });
        return;
      }
      if (code !== 0) {
        fail(new Error(`Worker ${spec.stage} failed (${code ?? signal}): ${Buffer.concat(stderr).toString()}`));
        return;
      }
      try { done(JSON.parse(Buffer.concat(stdout).toString())); }
      catch (error) { fail(error); }
    });
    childProcess.stdin.end(JSON.stringify(spec));
  });
}

async function brokerFixture() {
  const sockets = new Set(), received = [], errors = [];
  let connections = 0, acknowledgements = 0;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const parser = mqttPacket.parser({ protocolVersion: 5 });
    const send = (packet) => socket.write(mqttPacket.generate(packet, { protocolVersion: 5 }));
    parser.on('error', (error) => { errors.push(error.message); socket.destroy(); });
    socket.on('data', (chunk) => parser.parse(chunk));
    parser.on('packet', (packet) => {
      try {
        if (packet.cmd === 'connect') {
          assert.equal(packet.protocolVersion, 5);
          assert.match(packet.clientId, /^spool-fixture-\d+@1$/);
          send({ cmd: 'connack', reasonCode: 0, sessionPresent: false });
        } else if (packet.cmd === 'subscribe') {
          send({ cmd: 'suback', messageId: packet.messageId, granted: packet.subscriptions.map(() => 1) });
        } else if (packet.cmd === 'publish') {
          assert.equal(packet.topic, topic);
          assert.equal(packet.qos, 1);
          const envelope = JSON.parse(packet.payload.toString());
          assert.deepEqual(Object.keys(envelope).sort(), ['dataBody', 'dataSign', 'head']);
          assert.equal(envelope.head.cipherFlag, 0);
          assert.equal(envelope.dataSign, digest(`${envelope.head.timeStamp}:${signKey}`));
          const device = envelope.dataBody.devices[0];
          assert.equal(device.deviceId, deviceId);
          assert.equal(device.services[0].serviceCode, 'fixture');
          received.push(device.services[0].data.sequence);
          send({ cmd: 'puback', messageId: packet.messageId });
          acknowledgements++;
        } else if (packet.cmd === 'pingreq') send({ cmd: 'pingresp' });
        else if (packet.cmd === 'disconnect') socket.end();
      } catch (error) { errors.push(error.message); socket.destroy(); }
    });
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  return {
    url: `mqtt://127.0.0.1:${server.address().port}`, received, errors,
    stats: () => ({ connections, acknowledgements }),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  };
}

async function scenario(root, broker, name, damage, active = false) {
  const scenarioDir = join(root, name), dir = join(scenarioDir, 'spool');
  await mkdir(scenarioDir);
  const spec = { dir, active, brokerUrl: broker.url };
  const rounds = [await child({ ...spec, stage: 'prepare' })];
  const saveRound = (round) => writeFile(join(scenarioDir, `${round.stage}.json`),
    JSON.stringify(round, null, 2) + '\n', { flag: 'wx' });
  await saveRound(rounds[0]);
  const segments = (await readdir(dir)).filter((file) => file.endsWith('.seg')).sort();
  assert.equal(segments.length, active ? 1 : 2);
  const file = segments[0], path = join(dir, file), original = await readFile(path);
  const recordTwo = 8 + original.readUInt32BE(0);
  const corrupted = damage(Buffer.from(original), recordTwo);
  assert.notEqual(digest(corrupted), digest(original));
  await writeFile(join(scenarioDir, `${file}.original`), original, { flag: 'wx' });
  await writeFile(join(scenarioDir, `${file}.damaged`), corrupted, { flag: 'wx' });
  await writeFile(path, corrupted);
  const messagesStart = broker.received.length;
  const preReplayCapacity = await child({ ...spec, stage: 'capacity-before-first-replay', capacity: true });
  rounds.push(preReplayCapacity);
  await saveRound(preReplayCapacity);
  assert.equal(preReplayCapacity.after.pending, active ? 3 : 4);
  assert.equal(preReplayCapacity.after.droppedOldest, 0);
  assert.ok(preReplayCapacity.after.corruption, 'capacity eviction must detect damage without a prior replay');
  assert.equal(preReplayCapacity.progress, null);
  assert.equal(digest(await readFile(path)), digest(corrupted));
  assert.deepEqual(broker.received.slice(messagesStart), []);
  let protectedSegments;
  for (const stage of ['first-replay', 'restart-replay', 'capacity-drop-oldest', 'second-restart-replay']) {
    const round = await child({ ...spec, stage, capacity: stage === 'capacity-drop-oldest',
      crashAfterReplay: stage === 'first-replay' });
    rounds.push(round);
    await saveRound(round);
    if (stage === 'first-replay') assert.equal(round.signal, 'SIGKILL');
    const retainedSegments = (await readdir(dir)).filter((name) => name.endsWith('.seg')).sort();
    if (protectedSegments) assert.deepEqual(retainedSegments, protectedSegments,
      `${name}/${stage}: restart deleted a segment or created unnecessary empty segments`);
    else protectedSegments = retainedSegments;
    assert.equal(digest(await readFile(path)), digest(corrupted), `${name}/${stage}: damaged bytes changed`);
    assert.deepEqual(broker.received.slice(messagesStart), [1], `${name}/${stage}: ACK crossed damaged record`);
    assert.equal(round.after.pending, active ? 2 : 3);
    assert.equal(round.after.droppedOldest, 0);
    assert.equal(round.after.droppedNewest, 0);
    assert.equal(round.after.writeHealth, 'failed');
    assert.ok(round.after.corruption, `${name}/${stage}: damage detail missing`);
    assert.equal(round.after.corruption.segment, Number(file.slice(0, -4)));
    assert.equal(round.after.corruption.offset, recordTwo);
    assert.match(round.after.lastReplayError, /缓存损坏/);
    assert.deepEqual(round.progress, { segment: Number(file.slice(0, -4)), offset: recordTwo });
    if (stage !== 'first-replay') {
      assert.ok(round.before.corruption, 'restarted process lost persistent corruption state');
    }
    if (!stage.includes('capacity')) {
      assert.equal(round.replay.failed, 1);
      assert.equal(round.replay.sent, stage === 'first-replay' ? 1 : 0);
    }
  }
  const crash = await child({ ...spec, stage: 'abrupt-exit', crashBeforeReplay: true });
  await saveRound(crash);
  assert.equal(crash.signal, 'SIGKILL');
  assert.ok(crash.before.corruption);
  assert.equal(digest(await readFile(path)), digest(corrupted));
  const crashRestart = await child({ ...spec, stage: 'restart-after-kill' });
  await saveRound(crashRestart);
  assert.ok(crashRestart.before.corruption);
  assert.deepEqual(crashRestart.progress, rounds.find((round) => round.stage === 'first-replay').progress);
  assert.deepEqual(crashRestart.replay, { sent: 0, failed: 1 });
  assert.equal(crashRestart.after.pending, active ? 2 : 3);
  assert.equal(digest(await readFile(path)), digest(corrupted));
  assert.deepEqual(broker.received.slice(messagesStart), [1]);
  rounds.push(crash, crashRestart);
  // Only restore the generated fixture after every process has closed its files.
  // The exact damaged bytes remain in the evidence copy above.
  await writeFile(path, original);
  const recovered = await child({ ...spec, stage: 'restored-replay' });
  rounds.push(recovered);
  await saveRound(recovered);
  assert.deepEqual(broker.received.slice(messagesStart), active ? [1, 2, 3] : [1, 2, 3, 4]);
  assert.equal(recovered.replay.failed, 0);
  assert.equal(recovered.replay.sent, active ? 2 : 3);
  assert.equal(recovered.after.pending, 0);
  assert.equal(recovered.after.corruption, null);
  assert.equal(recovered.after.lastReplayError, '');
  const final = await child({ ...spec, stage: 'final-restart' });
  rounds.push(final);
  await saveRound(final);
  assert.equal(final.after.pending, 0);
  assert.equal(final.after.corruption, null);
  assert.equal(final.replay.sent, 0);
  assert.equal(new Set(rounds.map((round) => round.pid)).size, rounds.length,
    'every round must use a fresh operating-system process');
  const result = { name, active, file, recordTwo, originalSha256: digest(original),
    damagedSha256: digest(corrupted), received: broker.received.slice(messagesStart), rounds };
  await writeFile(join(scenarioDir, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  return result;
}

/** A later known fault must survive discovery and repair of an earlier one. */
async function multipleDamagedSegments(root, broker) {
  const name = 'multiple-damaged-segments', scenarioDir = join(root, name);
  const dir = join(scenarioDir, 'spool'), spec = { dir, records: 7, brokerUrl: broker.url };
  await mkdir(scenarioDir);
  const rounds = [];
  const run = async (stage, extra = {}) => {
    const round = await child({ ...spec, stage, ...extra });
    rounds.push(round);
    await writeFile(join(scenarioDir, `${stage}.json`), JSON.stringify(round, null, 2) + '\n', { flag: 'wx' });
    return round;
  };
  await run('prepare');
  const files = (await readdir(dir)).filter((file) => file.endsWith('.seg')).sort();
  assert.equal(files.length, 3);
  const firstPath = join(dir, files[0]), thirdPath = join(dir, files[2]);
  const first = await readFile(firstPath), third = await readFile(thirdPath);
  const secondOffset = 8 + first.readUInt32BE(0);
  const firstDamaged = Buffer.from(first), thirdDamaged = Buffer.from(third);
  firstDamaged[secondOffset + 8] ^= 1;
  thirdDamaged[8] ^= 1;
  for (const [file, original, damaged] of [[files[0], first, firstDamaged], [files[2], third, thirdDamaged]]) {
    await writeFile(join(scenarioDir, `${file}.original`), original, { flag: 'wx' });
    await writeFile(join(scenarioDir, `${file}.damaged`), damaged, { flag: 'wx' });
  }
  await writeFile(firstPath, firstDamaged);
  await writeFile(thirdPath, thirdDamaged);
  const messagesStart = broker.received.length;
  const detected = await run('first-replay', { crashAfterReplay: true });
  assert.equal(detected.before.corruption.segment, 3, 'open must first discover damaged active segment 3');
  assert.equal(detected.after.corruption.segment, 1, 'replay must discover earlier damaged segment 1');
  assert.equal(detected.after.pending, 6);
  assert.deepEqual(detected.replay, { sent: 1, failed: 1 });
  assert.equal(detected.signal, 'SIGKILL');
  assert.deepEqual(broker.received.slice(messagesStart), [1]);
  assert.equal(digest(await readFile(firstPath)), digest(firstDamaged));
  assert.equal(digest(await readFile(thirdPath)), digest(thirdDamaged));

  // A mistaken field repair of segment 3 must not be accepted merely because the
  // earlier segment 1 is now repaired. Both originals remain in this fixture.
  await writeFile(firstPath, first);
  await writeFile(thirdPath, Buffer.alloc(0));
  for (const stage of ['earlier-repaired-later-truncated', 'restart-with-later-truncated']) {
    const round = await run(stage);
    assert.ok(round.after.corruption, 'repairing earlier damage must not erase the known later fault');
    assert.equal(round.after.corruption.segment, 3);
    assert.equal(round.after.corruption.offset, 0);
    const delivered = broker.received.slice(messagesStart);
    assert.ok(delivered.length >= 1 && delivered.length <= 6);
    assert.deepEqual(delivered, Array.from({ length: delivered.length }, (_, index) => index + 1));
    assert.equal(round.after.pending, 7 - delivered.length);
    assert.equal(round.after.writeHealth, 'failed');
    assert.match(round.after.lastReplayError, /缓存损坏/);
    assert.equal(round.replay.failed, 1);
    assert.equal((await readFile(thirdPath)).length, 0);
    assert.ok(!broker.received.slice(messagesStart).includes(7), 'no ACK may cross the truncated later segment');
  }
  const remaining = 7 - broker.received.slice(messagesStart).length;
  await writeFile(thirdPath, third);
  const repaired = await run('all-originals-restored');
  assert.equal(repaired.replay.sent, remaining);
  assert.equal(repaired.replay.failed, 0);
  assert.equal(repaired.after.pending, 0);
  assert.equal(repaired.after.corruption, null);
  assert.deepEqual(broker.received.slice(messagesStart), [1, 2, 3, 4, 5, 6, 7]);
  const final = await run('final-restart');
  assert.equal(final.after.pending, 0);
  assert.equal(final.after.corruption, null);
  assert.equal(final.replay.sent, 0);
  const result = { name, received: broker.received.slice(messagesStart), rounds };
  await writeFile(join(scenarioDir, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  return result;
}

async function main() {
  const parent = resolve(process.env.TLE_VERIFY_DATA_PARENT || tmpdir());
  const root = await mkdtemp(join(parent, 'tle-spool-corruption-'));
  const broker = await brokerFixture();
  const results = [];
  let failure;
  try {
    const crcDamage = (bytes, offset) => { bytes[offset + 8] ^= 1; return bytes; };
    const truncatedPayload = (bytes, offset) => bytes.subarray(0, offset + 10);
    const truncatedHeader = (bytes, offset) => bytes.subarray(0, offset + 3);
    for (const [name, damage, active] of [
      ['sealed-crc', crcDamage, false],
      ['sealed-truncated-payload', truncatedPayload, false],
      ['sealed-truncated-header', truncatedHeader, false],
      ['active-crc', crcDamage, true],
      ['active-truncated-payload', truncatedPayload, true],
      ['active-truncated-header', truncatedHeader, true],
    ]) results.push(await scenario(root, broker, name, damage, active));
    results.push(await multipleDamagedSegments(root, broker));
    assert.deepEqual(broker.errors, []);
  } catch (error) { failure = { name: error.name, message: error.message, stack: error.stack }; }
  finally { await broker.close(); }
  const report = { result: failure ? 'failed' : 'passed', executedAt: new Date().toISOString(),
    runtime: { node: process.version, platform: process.platform, arch: process.arch,
      modules: source ? 'source' : 'production-dist',
      spoolSha256: digest(await readFile(new URL(`core/spool/spool.${extension}`, moduleRoot))),
      segmentLogSha256: digest(await readFile(new URL(`core/spool/segment-log.${extension}`, moduleRoot))) },
    scope: 'Real filesystem damage and process restarts; CloudRuntime over loopback TCP MQTT 5 QoS 1. No actual Cloud authorization/storage or physical disk failure claim.',
    fixtureDataRetained: true, existingServicesModified: false,
    broker: broker.stats(), results, ...(failure ? { failure } : {}) };
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ result: report.result, scenarios: results.length,
    evidence: join(root, 'report.json'), fixtureDataRetained: true }));
  if (failure) throw new Error(`Spool damage acceptance failed: ${failure.message}`);
  console.log(`${results.length}/${results.length} 通过`);
}

if (process.argv.includes('--worker')) {
  const result = await worker(await input());
  console.log(JSON.stringify(result));
} else await main();
