import type { BackupJob } from '../../api/backup-api';
import { t, type Key } from '../../i18n/index.ts';
const STATE_LABEL: Record<BackupJob['state'], Key> = { preparing: 'backup.state.preparing', snapshot: 'backup.state.snapshot',
  archiving: 'backup.state.archiving', verifying: 'backup.state.verifying', ready: 'backup.state.ready', failed: 'backup.state.failed' };
export const backupStateLabel = (state: BackupJob['state']): string => t(STATE_LABEL[state]);
export const backupRunning = (state?: BackupJob['state']): boolean => Boolean(state && state !== 'ready' && state !== 'failed');
export function backupProgress(job: Pick<BackupJob, 'state' | 'bytes' | 'estimatedBytes'>): number | null {
  if (job.state === 'ready') return 100;
  if (job.state === 'verifying') return 95;
  return job.estimatedBytes ? Math.min(95, Math.max(0, Math.round(job.bytes / job.estimatedBytes * 95))) : null;
}
