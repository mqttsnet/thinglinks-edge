import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SegmentLog } from '../../spool/segment-log.ts';
import { openDb } from '../../db.ts';
import { ValueHistory } from '../../edge/history.ts';
import { Spool } from '../../spool/spool.ts';
import { SpoolDrainer } from '../../spool/drainer.ts';
import { DataPolicyService } from './service.ts';
import { DataPolicyRepo } from './repo.ts';
import type { DataPolicyConfig } from './types.ts';

const initial: DataPolicyConfig = {
  historyMaxRows: 2000, historyMinGapSec: 17,
  spoolMaxBytes: 8 * 1024 * 1024, spoolFullPolicy: 'stop-accepting', replayRatePerSec: 23,
};

async function fixture(t: import('node:test').TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tle-data-policy-'));
  const db = openDb(join(dir, 'state.db'));
  db.prepare(`INSERT INTO instance (id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret)
    VALUES ('a','test','test',512,0.5,'/red/a/','test')`).run();
  const history = new ValueHistory(db, { maxRows: initial.historyMaxRows, minGapSec: initial.historyMinGapSec });
  const spool = await Spool.open({ dir: join(dir, 'spool'), maxBytes: initial.spoolMaxBytes,
    fullPolicy: initial.spoolFullPolicy, flushIntervalMs: 0 });
  const drainer = new SpoolDrainer({ spool, send: async () => {}, ready: () => false, ratePerSec: initial.replayRatePerSec });
  const service = new DataPolicyService({ db, history, spool, drainer });
  t.after(async () => { await spool.close(); db.close(); await rm(dir, { recursive: true, force: true }); });
  return { db, history, spool, drainer, service };
}

test('首次读取反映当前部署值，不写入默认值覆盖环境', async (t) => {
  const { service, db } = await fixture(t);
  const view = await service.get();
  assert.deepEqual(view.config, initial);
  assert.equal(view.configSource, 'deployment');
  assert.equal(view.revision, 0);
  assert.equal(new DataPolicyRepo(db).read(), undefined);
  assert.equal(view.usage.historyRows, 0);
  assert.equal(view.logs.configurable, false);
});

test('保存持久化、写审计并切换同一个采集和补传实例', async (t) => {
  const { service, db, history, spool, drainer } = await fixture(t);
  const config = { ...initial, historyMaxRows: 3000, historyMinGapSec: 60, replayRatePerSec: 40,
    spoolMaxBytes: 16 * 1024 * 1024 };
  const saved = await service.save({ expectedRevision: 0, config }, 'operator');
  assert.equal(saved.revision, 1);
  assert.equal(saved.configSource, 'saved');
  assert.deepEqual(new DataPolicyRepo(db).read()?.config, config);
  assert.deepEqual(history.limits, { maxRows: 3000, minGapSec: 60 });
  assert.equal(spool.maxBytes, config.spoolMaxBytes);
  assert.equal(drainer.ratePerSec, 40);
  assert.equal((db.prepare("SELECT actor FROM audit WHERE action = 'data-policy-save'").get() as { actor: string }).actor, 'operator');
  const reopened = new DataPolicyService({ db, history, spool, drainer });
  assert.equal((await reopened.get()).revision, 1);
});

test('并发管理员使用同一修订号只有一次保存成功', async (t) => {
  const { service, db } = await fixture(t);
  const results = await Promise.allSettled([
    service.save({ expectedRevision: 0, config: { ...initial, historyMinGapSec: 60 } }, 'a'),
    service.save({ expectedRevision: 0, config: { ...initial, historyMinGapSec: 90 } }, 'b'),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
  assert.equal(rejected.reason.statusCode, 409);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n, 1);
});

test('审计失败时数据库与运行参数保持原值', async (t) => {
  const { service, db, history, spool, drainer } = await fixture(t);
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  await assert.rejects(service.save({ expectedRevision: 0, config: { ...initial, historyMaxRows: 7000,
    spoolMaxBytes: initial.spoolMaxBytes * 2, replayRatePerSec: 30 } }, 'a'), /audit unavailable/);
  assert.equal(new DataPolicyRepo(db).read(), undefined);
  assert.equal(history.limits.maxRows, initial.historyMaxRows);
  assert.equal(spool.maxBytes, initial.spoolMaxBytes);
  assert.equal(drainer.ratePerSec, initial.replayRatePerSec);
});

test('历史上限低于占用拒绝保存，设为0只停新增且保留历史', async (t) => {
  const { service, db, history } = await fixture(t);
  for (let i = 0; i < 3; i++) history.append('a', 'n', 't', { at: String(i), value: String(i), quality: 'good' });
  await assert.rejects(service.save({ expectedRevision: 0, config: { ...initial, historyMaxRows: 2 } }, 'a'),
    (e: any) => e.statusCode === 409 && e.code === 'capacity_in_use');
  await service.save({ expectedRevision: 0, config: { ...initial, historyMaxRows: 0 } }, 'a');
  history.append('a', 'n', 't', { at: '4', value: '4', quality: 'good' });
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM field_value_history').get() as { n: number }).n, 3);
  assert.equal(history.enabled, false);
});

test('降低缓存限额低于已占用会拒绝，既有数据仍可补传', async (t) => {
  const { service, spool } = await fixture(t);
  const payload = { pad: 'a'.repeat(2 * 1024 * 1024) };
  await spool.enqueue(payload);
  await assert.rejects(service.save({ expectedRevision: 0, config: { ...initial, spoolMaxBytes: 1024 * 1024 } }, 'a'),
    (e: any) => e.statusCode === 409 && e.code === 'capacity_in_use');
  assert.equal(spool.maxBytes, initial.spoolMaxBytes);
  assert.equal((await spool.metrics()).pending, 1);
  let received: unknown;
  await spool.replay(async (p) => { received = p; });
  assert.deepEqual(received, payload);
});

test('切换到丢弃策略必须明确确认，确认本身不清理既有数据', async (t) => {
  const { service, spool } = await fixture(t);
  await spool.enqueue({ retained: true });
  const config: DataPolicyConfig = { ...initial, spoolFullPolicy: 'drop-oldest' };
  await assert.rejects(service.save({ expectedRevision: 0, config }, 'a'),
    (e: any) => e.statusCode === 409 && e.code === 'loss_confirmation_required');
  const before = await spool.metrics();
  await service.save({ expectedRevision: 0, config, confirmLoss: true }, 'a');
  const after = await spool.metrics();
  assert.equal(after.bytes, before.bytes);
  assert.equal(after.pending, before.pending);
  assert.equal(after.policy, 'drop-oldest');
});

test('非法类型、非整数、越界、未知字段与伪造确认均拒绝', async (t) => {
  const { service } = await fixture(t);
  const invalid = [
    { ...initial, historyMaxRows: -1 }, { ...initial, historyMinGapSec: 0.5 },
    { ...initial, spoolMaxBytes: 0 }, { ...initial, replayRatePerSec: 0 },
    { ...initial, replayRatePerSec: '50' }, { ...initial, spoolFullPolicy: 'unknown' },
    { ...initial, extra: true },
  ];
  for (const config of invalid) {
    await assert.rejects(service.save({ expectedRevision: 0, config }, 'a'), (e: any) => e.statusCode === 400);
  }
  await assert.rejects(service.save({ expectedRevision: '0', config: initial }, 'a'), (e: any) => e.statusCode === 400);
  await assert.rejects(service.save({ expectedRevision: 0, config: initial, confirmLoss: 'true' }, 'a'), (e: any) => e.statusCode === 400);
});

test('配置变更与入队串行，已开始入队的数据不能漏过缩容检查', async (t) => {
  const { service, spool } = await fixture(t);
  const writing = spool.enqueue({ pad: 'x'.repeat(2 * 1024 * 1024) });
  const saving = service.save({ expectedRevision: 0, config: { ...initial, spoolMaxBytes: 1024 * 1024 } }, 'a');
  assert.equal(await writing, 'stored');
  await assert.rejects(saving, (e: any) => e.statusCode === 409);
  assert.equal((await spool.metrics()).pending, 1);
});

test('缓存占用读取IO错误时保存失败，配置和审计均不写入', async (t) => {
  const { service, db, spool } = await fixture(t);
  await spool.enqueue({ retained: true });
  t.mock.method(SegmentLog.prototype, 'totalBytes', () => {
    throw Object.assign(new Error('fixture stat IO error'), { code: 'EIO' });
  });
  await assert.rejects(service.save({ expectedRevision: 0,
    config: { ...initial, spoolMaxBytes: 1024 * 1024 } }, 'a'), /fixture stat IO error/);
  assert.equal(new DataPolicyRepo(db).read(), undefined);
  assert.equal(spool.maxBytes, initial.spoolMaxBytes);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'data-policy-save'").get() as { n: number }).n, 0);
});
