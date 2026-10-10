import { computed, ref } from 'vue';

/** A missing permission snapshot is unknown, not a successful read-only decision. */
export function createSettingsPermissions(options: {
  load: () => Promise<void>;
  read: () => { actions: string[] } | null;
}) {
  const phase = ref<'loading' | 'unknown' | 'ready'>('loading');
  let inflight: Promise<void> | undefined;
  const loading = computed(() => phase.value === 'loading');
  const unknown = computed(() => phase.value === 'unknown' || phase.value === 'ready' && options.read() === null);
  const canManage = computed(() => phase.value === 'ready' && (options.read()?.actions.includes('system:manage') ?? false));
  function refresh(): Promise<void> {
    if (inflight) return inflight;
    phase.value = 'loading';
    inflight = Promise.resolve().then(() => options.load())
      .then(() => { phase.value = options.read() === null ? 'unknown' : 'ready'; })
      .catch(() => { phase.value = 'unknown'; })
      .finally(() => { inflight = undefined; });
    return inflight;
  }
  return { loading, unknown, canManage, refresh };
}
