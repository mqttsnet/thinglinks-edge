/**
 * 读取全部点位：把整张点表拆成多次试读，一次一个任务、依次执行，结果按点位合并。
 *
 * 每个任务仍走原有的单次试读会话（部署临时流程 → 读取 → 清理），这里只负责排队和合并：
 * 上一个任务清理完成才开始下一个；任一任务失败或被取消就停下，已读到的结果保留。
 * S7 一个坏地址会让同一次读取里排在它后面的点「未读到」，排除坏点后重读余下的点。
 * S7 驱动还会把相邻地址合成一个请求，PLC 整段拒绝时段内每个点都报「地址无效」，分不清是谁越界：
 * 把这些点对半拆开分别再读，直到每个点的结论确定；整个数据块不存在或无权访问时不必拆。
 * 每次复读的点都是上一次的真子集，必然收敛；另设每批最多「点数 × 2」个任务的上限兜底。
 */
import type { ProtocolReadPoint, ProtocolReadTask, SampleProtocol } from '../../../../api/types.ts';
import { t, serverText } from '../../../../i18n/index.ts';

export interface ReadAllProgress {
  running: boolean; batch: number; total: number; retry: number;
  points: ProtocolReadPoint[]; error: string; stopped: boolean; complete: boolean;
  /** Modbus 原始寄存器块，供字节序核对 */
  blocks: NonNullable<NonNullable<ProtocolReadTask['result']>['blocks']>;
}
const idle: ReadAllProgress = { running: false, batch: 0, total: 0, retry: 0, points: [], error: '', stopped: false, complete: false, blocks: [] };
const finished = (task: ProtocolReadTask) => task.cleanup === 'done' || task.cleanup === 'failed';
/** 一次读取里不止一个点报「地址无效」，说明它们同在一个被拒的合并请求里，分不清是谁 */
function sharedRejection(points: ProtocolReadPoint[]) {
  const invalid = points.filter(point => point.quality === 'bad' && point.error?.detail === 'Invalid address');
  return invalid.length > 1 ? invalid : [];
}
type Request = Record<string, unknown>;
const only = (request: Request, points: ProtocolReadPoint[]): Request => {
  const sources = new Set(points.map(point => point.source));
  return { ...request, points: (request.points as { source: unknown }[]).filter(point => sources.has(String(point.source))) };
};

export function createReadAll(options: {
  protocol: SampleProtocol;
  /** 启动一个任务；返回 null 表示未能确认启动（错误由会话展示） */
  start: (request: Record<string, unknown>) => Promise<ProtocolReadTask | null>;
  changed?: (progress: ReadAllProgress) => void;
}) {
  let progress: ReadAllProgress = idle;
  let waiting: { id: string; resolve: (task: ProtocolReadTask | null) => void } | null = null;
  let stopped = false;
  const update = (patch: Partial<ReadAllProgress>) => { progress = { ...progress, ...patch }; options.changed?.(progress); };
  const key = (point: ProtocolReadPoint) => options.protocol === 'modbus-points' || options.protocol === 'template' ? `#${point.pointIndex}` : point.source;
  const settle = (task: ProtocolReadTask | null) => {
    if (!task || finished(task)) return Promise.resolve(task);
    return new Promise<ProtocolReadTask | null>(resolve => { waiting = { id: task.id, resolve }; });
  };

  async function run(requests: Request[]): Promise<void> {
    if (progress.running || !requests.length) return;
    stopped = false;
    update({ ...idle, running: true, total: requests.length });
    const merged = new Map<string, ProtocolReadPoint>(), blocks: ReadAllProgress['blocks'] = [];
    const end = (patch: Partial<ReadAllProgress>) => update({ running: false, points: [...merged.values()], blocks: [...blocks], ...patch });
    /** 跑一个任务并合并结果；停止或失败时收尾并返回 null */
    const read = async (request: Request): Promise<ProtocolReadPoint[] | null> => {
      if (stopped) { end({ stopped: true }); return null; }
      const task = await settle(await options.start(request));
      if (stopped) { end({ stopped: true }); return null; }
      if (!task) { end({ error: '' }); return null; }
      if (task.state !== 'succeeded' || task.cleanup !== 'done' || !task.result?.points) { end({ error: serverText(task.error?.message) || t('protocols.readAll.batchFailed') }); return null; }
      for (const point of task.result.points) merged.set(key(point), point);
      blocks.push(...task.result.blocks ?? []);
      update({ points: [...merged.values()], blocks: [...blocks] });
      return task.result.points;
    };
    for (let index = 0; index < requests.length; index++) {
      const request = requests[index]!;
      const queue: Request[] = [request];
      const limit = 2 * Math.max(1, (request.points as unknown[] | undefined)?.length ?? 1);
      for (let retry = 0; queue.length && retry < limit; retry++) {
        update({ batch: index + 1, retry });
        const points = await read(queue.shift()!);
        if (!points) return;
        if (options.protocol !== 's7' || !points.some(point => point.quality === 'bad')) continue;
        const unread = points.filter(point => point.quality === 'unread');
        if (unread.length) queue.push(only(request, unread));
        const shared = sharedRejection(points), half = Math.ceil(shared.length / 2);
        if (shared.length) queue.push(only(request, shared.slice(0, half)), only(request, shared.slice(half)));
      }
    }
    end({ complete: true });
  }

  return {
    get progress() { return progress; },
    run,
    /** 会话每次更新都转进来；只认当前等待的任务 */
    observe(task: ProtocolReadTask | null) {
      if (waiting && task && task.id === waiting.id && finished(task)) { const current = waiting; waiting = null; current.resolve(task); }
    },
    /** 不再开始新的批次；正在进行的任务由调用方取消 */
    stop() {
      stopped = true;
      if (waiting) { const current = waiting; waiting = null; current.resolve(null); }
    },
    reset() { if (!progress.running) update(idle); },
  };
}
