import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import Database from 'better-sqlite3';
import { Spool } from './spool.ts';

const record = (n: number) => ({ n, pad: 'fixture' });
const options = { maxSegmentBytes: 93, flushIntervalMs: 60_000, fullPolicy: 'drop-oldest' as const };
async function fixture(t: { after(fn: () => Promise<void>): void }, count = 4) {
  const dir = await mkdtemp(join(tmpdir(), 'tle-corruption-'));
  let spool = await Spool.open({ dir, ...options });
  for (let n = 1; n <= count; n++) await spool.enqueue(record(n));
  await spool.close();
  const path = join(dir, '00000001.seg');
  const original = await readFile(path);
  const second = 8 + original.readUInt32BE(0);
  const broken = Buffer.from(original); broken[second + 8] = broken[second + 8]! ^ 1;
  await writeFile(path, broken);
  spool = await Spool.open({ dir, ...options });
  t.after(async () => { await spool.close(); await rm(dir, { recursive: true, force: true }); });
  return { dir, path, original, broken, second, get spool() { return spool; },
    reopen: async () => { await spool.close(); spool = await Spool.open({ dir, ...options }); },
    repair: async (bytes = original) => { await spool.close(); await writeFile(path, bytes); spool = await Spool.open({ dir, ...options }); } };
}

test('跨段损坏阻断ACK并保留文件，故障持久化，恢复原字节后继续且不重发前缀', async t => {
  const f = await fixture(t); const sent: unknown[] = [];
  assert.deepEqual(await f.spool.replay(async p => { sent.push(p); }), { sent: 1, failed: 1 });
  assert.deepEqual(sent.slice(), [record(1)]);
  assert.deepEqual(await readFile(f.path), f.broken);
  let m = await f.spool.metrics();
  assert.equal(m.pending, 3); assert.equal(m.droppedOldest, 0); assert.equal(m.writeHealth, 'failed');
  assert.match(m.lastReplayError, /损坏/); assert.equal(m.corruption?.segment, 1);
  assert.equal(m.corruption?.offset, f.second); assert.equal(m.corruption?.segmentBytes, f.original.length);
  await f.reopen(); m = await f.spool.metrics();
  assert.equal(m.writeHealth, 'failed'); assert.ok(m.corruption); assert.equal(m.pending, 3);
  assert.deepEqual(await f.spool.replay(async p => { sent.push(p); }), { sent: 0, failed: 1 });
  await f.repair();
  assert.deepEqual(await f.spool.replay(async p => { sent.push(p); }, { maxRecords: 1 }), { sent: 1, failed: 0 });
  await f.reopen();
  assert.deepEqual(await f.spool.replay(async p => { sent.push(p); }), { sent: 2, failed: 0 });
  assert.deepEqual(sent.slice(), [1, 2, 3, 4].map(record));
  m = await f.spool.metrics(); assert.equal(m.pending, 0); assert.equal(m.corruption, null); assert.equal(m.lastReplayError, '');
});

test('未知坏段不能被drop-oldest计数跳过，已知坏段触顶拒收并保留所有未确认数据', async t => {
  const f = await fixture(t); const before = await f.spool.metrics();
  await f.spool.configure({ maxBytes: before.bytes, fullPolicy: 'drop-oldest' });
  await assert.rejects(f.spool.enqueue(record(5)));
  assert.deepEqual(await readFile(f.path), f.broken);
  let m = await f.spool.metrics(); assert.equal(m.pending, 4); assert.equal(m.droppedOldest, 0); assert.ok(m.corruption);
  const files = await readdir(f.dir);
  assert.equal(await f.spool.enqueue(record(6)), 'rejected');
  m = await f.spool.metrics(); assert.equal(m.pending, 4); assert.equal(m.droppedOldest, 0);
  assert.deepEqual(await readdir(f.dir), files);
  await f.reopen(); await f.spool.configure({ maxBytes: before.bytes, fullPolicy: 'drop-oldest' });
  assert.equal(await f.spool.enqueue(record(7)), 'rejected');
  assert.deepEqual(await readFile(f.path), f.broken);
});

test('末段中部CRC损坏启动不截断，允许写入新段但不能补传越过坏点', async t => {
  const f = await fixture(t, 3);
  assert.deepEqual(await readFile(f.path), f.broken);
  assert.ok((await f.spool.metrics()).corruption);
  await f.spool.enqueue(record(4));
  const sent: unknown[] = [];
  assert.deepEqual(await f.spool.replay(async p => { sent.push(p); }), { sent: 1, failed: 1 });
  assert.deepEqual(sent.slice(), [record(1)]);
  const files = (await readdir(f.dir)).filter(f => f.endsWith('.seg'));
  await f.reopen(); await f.reopen();
  assert.deepEqual((await readdir(f.dir)).filter(f => f.endsWith('.seg')), files);
  assert.deepEqual(await readFile(f.path), f.broken);
});

test('限条补传或网络失败以及正常追加不能清除已知损坏', async t => {
  const f = await fixture(t, 3);
  assert.ok((await f.spool.metrics()).corruption);
  await f.spool.replay(async () => { throw Error('offline'); });
  assert.ok((await f.spool.metrics()).corruption);
  await f.spool.replay(async () => {}, { maxRecords: 0 });
  await f.spool.enqueue(record(4));
  assert.equal((await f.spool.metrics()).writeHealth, 'failed');
  assert.match((await f.spool.metrics()).lastReplayError, /损坏/);
});

test('截掉坏点及后续数据不能被当成修复，删除文件也不能解除保护', async t => {
  const f = await fixture(t);
  await f.spool.replay(async () => {});
  await f.repair(f.original.subarray(0, f.second));
  const sent: unknown[] = [];
  assert.deepEqual(await f.spool.replay(async p => { sent.push(p); }), { sent: 0, failed: 1 });
  assert.deepEqual(sent.slice(), []); assert.ok((await f.spool.metrics()).corruption);
  await rm(f.path);
  assert.deepEqual(await f.spool.replay(async p => { sent.push(p); }), { sent: 0, failed: 1 });
  assert.equal(f.spool.pendingCount, 3);
  assert.equal(f.spool.writeHealth, 'failed');
  await assert.rejects(f.spool.metrics(), { code: 'ENOENT' });
});

test('CRC正确但JSON损坏是存储故障，不能当成网络失败或自动清除', async t => {
  const f = await fixture(t);
  const invalid = Buffer.from(f.original); const length = invalid.readUInt32BE(f.second);
  invalid.fill(0x78, f.second + 8, f.second + 8 + length);
  invalid.writeUInt32BE(crc32(invalid.subarray(f.second + 8, f.second + 8 + length)), f.second + 4);
  await f.repair(invalid);
  const sent: unknown[] = [];
  assert.deepEqual(await f.spool.replay(async p => { sent.push(p); }), { sent: 1, failed: 1 });
  assert.equal((await f.spool.metrics()).corruption?.reason, 'invalid-json');
  await f.reopen(); await f.spool.replay(async p => { sent.push(p); });
  assert.equal(sent.length, 1); assert.ok((await f.spool.metrics()).corruption);
  await f.repair(); await f.spool.replay(async p => { sent.push(p); });
  assert.deepEqual(sent.slice(), [1, 2, 3, 4].map(record)); assert.equal((await f.spool.metrics()).pending, 0);
});

test('同段出现更早损坏时仍保留最初长度，不能通过分两次截短绕过保护', async t => {
  const f = await fixture(t); await f.spool.replay(async () => {});
  await f.repair(f.original.subarray(0, 3));
  assert.equal((await f.spool.replay(async () => {})).failed, 1);
  assert.equal((await f.spool.metrics()).corruption?.segmentBytes, f.original.length);
  await f.repair(f.original.subarray(0, f.second));
  const sent: unknown[] = [];
  assert.equal((await f.spool.replay(async p => { sent.push(p); })).failed, 1);
  assert.deepEqual(sent, []); assert.equal(f.spool.pendingCount, 3);
});

test('发送在途期间触发坏段驱逐也不能丢段或双扣待发计数', async t => {
  const f = await fixture(t); const before = await f.spool.metrics();
  await f.spool.configure({ maxBytes: before.bytes, fullPolicy: 'drop-oldest' });
  let entered!: () => void, release!: () => void;
  const ready = new Promise<void>(r => { entered = r; }); const wait = new Promise<void>(r => { release = r; });
  const replay = f.spool.replay(async () => { entered(); await wait; }, { maxRecords: 1 });
  await ready;
  try { await assert.rejects(f.spool.enqueue(record(5))); } finally { release(); }
  await replay;
  const m = await f.spool.metrics(); assert.equal(m.pending, 3); assert.ok(m.corruption);
  assert.deepEqual(await readFile(f.path), f.broken);
});

test('持久损坏未解除时进度异常越过坏段也不能回收或向后补传', async t => {
  const f = await fixture(t); await f.spool.replay(async () => {});
  await f.spool.close();
  const index = new Database(join(f.dir, 'index.db'));
  index.prepare('UPDATE progress SET segment=2, offset=0').run(); index.close();
  // reopen closes the previous object; close is avoided by replacing through the fixture repair path.
  const spool = await Spool.open({ dir: f.dir, ...options });
  try {
    const sent: unknown[] = []; const result = await spool.replay(async p => { sent.push(p); });
    assert.equal(result.failed, 1); assert.deepEqual(sent.slice(), []);
    assert.deepEqual(await readFile(f.path), f.broken); assert.ok((await spool.metrics()).corruption);
  } finally { await spool.close(); }
});
