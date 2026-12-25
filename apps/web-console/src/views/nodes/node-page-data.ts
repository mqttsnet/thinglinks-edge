import { reactive, shallowRef } from 'vue';
import type { api } from '../../api/client';
import type { PlatformNodeMigration } from '../../api/types';
import { t, serverText } from '../../i18n/index.ts';

export type NodeSection = 'platform' | 'catalog' | 'store' | 'inventory' | 'sources';
export type NodePageApi = Pick<typeof api,
  'nodeCatalog' | 'nodeStore' | 'nodeInventory' | 'instances' | 'nodeSources' | 'platformNodeMigration'>;

/**
 * Each request owns its data and status; unrelated endpoints never hold up its first render.
 * `fallback` may be a function so the message is translated when the failure happens.
 */
export function createResource<T>(initial: T, fetch: () => Promise<T>, fallback: string | (() => string)) {
  const data = shallowRef(initial);
  const state = reactive({ loading: false, loaded: false, error: '', updatedAt: null as number | null });
  let generation = 0;
  let disposed = false;
  let pending: Promise<boolean> | undefined;
  function refresh(replace = false): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    if (pending && !replace) return pending;
    const ticket = ++generation;
    state.loading = true;
    state.error = '';
    const current = () => !disposed && ticket === generation;
    const request = (async () => {
      try {
        const next = await fetch();
        if (!current()) return false;
        data.value = next;
        state.loaded = true;
        state.updatedAt = Date.now();
        return true;
      } catch (error) {
        if (current()) {
          const what = typeof fallback === 'function' ? fallback() : fallback;
          state.error = error instanceof Error ? t('nodes.data.failedWithReason', { what, reason: error.message }) : what;
        }
        return false;
      } finally {
        if (current()) state.loading = false;
      }
    })().finally(() => { if (pending === request) pending = undefined; });
    pending = request;
    return request;
  }
  return { data, state, refresh, dispose: () => { disposed = true; ++generation; } };
}

export function createNodePageData(api: NodePageApi) {
  const catalog = createResource<Awaited<ReturnType<NodePageApi['nodeCatalog']>>>(
    { entries: [] }, () => api.nodeCatalog(), () => t('nodes.data.catalogFailed'));
  const store = createResource<Awaited<ReturnType<NodePageApi['nodeStore']>>>(
    { packages: [], root: '' }, () => api.nodeStore(), () => t('nodes.data.storeFailed'));
  const inventory = createResource<Awaited<ReturnType<NodePageApi['nodeInventory']>>>(
    { instances: [] }, () => api.nodeInventory(), () => t('nodes.data.inventoryFailed'));
  const instances = createResource<Awaited<ReturnType<NodePageApi['instances']>>>(
    { instances: [] }, () => api.instances(), () => t('nodes.data.instancesFailed'));
  const sources = createResource<Awaited<ReturnType<NodePageApi['nodeSources']>>>(
    { sources: [] }, () => api.nodeSources(), () => t('nodes.data.sourcesFailed'));
  type MigrationData = { statuses: Record<string, PlatformNodeMigration>; errors: Record<string, string> };
  const migrations = createResource<MigrationData>({ statuses: {}, errors: {} }, async () => {
    // loadSection starts instances first, so this shares that request instead of querying twice.
    if (!await instances.refresh()) throw new Error(t('nodes.data.instancesUnavailable'));
    const current = instances.data.value.instances;
    const results = await Promise.allSettled(current.map((item) => api.platformNodeMigration(item.id)));
    const next: MigrationData = { statuses: {}, errors: {} };
    results.forEach((result, index) => {
      const id = current[index]!.id;
      if (result.status === 'fulfilled') next.statuses[id] = result.value;
      else {
        const previous = migrations.data.value.statuses[id];
        if (previous) next.statuses[id] = previous;
        next.errors[id] = result.reason instanceof Error ? result.reason.message : t('nodes.data.migrationReadFailed');
      }
    });
    return next;
  }, () => t('nodes.data.migrationsFailed'));
  const dependencies = {
    catalog: [catalog], store: [store], sources: [sources],
    inventory: [instances, inventory], platform: [instances, catalog, store, inventory, migrations],
  };
  const lastSuccess = reactive<Record<NodeSection, number | null>>({
    catalog: null, store: null, inventory: null, platform: null, sources: null,
  });
  const sectionGeneration = new Map<NodeSection, number>();
  const pendingSections = new Map<NodeSection, Promise<boolean[]>>();
  let disposed = false;
  function loadSection(section: NodeSection, replace = false): Promise<boolean[]> {
    if (disposed) return Promise.resolve([]);
    const pending = pendingSections.get(section);
    if (pending && !replace) return pending;
    const ticket = (sectionGeneration.get(section) ?? 0) + 1;
    sectionGeneration.set(section, ticket);
    const request = Promise.all(dependencies[section].map((resource) => resource.refresh(replace)))
      .then((results) => {
        if (!disposed && sectionGeneration.get(section) === ticket && status(section).ready) {
          lastSuccess[section] = Math.min(...dependencies[section].map((r) => r.state.updatedAt!));
        }
        return results;
      }).finally(() => { if (pendingSections.get(section) === request) pendingSections.delete(section); });
    pendingSections.set(section, request);
    return request;
  }
  function status(section: NodeSection) {
    const resources = dependencies[section];
    const errors = resources.map((r) => r.state.error).filter(Boolean);
    if (section === 'platform' && Object.keys(migrations.data.value.errors).length) {
      errors.push(t('nodes.data.someMigrationsFailed'));
    }
    const loaded = resources.every((r) => r.state.loaded);
    const loading = resources.some((r) => r.state.loading);
    return {
      loading, loaded, error: errors.join(t('nodes.separator')),
      ready: loaded && !loading && errors.length === 0,
      updatedAt: resources.length === 1 ? resources[0]!.state.updatedAt : lastSuccess[section],
    };
  }
  function inventoryEvidence(instanceId: string) {
    if (inventory.state.loading) return { available: false, reason: t('nodes.data.inventoryReading') };
    if (inventory.state.error) return { available: false, reason: inventory.state.error };
    if (!inventory.state.loaded) return { available: false, reason: t('nodes.data.inventoryPending') };
    const item = inventory.data.value.instances.find((entry) => entry.instanceId === instanceId);
    if (!item) return { available: false, reason: t('nodes.data.inventoryMissing') };
    if (!item.ok) return { available: false, reason: t('nodes.data.inventoryItemFailed', { reason: serverText(item.reason) || t('nodes.data.noReason') }) };
    return { available: true, reason: '' };
  }
  function migrationReady(instanceId: string) {
    return dependencies.platform.every((r) => r.state.loaded && !r.state.loading && !r.state.error)
      && !!migrations.data.value.statuses[instanceId] && !migrations.data.value.errors[instanceId];
  }
  return {
    catalog, store, inventory, instances, sources, migrations, loadSection, status, migrationReady, inventoryEvidence,
    dispose: () => {
      disposed = true;
      for (const resource of dependencies.platform) resource.dispose();
      sources.dispose();
    },
  };
}
