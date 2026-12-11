import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Spool } from './spool.ts';

test('较早坏段不能覆盖已知后段的长度保护，逐段恢复后才补传全部剩余记录', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tle-multiple-corruption-'));
  const options = { dir, maxSegmentBytes: 62, flushIntervalMs: 60_000, fullPolicy: 'drop-oldest' as const };
  let spool: Spool | undefined = await Spool.open(options);
  const close = async () => { await spool?.close(); spool = undefined; };
  t.after(async () => { await close(); await rm(dir, { recursive: true, force: true }); });
  for (let n = 1; n <= 6; n++) await spool.enqueue({ n, pad: 'fixture' });
  await close();

  const firstPath = join(dir, '00000001.seg');
  const lastPath = join(dir, '00000003.seg');
  const firstOriginal = await readFile(firstPath);
  const lastOriginal = await readFile(lastPath);
  const firstOffset = 8 + firstOriginal.readUInt32BE(0);
  const lastOffset = 8 + lastOriginal.readUInt32BE(0);
  const firstBroken = Buffer.from(firstOriginal);
  const lastBroken = Buffer.from(lastOriginal);
  firstBroken[firstOffset + 8] = firstBroken[firstOffset + 8]! ^ 1;
  lastBroken[lastOffset + 8] = lastBroken[lastOffset + 8]! ^ 1;
  await writeFile(firstPath, firstBroken);
  await writeFile(lastPath, lastBroken);

  spool = await Spool.open(options);
  assert.equal((await spool.metrics()).corruption?.segment, 3, '启动先发现活动末段损坏');
  const received: number[] = [];
  const send = async (payload: unknown) => { received.push((payload as { n: number }).n); };
  assert.deepEqual(await spool.replay(send), { sent: 1, failed: 1 });
  assert.equal((await spool.metrics()).corruption?.segment, 1, '补传再发现更早的封存段损坏');
  assert.deepEqual(await readFile(firstPath), firstBroken);
  assert.deepEqual(await readFile(lastPath), lastBroken);
  await close();

  // A syntactically valid shortened prefix is still deletion, not a repair. The
  // later segment's original length must survive discovery of the earlier fault.
  await writeFile(firstPath, firstOriginal);
  const shortenedLast = lastOriginal.subarray(0, lastOffset);
  await writeFile(lastPath, shortenedLast);
  spool = await Spool.open(options);
  await spool.enqueue({ n: 7, pad: 'fixture' });
  assert.equal((await spool.replay(send)).failed, 1);
  const protectedMetrics = await spool.metrics();
  assert.equal(protectedMetrics.corruption?.segment, 3);
  assert.equal(protectedMetrics.corruption?.segmentBytes, lastOriginal.length);
  assert.equal(protectedMetrics.writeHealth, 'failed');
  assert.match(protectedMetrics.lastReplayError, /损坏/);
  assert.equal(received.includes(7), false, '确认进度不能跳到坏段之后');
  assert.deepEqual(await readFile(lastPath), shortenedLast);
  assert.ok((await readdir(dir)).includes('00000003.seg'), '已知坏段不能在补传中被回收');
  await close();

  spool = await Spool.open(options);
  assert.equal((await spool.metrics()).corruption?.segment, 3, '后段保护也须跨重启保留');
  assert.equal((await spool.replay(send)).failed, 1);
  assert.deepEqual(await readFile(lastPath), shortenedLast);
  await close();

  await writeFile(lastPath, lastOriginal);
  spool = await Spool.open(options);
  assert.equal((await spool.replay(send)).failed, 0);
  assert.deepEqual(received, [1, 2, 3, 4, 5, 6, 7]);
  const recovered = await spool.metrics();
  assert.equal(recovered.pending, 0);
  assert.equal(recovered.corruption, null);
  assert.equal(recovered.lastReplayError, '');
  assert.equal(recovered.droppedOldest, 0);
});
