import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../db.ts';
import { createBackup, inspectBackup, restoreBackup } from './backup.ts';
import { previewBackup, createBackupFile, inspectBackupFile, restoreBackupFile } from './backup-file.ts';
import { preflightBackupRestore } from './restore-preflight.ts';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'tle-bfile-'));
  const db = openDb(join(root, 'source', 'manager', 'edge.db'));
  const instanceDataRoot = join(root, 'source', 'instances');
  await mkdir(join(instanceDataRoot, 'line-a', 'empty'), { recursive: true });
  await writeFile(join(instanceDataRoot, 'line-a', 'flows.json'), '[{"id":"fixture"}]');
  await symlink('flows.json', join(instanceDataRoot, 'line-a', 'flow-link'));
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const options = { db, key: Buffer.alloc(32, 4), instanceDataRoot,
    instances: [{ id: 'line-a', name: 'fixture', imageTag: 'test' }], schemaVersion: 26 };
  db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('line-a','fixture','test',256,0.5,'/red/line-a/','fixture')").run();
  return { root, options };
}

test('preview only counts metadata, never snapshots the database or builds an archive', async t => {
  const { options } = await fixture(t);
  t.mock.method(options.db, 'backup', () => { throw Error('preview must not copy database'); });
  const result = await previewBackup(options);
  assert.equal(result.kind, 'estimate'); assert.equal(result.files, 4);
  assert.ok(result.bytes > 0); assert.equal(result.manifest.instances[0]?.id, 'line-a');
});

test('snapshot instance list must match the declared manifest or the job is rejected', async t => {
  const { root, options } = await fixture(t); const path = join(root, 'stale-list.tle-backup');
  await assert.rejects(createBackupFile({ ...options, instances: [], path }), /实例清单/);
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('streamed v2 backup is compatible with existing reader and restore, including links and empty directories', async t => {
  const { root, options } = await fixture(t); const path = join(root, 'file.tle-backup');
  const phases: string[] = [];
  const result = await createBackupFile({ ...options, path, onProgress: p => { phases.push(p.phase); } });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  const legacy = await inspectBackup(await readFile(path), options.key);
  assert.equal(legacy.files, result.files); assert.equal(legacy.manifest.format, 2);
  assert.ok(phases.includes('verifying'));
  await restoreBackup({ archive: await readFile(path), key: options.key, dataRoot: join(root, 'old-reader') });
  assert.equal(await readFile(join(root, 'old-reader', 'instances', 'line-a', 'flow-link'), 'utf8'), '[{"id":"fixture"}]');
  const inspected = await inspectBackupFile(path, options.key);
  assert.equal(inspected.bytes, legacy.bytes);
  await restoreBackupFile({ path, key: options.key, dataRoot: join(root, 'new-reader'), assertQuiesced() {} });
  assert.equal(await readFile(join(root, 'new-reader', 'instances', 'line-a', 'flows.json'), 'utf8'), '[{"id":"fixture"}]');
});

test('file reader accepts previous v2 artifacts and authenticates before touching restore targets', async t => {
  const { root, options } = await fixture(t); const path = join(root, 'old.tle-backup');
  await writeFile(path, await createBackup(options));
  assert.equal((await inspectBackupFile(path, options.key)).manifest.format, 2);
  const bytes = await readFile(path); bytes[bytes.length - 40] = bytes[bytes.length - 40]! ^ 1; await writeFile(path, bytes);
  const target = join(root, 'restore'); await mkdir(target); await writeFile(join(target, 'keep'), 'untouched');
  await assert.rejects(restoreBackupFile({ path, key: options.key, dataRoot: target, assertQuiesced() {} }), /认证|解密|篡改/);
  assert.equal(await readFile(join(target, 'keep'), 'utf8'), 'untouched');
});

test('source changes and cancellation fail closed without publishing a partial backup', async t => {
  const { root, options } = await fixture(t); const path = join(root, 'cancelled.tle-backup');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(createBackupFile({ ...options, path, signal: controller.signal }));
  await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('file modification during streaming aborts the artifact instead of publishing an inconsistent backup', async t => {
  const { root, options } = await fixture(t); const path = join(root, 'changing.tle-backup');
  const source = join(options.instanceDataRoot, 'line-a', 'aaa-large.bin');
  await writeFile(source, Buffer.alloc(2 * 1024 * 1024)); let changed = false;
  await assert.rejects(createBackupFile({ ...options, path, onProgress(progress) {
    if (!changed && progress.files === 1 && progress.bytes > 1024 * 1024) {
      changed = true; appendFileSync(source, 'changed');
    }
  } }), /变化/);
  assert.equal(changed, true); await assert.rejects(stat(path), { code: 'ENOENT' });
});

test('restore preflight reports running writers and newer schemas without modifying target files', async t => {
  const { root, options } = await fixture(t); const path = join(root, 'future.tle-backup');
  await createBackupFile({ ...options, schemaVersion: 1000, path });
  const target = join(root, 'target'); await mkdir(target); await writeFile(join(target, 'keep'), 'unchanged');
  const result = await preflightBackupRestore({ path, key: options.key, dataRoot: target,
    assertQuiesced() { throw Error('writers running'); } });
  assert.equal(result.ok, false);
  assert.equal(result.checks.find(c => c.id === 'writers')?.ok, false);
  assert.equal(result.checks.find(c => c.id === 'schema')?.ok, false);
  await assert.rejects(restoreBackupFile({ path, key: options.key, dataRoot: target, assertQuiesced() {} }), /版本/);
  assert.equal(await readFile(join(target, 'keep'), 'utf8'), 'unchanged');
});

test('unencrypted legacy archives are refused by the file restore unless explicitly allowed', async t => {
  const { root, options } = await fixture(t);
  const { tarArchive } = await import('./tar.ts');
  const { keyFingerprint } = await import('./backup.ts');
  const path = join(root, 'legacy.tar');
  await writeFile(path, tarArchive([
    { name: 'manifest.json', content: JSON.stringify({
      product: 'thinglinks-edge', format: 1, masterKeyFingerprint: keyFingerprint(options.key),
      instances: [], schemaVersion: 2, createdAt: new Date(0).toISOString(),
    }) },
    { name: 'manager/edge.db', content: 'legacy-snapshot' },
  ]));
  const target = join(root, 'legacy-target');
  await assert.rejects(restoreBackupFile({ path, key: options.key, dataRoot: target, assertQuiesced() {} }), /未加密.*--allow-legacy-plaintext/);
  await assert.rejects(stat(join(target, 'manager', 'edge.db')), { code: 'ENOENT' });
  await assert.rejects(
    restoreBackupFile({ path, key: options.key, dataRoot: target, allowLegacyPlaintext: true, ignoreKeyMismatch: true, assertQuiesced() {} }),
    /不能与 --force 同时使用/);
  const manifest = await restoreBackupFile({ path, key: options.key, dataRoot: target, allowLegacyPlaintext: true, assertQuiesced() {} });
  assert.equal(manifest.format, 1);
  assert.equal(await readFile(join(target, 'manager', 'edge.db'), 'utf8'), 'legacy-snapshot');
});
