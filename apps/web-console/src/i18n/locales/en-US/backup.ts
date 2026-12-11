import type { SameShape } from '../../core.ts';
import type zh from '../zh-CN/backup.ts';

const backup: SameShape<typeof zh> = {
  title: 'Backup and restore',
  refreshLabel: 'Refresh backup contents',
  inProgress: 'Backup in progress',
  create: 'Create backup',
  readFailed: 'Unable to load right now. Try again.',
  started: 'Backup job created. You can leave this page and come back later to download it.',
  errorKept: '{error}. Showing the last loaded information.',
  state: {
    preparing: 'Taking inventory',
    snapshot: 'Creating database snapshot',
    archiving: 'Writing encrypted backup',
    verifying: 'Verifying archive integrity',
    ready: 'Verified, ready to download',
    failed: 'Backup failed',
  },
  progress: 'Processed {files} files · {size}. The job runs in the background; closing the page does not cancel it.',
  failedKept: '{error}. The most recent successful backup is still kept.',
  fileCount: '{count}',
  latest: {
    title: 'Latest verified backup',
    download: 'Download backup',
    none: 'No verified backup yet. After you create one, its download link and verification results appear here.',
    completedAt: 'Completed at',
    size: 'Backup size',
    files: 'Files included',
    schemaVersion: 'Database version',
    verification: 'Verification details',
    verified: 'Authenticated encryption and archive structure checks passed. The file digest is checked again before download.',
    keyFingerprint: 'Key fingerprint',
  },
  scope: {
    title: 'Current backup scope',
    estimate: 'Estimate',
    files: 'Files',
    contentSize: 'Estimated content size',
    instances: 'Instances',
    originalKeyFingerprint: 'Original key fingerprint',
    hint: 'Refreshing only inventories file metadata and does not create a backup; the final contents and size are those of the verified archive.',
  },
  recovery: {
    title: 'Disaster recovery readiness',
    included: 'Included in this backup',
    separate: 'Keep separately',
    masterKey: 'The master key is not in the backup. Without the key the backup cannot be decrypted; downloaded backups must still be handled as sensitive data.',
    steps: 'Show offline verification and restore steps',
    stepsHint: 'Use the original deployment’s Compose file, data root and key configuration. Replace the path below with the actual backup file on the host.',
    checkHint: 'After the read-only pre-check passes and the downtime scope is confirmed, remove {flag} to run the actual restore. Stopping only the Manager does not stop the standalone instances.',
    warning: 'Restore replaces the database and the entire instance directory. If it is interrupted, keep services stopped and run the recover command above; do not delete the restore transaction directory to bypass the check.',
  },
};

export default backup;
