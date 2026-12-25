import { basePath, request } from './client';
import type { BackupInspect } from './types';

export interface BackupJob {
  id: string; actor: string; state: 'preparing' | 'snapshot' | 'archiving' | 'verifying' | 'ready' | 'failed';
  createdAt: string; completedAt?: string; files: number; bytes: number; estimatedBytes?: number; error?: string;
  result?: BackupInspect & { archiveBytes: number; sha256: string };
}
export interface BackupSchedule { enabled: boolean; time: string; keep: number }
export interface BackupStatus { current: BackupJob | null; latest: BackupJob | null; history: BackupJob[]; schedule: BackupSchedule }
export const backupApi = {
  preview: () => request<BackupInspect & { kind: 'estimate' }>('/api/backup/inspect', { method: 'POST' }),
  status: () => request<BackupStatus>('/api/backup/status'),
  start: () => request<BackupJob>('/api/backup/jobs', { method: 'POST' }),
  saveSchedule: (schedule: BackupSchedule) => request<BackupSchedule>('/api/backup/schedule', { method: 'PUT', body: JSON.stringify(schedule) }),
  downloadUrl: (id: string) => `${basePath}/api/backup/jobs/${encodeURIComponent(id)}/download`,
};
