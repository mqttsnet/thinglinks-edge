import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Spool, type FullPolicy } from './spool.ts';
import { SegmentLog } from './segment-log.ts';

const dir = () => mkdtemp(join(tmpdir(), 'tle-spool-'));
const openSpool = (d: string, over: Record<string, unknown> = {}) =>
  Spool.open({ dir: d, flushIntervalMs: 5, ...over } as never);

/** 收下一切的假出口 */
const sink = () => {
  const got: unknown[] = [];
  return { got, send: async (p: unknown) => { got.push(p); } };
};

test('append失败保留可观察状态，只有后续真实写入成功才清除且不暴露原错误内容', async (t) => {
  const d = await dir();
  const s = await openSpool(d, { maxBytes: 1000, fullPolicy: 'drop-newest' });
  t.after(async () => { await s.close(); await rm(d, { recursive: true, force: true }); });
  const append = SegmentLog.prototype.append;
  let failed = true;
  t.mock.method(SegmentLog.prototype, 'append', function(this: SegmentLog, payload: Buffer) {
    if (failed) return Promise.reject(Object.assign(new Error('fixture-sensitive-detail'), { code: 'ENOSPC' }));
    return append.call(this, payload);
  });
  await assert.rejects(s.enqueue({ value: 1 }), /fixture-sensitive-detail/);
  const metrics = await s.metrics();
  assert.equal(metrics.lastAppendError, '缓存写入失败（ENOSPC）');
  assert.equal(metrics.pending, 0);
  assert.equal(metrics.lastFlushError, '');
  assert.equal(await s.enqueue({ large: 'x'.repeat(2000) }), 'dropped-newest');
  assert.equal((await s.metrics()).lastAppendError, metrics.lastAppendError, '拒收或丢弃不代表写入恢复');
  failed = false;
  await s.enqueue({ value: 2 });
  assert.equal((await s.metrics()).lastAppendError, '');
  assert.equal((await s.metrics()).pending, 1);
});

test('写入故障后重开不能当成恢复；本轮追加且刷盘成功之后才健康', async (t) => {
  const d = await dir();
  let s = await openSpool(d, { flushIntervalMs: 10 });
  t.after(async () => { await s.close(); await rm(d, { recursive: true, force: true }); });
  assert.equal((await s.metrics()).writeHealth, 'unknown');
  const mocked = t.mock.method(SegmentLog.prototype, 'append', () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  await assert.rejects(s.enqueue({ value: 1 }), /disk full/);
  assert.equal((await s.metrics()).writeHealth, 'failed');
  mocked.mock.restore();
  await s.close();
  s = await openSpool(d, { flushIntervalMs: 10 });
  assert.equal((await s.metrics()).writeHealth, 'unknown');
  await s.replay(async () => {});
  assert.equal((await s.metrics()).writeHealth, 'unknown', '读取或空补传不构成写入健康证据');
  await s.enqueue({ value: 2 });
  assert.equal((await s.metrics()).writeHealth, 'unknown', '刚追加但未fsync不能确认持久写入健康');
  for (let i = 0; i < 40 && (await s.metrics()).writeHealth !== 'healthy'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await s.metrics()).writeHealth, 'healthy');
});

test('容量stat失败仍能同步读到既有写入故障，metrics继续如实拒绝', async (t) => {
  const d = await dir();
  const s = await openSpool(d);
  t.after(async () => { await s.close(); await rm(d, { recursive: true, force: true }); });
  assert.equal(s.writeHealth, 'unknown');
  t.mock.method(SegmentLog.prototype, 'append', async () => {
    throw Object.assign(new Error('fixture append failed'), { code: 'ENOSPC' });
  });
  await assert.rejects(s.enqueue({ value: 1 }), /fixture append failed/);
  t.mock.method(SegmentLog.prototype, 'totalBytes', async () => {
    throw Object.assign(new Error('fixture capacity failed'), { code: 'EACCES' });
  });
  await assert.rejects(s.metrics(), /fixture capacity failed/);
  assert.equal(s.writeHealth, 'failed');
});

test('补传读失败不跳读、不ACK，恢复后原顺序继续', async (t) => {
  const d = await dir();
  const s = await openSpool(d, { maxSegmentBytes: 16 });
  t.after(async () => { await s.close(); await rm(d, { recursive: true, force: true }); });
  await s.enqueue({ n: 1 }); await s.enqueue({ n: 2 });
  const read = t.mock.method(SegmentLog.prototype, 'read', async function*() {
    yield await Promise.reject(Object.assign(new Error('fixture read access denied'), { code: 'EACCES' }));
  });
  const out = sink();
  assert.deepEqual(await s.replay(out.send), { sent: 0, failed: 1 });
  assert.deepEqual(out.got, []);
  assert.equal((await s.metrics()).pending, 2);
  assert.equal((await s.metrics()).writeHealth, 'failed');
  read.mock.restore();
  assert.deepEqual(await s.replay(out.send), { sent: 2, failed: 0 });
  assert.deepEqual(out.got, [{ n: 1 }, { n: 2 }]);
  assert.equal((await s.metrics()).lastReplayError, '');
});

test('回收失败保留占用及已ACK进度，下轮重试回收但不重复发送', async (t) => {
  const d = await dir();
  const s = await openSpool(d, { maxSegmentBytes: 16 });
  t.after(async () => { await s.close(); await rm(d, { recursive: true, force: true }); });
  for (const n of [1, 2, 3]) await s.enqueue({ n });
  const before = await s.metrics();
  const remove = t.mock.method(SegmentLog.prototype, 'removeSegment', async () => {
    throw Object.assign(new Error('fixture unlink IO failure'), { code: 'EIO' });
  });
  const out = sink();
  assert.deepEqual(await s.replay(out.send), { sent: 2, failed: 1 });
  assert.equal((await s.metrics()).bytes, before.bytes);
  assert.equal((await s.metrics()).pending, 1);
  assert.equal((await s.metrics()).writeHealth, 'failed');
  assert.deepEqual(await s.replay(out.send), { sent: 0, failed: 1 });
  assert.deepEqual(out.got, [{ n: 1 }, { n: 2 }]);
  remove.mock.restore();
  assert.deepEqual(await s.replay(out.send), { sent: 1, failed: 0 });
  assert.deepEqual(out.got, [{ n: 1 }, { n: 2 }, { n: 3 }]);
  assert.equal((await s.metrics()).pending, 0);
  assert.ok((await s.metrics()).bytes < before.bytes);
});

test('drop-oldest回收失败不能减少待补传计数或假装释放空间', async (t) => {
  const d = await dir();
  const s = await openSpool(d, { maxSegmentBytes: 16, maxBytes: 45, fullPolicy: 'drop-oldest' });
  t.after(async () => { await s.close(); await rm(d, { recursive: true, force: true }); });
  for (const n of [1, 2, 3]) await s.enqueue({ n });
  const before = await s.metrics();
  const remove = t.mock.method(SegmentLog.prototype, 'removeSegment', async () => {
    throw Object.assign(new Error('fixture unlink denied'), { code: 'EACCES' });
  });
  await assert.rejects(s.enqueue({ n: 4 }), /fixture unlink denied/);
  const failed = await s.metrics();
  assert.equal(failed.pending, before.pending);
  assert.equal(failed.bytes, before.bytes);
  assert.equal(failed.droppedOldest, before.droppedOldest);
  remove.mock.restore();
  const out = sink(); await s.replay(out.send);
  assert.deepEqual(out.got, [{ n: 1 }, { n: 2 }, { n: 3 }]);
});

test('丢弃包含已ACK记录的旧段，只扣除其中未发送记录', async (t) => {
  const d = await dir();
  const s = await openSpool(d, { maxSegmentBytes: 32, maxBytes: 65, fullPolicy: 'drop-oldest' });
  t.after(async () => { await s.close(); await rm(d, { recursive: true, force: true }); });
  for (const n of [1, 2, 3, 4]) await s.enqueue({ n });
  const out = sink(); await s.replay(out.send, { maxRecords: 1 });
  await s.enqueue({ n: 5 });
  const metrics = await s.metrics();
  assert.equal(metrics.pending, 3);
  assert.equal(metrics.droppedOldest, 1);
  await s.replay(out.send);
  assert.deepEqual(out.got, [{ n: 1 }, { n: 3 }, { n: 4 }, { n: 5 }]);
});

test('在途发送期间旧段被写满策略回收，迟到ACK不回退进度或再次扣减', async (t) => {
  const d = await dir();
  const s = await openSpool(d, { maxSegmentBytes: 16, maxBytes: 45, fullPolicy: 'drop-oldest' });
  t.after(async () => { await s.close(); await rm(d, { recursive: true, force: true }); });
  for (const n of [1, 2, 3]) await s.enqueue({ n });
  let enter!: () => void; let release!: () => void;
  const entered = new Promise<void>(r => { enter = r; });
  const hold = new Promise<void>(r => { release = r; });
  const running = s.replay(async () => { enter(); await hold; }, { maxRecords: 1 });
  await entered;
  try { await s.enqueue({ n: 4 }); } finally { release(); }
  await running;
  assert.equal((await s.metrics()).pending, 3);
  const out = sink(); await s.replay(out.send);
  assert.deepEqual(out.got, [{ n: 2 }, { n: 3 }, { n: 4 }]);
  assert.equal((await s.metrics()).pending, 0);
});

test('队列捕获调用时载荷，配置切换后新入队使用新策略；关闭等待已接收的写入', async () => {
  const d = await dir();
  const s = await openSpool(d, { maxBytes: 1000, fullPolicy: 'stop-accepting' });
  const payload = { value: 'before' };
  const pending = s.enqueue(payload);
  payload.value = 'after';
  await pending;
  const values = sink();
  await s.replay(values.send);
  assert.deepEqual(values.got, [{ value: 'before' }]);
  await s.configure({ maxBytes: 100, fullPolicy: 'drop-newest' });
  assert.equal(await s.enqueue({ pad: 'x'.repeat(200) }), 'dropped-newest');
  const last = s.enqueue({ final: true });
  await s.close();
  assert.equal(await last, 'stored');
  await assert.rejects(s.enqueue({ closed: true }), /关闭/);
  const reopened = await openSpool(d);
  const retained = sink();
  await reopened.replay(retained.send);
  assert.deepEqual(retained.got, [{ final: true }]);
  await reopened.close();
  await rm(d, { recursive: true, force: true });
});

test('入队后可原样补传，顺序不变', async () => {
  const d = await dir();
  const s = await openSpool(d);
  for (const n of [1, 2, 3]) assert.equal(await s.enqueue({ n }), 'stored');
  const out = sink();
  assert.deepEqual(await s.replay(out.send), { sent: 3, failed: 0 });
  assert.deepEqual(out.got, [{ n: 1 }, { n: 2 }, { n: 3 }]);
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('补传中途断开：已确认的不重发，未确认的不丢', async () => {
  const d = await dir();
  const s = await openSpool(d);
  for (const n of [1, 2, 3, 4]) await s.enqueue({ n });

  const first: unknown[] = [];
  const r1 = await s.replay(async (p) => {
    if (first.length === 2) throw new Error('链路又断了');
    first.push(p);
  });
  assert.deepEqual(r1, { sent: 2, failed: 1 });
  assert.deepEqual(first, [{ n: 1 }, { n: 2 }]);

  const rest = sink();
  const r2 = await s.replay(rest.send);
  assert.equal(r2.sent, 2);
  assert.deepEqual(rest.got, [{ n: 3 }, { n: 4 }], '接着断点续传，不重发前两条');
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('进度落盘 —— 重启后不重发已确认的', async () => {
  const d = await dir();
  let s = await openSpool(d);
  for (const n of [1, 2, 3]) await s.enqueue({ n });
  await s.replay(async () => {}, { maxRecords: 2 });
  await s.close();

  s = await openSpool(d);
  const out = sink();
  await s.replay(out.send);
  assert.deepEqual(out.got, [{ n: 3 }], '重启后只补剩下的那条');
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('整段传完即回收文件', async () => {
  const d = await dir();
  const s = await openSpool(d, { maxSegmentBytes: 40 });
  for (let i = 0; i < 8; i++) await s.enqueue({ i });
  const before = (await s.metrics()).segments;
  assert.ok(before >= 2, `应有多段，实际 ${before}`);
  await s.replay(async () => {});
  const after = await s.metrics();
  assert.ok(after.segments < before, `传完应回收，${before} → ${after.segments}`);
  assert.equal(after.pending, 0);
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('写满策略：丢最旧 —— 腾出空间后新数据仍能写入', async () => {
  const d = await dir();
  const s = await openSpool(d, { maxBytes: 200, maxSegmentBytes: 60, fullPolicy: 'drop-oldest' });
  for (let i = 0; i < 40; i++) await s.enqueue({ i, pad: 'xxxxxxxxxx' });
  const m = await s.metrics();
  assert.ok(m.droppedOldest > 0, '应丢掉过最旧的段');
  // 真实保证是 maxBytes + 一个段：当前写入段删不掉，这是分段结构的固有代价
  assert.ok(m.bytes <= m.maxBytes + 60, `占用应在 上限+一段 内：${m.bytes} > ${m.maxBytes}+60`);
  const out = sink();
  await s.replay(out.send);
  assert.ok(out.got.length > 0, '剩下的仍可补传');
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('写满策略：丢最新 —— 老数据一条不动', async () => {
  const d = await dir();
  const s = await openSpool(d, { maxBytes: 120, maxSegmentBytes: 60, fullPolicy: 'drop-newest' });
  const results: string[] = [];
  for (let i = 0; i < 30; i++) results.push(await s.enqueue({ i, pad: 'xxxxxxxxxx' }));
  assert.ok(results.includes('dropped-newest'), '写满后应丢新的');
  const out = sink();
  await s.replay(out.send);
  assert.deepEqual((out.got[0] as { i: number }).i, 0, '最早那条必须还在');
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('写满策略：停止采集 —— 明确拒收，由上层让现场感知异常', async () => {
  const d = await dir();
  const s = await openSpool(d, { maxBytes: 120, maxSegmentBytes: 60, fullPolicy: 'stop-accepting' });
  const results: string[] = [];
  for (let i = 0; i < 30; i++) results.push(await s.enqueue({ i, pad: 'xxxxxxxxxx' }));
  assert.ok(results.includes('rejected'));
  assert.equal((await s.metrics()).rejected > 0, true);
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('三种策略都不静默丢弃 —— 返回值必须说清发生了什么', async () => {
  for (const policy of ['drop-oldest', 'drop-newest', 'stop-accepting'] as FullPolicy[]) {
    const d = await dir();
    const s = await openSpool(d, { maxBytes: 120, maxSegmentBytes: 60, fullPolicy: policy });
    const seen = new Set<string>();
    for (let i = 0; i < 30; i++) seen.add(await s.enqueue({ i, pad: 'xxxxxxxxxx' }));
    for (const r of seen) {
      assert.ok(['stored', 'dropped-oldest', 'dropped-newest', 'rejected'].includes(r),
                `${policy} 返回了未知结果 ${r}`);
    }
    await s.close();
    await rm(d, { recursive: true, force: true });
  }
});

test('写满告警只在状态翻转时触发一次，不逐条轰炸', async () => {
  const d = await dir();
  const events: boolean[] = [];
  const s = await openSpool(d, {
    maxBytes: 120, maxSegmentBytes: 60, fullPolicy: 'drop-newest',
    onFull: (i: { full: boolean }) => events.push(i.full),
  });
  for (let i = 0; i < 30; i++) await s.enqueue({ i, pad: 'xxxxxxxxxx' });
  assert.equal(events.filter((e) => e).length, 1,
               `进入写满只应告警一次，实际 ${events.filter((e) => e).length} 次`);
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('补传限速生效 —— 不与实时数据抢带宽', async () => {
  const d = await dir();
  const s = await openSpool(d);
  for (let i = 0; i < 5; i++) await s.enqueue({ i });
  const t0 = Date.now();
  await s.replay(async () => {}, { ratePerSec: 100 });   // 每条间隔 10ms
  const spent = Date.now() - t0;
  assert.ok(spent >= 35, `限速应拉长耗时，实际 ${spent}ms`);
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('指标反映占用与剩余', async () => {
  const d = await dir();
  const s = await openSpool(d, { maxBytes: 10_000 });
  for (let i = 0; i < 10; i++) await s.enqueue({ i });
  const m = await s.metrics();
  assert.equal(m.pending, 10);
  assert.ok(m.bytes > 0 && m.usagePercent > 0 && m.usagePercent < 100);
  assert.equal(m.policy, 'drop-oldest');
  await s.close();
  await rm(d, { recursive: true, force: true });
});

test('空 spool 补传是无操作，不报错', async () => {
  const d = await dir();
  const s = await openSpool(d);
  assert.deepEqual(await s.replay(async () => {}), { sent: 0, failed: 0 });
  await s.close();
  await rm(d, { recursive: true, force: true });
});
