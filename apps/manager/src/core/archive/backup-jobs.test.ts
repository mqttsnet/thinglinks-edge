import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb } from '../db.ts';
import { BackupJobs } from './backup-jobs.ts';

test('backup jobs expose progress, refuse overlap, persist verified results and allow native file download', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tle-bjobs-')); const db = openDb(':memory:');
  const instances = join(root, 'instances'); await mkdir(instances);
  const input = { db, key: Buffer.alloc(32, 5), instanceDataRoot: instances, instances: [], schemaVersion: 26 };
  const events: unknown[] = [];
  let jobs = new BackupJobs({ dir: join(root, 'jobs'), input: () => input, onComplete: value => { events.push(value); } });
  t.after(async () => { await jobs.close(); db.close(); await rm(root, { recursive: true, force: true }); });
  const first = await jobs.start('admin');
  await assert.rejects(jobs.start('admin'), /正在/);
  await jobs.wait(); const done = await jobs.status();
  assert.equal(done.current?.state, 'ready'); assert.equal(done.latest?.id, first.id);
  assert.match(done.latest?.result?.sha256 ?? '', /^[a-f0-9]{64}$/); assert.equal(events.length, 1);
  const stream = await jobs.download(first.id); const parts: Buffer[] = []; for await (const c of stream) parts.push(c);
  assert.equal(Buffer.concat(parts).subarray(0, 8).toString(), 'TLEBACK2');
  await jobs.close(); jobs = new BackupJobs({ dir: join(root, 'jobs'), input: () => input });
  assert.equal((await jobs.status()).latest?.id, first.id);
  await assert.rejects(jobs.download('../elsewhere'), /备份/);
  const artifact = join(root, 'jobs', `${first.id}.tle-backup`);
  const bad = await readFile(artifact); bad[bad.length - 20] = bad[bad.length - 20]! ^ 1; await writeFile(artifact, bad);
  await assert.rejects(jobs.download(first.id), /校验失败/);
});

test('interrupted job becomes failed after restart, never downloadable as success', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tle-bjobs-stop-')); const db = openDb(':memory:');
  const jobsDir = join(root, 'jobs'); await mkdir(jobsDir, { mode: 0o700 });
  const id = '379a158a-08b5-43f4-9800-03023109cf75';
  await writeFile(join(jobsDir, 'status.json'), JSON.stringify({ current: { id, state: 'archiving', createdAt: new Date().toISOString(), actor: 'fixture', files: 3, bytes: 123 }, latest: null }), { mode: 0o600 });
  const jobs = new BackupJobs({ dir: jobsDir, input: () => ({ db, key: Buffer.alloc(32, 5), instanceDataRoot: root, instances: [], schemaVersion: 26 }) });
  t.after(async () => { await jobs.close(); db.close(); await rm(root, { recursive: true, force: true }); });
  const status = await jobs.status(); assert.equal(status.current?.state, 'failed'); assert.match(status.current?.error ?? '', /中断/);
  await assert.rejects(jobs.download(id));
  assert.match(await readFile(join(jobsDir, 'status.json'), 'utf8'), /中断/);
});
