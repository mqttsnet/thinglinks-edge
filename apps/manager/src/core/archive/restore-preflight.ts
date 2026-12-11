import { statfs } from 'node:fs/promises';
import { openDb } from '../db.ts';
import { keyFingerprint } from './backup.ts';
import { inspectBackupFile } from './backup-file.ts';
import { BACKUP_SCOPE } from './backup-scope.ts';

export function supportedBackupSchema(): number {
  const db = openDb(':memory:');
  try { return (db.prepare('SELECT version FROM schema_version').get() as { version: number }).version; }
  finally { db.close(); }
}

/** Reads the artifact and environment only; never stages or replaces live data. */
export async function preflightBackupRestore(options: {
  path: string; key: Buffer; dataRoot: string; assertQuiesced: () => Promise<void> | void;
}) {
  const info = await inspectBackupFile(options.path, options.key, { scratchRoot: options.dataRoot });
  const checks: Array<{ id: string; ok: boolean; message: string }> = [];
  const matches = info.manifest.masterKeyFingerprint === keyFingerprint(options.key);
  checks.push({ id: 'key', ok: matches, message: matches ? '原密钥匹配，归档校验通过' : '主密钥指纹不匹配，不能恢复实例凭据' });
  const supported = supportedBackupSchema();
  checks.push({ id: 'schema', ok: info.manifest.schemaVersion <= supported,
    message: `备份数据库 v${info.manifest.schemaVersion}，当前程序支持至 v${supported}` });
  try { await options.assertQuiesced(); checks.push({ id: 'writers', ok: true, message: '受管数据写入容器已停止；仍需确认宿主其他写入程序已停止' }); }
  catch { checks.push({ id: 'writers', ok: false, message: '数据写入者尚未全部停止或无法确认；请停止 Manager、目标实例及其他写入者后重试' }); }
  const requiredBytes = info.bytes * 2 + 32 * 1024 * 1024;
  try {
    const disk = await statfs(options.dataRoot); const blockSize = (disk as typeof disk & { frsize?: number }).frsize || disk.bsize;
    const enough = disk.bavail * blockSize >= requiredBytes;
    checks.push({ id: 'space', ok: enough, message: enough ? '暂存与恢复所需可用空间检查通过' : '可用空间不足，需为认证暂存和恢复新数据预留空间' });
  } catch { checks.push({ id: 'space', ok: false, message: '无法确认目标数据根的可用空间' }); }
  const manifest = { ...info.manifest }; delete manifest.directories;
  return { ok: checks.every(check => check.ok), checkedAt: new Date().toISOString(), checks,
    archive: { ...info, manifest }, requiredBytes, scope: BACKUP_SCOPE,
    note: '这是只读预检，不是恢复结果；正式恢复仍会重新认证并检查写入者。主密钥、缓存和策略状态须按清单另行保管。' };
}
