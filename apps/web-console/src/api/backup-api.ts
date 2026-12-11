import { basePath, request } from './client';
import type { BackupInspect } from './types';

export interface BackupScope { included: string[]; separate: string[]; consistency: string; retention: string; restore: string[] }
export interface BackupJob {
  id: string; state: 'preparing' | 'snapshot' | 'archiving' | 'verifying' | 'ready' | 'failed';
  createdAt: string; completedAt?: string; files: number; bytes: number; estimatedBytes?: number; error?: string;
  result?: BackupInspect & { archiveBytes: number; sha256: string };
}
export interface BackupStatus { current: BackupJob | null; latest: BackupJob | null; scope: BackupScope }
export const backupApi = {
  preview: () => request<BackupInspect & { kind: 'estimate'; scope: BackupScope }>('/api/backup/inspect', { method: 'POST' }),
  status: () => request<BackupStatus>('/api/backup/status'),
  start: () => request<BackupJob>('/api/backup/jobs', { method: 'POST' }),
  downloadUrl: (id: string) => `${basePath}/api/backup/jobs/${encodeURIComponent(id)}/download`,
};
