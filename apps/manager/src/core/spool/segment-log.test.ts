import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, open, readdir, stat, unlink, readFile, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SegmentLog, SegmentLogError, SegmentCorruptionError } from './segment-log.ts';

const dir = () => mkdtemp(join(tmpdir(), 'tle-seg-'));
const buf = (s: string) => Buffer.from(s, 'utf8');
const collect = async (log: SegmentLog, from?: { segment: number; offset: number }) => {
  const out: string[] = [];
  for await (const r of log.read(from)) out.push(r.payload.toString('utf8'));
  return out;
};

test('顺序写入后能按序读回', async () => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d });
  for (const s of ['a', 'b', 'c']) await log.append(buf(s));
  assert.deepEqual(await collect(log), ['a', 'b', 'c']);
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('容量读取只忽略已回收段，EACCES/EIO/当前段丢失不能当成0字节', async (t) => {
  const d = await dir();
  let failure = '';
  const log = await SegmentLog.open({ dir: d, statFn: async (path) => {
    if (failure) throw Object.assign(new Error('fixture stat failed'), { code: failure });
    return stat(path);
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('retained'));
  assert.ok(await log.totalBytes() > 0);
  for (const code of ['EACCES', 'EIO', 'ENOENT']) {
    failure = code;
    await assert.rejects(log.totalBytes(), (e: any) => e.code === code);
  }
  failure = '';
  assert.ok(await log.totalBytes() > 0);
});

test('容量扫描与整段回收并发时，只跳过已经回收的段', async (t) => {
  const d = await dir();
  let recycle = false;
  const log: SegmentLog = await SegmentLog.open({ dir: d, maxSegmentBytes: 16, statFn: async (path) => {
    if (recycle && path.endsWith('00000001.seg')) {
      recycle = false;
      await log.removeSegment(1);
      throw Object.assign(new Error('recycled segment'), { code: 'ENOENT' });
    }
    return stat(path);
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('first')); await log.append(buf('second'));
  recycle = true;
  assert.equal(await log.totalBytes(), 8 + 'second'.length);
});

test('本轮打开后的真实刷盘成功才留下健康证据；空flush不算成功', async (t) => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, flushIntervalMs: 10_000 });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  assert.equal(log.hasSuccessfulFlush, false);
  await log.flush();
  assert.equal(log.hasSuccessfulFlush, false);
  await log.append(buf('new-data'));
  assert.equal(log.hasSuccessfulFlush, false);
  await log.flush();
  assert.equal(log.hasSuccessfulFlush, true);
});

test('回收权限或IO失败保留段清单和实际占用，重试成功才释放；ENOENT可幂等回收', async (t) => {
  const d = await dir();
  let failure = '';
  const log = await SegmentLog.open({ dir: d, maxSegmentBytes: 16, unlinkFn: async (path) => {
    if (failure) throw Object.assign(new Error('fixture unlink failed'), { code: failure });
    await unlink(path);
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('one')); await log.append(buf('two'));
  const before = await log.totalBytes();
  for (const code of ['EACCES', 'EIO']) {
    failure = code;
    await assert.rejects(log.removeSegment(1), (e: any) => e.code === code);
    assert.deepEqual(log.segments, [1, 2]);
    assert.equal(await log.totalBytes(), before);
    assert.deepEqual(await collect(log), ['one', 'two']);
  }
  failure = '';
  await log.removeSegment(1); await log.removeSegment(1);
  assert.deepEqual(log.segments, [2]);
  assert.equal(await log.totalBytes(), 11);
});

test('补传读取打开失败不能跳过第一段并读取后面的段', async (t) => {
  const d = await dir();
  let failure = '';
  const log = await SegmentLog.open({ dir: d, maxSegmentBytes: 16, readOpenFn: async (path) => {
    if (failure && path.endsWith('00000001.seg')) {
      throw Object.assign(new Error('fixture open failed'), { code: failure });
    }
    return open(path, 'r');
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('one')); await log.append(buf('two'));
  for (const code of ['EACCES', 'EIO', 'ENOENT']) {
    failure = code;
    const received: string[] = [];
    await assert.rejects(async () => { for await (const r of log.read()) received.push(r.payload.toString()); }, (e: any) => e.code === code);
    assert.deepEqual(received, []);
  }
  failure = '';
  assert.deepEqual(await collect(log), ['one', 'two']);
});

test('读取快照中的旧段同时被合法回收，允许继续读取尚存的段', async (t) => {
  const d = await dir();
  let recycle = false;
  const log: SegmentLog = await SegmentLog.open({ dir: d, maxSegmentBytes: 16, readOpenFn: async (path) => {
    if (recycle && path.endsWith('00000001.seg')) { recycle = false; await log.removeSegment(1); }
    return open(path, 'r');
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('one')); await log.append(buf('two'));
  recycle = true;
  assert.deepEqual(await collect(log), ['two']);
});

test('超过段上限自动滚动新段', async () => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, maxSegmentBytes: 32 });
  for (let i = 0; i < 6; i++) await log.append(buf(`record-${i}`));  // 每条 8+9=17 字节
  assert.ok(log.segments.length >= 3, `应滚出多段，实际 ${log.segments.length}`);
  assert.deepEqual(await collect(log), [0, 1, 2, 3, 4, 5].map((i) => `record-${i}`),
                   '跨段读取顺序必须完整');
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('单条超过段上限时也能写进去，不会卡死', async () => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, maxSegmentBytes: 16 });
  const big = buf('x'.repeat(100));
  await log.append(big);
  assert.deepEqual((await collect(log))[0], 'x'.repeat(100));
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('崩溃恢复保留残缺尾部并在新段追加，不能把残缺当成补传结束', async () => {
  const d = await dir();
  let log = await SegmentLog.open({ dir: d });
  await log.append(buf('good-1'));
  await log.append(buf('good-2'));
  await log.close();

  // 模拟掉电：追加一段残缺的记录头（声称有 999 字节载荷，实际什么都没写）
  const segFile = join(d, (await readdir(d)).find((f) => f.endsWith('.seg'))!);
  const fh = await open(segFile, 'a');
  const head = Buffer.alloc(8);
  head.writeUInt32BE(999, 0);
  head.writeUInt32BE(0x1234, 4);
  await fh.write(head);
  await fh.close();
  const before = await readFile(segFile);

  log = await SegmentLog.open({ dir: d });
  const received: string[] = [];
  await assert.rejects(async () => {
    for await (const record of log.read()) received.push(record.payload.toString());
  }, { name: 'SegmentCorruptionError', segment: 1, offset: 28, reason: 'truncated-payload' });
  assert.deepEqual(received, ['good-1', 'good-2']);
  assert.deepEqual(await readFile(segFile), before, '原始残缺尾部必须保留');

  const appended = await log.append(buf('after-recovery'));
  assert.equal(appended.segment, 2);
  await assert.rejects(collect(log, appended), { name: 'SegmentCorruptionError', segment: 1, offset: 28 });
  assert.deepEqual(await readFile(segFile), before);
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('崩溃恢复保留CRC坏记录以及后续字节，清洁新段用于接收新数据', async () => {
  const d = await dir();
  let log = await SegmentLog.open({ dir: d });
  await log.append(buf('keep-me'));
  await log.append(buf('corrupt-me'));
  await log.append(buf('must-preserve-after-corruption'));
  await log.close();

  const segFile = join(d, (await readdir(d)).find((f) => f.endsWith('.seg'))!);
  const fh = await open(segFile, 'r+');
  // 'keep-me' 占 8+7=15 字节，第二条载荷从 15+8=23 开始，改一个字节
  await fh.write(Buffer.from('X'), 0, 1, 23);
  await fh.close();
  const before = await readFile(segFile);

  log = await SegmentLog.open({ dir: d });
  const received: string[] = [];
  await assert.rejects(async () => {
    for await (const record of log.read()) received.push(record.payload.toString());
  }, { name: 'SegmentCorruptionError', segment: 1, offset: 15, reason: 'crc-mismatch' });
  assert.deepEqual(received, ['keep-me']);
  assert.equal(log.currentSegment, 2);
  assert.deepEqual(await readFile(segFile), before);
  await assert.rejects(log.removeSegment(1), { name: 'SegmentCorruptionError' });
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('读到坏记录停在那里，不跳过继续读', async () => {
  // 分段日志是顺序结构，跳过一条坏记录之后的偏移全是猜的
  const d = await dir();
  const log = await SegmentLog.open({ dir: d });
  await log.append(buf('one'));
  await log.append(buf('two'));
  await log.append(buf('three'));
  await log.flush();
  const segFile = join(d, (await readdir(d)).find((f) => f.endsWith('.seg'))!);
  const fh = await open(segFile, 'r+');
  await fh.write(Buffer.from('Z'), 0, 1, 8 + 3 + 8);   // 打坏第二条的载荷
  await fh.close();
  const received: string[] = [];
  await assert.rejects(async () => {
    for await (const record of log.read()) received.push(record.payload.toString());
  }, { name: 'SegmentCorruptionError', segment: 1, offset: 11, reason: 'crc-mismatch' });
  assert.deepEqual(received, ['one']);
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('可从指定偏移续读 —— 补传进度靠它', async () => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d });
  await log.append(buf('a'));
  const second = await log.append(buf('b'));
  await log.append(buf('c'));
  assert.deepEqual(await collect(log, second), ['b', 'c']);
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('整段回收后不再读到，当前写入段不允许删', async () => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, maxSegmentBytes: 24 });
  await log.append(buf('seg1-a'));
  await log.append(buf('seg2-a'));
  const oldest = log.segments[0]!;
  await log.removeSegment(oldest);
  assert.ok(!log.segments.includes(oldest));
  assert.deepEqual(await collect(log), ['seg2-a']);
  await assert.rejects(() => log.removeSegment(log.currentSegment), SegmentLogError);
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('重开后接着原来的段写，不覆盖旧数据', async () => {
  const d = await dir();
  let log = await SegmentLog.open({ dir: d });
  await log.append(buf('before'));
  await log.close();
  log = await SegmentLog.open({ dir: d });
  await log.append(buf('after'));
  assert.deepEqual(await collect(log), ['before', 'after']);
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('空目录开出来可用，且没有幽灵记录', async () => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d });
  assert.deepEqual(await collect(log), []);
  assert.equal(await log.totalBytes(), 0);
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('二进制载荷原样往返（不是只支持文本）', async () => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d });
  const bin = Buffer.from([0, 1, 2, 255, 254, 0, 0, 10, 13]);
  await log.append(bin);
  const out: Buffer[] = [];
  for await (const r of log.read()) out.push(r.payload);
  assert.deepEqual(out[0], bin);
  await log.close();
  await rm(d, { recursive: true, force: true });
});

test('旧分段的CRC坏记录必须终止整轮读取，不能继续下一段', async (t) => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, maxSegmentBytes: 30 });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('first'));
  const bad = await log.append(buf('bad-secret'));
  await log.append(buf('next-segment'));
  const path = join(d, String(bad.segment).padStart(8, '0') + '.seg');
  const fh = await open(path, 'r+');
  await fh.write(buf('X'), 0, 1, bad.offset + 8);
  await fh.close();
  const before = await readFile(path);
  const received: string[] = [];
  await assert.rejects(async () => {
    for await (const record of log.read()) received.push(record.payload.toString());
  }, (e: any) => {
    assert.equal(e.code, 'SPOOL_CORRUPT');
    assert.equal(e.segment, bad.segment);
    assert.equal(e.offset, bad.offset);
    assert.equal(e.reason, 'crc-mismatch');
    assert.ok(!JSON.stringify(e).includes('secret'));
    return true;
  });
  assert.deepEqual(received, ['first']);
  assert.deepEqual(await readFile(path), before);
});

test('旧段残缺头、残缺载荷和越过文件长度的载荷均报告位置并阻断后续段', async (t) => {
  for (const [reason, bytes] of [
    ['truncated-header', Buffer.from([0, 0, 0])],
    ['truncated-payload', Buffer.from([0, 0, 0, 10, 0, 0, 0, 0, 1])],
    ['truncated-payload', Buffer.from([255, 255, 255, 255, 0, 0, 0, 0])],
  ] as const) {
    await t.test(reason, async () => {
      const d = await dir();
      let log = await SegmentLog.open({ dir: d, maxSegmentBytes: 16 });
      await log.append(buf('one')); await log.append(buf('two'));
      await log.close();
      const path = join(d, '00000001.seg');
      await writeFile(path, bytes);
      log = await SegmentLog.open({ dir: d });
      try {
        await assert.rejects(collect(log), { name: 'SegmentCorruptionError', segment: 1, offset: 0, reason });
        assert.deepEqual(await readFile(path), bytes);
      } finally { await log.close(); await rm(d, { recursive: true, force: true }); }
    });
  }
});

test('合法短读应读满，不能把短读当作损坏或补传结束', async (t) => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, readOpenFn: async (path) => {
    const fh = await open(path, 'r');
    return {
      stat: () => fh.stat(), close: () => fh.close(),
      read: (buffer: Buffer, offset: number, length: number, position: number) =>
        fh.read(buffer, offset, Math.min(length, 2), position),
    } as FileHandle;
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('complete-payload'));
  assert.deepEqual(await collect(log), ['complete-payload']);
});

test('快照之后读取提前遇到EOF必须报错，不能读零填充载荷', async (t) => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, readOpenFn: async (path) => {
    const fh = await open(path, 'r');
    return {
      stat: () => fh.stat(), close: () => fh.close(),
      read: (buffer: Buffer, offset: number, length: number, position: number) => position >= 8
        ? Promise.resolve({ bytesRead: 0, buffer }) : fh.read(buffer, offset, length, position),
    } as FileHandle;
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(Buffer.alloc(3));
  await assert.rejects(collect(log), { name: 'SegmentCorruptionError', segment: 1, offset: 0, reason: 'unexpected-eof' });
});

test('已知坏段不能截短后伪装成修复，完整恢复才能解除保护', async (t) => {
  const d = await dir();
  let log = await SegmentLog.open({ dir: d });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('good'));
  const bad = await log.append(buf('repairable'));
  await log.close();
  const path = join(d, '00000001.seg');
  const original = await readFile(path);
  const damaged = Buffer.from(original);
  damaged[bad.offset + 8] = 0;
  await writeFile(path, damaged);
  log = await SegmentLog.open({ dir: d });
  assert.deepEqual(log.corruption, { ...bad, reason: 'crc-mismatch', segmentBytes: original.length });
  await writeFile(path, original.subarray(0, bad.offset));
  await assert.rejects(log.verifySegment(1), { name: 'SegmentCorruptionError' });
  assert.ok(log.corruption);
  await assert.rejects(log.removeSegment(1), { name: 'SegmentCorruptionError' });
  await writeFile(path, original);
  for await (const record of log.read()) { assert.equal(record.payload.toString(), 'good'); break; }
  assert.ok(log.corruption, '取消读取不能清除故障');
  assert.equal(await log.verifySegment(1), original.length);
  assert.equal(log.corruption, null);
  assert.deepEqual(await collect(log, bad), ['repairable']);
});

test('重复打开保留坏段且不会不断新增空段', async (t) => {
  const d = await dir();
  let log = await SegmentLog.open({ dir: d });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('one')); await log.close();
  const path = join(d, '00000001.seg');
  const bad = Buffer.from([1, 2, 3]);
  await writeFile(path, bad, { flag: 'a' });
  const evidence = await readFile(path);
  for (let i = 0; i < 3; i += 1) {
    log = await SegmentLog.open({ dir: d });
    assert.deepEqual(log.segments, [1, 2]);
    await assert.rejects(collect(log), { name: 'SegmentCorruptionError', reason: 'truncated-header' });
    await log.close();
    assert.deepEqual(await readFile(path), evidence);
  }
});

test('验证回调发现JSON损坏时保留结构化位置，其他段验证不能清除它', async (t) => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, maxSegmentBytes: 16 });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('{bad}')); await log.append(buf('{"ok":1}'));
  await assert.rejects(log.verifySegment(1, (record) => {
    try { JSON.parse(record.payload.toString()); }
    catch { throw new SegmentCorruptionError(record.segment, record.offset, 'invalid-json', record.segmentBytes); }
  }), { name: 'SegmentCorruptionError', reason: 'invalid-json', segment: 1 });
  await log.verifySegment(2);
  assert.equal(log.corruption?.segment, 1);
  await assert.rejects(log.verifySegment(1), { name: 'SegmentCorruptionError', reason: 'invalid-json' },
    '仅CRC通过不能证明JSON已经修复');
  await assert.rejects(collect(log), { name: 'SegmentCorruptionError', reason: 'invalid-json' });
  assert.equal(log.corruption?.segment, 1);
});

test('活动段检测到损坏后新数据另起一段，越过文件末尾的进度不能当作补传结束', async (t) => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('old'));
  const path = join(d, '00000001.seg');
  const damaged = await readFile(path);
  damaged[8] = 0;
  await writeFile(path, damaged);
  await assert.rejects(collect(log), { name: 'SegmentCorruptionError' });
  assert.equal((await log.append(buf('new'))).segment, 2);
  assert.deepEqual(await readFile(path), damaged);
  await assert.rejects(collect(log, { segment: 2, offset: 1000 }), { name: 'SegmentCorruptionError' });
});

test('完整历史记录超过64MiB仍可读，不把滚段配置误当单条长度限制', async (t) => {
  const d = await dir();
  const log = await SegmentLog.open({ dir: d, maxSegmentBytes: 16 });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  const payload = Buffer.alloc(64 * 1024 * 1024 + 1, 23);
  await log.append(payload);
  let seen = 0;
  for await (const record of log.read()) { assert.deepEqual(record.payload, payload); seen += 1; }
  assert.equal(seen, 1);
});

test('短写循环写满，读快照等待先发起的写操作完成', async (t) => {
  const d = await dir();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let first = true;
  const log = await SegmentLog.open({ dir: d, writeFn: async (handle, buffer, offset, length, position) => {
    const result = await handle.write(buffer, offset, Math.min(length, 3), position);
    if (first) { first = false; entered(); await blocked; }
    return result;
  } });
  t.after(async () => { release(); await log.close(); await rm(d, { recursive: true, force: true }); });
  const append = log.append(buf('partial-write-then-complete'));
  await started;
  let complete = false;
  const reading = collect(log).then((records) => { complete = true; return records; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(complete, false, '不能把活动写入的半条记录误判为损坏或已读完');
  release(); await append;
  assert.deepEqual(await reading, ['partial-write-then-complete']);
  assert.equal(log.corruption, null);
});

test('读快照之后的新半条记录留到下一轮，不能误报损坏', async (t) => {
  const d = await dir();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let block = false;
  const log = await SegmentLog.open({ dir: d, writeFn: async (handle, buffer, offset, length, position) => {
    const result = await handle.write(buffer, offset, Math.min(length, 3), position);
    if (block) { block = false; entered(); await blocked; }
    return result;
  } });
  t.after(async () => { release(); await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('first'));
  const iterator = log.read();
  assert.equal((await iterator.next()).value?.payload.toString(), 'first');
  block = true;
  const append = log.append(buf('second'));
  await started;
  assert.equal((await iterator.next()).done, true);
  assert.equal(log.corruption, null);
  release(); await append;
  assert.deepEqual(await collect(log), ['first', 'second']);
});

test('追加半条后I/O失败保留字节，后续写入新段且不能补传越过', async (t) => {
  const d = await dir();
  let fail = false;
  let hasPartial = false;
  const log = await SegmentLog.open({ dir: d, writeFn: async (handle, buffer, offset, length, position) => {
    if (fail && hasPartial) throw Object.assign(new Error('fixture partial write failure'), { code: 'EIO' });
    if (fail) { hasPartial = true; return handle.write(buffer, offset, 3, position); }
    return handle.write(buffer, offset, length, position);
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('first'));
  fail = true;
  await assert.rejects(log.append(buf('interrupted')), { code: 'EIO' });
  const path = join(d, '00000001.seg');
  const evidence = await readFile(path);
  fail = false;
  assert.equal((await log.append(buf('later'))).segment, 2);
  await assert.rejects(collect(log), { name: 'SegmentCorruptionError' });
  assert.deepEqual(await readFile(path), evidence);
});

test('旧快照验证成功不能清除并发追加刚产生的损坏标记', async (t) => {
  const d = await dir();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  let blockRead = false;
  let failWrite = false;
  const log = await SegmentLog.open({ dir: d, readOpenFn: async (path) => {
    const fh = await open(path, 'r');
    return {
      stat: () => fh.stat(), close: () => fh.close(),
      read: async (buffer: Buffer, offset: number, length: number, position: number) => {
        if (blockRead) { blockRead = false; entered(); await blocked; }
        return fh.read(buffer, offset, length, position);
      },
    } as FileHandle;
  }, writeFn: async (handle, buffer, offset, length, position) => {
    if (failWrite) {
      await handle.write(buffer, offset, 3, position);
      throw Object.assign(new Error('fixture write failure'), { code: 'EIO' });
    }
    return handle.write(buffer, offset, length, position);
  } });
  t.after(async () => { release(); await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('old'));
  blockRead = true;
  const verification = log.verifySegment(1);
  await started;
  failWrite = true;
  await assert.rejects(log.append(buf('broken-tail')), { code: 'EIO' });
  release(); await verification;
  assert.ok(log.corruption, '旧的成功快照不能清除后来才产生的故障');
});

test('多个已知坏段独立保护，修好前段不能让截短的后段绕过验证', async (t) => {
  const d = await dir();
  let log = await SegmentLog.open({ dir: d, maxSegmentBytes: 16 });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  for (const value of ['one', 'two', 'three']) await log.append(buf(value));
  await log.close();
  const paths = [1, 3].map(id => join(d, String(id).padStart(8, '0') + '.seg'));
  const originals = await Promise.all(paths.map(path => readFile(path)));
  for (let i = 0; i < paths.length; i++) {
    const bytes = Buffer.from(originals[i]!); bytes[8] = 0;
    await writeFile(paths[i]!, bytes);
  }
  log = await SegmentLog.open({ dir: d });
  assert.equal(log.corruption?.segment, 3, '启动先发现末段损坏');
  await assert.rejects(collect(log), { name: 'SegmentCorruptionError', segment: 1 });
  assert.equal(log.corruption?.segment, 1);
  await writeFile(paths[0]!, originals[0]!);
  await writeFile(paths[1]!, Buffer.alloc(0));
  await log.verifySegment(1);
  await assert.rejects(log.verifySegment(3), { name: 'SegmentCorruptionError', segment: 3 });
  assert.equal(log.corruption?.segment, 3);
  assert.deepEqual(log.corruptions.map(fault => fault.segment), [3]);
  await assert.rejects(log.removeSegment(3), { name: 'SegmentCorruptionError', segment: 3 });
  await writeFile(paths[1]!, originals[1]!);
  await log.verifySegment(3);
  assert.deepEqual(log.corruptions, []);
  assert.deepEqual(await collect(log), ['one', 'two', 'three']);
});

test('较早坏段存在时追加半写故障也必须暴露，不能被最早故障覆盖', async (t) => {
  const d = await dir();
  let fail = false;
  const log = await SegmentLog.open({ dir: d, writeFn: async (handle, buffer, offset, length, position) => {
    if (fail) {
      await handle.write(buffer, offset, 3, position);
      throw Object.assign(new Error('fixture partial write failure'), { code: 'EIO' });
    }
    return handle.write(buffer, offset, length, position);
  } });
  t.after(async () => { await log.close(); await rm(d, { recursive: true, force: true }); });
  await log.append(buf('first'));
  const path = join(d, '00000001.seg');
  const bytes = await readFile(path); bytes[8] = 0; await writeFile(path, bytes);
  await assert.rejects(collect(log), { name: 'SegmentCorruptionError' });
  await log.append(buf('second'));
  fail = true;
  await assert.rejects(log.append(buf('interrupted')), { code: 'EIO' });
  assert.equal(log.corruption?.segment, 1);
  assert.deepEqual(log.corruptions.map(fault => fault.segment), [1, 2]);
  const exported = log.corruptions; exported[0]!.segmentBytes = 0;
  assert.ok(log.corruptions[0]!.segmentBytes > 0, '外部修改快照不能更改内部保护');
});
