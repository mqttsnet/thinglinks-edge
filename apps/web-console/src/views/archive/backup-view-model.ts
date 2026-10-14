import type { BackupJob } from '../../api/backup-api';
export const backupStateLabel = (state: BackupJob['state']): string => ({ preparing: '清点备份内容', snapshot: '创建数据库快照',
  archiving: '写入加密备份', verifying: '校验归档完整性', ready: '校验通过，可下载', failed: '备份失败' })[state];
export const backupRunning = (state?: BackupJob['state']): boolean => Boolean(state && state !== 'ready' && state !== 'failed');
export function backupProgress(job: Pick<BackupJob, 'state' | 'bytes' | 'estimatedBytes'>): number | null {
  if (job.state === 'ready') return 100;
  if (job.state === 'verifying') return 95;
  return job.estimatedBytes ? Math.min(95, Math.max(0, Math.round(job.bytes / job.estimatedBytes * 95))) : null;
}
