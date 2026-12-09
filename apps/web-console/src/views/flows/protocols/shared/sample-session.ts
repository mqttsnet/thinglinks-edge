import type { ProtocolReadTask } from '../../../../api/types.ts';
import { t } from '../../../../i18n/index.ts';
export type ReadTask = Pick<ProtocolReadTask, 'id' | 'instanceId' | 'protocol' | 'state' | 'cleanup'>;

export interface ReadPort<T extends ReadTask, C> {
  start(instanceId: string, connection: C): Promise<T>;
  get(instanceId: string, taskId: string): Promise<T>;
  list(instanceId: string): Promise<T[]>;
  cancel(instanceId: string, taskId: string): Promise<T>;
}
export interface ReadState<T extends ReadTask> { task: T | null; pending: boolean; error: string }
export function diagnosticRunning(task: ReadTask | null): boolean {
  return Boolean(task && (['preparing', 'connecting', 'reading'].includes(task.state) || task.cleanup === 'pending'));
}
function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && 'status' in error ? error.message : fallback;
}

/** Owns only the current view's requests. Closing never starts or repeats a read. */
export function createReadSession<T extends ReadTask, C>(port: ReadPort<T, C>, changed: (state: ReadState<T>) => void = () => {}, accepts: (task: T) => boolean = () => true) {
  let state: ReadState<T> = { task: null, pending: false, error: '' };
  let instanceId = '', epoch = 0, disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined, pollingEpoch: number | undefined;
  const clearTimer = () => { if (timer) clearTimeout(timer); timer = undefined; };
  const current = (ticket: number) => !disposed && epoch === ticket;
  function update(patch: Partial<ReadState<T>>) { state = { ...state, ...patch }; if (!disposed) changed(state); }
  function validate(task: T, instance: string, id?: string) {
    if (!task || task.instanceId !== instance || !accepts(task) || typeof task.id !== 'string' || (id && task.id !== id)) {
      throw new Error(t('protocols.session.mismatch'));
    }
    return task;
  }
  async function cancelDetached(task: T) {
    if (task.cleanup !== 'done') await port.cancel(task.instanceId, task.id).catch(() => undefined);
  }
  function schedule() {
    clearTimer();
    if (!disposed && diagnosticRunning(state.task) && !state.error) timer = setTimeout(() => { void refresh(); }, 1000);
  }
  async function load(ticket: number, instance: string) {
    const tasks = await port.list(instance);
    if (!current(ticket)) return;
    const active = tasks.find(task => task.cleanup !== 'done');
    update({ task: active ? validate(active, instance) : null, pending: false, error: '' });
    schedule();
  }
  async function select(instance: string) {
    if (disposed) return;
    const previous = state.task, ticket = ++epoch;
    clearTimer(); instanceId = instance; update({ task: null, pending: Boolean(instance), error: '' });
    if (previous && previous.instanceId !== instance) void cancelDetached(previous);
    if (!instance) return;
    try { await load(ticket, instance); }
    catch (error) { if (current(ticket)) update({ pending: false, error: errorText(error, t('protocols.session.listFailed')) }); }
  }
  async function start(connection: C) {
    if (disposed || !instanceId || state.pending || (state.task && state.task.cleanup !== 'done')) return;
    const ticket = ++epoch, instance = instanceId;
    clearTimer(); update({ task: null, pending: true, error: '' });
    try {
      const task = validate(await port.start(instance, connection), instance);
      if (!current(ticket)) { await cancelDetached(task); return; }
      update({ task, pending: false }); schedule();
    } catch (error) {
      if (!current(ticket)) return;
      update({ pending: false, error: errorText(error, t('protocols.session.startUnconfirmed')) });
      // A lost response may still have created a job. Discover it, never resend.
      try {
        const tasks = await port.list(instance);
        const active = tasks.find(task => task.cleanup !== 'done');
        if (current(ticket) && active) { update({ task: validate(active, instance), error: '' }); schedule(); }
      } catch { /* Original failure stays visible; no read is repeated. */ }
    }
  }
  async function refresh() {
    if (disposed || !instanceId || state.pending || pollingEpoch === epoch) return;
    clearTimer();
    const ticket = epoch, instance = instanceId, task = state.task;
    pollingEpoch = ticket;
    try {
      if (!task) await load(ticket, instance);
      else {
        const next = validate(await port.get(instance, task.id), instance, task.id);
        if (current(ticket)) { update({ task: next, error: '' }); schedule(); }
      }
    } catch (error) {
      if (current(ticket)) update({ error: errorText(error, t('protocols.session.refreshFailed')) });
    } finally { if (pollingEpoch === ticket) pollingEpoch = undefined; }
  }
  async function cancel() {
    if (disposed || state.pending || !state.task || state.task.cleanup === 'done') return;
    const task = state.task, ticket = ++epoch;
    clearTimer(); update({ pending: true, error: '' });
    try {
      const next = validate(await port.cancel(task.instanceId, task.id), task.instanceId, task.id);
      if (current(ticket)) { update({ task: next, pending: false }); schedule(); }
    } catch (error) {
      if (current(ticket)) update({ pending: false, error: errorText(error, t('protocols.session.cancelUnconfirmed')) });
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true; epoch++; clearTimer();
    if (state.task) void cancelDetached(state.task);
  }
  return { get state() { return state; }, select, start, refresh, cancel, dispose };
}

export type ProtocolReadState = ReadState<ProtocolReadTask>;
export function createProtocolReadSession(port: ReadPort<ProtocolReadTask, Record<string, unknown>>, changed: (state: ProtocolReadState) => void = () => {}) {
  return createReadSession(port, changed, task => ['modbus-tcp', 'modbus-points', 's7', 'opcua', 'template'].includes(task.protocol));
}
