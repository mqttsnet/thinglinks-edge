import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackupJobs } from './backup-jobs.ts';

export interface BackupScheduleSettings {
  enabled: boolean;
  /** 每天几点，HH:mm，按网关时区 */
  time: string;
  /** 服务器上保留最近几份，手工和自动的一起算 */
  keep: number;
}
interface State extends BackupScheduleSettings { doneSlot: number; attempts: number; attemptedAt: number }

export const DEFAULT_BACKUP_SCHEDULE: BackupScheduleSettings = { enabled: false, time: '02:00', keep: 7 };
const MAX_ATTEMPTS = 3;
/** 实例正在写文件时备份会失败，隔一会儿再试 */
const RETRY_MS = 10 * 60_000;

function validate(input: unknown): BackupScheduleSettings {
  const value = (input ?? {}) as Partial<BackupScheduleSettings>;
  if (typeof value.enabled !== 'boolean') throw new Error('请选择是否开启自动备份');
  if (typeof value.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value.time)) throw new Error('备份时间格式应为 HH:mm');
  if (!Number.isInteger(value.keep) || value.keep! < 1 || value.keep! > 30) throw new Error('保留份数应为 1 至 30');
  return { enabled: value.enabled, time: value.time, keep: value.keep! };
}

/** 不晚于 now 的最近一次计划时刻 */
export function lastSlot(time: string, now: number): number {
  const [hour, minute] = time.split(':').map(Number) as [number, number];
  const slot = new Date(now);
  slot.setHours(hour, minute, 0, 0);
  if (slot.getTime() > now) slot.setDate(slot.getDate() - 1);
  return slot.getTime();
}

/**
 * 每天自动备份一次。设置和执行进度存在备份目录里，不在数据库里，所以恢复备份不会改动它。
 *
 * 计划时刻设备没开机时，开机后补一次；失败后重试两次，仍失败就等第二天。
 */
export class BackupSchedule {
  readonly #o: { dir: string; jobs: () => BackupJobs; now?: () => number };
  #state: State | undefined;
  #saved = false;
  #timer: NodeJS.Timeout | undefined;
  #ticking = false;

  constructor(options: { dir: string; jobs: () => BackupJobs; now?: () => number }) { this.#o = options; }

  #now(): number { return (this.#o.now ?? Date.now)(); }

  async #load(): Promise<State> {
    if (this.#state) return this.#state;
    let stored: Partial<State> = {};
    try {
      const handle = await open(join(this.#o.dir, 'schedule.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try { stored = JSON.parse(await handle.readFile('utf8')) as Partial<State>; this.#saved = true; } finally { await handle.close(); }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.#state = { ...validate({ ...DEFAULT_BACKUP_SCHEDULE, ...stored }), doneSlot: Number(stored.doneSlot) || 0, attempts: Number(stored.attempts) || 0, attemptedAt: Number(stored.attemptedAt) || 0 };
    return this.#state;
  }

  async #store(state: State): Promise<void> {
    await mkdir(this.#o.dir, { recursive: true, mode: 0o700 });
    const temp = join(this.#o.dir, `.schedule-${randomUUID()}.json`);
    try {
      await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
      await rename(temp, join(this.#o.dir, 'schedule.json'));
      this.#state = state; this.#saved = true;
    } finally { await rm(temp, { force: true }); }
  }

  async get(): Promise<BackupScheduleSettings> {
    const { enabled, time, keep } = await this.#load();
    return { enabled, time, keep };
  }

  /** 没有设置过时保持原来的做法：只留最近一份 */
  async keep(): Promise<number> {
    const { keep } = await this.#load();
    return this.#saved ? keep : 1;
  }

  /** 保存后从下一个计划时刻开始，不会立刻备份 */
  async save(input: unknown): Promise<BackupScheduleSettings> {
    const settings = validate(input);
    await this.#load();
    await this.#store({ ...settings, doneSlot: lastSlot(settings.time, this.#now()), attempts: 0, attemptedAt: 0 });
    return settings;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      void this.tick().catch((error: unknown) => { console.error(`[backup] 自动备份未能执行：${(error as Error).message}`); });
    }, 60_000);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** 到了计划时刻且还没备份就执行，返回这次有没有执行 */
  async tick(): Promise<boolean> {
    if (this.#ticking) return false;
    this.#ticking = true;
    try {
      const state = await this.#load();
      const now = this.#now(), slot = lastSlot(state.time, now);
      if (!state.enabled || state.doneSlot >= slot) return false;
      if (state.attempts > 0 && now - state.attemptedAt < RETRY_MS) return false;
      const jobs = this.#o.jobs();
      if (await jobs.busy()) return false;
      const attempts = state.attempts + 1;
      await this.#store({ ...state, attempts, attemptedAt: now });
      const job = await jobs.start('system');
      await jobs.wait();
      const current = (await jobs.status()).current;
      const ready = current?.id === job.id && current.state === 'ready';
      if (ready || attempts >= MAX_ATTEMPTS) await this.#store({ ...(await this.#load()), doneSlot: slot, attempts: 0, attemptedAt: 0 });
      if (!ready) console.error(`[backup] 自动备份失败（第 ${attempts} 次）：${current?.error ?? '备份未完成'}`);
      return true;
    } finally { this.#ticking = false; }
  }
}
