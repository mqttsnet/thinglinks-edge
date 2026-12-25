<script setup lang="ts">
/**
 * 节点管理（01 号文 5.7）。
 *
 * 这一页要同时回答三个**不同**的问题，界面按这三问分成三段：
 *
 *   批准清单  ——「**允许**装什么」。它是闸门本身：内容会被写进每台实例的
 *                settings.js，改一条就要下发+重启实例才生效。
 *   离线包库  ——「**有**什么可装」。Manager 自带的私有 npm 源里存着的 tgz，
 *                无外网现场只能从这里装。
 *   已装台账  ——「实际**装了**什么」。各实例现答，不缓存。
 *
 * 三者不一致是常态（批了但库里没有、库里有但没批、装着的已被撤销批准），
 * 而**把不一致显示出来**正是这一页存在的理由 —— 那种漂移不主动查是看不见的。
 *
 * 全页最需要小心的动作是**下发**：它重写实例配置并重启实例，会中断现场采集。
 * 因此下发是一个显式按钮，而不是「批准」的副作用 —— 后端也是这么设计的
 * （批准接口恒回 applied:false）。
 */
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import {
  NButton, NCard, NModal, NForm, NFormItem, NInput, NSelect, NSpin, NAlert, NTag, NSpace,
  NPopconfirm, NEmpty, NCheckbox, NRadioGroup, NRadioButton, useMessage,
} from 'naive-ui';
import { useRoute } from 'vue-router';
import { api, ApiError } from '../../api/client';
import type {
  StorePackage, InstanceInventory, InventoryItem, NodeCompliance,
  NpmSource, NodeSearchHit, PlatformMigrationPhase,
  PlatformMigrationErrorCode, NodeInventoryHealth, NodeInventorySource,
} from '../../api/types';
import { can, canOperate, loadPermissions } from '../../api/permissions';
// approvedAt 来自 SQLite 的 datetime('now')：是 UTC 但不带 Z，
// 直接 new Date() 会按本地解析，东八区差 8 小时（见 api/datetime.ts）
import { localTime } from '../../api/datetime';
import FieldHelp from '../../components/FieldHelp.vue';
import RefreshButton from '../../components/RefreshButton.vue';
import { createNodePageData } from './node-page-data';
import { defaultVersion, versionChoices, type KnownVersions } from './approve-versions';
import type { NodeSection } from './node-page-data';
import { formatTime, t, type Key, serverText } from '../../i18n/index.ts';
import I18nText from '../../i18n/I18nText.ts';

const message = useMessage();
const route = useRoute();

type Section = NodeSection;
const SECTIONS: Section[] = ['platform', 'catalog', 'store', 'inventory', 'sources'];
const sectionName = (value: Section) => t(`nodes.sections.${value}`);
const section = ref<Section>('catalog');

const pageData = createNodePageData(api);
const entries = computed(() => pageData.catalog.data.value.entries);
const packages = computed(() => pageData.store.data.value.packages);
const storeRoot = computed(() => pageData.store.data.value.root);
const inventory = computed(() => pageData.inventory.data.value.instances);
const instances = computed(() => pageData.instances.data.value.instances);
const sources = computed(() => pageData.sources.data.value.sources);
const sectionStatus = computed(() => pageData.status(section.value));
const loading = computed(() => sectionStatus.value.loading);
const loadError = computed(() => sectionStatus.value.error);
const sectionLabel = computed(() => sectionName(section.value));
const lastUpdated = computed(() => formatTime(sectionStatus.value.updatedAt, 'time', ''));
const migrations = computed(() => pageData.migrations.data.value.statuses);
const migrationLoadErrors = computed(() => pageData.migrations.data.value.errors);
const migrationLoading = computed(() => pageData.migrations.state.loading);
const migrationBusy = ref<Record<string, boolean>>({});
const migrationActionErrors = ref<Record<string, string>>({});

const manage = computed(() => can('node:manage'));

/** 实例 id → 名字。台账里只有 id，光看 id 认不出是哪条产线 */
const nameOf = (id: string) => instances.value.find((i) => i.id === id)?.name ?? id;

/** Read only the selected section. After a mutation, supersede any older read. */
function refresh(replace = false) {
  return pageData.loadSection(section.value, replace);
}

function resourceReady(resource: typeof pageData.catalog | typeof pageData.store | typeof pageData.inventory) {
  return resource.state.loaded && !resource.state.loading && !resource.state.error;
}

const MIGRATION_PHASE: Record<PlatformMigrationPhase, Key> = {
  idle: 'nodes.migration.phase.idle', preparing: 'nodes.migration.phase.preparing', checkpointed: 'nodes.migration.phase.checkpointed',
  staged: 'nodes.migration.phase.staged', cutover: 'nodes.migration.phase.cutover', verifying: 'nodes.migration.phase.verifying',
  pending_start_verification: 'nodes.migration.phase.pendingStartVerification', rolling_back: 'nodes.migration.phase.rollingBack',
  committed: 'nodes.migration.phase.committed', rolled_back: 'nodes.migration.phase.rolledBack',
  rolled_back_dirty: 'nodes.migration.phase.rolledBackDirty', manual_required: 'nodes.migration.phase.manualRequired',
};

const MIGRATION_ERROR: Record<PlatformMigrationErrorCode, Key> = {
  none: 'nodes.migration.error.none', preflight: 'nodes.migration.error.preflight', checkpoint: 'nodes.migration.error.checkpoint',
  install: 'nodes.migration.error.install', cutover: 'nodes.migration.error.cutover', verification: 'nodes.migration.error.verification',
  rollback: 'nodes.migration.error.rollback', compensation: 'nodes.migration.error.compensation',
  'state-inconsistent': 'nodes.migration.error.stateInconsistent',
};

const PLATFORM_MODULE = '@mqttsnet/thinglinks-edge-nodes';
const PLATFORM_VERSION = '0.0.1';

function platformState(instanceId: string) {
  const cached = packages.value.some((p) =>
    p.module === PLATFORM_MODULE && p.versions.includes(PLATFORM_VERSION));
  const approved = entries.value.some((e) =>
    e.module === PLATFORM_MODULE && e.version === PLATFORM_VERSION);
  const observed = pageData.inventoryEvidence(instanceId).available
    ? inventory.value.find((item) => item.instanceId === instanceId)?.modules
      .find((item) => item.module === PLATFORM_MODULE && item.version === PLATFORM_VERSION)
    : undefined;
  return {
    cached,
    approved,
    installed: observed !== undefined,
    active: observed?.enabled === true && observed.health === 'healthy',
    health: observed?.health,
    source: observed?.source,
    errors: observed?.errors ?? [],
  };
}

function canStartMigration(instanceId: string): boolean {
  const phase = migrations.value[instanceId]?.phase;
  return pageData.migrationReady(instanceId)
    && (phase === 'idle' || phase === 'rolled_back');
}

async function startPlatformMigration(instanceId: string) {
  migrationBusy.value = { ...migrationBusy.value, [instanceId]: true };
  migrationActionErrors.value = { ...migrationActionErrors.value, [instanceId]: '' };
  try {
    const result = await api.migratePlatformNodes(instanceId);
    await refresh(true);
    message.success(t('nodes.migration.requested', { name: nameOf(instanceId), phase: t(MIGRATION_PHASE[result.phase]) }));
  } catch (error) {
    migrationActionErrors.value = {
      ...migrationActionErrors.value,
      [instanceId]: error instanceof ApiError ? error.message : t('nodes.migration.requestFailed'),
    };
  } finally {
    migrationBusy.value = { ...migrationBusy.value, [instanceId]: false };
  }
}

// ── 批准清单 ────────────────────────────────────────────

// ── 节点源 ──────────────────────────────────────────────
const newSource = ref({ name: '', url: '' });
const sourceBusy = ref(false);

function loadSources() {
  return pageData.sources.refresh(true);
}
async function addSource() {
  sourceBusy.value = true;
  try {
    await api.addNodeSource(newSource.value.name, newSource.value.url);
    newSource.value = { name: '', url: '' };
    await loadSources();
    message.success(t('nodes.sources.added'));
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('nodes.sources.addFailed'));
  } finally { sourceBusy.value = false; }
}
async function toggleSource(s: NpmSource) {
  try { await api.setNodeSourceEnabled(s.id, !s.enabled); await loadSources(); }
  catch (e) { message.error(e instanceof ApiError ? e.message : t('common.operationFailed')); }
}
async function dropSource(s: NpmSource) {
  try { await api.removeNodeSource(s.id); await loadSources(); }
  catch (e) { message.error(e instanceof ApiError ? e.message : t('nodes.deleteFailed')); }
}

// ── 在线搜索（批准对话框用）─────────────────────────────
/*
 * 防抖 300ms：每敲一个字都发一次请求，会把边缘盒子和上游源都打满，
 * 而人打字的间隙本来就够长。
 */
const searchQ = ref('');
const searchHits = ref<NodeSearchHit[]>([]);
const searching = ref(false);
const searchEnabled = ref(true);
const searchReason = ref('');
let searchTimer: ReturnType<typeof setTimeout> | undefined;

function onSearchInput(v: string) {
  searchQ.value = v;
  if (searchTimer) clearTimeout(searchTimer);
  if (!v.trim()) { searchHits.value = []; return; }
  searchTimer = setTimeout(() => { void runSearch(); }, 300);
}

async function runSearch() {
  searching.value = true;
  try {
    const r = await api.searchNodes(searchQ.value);
    searchEnabled.value = r.enabled;
    searchReason.value = serverText(r.reason) ?? '';
    searchHits.value = r.hits;
  } catch (e) {
    searchHits.value = [];
    message.error(e instanceof ApiError ? e.message : t('nodes.approve.searchFailed'));
  } finally { searching.value = false; }
}

/** 包名确定后拉它的版本列表：搜索结果、已装或本地库的条目、手工填写的包名都走这里 */
const knownVersions = ref<KnownVersions>({ versions: [], local: [] });
const versionsBusy = ref(false);
const versionsErr = ref('');
let versionsFor = '';
const versionOptions = computed(() => versionChoices(knownVersions.value).map((v) => ({
  // 库里已有的标出来 —— 那些是离线也装得上的
  label: [
    v.local ? t('nodes.inLocalLibrary', { name: v.version }) : `${v.version}${v.date ? ` · ${v.date.slice(0, 10)}` : ''}`,
    v.recommended ? t('nodes.approve.usedByTemplates') : '',
  ].filter(Boolean).join(' · '),
  value: v.version,
})));
async function loadVersions(module: string, wanted?: string) {
  versionsFor = module;
  approveForm.value.version = wanted ?? null;
  knownVersions.value = { versions: [], local: [] };
  versionsErr.value = '';
  if (!module) { versionsBusy.value = false; return; }
  versionsBusy.value = true;
  try {
    const r = await api.nodeVersions(module);
    if (versionsFor !== module) return;
    knownVersions.value = r;
    approveForm.value.version ??= defaultVersion(r);
    if (r.error) versionsErr.value = t('nodes.approve.versionsFailed', { message: r.error });
    else if (versionOptions.value.length === 0) versionsErr.value = t('nodes.approve.versionsEmpty');
  } catch (e) {
    /*
     * **不要吞掉**。第一版这里是 `catch {}`，结果版本拉不到时下拉就是空的，
     * 界面一个字都不说 —— 现场只会以为功能坏了。取不到版本确实不影响批准，
     * 但必须让人知道发生了什么、以及还能怎么办。
     */
    if (versionsFor !== module) return;
    versionsErr.value = t('nodes.approve.versionsFailed', {
      message: e instanceof ApiError ? e.message : t('nodes.approve.versionsFetchFailed'),
    });
  } finally {
    if (versionsFor === module) versionsBusy.value = false;
  }
}
function pickHit(hit: NodeSearchHit) {
  approveForm.value.module = hit.name;
  void loadVersions(hit.name);
}
/** 手工填完包名（失去焦点或回车）再查，不在每次按键时请求 */
function onModuleEntered() {
  const module = approveForm.value.module.trim();
  if (module !== versionsFor) void loadVersions(module);
}

// ── 装到实例 ────────────────────────────────────────────
/*
 * 走实例自己的 Admin API（与在节点面板点安装是同一条路），
 * 所以白名单照样管用 —— 没批准的包在这里也装不上。
 * 装完立即生效，不需要重启实例。
 */
const showInstall = ref(false);
const installTo = ref('');
const installForm = ref<{ module: string; version: string | null }>({ module: '', version: null });
const installing = ref(false);
const installErr = ref('');

/** 可选的包：已批准的清单 —— 装没批准的必然被拒，不如干脆不列出来 */
const installOptions = computed(() =>
  entries.value.map((e) => ({
    label: e.inStore ? t('nodes.inLocalLibrary', { name: e.module }) : e.module,
    value: e.module,
  })));

async function openInstall(instanceId: string) {
  installTo.value = instanceId;
  installForm.value = { module: '', version: null };
  installErr.value = '';
  showInstall.value = true;
  await pageData.catalog.refresh(true);
}

async function submitInstall() {
  installing.value = true;
  installErr.value = '';
  try {
    const r = await api.installNodeToInstance(
      installTo.value,
      installForm.value.module.trim(),
      installForm.value.version?.trim() || undefined,
    );
    showInstall.value = false;
    await refresh(true);
    const installed = { name: nameOf(installTo.value), pkg: `${r.module}@${r.version}` };
    message.success(
      r.types.length
        ? t('nodes.install.installedWithTypes', { ...installed, types: r.types.join(t('common.listSeparator')) })
        : t('nodes.install.installed', installed),
      { duration: 10000 },
    );
  } catch (e) {
    installErr.value = e instanceof ApiError ? e.message : t('nodes.install.failed');
  } finally {
    installing.value = false;
  }
}

const showApprove = ref(false);
const approving = ref(false);
const approveErr = ref('');
/*
 * version 用 null 表示「不限版本」，**不能用空串**。
 * NSelect 把 '' 当成「已选中一个空值」：占位符不显示、看起来像个坏掉的输入框。
 * 这就是它第一版的表现。
 */
const approveForm = ref<{ module: string; version: string | null; note: string }>(
  { module: '', version: null, note: '' },
);

function openApprove(prefill = '', version?: string) {
  approveForm.value = { module: prefill, version: null, note: '' };
  approveErr.value = '';
  searchQ.value = '';
  searchHits.value = [];
  void loadVersions(prefill, version);
  showApprove.value = true;
}

async function submitApprove(download: boolean) {
  approving.value = true;
  approveErr.value = '';
  try {
    const r = await api.approveNode(
      approveForm.value.module.trim(),
      approveForm.value.version?.trim() || undefined,
      approveForm.value.note.trim() || undefined,
      download,
    );
    showApprove.value = false;
    await refresh(true);
    /*
     * 三种结果分别说清楚。最容易产生误解的是「批准了 ≠ 已生效」——
     * 不明说的话，现场会去实例里找，找不到就以为坏了。
     */
    if (download && r.downloadError) {
      message.warning(
        t('nodes.catalog.approvedDownloadFailed', { module: r.entry.module, error: r.downloadError }),
        { duration: 12000 },
      );
    } else if (r.downloaded) {
      message.success(
        t('nodes.catalog.approvedDownloaded', { module: r.entry.module, downloaded: r.downloaded }),
        { duration: 10000 },
      );
    } else {
      message.warning(t('nodes.catalog.approved', { module: r.entry.module }), { duration: 8000 });
    }
  } catch (e) {
    approveErr.value = e instanceof ApiError ? e.message : t('nodes.catalog.approveFailed');
  } finally {
    approving.value = false;
  }
}

async function revoke(module: string) {
  try {
    await api.revokeNode(module);
    await refresh(true);
    message.warning(t('nodes.catalog.revoked', { module }), { duration: 8000 });
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('nodes.catalog.revokeFailed'));
  }
}

// ── 离线包库 ────────────────────────────────────────────

const importing = ref(false);
const importErr = ref('');
/** 上一批导入的结果，导入后留在页面上而不是弹一下就没 —— 缺口要能对着看 */
const importReport = ref<Array<{ file: string; ok: boolean; detail: string }>>([]);

async function pickFiles(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = '';   // 清掉，否则同一个文件选第二次不触发 change
  if (files.length === 0) return;

  importing.value = true;
  importErr.value = '';
  importReport.value = [];
  /*
   * 逐个串行导入，**一个失败不中断其余**。离线现场一次拷进来的是
   * 「节点包 + 它的十几个依赖」，中间某个坏了就整批停下的话，
   * 人得自己算还剩哪些没导 —— 那正是最容易漏掉一个依赖的地方。
   */
  for (const f of files) {
    try {
      const r = await api.importNodePackage(f);
      const bits = [`${r.package.name}@${r.package.version}`];
      bits.push(t(r.package.isNodeRedNode ? 'nodes.store.nodePackage' : 'nodes.store.dependency'));
      if (r.missingDeps.length) bits.push(t('nodes.store.reportMissingDeps', { deps: r.missingDeps.join(t('common.listSeparator')) }));
      if (r.missingOptionalDeps.length) bits.push(t('nodes.store.reportMissingOptional', { deps: r.missingOptionalDeps.join(t('common.listSeparator')) }));
      importReport.value.push({ file: f.name, ok: true, detail: bits.join(' · ') });
    } catch (err) {
      importReport.value.push({
        file: f.name, ok: false,
        detail: err instanceof ApiError ? err.message : t('nodes.store.importFailed'),
      });
    }
  }
  importing.value = false;
  await refresh(true);

  const bad = importReport.value.filter((r) => !r.ok).length;
  if (bad === 0) message.success(t('nodes.store.imported', { count: files.length }));
  else message.warning(t('nodes.store.importPartial', { total: files.length, failed: bad }));
}

async function removePackage(p: StorePackage, version: string) {
  try {
    await api.removeNodePackage(p.module, version);
    await refresh(true);
    message.success(t('nodes.store.deleted', { pkg: `${p.module}@${version}` }));
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('nodes.deleteFailed'));
  }
}

/** 只列节点包还是全都列。依赖包数量常常是节点包的十几倍，默认收起来 */
const showDeps = ref(false);
const visiblePackages = computed(() =>
  showDeps.value ? packages.value : packages.value.filter((p) => p.isNodeRedNode));
const depCount = computed(() => packages.value.filter((p) => !p.isNodeRedNode).length);

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ── 下发 ────────────────────────────────────────────────

const showApply = ref(false);
const applying = ref(false);
const applyErr = ref('');
const applyTargets = ref<string[]>([]);

const applyTargetsLoading = ref(false);
let applyLoadGeneration = 0;
async function loadApplyTargets() {
  const ticket = ++applyLoadGeneration;
  applyTargetsLoading.value = true;
  applyErr.value = '';
  const loaded = await pageData.instances.refresh(true);
  if (ticket !== applyLoadGeneration) return;
  if (loaded) applyTargets.value = instances.value.map((i) => i.id);
  else applyErr.value = pageData.instances.state.error;
  applyTargetsLoading.value = false;
}

function openApply() {
  applyTargets.value = [];
  showApply.value = true;
  void loadApplyTargets();
}

function toggleTarget(id: string, checked: boolean) {
  applyTargets.value = checked
    ? [...applyTargets.value, id]
    : applyTargets.value.filter((x) => x !== id);
}

async function confirmApply() {
  applying.value = true;
  applyErr.value = '';
  try {
    const { results } = await api.applyNodePolicy(applyTargets.value);
    showApply.value = false;
    await refresh(true);
    const failed = results.filter((r) => !r.ok);
    const restarted = results.filter((r) => r.ok && r.restarted).length;
    if (failed.length === 0) {
      message.success(t('nodes.apply.done', { total: results.length, restarted }));
    } else {
      // 部分失败必须说清是**哪几台**：没生效的那几台还挂着旧白名单
      message.warning(
        t('nodes.apply.partial', {
          total: results.length,
          failed: failed.length,
          details: failed.map((r) => t('nodes.apply.failedItem', { name: nameOf(r.instanceId), error: r.error }))
            .join(t('nodes.separator')),
        }),
        { duration: 15000 },
      );
    }
  } catch (e) {
    applyErr.value = e instanceof ApiError ? e.message : t('nodes.apply.failed');
  } finally {
    applying.value = false;
  }
}

// ── 台账 ────────────────────────────────────────────────

const COMPLIANCE: Record<NodeCompliance, { text: Key; type: 'default' | 'success' | 'warning' | 'info' }> = {
  builtin: { text: 'nodes.inventory.compliance.builtin', type: 'default' },
  platform: { text: 'nodes.inventory.compliance.platform', type: 'info' },
  approved: { text: 'nodes.inventory.compliance.approved', type: 'success' },
  unapproved: { text: 'nodes.inventory.compliance.unapproved', type: 'warning' },
};

const INVENTORY_SOURCE: Record<NodeInventorySource, Key> = {
  builtin: 'nodes.inventory.sourceKind.builtin', raw: 'nodes.inventory.sourceKind.raw', npm: 'nodes.inventory.sourceKind.npm',
  mixed: 'nodes.inventory.sourceKind.mixed', unknown: 'nodes.inventory.sourceKind.unknown',
};

const INVENTORY_HEALTH: Record<NodeInventoryHealth, Key> = {
  healthy: 'nodes.inventory.health.healthy', conflict: 'nodes.inventory.health.conflict', failed: 'nodes.inventory.health.failed',
};

function instanceInventory(instanceId: string): InstanceInventory | undefined {
  return inventory.value.find((item) => item.instanceId === instanceId);
}

/** 未批准的排在最前 —— 这一页要人看见的就是它们 */
function sortedModules(inv: InstanceInventory): InventoryItem[] {
  const rank = (m: InventoryItem) => (m.compliance === 'unapproved' ? 0 : 1);
  return [...inv.modules].sort((a, b) => rank(a) - rank(b) || a.module.localeCompare(b.module));
}

const totalUnapproved = computed(() =>
  inventory.value.reduce((n, i) => n + i.unapproved, 0));

watch(section, () => { void refresh(); });
onMounted(() => {
  // 从模板部署窗口过来时直接打开批准对话框
  const wanted = route.query['approve'];
  void loadPermissions().then(() => { if (typeof wanted === 'string' && wanted && manage.value) openApprove(wanted); });
  void refresh();
});
onUnmounted(() => {
  pageData.dispose();
  ++applyLoadGeneration;
  if (searchTimer) clearTimeout(searchTimer);
});
</script>

<template>
  <div class="page">
    <div class="bar">
      <div>
        <h2>{{ t('nodes.title') }}</h2>
      </div>
      <NSpace>
        <RefreshButton :loading="loading" :label="t('nodes.refreshSection', { section: sectionLabel })" @click="refresh()" />
        <NButton v-if="manage" type="primary" size="small"
                 :loading="applyTargetsLoading" @click="openApply">{{ t('nodes.applyToInstances') }}</NButton>
      </NSpace>
    </div>

    <NAlert v-if="loadError" type="error" :bordered="false">
      {{ t(sectionStatus.loaded ? 'nodes.status.loadErrorKept' : 'nodes.status.loadErrorRetry', { error: loadError }) }}
      <span class="retry"><RefreshButton size="tiny" :label="t('common.retry')" :loading="loading" @click="refresh()" /></span>
    </NAlert>

    <NAlert v-if="(section === 'inventory' || section === 'platform') && totalUnapproved > 0" type="warning" :bordered="false" class="drift">
      <b>{{ t('nodes.drift.title', { count: totalUnapproved }) }}</b>
      {{ t('nodes.drift.body') }}
    </NAlert>

    <NRadioGroup v-model:value="section" size="small">
      <NRadioButton v-for="s in SECTIONS" :key="s" :value="s" :label="sectionName(s)" />
    </NRadioGroup>

    <p class="refresh-status" role="status" aria-live="polite">
      <template v-if="loading">{{ t(sectionStatus.loaded ? 'nodes.status.refreshing' : 'nodes.status.loading', { section: sectionLabel }) }}</template>
      <template v-else-if="loadError">{{ t('nodes.status.incomplete', { section: sectionLabel }) }}</template>
      <template v-else-if="lastUpdated">{{ t('nodes.status.updated', { section: sectionLabel, time: lastUpdated }) }}</template>
      <span v-if="lastUpdated && (loading || loadError)"> · {{ t('nodes.status.lastRead', { time: lastUpdated }) }}</span>
    </p>

    <NSpin :show="loading && !sectionStatus.loaded">
      <!-- ── 平台节点迁移 ───────────────────────────────── -->
      <section v-if="section === 'platform'" class="sec">
        <div class="sh">
          <p class="lead">
            {{ t('nodes.platform.leadIntro') }}
            <b>{{ t('nodes.platform.leadWarning') }}</b>
            {{ t('nodes.platform.leadNote') }}
          </p>
        </div>

        <NAlert type="info" :bordered="false">
          <b>{{ t('nodes.platform.externalTitle') }}</b>
          <I18nText k="nodes.platform.externalBody">
            <template #flowLibrary><a href="https://flows.nodered.org/node/@mqttsnet/thinglinks-edge-nodes"
               target="_blank" rel="noreferrer">{{ t('nodes.platform.flowLibraryLink') }}</a></template>
            <template #catalogue><a href="https://catalogue.nodered.org/catalogue.json"
               target="_blank" rel="noreferrer">{{ t('nodes.platform.catalogueLink') }}</a></template>
          </I18nText>
        </NAlert>

        <NEmpty v-if="instances.length === 0 && sectionStatus.ready" class="empty" :description="t('nodes.noInstances')" />

        <NCard v-for="item in instances" :key="item.id" class="card" :bordered="false">
          <div class="th">
            <div class="tn">
              <span class="name">{{ item.name }}</span>
              <NTag size="small" :bordered="false" class="mono">{{ item.id }}</NTag>
              <NTag v-if="migrations[item.id] && !migrationLoading && !migrationLoadErrors[item.id] && !pageData.migrations.state.error" size="small" :bordered="false"
                    :type="migrations[item.id]!.phase === 'committed' ? 'success'
                      : ['manual_required', 'rolled_back_dirty'].includes(migrations[item.id]!.phase)
                        ? 'warning' : 'info'">
                {{ t(MIGRATION_PHASE[migrations[item.id]!.phase]) }}
              </NTag>
              <NTag v-else size="small" :bordered="false" type="default">
                {{ migrationLoading ? t('nodes.platform.readingStatus') : t('nodes.platform.statusUnavailable') }}
              </NTag>
            </div>
            <NPopconfirm v-if="canOperate(item.id)" @positive-click="startPlatformMigration(item.id)">
              <template #trigger>
                <NButton size="tiny" type="primary" :loading="migrationBusy[item.id] === true"
                         :disabled="migrationBusy[item.id] === true || !canStartMigration(item.id)">
                  {{ t('nodes.platform.migrate') }}
                </NButton>
              </template>
              {{ t('nodes.platform.confirm', { name: item.name }) }}
            </NPopconfirm>
          </div>

          <NAlert v-if="migrationLoadErrors[item.id]" type="warning" :bordered="false" class="warn">
            <b>{{ t('nodes.platform.loadErrorTitle') }}</b>{{ t('nodes.platform.loadErrorBody', { error: migrationLoadErrors[item.id]! }) }}
          </NAlert>
          <NAlert v-if="migrationActionErrors[item.id]" type="error" :bordered="false" class="warn">
            {{ migrationActionErrors[item.id] }}
          </NAlert>
          <NAlert v-if="migrations[item.id] && migrations[item.id]!.error !== 'none'"
                  type="warning" :bordered="false" class="warn">
            <b>{{ t('nodes.platform.controlledErrorTitle') }}</b>{{ t('nodes.platform.controlledErrorBody', { label: t(MIGRATION_ERROR[migrations[item.id]!.error]), code: migrations[item.id]!.error }) }}
            <span v-if="migrations[item.id]!.phase === 'manual_required' || migrations[item.id]!.phase === 'rolled_back_dirty'">
              {{ t('nodes.platform.manualNote') }}
            </span>
          </NAlert>

          <div class="platform-state">
            <span><b>{{ t('nodes.platform.cacheLabel') }}</b>{{ !resourceReady(pageData.store) ? t('nodes.platform.pendingConfirm') : t(platformState(item.id).cached ? 'nodes.platform.cached' : 'nodes.platform.notCached', { version: PLATFORM_VERSION }) }}</span>
            <span><b>{{ t('nodes.platform.approvalLabel') }}</b>{{ !resourceReady(pageData.catalog) ? t('nodes.platform.pendingConfirm') : t(platformState(item.id).approved ? 'nodes.platform.approved' : 'nodes.platform.notApproved') }}</span>
            <span><b>{{ t('nodes.platform.installLabel') }}</b>{{ !pageData.inventoryEvidence(item.id).available ? t('nodes.platform.inventoryUnknown') : t(platformState(item.id).installed ? 'nodes.platform.installed' : 'nodes.platform.notInstalled') }}</span>
            <span><b>{{ t('nodes.platform.activationLabel') }}</b>{{ !pageData.inventoryEvidence(item.id).available ? t('nodes.platform.inventoryUnknown') : t(platformState(item.id).active ? 'nodes.platform.active' : 'nodes.platform.notActive') }}</span>
          </div>
          <NAlert v-if="!pageData.inventory.state.loading && !pageData.inventoryEvidence(item.id).available"
                  type="warning" :bordered="false" class="warn">
            {{ pageData.inventoryEvidence(item.id).reason }}
          </NAlert>
          <div v-if="pageData.inventoryEvidence(item.id).available && (platformState(item.id).source || platformState(item.id).health
                       || platformState(item.id).errors.length || instanceInventory(item.id)?.health)" class="meta">
            <span v-if="platformState(item.id).source">
              {{ t('nodes.platform.moduleSource', { source: t(INVENTORY_SOURCE[platformState(item.id).source!]) }) }}
            </span>
            <span>{{ t('nodes.platform.managerHealth', { health: platformState(item.id).health ?? t('nodes.platform.oldManager') }) }}</span>
            <span v-if="instanceInventory(item.id)?.health">
              {{ t('nodes.platform.instanceHealth', { health: t(INVENTORY_HEALTH[instanceInventory(item.id)!.health!]) }) }}
            </span>
            <span v-if="platformState(item.id).errors.length">{{ t('nodes.platform.loadEvidence', { errors: platformState(item.id).errors.join(t('nodes.separator')) }) }}</span>
          </div>
          <NAlert v-if="pageData.inventoryEvidence(item.id).available && instanceInventory(item.id)?.conflicts?.length" type="warning" :bordered="false" class="warn">
            <b>{{ t('nodes.platform.conflictsTitle') }}</b>
            <span v-for="conflict in instanceInventory(item.id)!.conflicts!" :key="conflict.type" class="conflict">
              {{ t('nodes.conflictItem', { type: conflict.type, owners: conflict.owners.join(t('common.listSeparator')) }) }}
            </span>
          </NAlert>
          <p v-if="migrations[item.id]" class="meta">
            {{ t(migrationLoading || migrationLoadErrors[item.id] || pageData.migrations.state.error ? 'nodes.platform.runtimeModeStale' : 'nodes.platform.runtimeMode',
                 { mode: t(migrations[item.id]!.runtimeMode === 'npm' ? 'nodes.platform.modeNpm' : 'nodes.platform.modeLegacy') }) }}
            <template v-if="migrations[item.id]!.platformVersion"> · {{ t('nodes.platform.platformVersion', { version: migrations[item.id]!.platformVersion }) }}</template>
          </p>
        </NCard>
      </section>

      <!-- ── 批准清单 ─────────────────────────────────── -->
      <section v-if="section === 'catalog'" class="sec">
        <div class="sh">
          <p class="lead">
            <I18nText k="nodes.catalog.lead">
              <template #allowed><b>{{ t('nodes.catalog.leadAllowed') }}</b></template>
              <template #mustApply><b>{{ t('nodes.catalog.leadMustApply') }}</b></template>
            </I18nText>
          </p>
          <NButton v-if="manage" size="tiny" secondary @click="openApprove()">{{ t('nodes.catalog.approveNew') }}</NButton>
        </div>

        <NEmpty v-if="entries.length === 0 && sectionStatus.ready" class="empty" :description="t('nodes.catalog.empty')">
          <template #extra>
            <p class="hint" style="max-width:460px">
              <I18nText k="nodes.catalog.emptyHint">
                <template #none><b>{{ t('nodes.catalog.emptyHintNone') }}</b></template>
              </I18nText>
            </p>
          </template>
        </NEmpty>

        <NCard v-for="e in entries" :key="e.module" class="card" :bordered="false">
          <div class="th">
            <div class="tn">
              <span class="name mono">{{ e.module }}</span>
              <NTag size="small" :bordered="false">
                {{ e.version ? e.version : t('nodes.catalog.anyVersion') }}
              </NTag>
              <NTag v-if="!e.inStore" size="small" :bordered="false" type="warning">
                {{ t('nodes.catalog.notInStore') }}
              </NTag>
            </div>
            <NPopconfirm v-if="manage" @positive-click="revoke(e.module)">
              <template #trigger><NButton size="tiny" secondary type="error">{{ t('nodes.catalog.revoke') }}</NButton></template>
              <div class="confirm">
                <p>{{ t('nodes.catalog.revokeConfirm', { module: e.module }) }}</p>
                <I18nText k="nodes.catalog.revokeNote" tag="p">
                  <template #kept><b>{{ t('nodes.catalog.revokeKept') }}</b></template>
                </I18nText>
              </div>
            </NPopconfirm>
          </div>

          <p v-if="e.note" class="desc">{{ e.note }}</p>

          <NAlert v-if="!e.inStore" type="warning" :bordered="false" class="warn">
            <b>{{ t('nodes.catalog.notInStoreTitle') }}</b>
            <I18nText k="nodes.catalog.notInStoreBody">
              <template #offline><b>{{ t('nodes.catalog.notInStoreOffline') }}</b></template>
            </I18nText>
          </NAlert>

          <div class="meta">
            <span>{{ t('nodes.catalog.approvedBy', { user: e.approvedBy, time: localTime(e.approvedAt) }) }}</span>
            <span v-if="e.storeVersions.length" class="mono">
              {{ t('nodes.catalog.storeVersions', { versions: e.storeVersions.join(t('common.listSeparator')) }) }}
            </span>
          </div>
        </NCard>
      </section>

      <!-- ── 离线包库 ─────────────────────────────────── -->
      <section v-if="section === 'store'" class="sec">
        <div class="sh">
          <p class="lead">
            <I18nText k="nodes.store.lead">
              <template #notEnough><b>{{ t('nodes.store.leadNotEnough') }}</b></template>
            </I18nText>
          </p>
          <div v-if="manage" class="file">
            <input type="file" accept=".tgz,application/gzip" multiple
                   :disabled="importing" @change="pickFiles">
            <FieldHelp>
              <p><I18nText k="nodes.store.helpPick">
                <template #npmPack><code>npm pack</code></template>
                <template #tgz><code>.tgz</code></template>
              </I18nText></p>
              <p><I18nText k="nodes.store.helpDeps">
                <template #must><b>{{ t('nodes.store.helpDepsMust') }}</b></template>
              </I18nText></p>
              <p><I18nText k="nodes.store.helpScript">
                <template #script><code>scripts/pack-nodes.sh</code></template>
                <template #closure><b>{{ t('nodes.store.helpScriptClosure') }}</b></template>
              </I18nText></p>
            </FieldHelp>
          </div>
        </div>

        <NSpin :show="importing">
          <div v-if="importReport.length" class="rep">
            <div v-for="r in importReport" :key="r.file" class="rrow">
              <span :class="['dot', r.ok ? 'ok' : 'bad']" />
              <span class="mono rf">{{ r.file }}</span>
              <span class="rd">{{ serverText(r.detail) }}</span>
            </div>
          </div>
        </NSpin>
        <NAlert v-if="importErr" type="error" :bordered="false">{{ importErr }}</NAlert>

        <NEmpty v-if="packages.length === 0 && !importing && sectionStatus.ready" class="empty" :description="t('nodes.store.empty')">
          <template #extra>
            <p class="hint" style="max-width:460px">
              <I18nText k="nodes.store.emptyHint">
                <template #mustImport><b>{{ t('nodes.store.emptyHintMustImport') }}</b></template>
                <template #script><code>scripts/pack-nodes.sh</code></template>
              </I18nText>
            </p>
          </template>
        </NEmpty>

        <div v-if="packages.length" class="filt">
          <NCheckbox v-model:checked="showDeps" size="small">
            {{ t('nodes.store.showDeps', { count: depCount }) }}
          </NCheckbox>
          <span class="hint mono">{{ storeRoot }}</span>
        </div>

        <NCard v-for="p in visiblePackages" :key="p.module" class="card" :bordered="false">
          <div class="th">
            <div class="tn">
              <span class="name mono">{{ p.module }}</span>
              <NTag size="small" :bordered="false">{{ p.latest }}</NTag>
              <NTag v-if="!p.isNodeRedNode" size="small" :bordered="false">{{ t('nodes.store.dependency') }}</NTag>
              <NTag v-if="p.approved" size="small" :bordered="false" type="success">{{ t('nodes.store.approved') }}</NTag>
              <NTag v-if="p.missingDeps.length" size="small" :bordered="false" type="error">
                {{ t('nodes.store.missingDepsTag') }}
              </NTag>
            </div>
            <NSpace :size="8">
              <NButton v-if="manage && p.isNodeRedNode && !p.approved" size="tiny" secondary
                       @click="openApprove(p.module, p.latest)">{{ t('nodes.store.approve') }}</NButton>
              <NPopconfirm v-if="manage" @positive-click="removePackage(p, p.latest)">
                <template #trigger>
                  <NButton size="tiny" secondary type="error">{{ t('nodes.store.deleteVersion', { version: p.latest }) }}</NButton>
                </template>
                {{ t('nodes.store.deleteConfirm', { pkg: `${p.module}@${p.latest}` }) }}
              </NPopconfirm>
            </NSpace>
          </div>

          <p v-if="p.description" class="desc">{{ p.description }}</p>

          <NAlert v-if="p.missingDeps.length" type="error" :bordered="false" class="warn">
            <b>{{ t('nodes.store.missingDepsTitle') }}</b>
            <span class="mono">{{ p.missingDeps.join(t('common.listSeparator')) }}</span>
            <br>
            <I18nText k="nodes.store.missingDepsBody">
              <template #script><code>scripts/pack-nodes.sh</code></template>
            </I18nText>
          </NAlert>

          <NAlert v-else-if="p.missingOptionalDeps.length" type="warning" :bordered="false" class="warn">
            <b>{{ t('nodes.store.missingOptionalTitle') }}</b>
            <span class="mono">{{ p.missingOptionalDeps.join(t('common.listSeparator')) }}</span>
            <br>
            <I18nText k="nodes.store.missingOptionalBody">
              <template #noError><b>{{ t('nodes.store.missingOptionalNoError') }}</b></template>
            </I18nText>
          </NAlert>

          <div class="meta">
            <span>{{ sizeText(p.size) }}</span>
            <span v-if="p.versions.length > 1" class="mono">{{ t('nodes.store.versions', { versions: p.versions.join(t('common.listSeparator')) }) }}</span>
            <span v-if="p.types.length" class="mono types">
              {{ t('nodes.store.types', { types: p.types.slice(0, 8).join(' ') })
              }}<template v-if="p.types.length > 8"> {{ t('nodes.store.typesMore', { count: p.types.length }) }}</template>
            </span>
          </div>
        </NCard>
      </section>

      <!-- ── 已装台账 ─────────────────────────────────── -->
      <section v-if="section === 'inventory'" class="sec">
        <p class="lead">
          {{ t('nodes.inventory.lead') }}
        </p>

        <NEmpty v-if="inventory.length === 0 && sectionStatus.ready" class="empty" :description="t('nodes.noInstances')" />

        <NCard v-for="inv in inventory" :key="inv.instanceId" class="card" :bordered="false">
          <div class="th">
            <div class="tn">
              <span class="name">{{ nameOf(inv.instanceId) }}</span>
              <NTag size="small" :bordered="false" class="mono">{{ inv.instanceId }}</NTag>
              <NTag v-if="inv.ok" size="small" :bordered="false">
                {{ t('nodes.inventory.modules', { count: inv.modules.length }) }}
              </NTag>
              <NTag v-if="inv.unapproved > 0" size="small" :bordered="false" type="warning">
                {{ t('nodes.inventory.unapproved', { count: inv.unapproved }) }}
              </NTag>
              <NTag v-if="inv.health" size="small" :bordered="false">
                {{ t(INVENTORY_HEALTH[inv.health]) }}
              </NTag>
            </div>
            <NButton v-if="inv.ok && canOperate(inv.instanceId)" size="tiny" secondary
                     @click="openInstall(inv.instanceId)">{{ t('nodes.inventory.install') }}</NButton>
          </div>

          <NAlert v-if="!inv.ok" type="info" :bordered="false" class="warn">
            <b>{{ t('nodes.inventory.unreadableTitle') }}</b>{{ serverText(inv.reason) }}
            <br>
            {{ t('nodes.inventory.unreadableNote') }}
          </NAlert>
          <NAlert v-if="inv.conflicts?.length" type="warning" :bordered="false" class="warn">
            <b>{{ t('nodes.inventory.conflictsTitle') }}</b>
            <span v-for="conflict in inv.conflicts" :key="conflict.type" class="conflict">
              {{ t('nodes.conflictItem', { type: conflict.type, owners: conflict.owners.join(t('common.listSeparator')) }) }}
            </span>
          </NAlert>

          <div v-else class="mods">
            <div v-for="m in sortedModules(inv)" :key="m.module"
                 :class="['mod', m.compliance === 'unapproved' ? 'alert' : '']">
              <span class="mono mname">{{ m.module }}</span>
              <span class="mono mver">{{ m.version }}</span>
              <NTag size="small" :bordered="false" :type="COMPLIANCE[m.compliance].type">
                {{ t(COMPLIANCE[m.compliance].text) }}
              </NTag>
              <span v-if="m.source" class="off">{{ t('nodes.inventory.source', { source: t(INVENTORY_SOURCE[m.source]) }) }}</span>
              <span v-if="m.health" class="off">{{ t('nodes.inventory.load', { health: t(INVENTORY_HEALTH[m.health]) }) }}</span>
              <NButton v-if="manage && m.compliance === 'unapproved'" size="tiny" secondary
                       @click="openApprove(m.module, m.version)">{{ t('nodes.inventory.approve') }}</NButton>
              <span v-if="!m.enabled" class="off">{{ t('nodes.inventory.someDisabled') }}</span>
            </div>
          </div>
        </NCard>
      </section>

      <!-- ── 节点源 ─────────────────────────────────── -->
      <section v-if="section === 'sources'" class="sec">
        <p class="lead">
          <I18nText k="nodes.sources.lead">
            <template #order><b>{{ t('nodes.sources.leadOrder') }}</b></template>
            <template #noRestart><b>{{ t('nodes.sources.leadNoRestart') }}</b></template>
          </I18nText>
        </p>

        <div v-if="manage" class="add-src">
          <NInput v-model:value="newSource.name" :placeholder="t('nodes.sources.namePlaceholder')"
                  style="max-width: 220px" />
          <NInput v-model:value="newSource.url" placeholder="https://registry.npmjs.org"
                  @keyup.enter="addSource" />
          <NButton size="small" type="primary" :loading="sourceBusy"
                   :disabled="!newSource.url.trim()" @click="addSource">{{ t('nodes.sources.add') }}</NButton>
        </div>

        <NEmpty v-if="sources.length === 0 && sectionStatus.ready"
                :description="t('nodes.sources.empty')" style="padding: 28px 0">
          <template #extra>
            <span class="muted">
              <I18nText k="nodes.sources.emptyHint">
                <template #url><code>https://registry.npmjs.org</code></template>
              </I18nText>
            </span>
          </template>
        </NEmpty>

        <table v-if="sources.length" class="tbl">
          <thead>
            <tr><th>{{ t('common.name') }}</th><th>{{ t('nodes.sources.url') }}</th><th>{{ t('common.status') }}</th><th>{{ t('nodes.sources.addedAt') }}</th><th v-if="manage"></th></tr>
          </thead>
          <tbody>
            <tr v-for="s in sources" :key="s.id" :class="{ off: !s.enabled }">
              <td>{{ s.name }}</td>
              <td class="mono">{{ s.url }}</td>
              <td>
                <NTag size="tiny" :type="s.enabled ? 'success' : 'default'">
                  {{ s.enabled ? t('nodes.sources.stateOn') : t('nodes.sources.stateOff') }}
                </NTag>
              </td>
              <td class="muted">{{ localTime(s.createdAt) }} · {{ s.createdBy }}</td>
              <td v-if="manage" class="r">
                <NButton size="tiny" quaternary @click="toggleSource(s)">
                  {{ s.enabled ? t('common.disable') : t('common.enable') }}
                </NButton>
                <NButton size="tiny" quaternary type="error" @click="dropSource(s)">{{ t('common.delete') }}</NButton>
              </td>
            </tr>
          </tbody>
        </table>

        <p class="hint">
          {{ t('nodes.sources.disableHint') }}
        </p>
      </section>

    </NSpin>

    <!-- 批准 -->
    <NModal v-model:show="showInstall" preset="card" style="max-width: 520px"
            :title="t('nodes.install.title', { name: nameOf(installTo) })">
      <NAlert type="info" :bordered="false" style="margin-bottom:14px">
        <I18nText k="nodes.install.intro">
          <template #allowlist><b>{{ t('nodes.install.introAllowlist') }}</b></template>
        </I18nText>
      </NAlert>

      <NAlert v-if="pageData.catalog.state.error" type="error" :bordered="false">
        {{ pageData.catalog.state.error }}
        <span class="retry"><RefreshButton :label="t('common.retry')" :loading="pageData.catalog.state.loading"
                                         @click="pageData.catalog.refresh()" /></span>
      </NAlert>
      <NForm label-placement="top">
        <NFormItem>
          <template #label>
            {{ t('nodes.install.packageName') }}
            <FieldHelp>
              <p><I18nText k="nodes.install.packageHelpApproved">
                <template #approved><b>{{ t('nodes.install.packageHelpApprovedWord') }}</b></template>
              </I18nText></p>
              <p><I18nText k="nodes.install.packageHelpOffline">
                <template #offline><b>{{ t('nodes.install.offlineInstallable') }}</b></template>
              </I18nText></p>
            </FieldHelp>
          </template>
          <NSelect v-model:value="installForm.module" :options="installOptions" :loading="pageData.catalog.state.loading"
                   :disabled="!resourceReady(pageData.catalog)" filterable tag clearable :placeholder="t('nodes.install.packagePlaceholder')" />
        </NFormItem>

        <NFormItem>
          <template #label>
            {{ t('nodes.install.version') }}
            <FieldHelp>
              <p><I18nText k="nodes.install.versionHelpLatest">
                <template #latest><b>{{ t('nodes.install.versionHelpLatestWord') }}</b></template>
              </I18nText></p>
              <p><I18nText k="nodes.install.versionHelpPin">
                <template #example><code>5.60.2</code></template>
              </I18nText></p>
            </FieldHelp>
          </template>
          <NSelect v-model:value="installForm.version" :options="[]"
                   filterable tag clearable :placeholder="t('nodes.install.versionPlaceholder')" />
        </NFormItem>

        <NAlert v-if="installErr" type="error" :bordered="false">{{ installErr }}</NAlert>
      </NForm>

      <template #footer>
        <NSpace justify="end">
          <NButton size="small" @click="showInstall = false">{{ t('common.cancel') }}</NButton>
          <NButton size="small" type="primary" :loading="installing"
                   :disabled="!resourceReady(pageData.catalog) || !installForm.module || !installForm.module.trim()"
                   @click="submitInstall">{{ t('nodes.install.submit') }}</NButton>
        </NSpace>
      </template>
    </NModal>

    <NModal v-model:show="showApprove" preset="card" :title="t('nodes.approve.title')" style="max-width: 620px">
      <NAlert type="info" :bordered="false" style="margin-bottom:14px">
        <I18nText k="nodes.approve.intro">
          <template #all><b>{{ t('nodes.approve.introAll') }}</b></template>
        </I18nText>
      </NAlert>

      <NForm label-placement="top">
        <NFormItem>
          <template #label>
            {{ t('nodes.approve.search') }}
            <FieldHelp>
              <p><I18nText k="nodes.approve.searchHelp">
                <template #sources><b>{{ t('nodes.sections.sources') }}</b></template>
                <template #keyword><code>node-red</code></template>
              </I18nText></p>
              <p>{{ t('nodes.approve.searchHelpName') }}</p>
            </FieldHelp>
          </template>
          <NInput :value="searchQ" :loading="searching" clearable
                  :placeholder="t('nodes.approve.searchPlaceholder')"
                  @update:value="onSearchInput" />
        </NFormItem>

        <NAlert v-if="!searchEnabled" type="warning" :bordered="false" style="margin-bottom:12px">
          {{ t('nodes.approve.searchDisabled', { reason: searchReason || t('nodes.approve.noSources') }) }}
        </NAlert>

        <div v-if="searchHits.length" class="hits">
          <div v-for="h in searchHits" :key="h.name" class="hit"
               :class="{ on: approveForm.module === h.name }" @click="pickHit(h)">
            <div class="hit-top">
              <b class="mono">{{ h.name }}</b>
              <span class="muted">{{ h.version }}</span>
              <span class="src">{{ h.source }}</span>
            </div>
            <div class="hit-desc">{{ h.description || t('nodes.approve.noDescription') }}</div>
            <div class="muted hit-date" v-if="h.date">{{ t('nodes.approve.lastPublished', { date: h.date.slice(0, 10) }) }}</div>
          </div>
        </div>

        <NFormItem>
          <template #label>
            {{ t('nodes.install.packageName') }}
            <FieldHelp>
              <p><I18nText k="nodes.approve.nameHelpFull">
                <template #example><code>node-red-contrib-modbus</code></template>
              </I18nText></p>
              <p><I18nText k="nodes.approve.nameHelpScope">
                <template #example><code>@flowfuse/node-red-dashboard</code></template>
              </I18nText></p>
              <p>{{ t('nodes.approve.nameHelpPick') }}</p>
            </FieldHelp>
          </template>
          <NInput v-model:value="approveForm.module" placeholder="node-red-contrib-modbus" @change="onModuleEntered" />
        </NFormItem>

        <NFormItem>
          <template #label>
            {{ t('nodes.install.version') }}
            <FieldHelp>
              <p><I18nText k="nodes.approve.versionHelpAny">
                <template #any><b>{{ t('nodes.approve.versionHelpAnyWord') }}</b></template>
              </I18nText></p>
              <p><I18nText k="nodes.approve.versionHelpPin">
                <template #offline><b>{{ t('nodes.install.offlineInstallable') }}</b></template>
              </I18nText></p>
              <p><I18nText k="nodes.approve.versionHelpRange">
                <template #a><code>5.x</code></template>
                <template #b><code>~5.60.0</code></template>
              </I18nText></p>
            </FieldHelp>
          </template>
          <NSelect v-model:value="approveForm.version" :options="versionOptions"
                   :loading="versionsBusy" filterable tag clearable
                   :placeholder="t('nodes.approve.versionPlaceholder')" />
          <template v-if="versionsErr" #feedback>
            <span class="muted">{{ versionsErr }}</span>
          </template>
        </NFormItem>

        <NFormItem>
          <template #label>
            {{ t('nodes.approve.note') }}
            <FieldHelp>
              <p><I18nText k="nodes.approve.noteHelpWhy">
                <template #why><b>{{ t('nodes.approve.noteHelpWhyWord') }}</b></template>
              </I18nText></p>
              <p>{{ t('nodes.approve.noteHelpExample') }}</p>
            </FieldHelp>
          </template>
          <NInput v-model:value="approveForm.note" type="textarea"
                  :autosize="{ minRows: 2, maxRows: 4 }" :placeholder="t('nodes.approve.notePlaceholder')" />
        </NFormItem>

        <NAlert v-if="approveForm.module.trim() && !approveForm.version && !versionsBusy" type="warning" :bordered="false" style="margin-bottom:12px">
          {{ t('nodes.approve.anyVersionWarning') }}
        </NAlert>
        <NAlert v-if="approveErr" type="error" :bordered="false">{{ approveErr }}</NAlert>
      </NForm>
      <template #footer>
        <NSpace justify="end">
          <NButton size="small" @click="showApprove = false">{{ t('common.cancel') }}</NButton>
          <NButton size="small" :loading="approving"
                   :disabled="approveForm.module.trim() === ''" @click="submitApprove(false)">
            {{ t('nodes.approve.approveOnly') }}
          </NButton>
          <NButton size="small" type="primary" :loading="approving"
                   :disabled="approveForm.module.trim() === ''" @click="submitApprove(true)">
            {{ t('nodes.approve.approveAndDownload') }}
          </NButton>
        </NSpace>
      </template>
    </NModal>

    <!-- 下发 -->
    <NModal v-model:show="showApply" preset="card" :title="t('nodes.apply.title')" style="max-width: 620px">
      <NAlert type="warning" :bordered="false" style="margin-bottom:14px">
        <b>{{ t('nodes.apply.warningTitle') }}</b>
        {{ t('nodes.apply.warningBody') }}
      </NAlert>

      <p class="hint" style="margin-bottom:10px">
        <I18nText k="nodes.apply.hint">
          <template #missed><b>{{ t('nodes.apply.hintMissed') }}</b></template>
        </I18nText>
      </p>

      <p v-if="applyTargetsLoading" class="hint" role="status">{{ t('nodes.apply.loadingTargets') }}</p>
      <NEmpty v-else-if="!applyErr && !instances.length" :description="t('nodes.apply.noTargets')" />
      <div v-if="!applyTargetsLoading && !applyErr" class="picks">
        <div v-for="i in instances" :key="i.id" class="pick">
          <NCheckbox :checked="applyTargets.includes(i.id)"
                     @update:checked="(v: boolean) => toggleTarget(i.id, v)">
            {{ i.name }}
          </NCheckbox>
          <span class="mono hint">{{ i.id }}</span>
          <span v-if="!i.running" class="hint">{{ t('nodes.apply.stoppedNote') }}</span>
        </div>
      </div>

      <NAlert v-if="applyErr" type="error" :bordered="false" style="margin-top:12px">
        {{ applyErr }}
        <span class="retry"><RefreshButton :label="t('common.retry')" :loading="applyTargetsLoading" @click="loadApplyTargets" /></span>
      </NAlert>

      <template #footer>
        <NSpace justify="end">
          <NButton size="small" @click="showApply = false">{{ t('common.cancel') }}</NButton>
          <NPopconfirm @positive-click="confirmApply">
            <template #trigger>
              <NButton size="small" type="primary" :loading="applying"
                       :disabled="applyTargetsLoading || !!applyErr || applyTargets.length === 0">
                {{ t('nodes.apply.submit', { count: applyTargets.length }) }}
              </NButton>
            </template>
            {{ t('nodes.apply.confirm') }}
          </NPopconfirm>
        </NSpace>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.confirm { max-width: 360px; }
.confirm p { margin: 0 0 6px; }
.page { display: flex; flex-direction: column; gap: 18px; }
.bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
h2 { margin: 0 0 4px; font-size: var(--fs-xl); }
.retry { display: inline-flex; margin-left: 12px; }
.refresh-status { margin: -6px 0; font-size: var(--fs-xs); color: var(--muted); min-height: 20px; }

.sec { display: flex; flex-direction: column; gap: 14px; padding-top: 4px; }
.sh { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.lead { margin: 0; font-size: var(--fs-sm); color: var(--text-2); line-height: 1.75; max-width: 720px; }

.card { border-radius: var(--r); box-shadow: var(--shadow); }
.th { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.tn { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.name { font-size: var(--fs-md); font-weight: 600; }
.desc { margin: 10px 0 0; font-size: var(--fs-sm); color: var(--text-2); line-height: 1.7; }
.meta {
  display: flex; gap: 18px; flex-wrap: wrap;
  margin-top: 10px; font-size: var(--fs-xs); color: var(--muted);
}
.types { max-width: 100%; overflow-wrap: anywhere; }
.warn { margin-top: 12px; line-height: 1.75; }
.drift { line-height: 1.75; }
.platform-state { display: grid; grid-template-columns: repeat(auto-fit, minmax(185px, 1fr));
  gap: 8px 16px; margin-top: 12px; font-size: var(--fs-xs); color: var(--text-2); }
.platform-state b { color: var(--text-1); }
.n-alert a { color: var(--primary); text-decoration: underline; }
.conflict { display: inline-block; margin-left: 8px; overflow-wrap: anywhere; }

.filt { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }

.file { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.file input { font-size: var(--fs-sm); }

.rep { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px;
  border: 1px solid var(--border); border-radius: var(--rs); }
.rrow { display: flex; align-items: baseline; gap: 10px; font-size: var(--fs-xs); flex-wrap: wrap; }
.dot { width: 6px; height: 6px; border-radius: 50%; flex: none; }
.dot.ok { background: var(--success); }
.dot.bad { background: var(--error); }
.rf { color: var(--text-2); }
.rd { color: var(--muted); overflow-wrap: anywhere; }

.mods { display: flex; flex-direction: column; gap: 2px; margin-top: 10px; }
.mod { display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  padding: 5px 8px; border-radius: var(--rs); font-size: var(--fs-xs); }
/* 未批准的那几行要一眼看见。用 inset 阴影而不是 border-left：
   加边框会把这一行的内容推开 2px，与其它行对不齐 */
.mod.alert { background: var(--grey100); box-shadow: inset 2px 0 0 var(--warning); }
.mname { font-weight: 500; }
.mver { color: var(--muted); }
.off { font-size: var(--fs-xs); color: var(--muted); }

.picks { display: flex; flex-direction: column; gap: 8px; }
.pick { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: var(--fs-sm); }

.empty { padding: 40px 0; }
.hint { font-size: var(--fs-xs); color: var(--muted); line-height: 1.7; margin: 0; }
/* 限定在正文内：scoped 样式会跟着插槽内容跑进 FieldHelp 的传送门（12 号文 5.1） */
.hint code, .lead code, .n-alert code { background: var(--grey100); padding: 1px 5px; border-radius: 4px; }

.add-src { display: flex; gap: 8px; align-items: center; margin-bottom: 14px; }
.tbl { width: 100%; border-collapse: collapse; font-size: var(--fs-sm); }
.tbl th { text-align: left; font-weight: 500; color: var(--text-3); padding: 6px 8px;
          border-bottom: 1px solid var(--border); }
.tbl td { padding: 8px; border-bottom: 1px solid var(--border-weak); }
.tbl tr.off td { opacity: .5; }
.hits { max-height: 230px; overflow-y: auto; margin: -4px 0 14px;
        border: 1px solid var(--border); border-radius: 6px; }
.hit { padding: 8px 10px; cursor: pointer; border-bottom: 1px solid var(--border-weak); }
.hit:last-child { border-bottom: none; }
.hit:hover { background: var(--hover); }
.hit.on { background: var(--primary-soft); }
.hit-top { display: flex; gap: 8px; align-items: baseline; }
.hit-top .src { margin-left: auto; font-size: var(--fs-xs); color: var(--text-3); }
.hit-desc { font-size: var(--fs-xs); color: var(--text-2); margin-top: 2px;
            overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hit-date { font-size: var(--fs-xs); margin-top: 2px; }
</style>
