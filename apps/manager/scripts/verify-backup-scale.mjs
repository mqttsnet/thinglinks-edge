/** Isolated real-file backup/restore verification; never opens a deployment data root. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
const source = process.argv.includes('--source');
const moduleUrl = name => new URL(`../${source ? 'src' : 'dist'}/core/${name}.${source ? 'ts' : 'js'}`, import.meta.url);
const { openDb } = await import(moduleUrl('db'));
const { previewBackup, createBackupFile, inspectBackupFile, restoreBackupFile } = await import(moduleUrl('archive/backup-file'));
const bytes = Number(process.env.TLE_VERIFY_BACKUP_BYTES ?? 256 * 1024 * 1024);
assert.ok(Number.isSafeInteger(bytes) && bytes >= 32 * 1024 * 1024 && bytes <= 2 * 1024 ** 3);
const root = await mkdtemp(join(process.env.TLE_VERIFY_DATA_PARENT ?? tmpdir(), 'tle-backup-scale-'));
const instances = join(root, 'source', 'instances'); await mkdir(join(instances, 'line-test'), { recursive: true });
const large = join(instances, 'line-test', 'capture.bin'); const file = await open(large, 'wx', 0o600);
const chunk = Buffer.alloc(64 * 1024, 0x52);
try { for (let position = 0; position < bytes; position += chunk.length) await file.write(chunk.subarray(0, Math.min(chunk.length, bytes - position))); await file.sync(); }
finally { await file.close(); }
const hashFile = async path => { const hash = createHash('sha256'); for await (const part of createReadStream(path)) hash.update(part); return hash.digest('hex'); };
const expected = await hashFile(large);
const db = openDb(join(root, 'source', 'manager', 'edge.db')); const key = Buffer.alloc(32, 0x73);
db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('line-test','Scale fixture','test',256,0.5,'/red/line-test/','fixture')").run();
const input = { db, key, instanceDataRoot: instances, instances: [{ id: 'line-test', name: 'Scale fixture', imageTag: 'test' }],
  schemaVersion: db.prepare('SELECT version FROM schema_version').get().version };
const archive = join(root, 'verified.tle-backup'); const phases = new Set(); const startedAt = Date.now();
try {
  const preview = await previewBackup(input); assert.equal(preview.kind, 'estimate'); assert.ok(preview.bytes >= bytes);
  const result = await createBackupFile({ ...input, path: archive, onProgress: state => { phases.add(state.phase); } });
  assert.ok(result.archiveBytes > bytes); assert.ok(phases.has('verifying'));
  const inspected = await inspectBackupFile(archive, key, { scratchRoot: root }); assert.equal(inspected.sha256, result.sha256);
  const restoreRoot = join(root, 'restored');
  let writerChecks = 0;
  await restoreBackupFile({ path: archive, key, dataRoot: restoreRoot, assertQuiesced() { writerChecks += 1; } });
  assert.ok(writerChecks >= 3);
  assert.equal(await hashFile(join(restoreRoot, 'instances', 'line-test', 'capture.bin')), expected);
  await writeFile(join(restoreRoot, 'keep'), 'unchanged');
  const fh = await open(archive, 'r+'); const flip = Buffer.alloc(1); await fh.read(flip, 0, 1, 1000); flip[0] ^= 1; await fh.write(flip, 0, 1, 1000); await fh.close();
  await assert.rejects(restoreBackupFile({ path: archive, key, dataRoot: restoreRoot, assertQuiesced() {} }), /解密|篡改/);
  assert.equal(await readFile(join(restoreRoot, 'keep'), 'utf8'), 'unchanged');
  const maxRssBytes = process.resourceUsage().maxRSS * 1024;
  const report = { result: 'passed', root, inputBytes: bytes, encryptedBytes: result.archiveBytes,
    maxRssBytes, elapsedMs: Date.now() - startedAt, sha256: expected, phases: [...phases], writerChecks,
    checks: ['metadata-only-preview', 'chunked-v2-encryption', 'authenticated-file-inspection', 'offline-transactional-restore', 'full-file-hash-match', 'tamper-rejected-before-target-write'],
    scope: 'Synthetic files on the real local filesystem; no production data or existing containers were used.' };
  await writeFile(join(root, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally { db.close(); }
