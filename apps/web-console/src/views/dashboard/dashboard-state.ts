import { ref, shallowRef } from 'vue';
import type { DashboardSnapshot } from '../../api/dashboard-types.ts';
import { t } from '../../i18n/index.ts';

interface Dependencies {
  load: (signal: AbortSignal) => Promise<DashboardSnapshot>;
  unauthorized: () => void;
  schedule: (tick: () => void) => () => void;
}

/** Read-only polling never emits session activity; stale values remain labelled by the view. */
export function createDashboardState(deps: Dependencies) {
  const snapshot = shallowRef<DashboardSnapshot | null>(null);
  const busy = ref(false);
  const error = ref('');
  const auto = ref(true);
  let visible = true;
  let disposed = false;
  let pending: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let stop: (() => void) | undefined;

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (pending) return pending;
    const abort = new AbortController();
    controller = abort;
    busy.value = true;
    const deadline = setTimeout(() => abort.abort(), 12_000);
    pending = (async () => {
      try {
        const next = await deps.load(abort.signal);
        if (!disposed && !abort.signal.aborted) { snapshot.value = next; error.value = ''; }
      } catch (cause) {
        if (disposed) return;
        if (cause && typeof cause === 'object' && 'status' in cause && cause.status === 401) {
          snapshot.value = null;
          dispose();
          deps.unauthorized();
        } else {
          error.value = abort.signal.aborted ? t('dashboard.readTimeout') : cause instanceof Error ? cause.message : t('dashboard.readFailed');
        }
      } finally {
        clearTimeout(deadline);
        busy.value = false;
        pending = undefined;
        controller = undefined;
      }
    })();
    return pending;
  }
  function poll() { if (visible && auto.value && !disposed) void refresh(); }
  function dispose() { disposed = true; stop?.(); stop = undefined; controller?.abort(); }
  return {
    snapshot, busy, error, auto, refresh, dispose,
    start() { if (disposed || stop) return; stop = deps.schedule(poll); poll(); },
    setAuto(value: boolean) { auto.value = value; if (value) poll(); },
    setVisible(value: boolean) { const resumed = !visible && value; visible = value; if (resumed) poll(); },
  };
}
