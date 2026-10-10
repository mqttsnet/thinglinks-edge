import { computed, shallowRef } from 'vue';

/** Server snapshots and editable values are independent; refresh never silently drops work. */
export function createSettingsDraft<T extends object>() {
  const value = shallowRef<T | null>(null);
  const baseline = shallowRef<T | null>(null);
  const remote = shallowRef<T | null>(null);
  const revision = shallowRef<number | null>(null);
  const remoteRevision = shallowRef<number | null>(null);
  let generation = 0;
  let disposed = false;

  const dirty = computed(() =>
    value.value !== null && JSON.stringify(value.value) !== JSON.stringify(baseline.value),
  );
  const conflict = computed(() => revision.value !== null && remoteRevision.value !== revision.value);
  const discard = () => {
    if (remote.value !== null) {
      value.value = structuredClone(remote.value);
      baseline.value = structuredClone(remote.value);
      revision.value = remoteRevision.value;
    }
  };
  return {
    value,
    baseline,
    remote,
    revision,
    remoteRevision,
    dirty,
    conflict,
    discard,
    begin: () => ++generation,
    receive(next: T, version: number, ticket = generation) {
      if (disposed || ticket !== generation) return false;
      const edited = dirty.value;
      remote.value = structuredClone(next);
      remoteRevision.value = version;
      if (!edited) discard();
      return true;
    },
    committed(next: T, version: number) {
      generation++;
      remote.value = structuredClone(next);
      remoteRevision.value = version;
      discard();
    },
    dispose() {
      disposed = true;
      generation++;
    },
  };
}
