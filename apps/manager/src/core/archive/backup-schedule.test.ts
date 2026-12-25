import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../db.ts';
import { BackupJobs } from './backup-jobs.ts';
import { BackupSchedule, lastSlot } from './backup-schedule.ts';

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'tle-bsched-')), db = openDb(':memory:');
  const instances = join(root, 'instances'), dir = join(root, 'backups'); await mkdir(instances);
  const state = { now: at(1, 12), broken: false };
  const open = () => {
    const schedule: BackupSchedule = new BackupSchedule({ dir, jobs: () => jobs, now: () => state.now });
    const jobs: BackupJobs = new BackupJobs({ dir, keep: () => schedule.keep(), input: () => ({ db, key: Buffer.alloc(32, 5),
      instanceDataRoot: instances, instances: state.broken ? [{ id: 'gone', name: 'gone', imageTag: 'x' }] : [], schemaVersion: 26 }) });
    return { schedule, jobs };
  };
  const opened = [open()];
  t.after(async () => { for (const item of opened) await item.jobs.close(); db.close(); await rm(root, { recursive: true, force: true }); });
  return { ...opened[0]!, state, dir, reopen: () => { const next = open(); opened.push(next); return next; } };
}
const exists = (path: string) => access(path).then(() => true, () => false);

test('计划时刻按本地时间取最近的一次', () => {
  assert.equal(lastSlot('02:00', at(5, 1, 59)), at(4, 2));
  assert.equal(lastSlot('02:00', at(5, 2)), at(5, 2));
  assert.equal(lastSlot('02:00', at(5, 23)), at(5, 2));
});

test('没有开启时不备份，只保留最近一份', async t => {
  const { schedule, jobs } = await fixture(t);
  assert.equal(await schedule.tick(), false);
  assert.equal(await schedule.keep(), 1);
  assert.deepEqual(await schedule.get(), { enabled: false, time: '02:00', keep: 7 });
  await jobs.start('admin'); await jobs.wait(); await jobs.start('admin'); await jobs.wait();
  assert.equal((await jobs.status()).history.length, 1);
});

test('每天备份一次，只留设置的份数，旧文件会删除，留下的都能下载', async t => {
  const { schedule, jobs, state, dir } = await fixture(t);
  await schedule.save({ enabled: true, time: '02:00', keep: 2 });
  assert.equal(await schedule.tick(), false, '保存后不会立刻备份');
  const ids: string[] = [];
  for (const day of [2, 3, 4]) {
    state.now = at(day, 2, 1);
    assert.equal(await schedule.tick(), true);
    assert.equal(await schedule.tick(), false, '同一天只备份一次');
    ids.push((await jobs.status()).latest!.id);
  }
  const status = await jobs.status();
  assert.deepEqual(status.history.map((job) => [job.id, job.actor]), [[ids[2], 'system'], [ids[1], 'system']]);
  assert.equal(await exists(join(dir, `${ids[0]}.tle-backup`)), false);
  for (const job of status.history) { const stream = await jobs.download(job.id); stream.destroy(); }
  await assert.rejects(jobs.download(ids[0]!));
});

test('计划时刻没有开机，开机后补一次；重启后不会重复备份', async t => {
  const { schedule, state, reopen } = await fixture(t);
  await schedule.save({ enabled: true, time: '02:00', keep: 3 });
  state.now = at(2, 9);
  const restarted = reopen();
  assert.equal(await restarted.schedule.tick(), true);
  assert.equal(await reopen().schedule.tick(), false);
  assert.equal((await restarted.jobs.status()).history.length, 1);
});

test('失败后隔一段时间重试，三次都失败就等第二天，之前的备份还在', async t => {
  const { schedule, jobs, state } = await fixture(t);
  await schedule.save({ enabled: true, time: '02:00', keep: 3 });
  state.now = at(2, 2); await schedule.tick();
  state.broken = true;
  for (const minute of [0, 10, 20]) {
    state.now = at(3, 2, minute); assert.equal(await schedule.tick(), true, String(minute));
    state.now += 60_000; assert.equal(await schedule.tick(), false, '还没到重试时间');
  }
  state.now = at(3, 3); assert.equal(await schedule.tick(), false);
  assert.equal((await jobs.status()).history.length, 1);
  state.broken = false; state.now = at(4, 2); assert.equal(await schedule.tick(), true);
  assert.equal((await jobs.status()).history.length, 2);
});

test('设置不合法时拒绝保存', async t => {
  const { schedule } = await fixture(t);
  for (const bad of [{}, { enabled: true, time: '25:00', keep: 3 }, { enabled: true, time: '02:00', keep: 0 }, { enabled: true, time: '02:00', keep: 31 }]) await assert.rejects(schedule.save(bad));
});
