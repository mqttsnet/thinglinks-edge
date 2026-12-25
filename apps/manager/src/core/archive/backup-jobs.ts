import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, lstat, readdir, writeFile, rename, rm, open, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type { CreateBackupOptions } from './backup.ts';
import { createBackupFile, previewBackup, type BackupFileInfo } from './backup-file.ts';

export interface BackupJob {
  id: string; state: 'preparing' | 'snapshot' | 'archiving' | 'verifying' | 'ready' | 'failed';
  createdAt: string; actor: string; files: number; bytes: number;
  estimatedBytes?: number; completedAt?: string; error?: string; result?: BackupFileInfo;
}
/** history：服务器上保留的全部成功备份，新的在前，第一份就是 latest */
export interface BackupJobStatus { current: BackupJob | null; latest: BackupJob | null; history: BackupJob[] }
export interface BackupJobsOptions {
  dir: string; input: () => CreateBackupOptions; onComplete?: (job: BackupJob) => void;
  /** 保留最近几份，默认只留一份 */
  keep?: () => Promise<number>;
}
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const active = (job: BackupJob | null) => Boolean(job && !['ready', 'failed'].includes(job.state));

export function backupErrorMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (typeof code === 'string' && /^[A-Z_]{2,30}$/.test(code)) return `备份读写失败（${code}），请检查空间和权限后重试`;
  const message = error instanceof Error ? error.message : '未知错误';
  return /[\r\n]|\/Users\/|\/var\/|\/private\//.test(message) ? '备份失败，请检查数据目录和可用空间后重试' : message.slice(0, 300);
}

/** One task per Manager. Older verified artifacts are retired only after a newer one succeeds. */
export class BackupJobs {
  readonly #opts: BackupJobsOptions;
  #status: BackupJobStatus = { current: null, latest: null, history: [] };
  #initializing: Promise<void> | undefined;
  #running: Promise<void> | undefined;
  #busy = false;
  #closed = false;
  #abort: AbortController | undefined;

  constructor(options: BackupJobsOptions) { this.#opts = options; }
  #path(id: string): string {
    if (!ID.test(id)) throw new Error('备份编号无效');
    return join(this.#opts.dir, `${id}.tle-backup`);
  }
  async #initialize(): Promise<void> {
    if (this.#initializing) return this.#initializing;
    this.#initializing = (async () => {
      await mkdir(this.#opts.dir, { recursive: true, mode: 0o700 });
      const dir = await lstat(this.#opts.dir);
      if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0) throw new Error('备份任务目录必须是权限 0700 的普通目录');
      try {
        const handle = await open(join(this.#opts.dir, 'status.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const facts = await handle.stat(); if (!facts.isFile() || facts.size > 8 * 1024 * 1024) throw new Error('备份任务记录无效');
          const parsed = JSON.parse(await handle.readFile('utf8')) as BackupJobStatus;
          // 旧版本的记录没有 history
          const stored = Array.isArray(parsed.history) ? parsed.history : parsed.latest ? [parsed.latest] : [];
          for (const job of [parsed.current, ...stored]) {
            if (job && (!ID.test(job.id) || !['preparing', 'snapshot', 'archiving', 'verifying', 'ready', 'failed'].includes(job.state))) throw new Error('备份任务记录无效');
          }
          const history = stored.filter((job) => job.state === 'ready');
          this.#status = { current: parsed.current ?? null, latest: history[0] ?? null, history };
        } finally { await handle.close(); }
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (active(this.#status.current)) {
        this.#status.current = { ...this.#status.current!, state: 'failed', completedAt: new Date().toISOString(), error: '上次备份因服务中断未完成，请重新生成；未完成文件不能下载' };
        await rm(this.#path(this.#status.current.id), { force: true });
        for (const entry of await readdir(this.#opts.dir)) {
          if (entry.startsWith(`.backup-build-${this.#status.current.id}.tle-backup-`)) {
            await rm(join(this.#opts.dir, entry), { recursive: true, force: true });
          }
        }
        await this.#persist();
      }
    })();
    return this.#initializing;
  }
  async #persist(): Promise<void> {
    const temp = join(this.#opts.dir, `.status-${randomUUID()}.json`);
    try {
      await writeFile(temp, JSON.stringify(this.#status), { mode: 0o600, flag: 'wx' });
      const handle = await open(temp, 'r'); try { await handle.sync(); } finally { await handle.close(); }
      await rename(temp, join(this.#opts.dir, 'status.json'));
      const directory = await open(this.#opts.dir, 'r'); try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temp, { force: true }); }
  }
  async status(): Promise<BackupJobStatus> { await this.#initialize(); return structuredClone(this.#status); }
  async busy(): Promise<boolean> { await this.#initialize(); return this.#busy || this.#closed; }
  async start(actor: string): Promise<BackupJob> {
    await this.#initialize();
    if (this.#closed) throw new Error('备份服务已关闭');
    if (this.#busy) throw new Error('已有备份正在生成，请等待当前任务完成');
    this.#busy = true;
    const job: BackupJob = { id: randomUUID(), state: 'preparing', createdAt: new Date().toISOString(), actor, files: 0, bytes: 0 };
    this.#status.current = job;
    try { await this.#persist(); } catch (error) { this.#busy = false; throw error; }
    this.#abort = new AbortController();
    this.#running = this.#run(job, this.#abort.signal).finally(() => { this.#busy = false; });
    return structuredClone(job);
  }
  async #run(job: BackupJob, signal: AbortSignal): Promise<void> {
    const previous = this.#status.history;
    try {
      const input = this.#opts.input(); const preview = await previewBackup(input);
      job.estimatedBytes = preview.bytes;
      const disk = await statfs(this.#opts.dir);
      const blockSize = (disk as typeof disk & { frsize?: number }).frsize || disk.bsize;
      // Ciphertext + authenticated scratch + database snapshot, with a metadata reserve.
      if (disk.bavail * blockSize < preview.bytes * 3 + 32 * 1024 * 1024) throw new Error('备份临时空间不足，请至少预留待备份大小的三倍及 32 MB 余量');
      const result = await createBackupFile({ ...input, path: this.#path(job.id), signal,
        onProgress: progress => { Object.assign(job, progress, { state: progress.phase }); } });
      const manifest = { ...result.manifest }; delete manifest.directories;
      Object.assign(job, { state: 'ready', completedAt: new Date().toISOString(), result: { ...result, manifest } });
      const history = [job, ...previous], keep = Math.max(1, await (this.#opts.keep?.() ?? 1));
      this.#status.latest = job; this.#status.history = history.slice(0, keep); await this.#persist();
      // Only prior artifacts owned by this service are retired, after the new one is verified.
      for (const old of history.slice(keep)) await rm(this.#path(old.id), { force: true }).catch(() => undefined);
    } catch (error) {
      Object.assign(job, { state: 'failed', completedAt: new Date().toISOString(), error: signal.aborted ? '服务停止，备份已中断，请重新生成' : backupErrorMessage(error) });
      this.#status.latest = previous[0] ?? null; this.#status.history = previous;
      await rm(this.#path(job.id), { force: true }).catch(() => undefined);
      try { await this.#persist(); } catch { job.error = '备份失败，任务状态也未能写入磁盘；请检查空间和权限'; }
    } finally {
      try { this.#opts.onComplete?.(structuredClone(job)); } catch { console.error('[backup] 备份任务审计写入失败'); }
    }
  }
  async download(id: string): Promise<ReturnType<Awaited<ReturnType<typeof open>>['createReadStream']>> {
    await this.#initialize();
    const job = this.#status.history.find((item) => item.id === id);
    if (!job?.result) throw new Error('该备份未完成校验或已被更新，请刷新');
    const handle = await open(this.#path(id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const facts = await handle.stat();
    if (!facts.isFile() || facts.size !== job.result.archiveBytes) { await handle.close(); throw new Error('备份文件大小发生变化，请重新生成'); }
    try {
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) hash.update(chunk);
      const after = await handle.stat();
      if (hash.digest('hex') !== job.result.sha256 || after.size !== facts.size || after.mtimeMs !== facts.mtimeMs || after.ctimeMs !== facts.ctimeMs) {
        throw new Error('备份文件校验失败，请重新生成');
      }
      return handle.createReadStream({ start: 0 });
    } catch (error) { await handle.close(); throw error; }
  }
  async wait(): Promise<void> { await this.#running; }
  async close(): Promise<void> { this.#closed = true; this.#abort?.abort(); await this.#running; }
}
