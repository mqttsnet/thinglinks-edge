<script setup lang="ts">
/**
 * Agent 接入：给 AI 助手（MCP 客户端）签发只读令牌。
 *
 * 一页放两件事：Agent 该连哪里、怎么认证（连接方式），以及谁拿着什么令牌（令牌表）。
 * 明文令牌只在签发那一刻显示一次；列表里永远只有元数据。
 * 页面按 agent:manage 收起只是导航体验，真正的判权在 Manager。
 */
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  NAlert, NButton, NCheckbox, NCheckboxGroup, NEmpty, NForm, NFormItem, NInput, NInputNumber, NModal, NSelect, NSpin, NTag,
  useDialog, useMessage,
} from 'naive-ui';
import { api, ApiError } from '../../api/client';
import type { Instance } from '../../api/types';
import { agentsApi, type AgentScope, type AgentTokenRecord } from '../../api/agents-api';
import FieldHelp from '../../components/FieldHelp.vue';
import { formatTime, t, type Key } from '../../i18n/index.ts';
import {
  EXPIRY_CHOICES, claudeCodeCommand, clientConfig, expiryAt, issueProblem, tokenStatus,
  type ExpiryChoice, type IssueProblem, type TokenStatus,
} from './agent-tokens.ts';

const router = useRouter();
const message = useMessage();
const dialog = useDialog();

const items = ref<AgentTokenRecord[]>([]);
const scopes = ref<AgentScope[]>([]);
const endpoint = ref('');
const instances = ref<Instance[]>([]);
const loading = ref(true);
const error = ref('');

const SCOPE_KEYS: Record<AgentScope, { label: Key; hint: Key }> = {
  'field:read': { label: 'agents.scopes.fieldRead', hint: 'agents.scopes.fieldReadHint' },
  'health:read': { label: 'agents.scopes.healthRead', hint: 'agents.scopes.healthReadHint' },
  'alerts:read': { label: 'agents.scopes.alertsRead', hint: 'agents.scopes.alertsReadHint' },
};
const scopeLabel = (scope: string) => Object.hasOwn(SCOPE_KEYS, scope) ? t(SCOPE_KEYS[scope as AgentScope].label) : scope;
const STATUS_KEYS: Record<TokenStatus, Key> = { active: 'agents.status.active', expired: 'agents.status.expired', revoked: 'agents.status.revoked' };
const STATUS_TAG: Record<TokenStatus, 'success' | 'warning' | 'default'> = { active: 'success', expired: 'warning', revoked: 'default' };
const EXPIRY_KEYS: Record<ExpiryChoice, Key> = {
  '30d': 'agents.form.expiry30d', '90d': 'agents.form.expiry90d', '365d': 'agents.form.expiry365d', never: 'agents.form.expiryNever',
};
const PROBLEM_KEYS: Record<IssueProblem, Key> = {
  name: 'agents.form.problems.name', scopes: 'agents.form.problems.scopes',
  instances: 'agents.form.problems.instances', rate: 'agents.form.problems.rate',
};

const names = computed(() => new Map(instances.value.map((i) => [i.id, i.name])));
const instanceOptions = computed(() => instances.value.map((i) => ({ label: `${i.name} (${i.id})`, value: i.id })));
const expiryOptions = computed(() => EXPIRY_CHOICES.map((value) => ({ value, label: t(EXPIRY_KEYS[value]) })));
/** 有效的排前面；同一状态内新签发的在前 */
const rows = computed(() => {
  const now = Date.now();
  return items.value
    .map((record) => ({ record, status: tokenStatus(record, now) }))
    .sort((a, b) => Number(a.status !== 'active') - Number(b.status !== 'active') || b.record.createdAt.localeCompare(a.record.createdAt));
});

async function load() {
  error.value = '';
  const [tokens, list] = await Promise.allSettled([agentsApi.list(), api.instances()]);
  if (tokens.status === 'fulfilled') {
    items.value = tokens.value.items; scopes.value = tokens.value.scopes; endpoint.value = tokens.value.endpoint;
  } else {
    const e = tokens.reason;
    if (e instanceof ApiError && e.status === 401) { await router.replace({ name: 'login', query: { redirect: '/agents' } }); return; }
    error.value = e instanceof Error ? e.message : t('agents.tokens.loadFailed');
  }
  // 实例列表只用来显示名称和填表；读不到时令牌表照样能看能吊销
  if (list.status === 'fulfilled') instances.value = list.value.instances;
  loading.value = false;
}

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); message.success(t('agents.toast.copied')); }
  catch { message.warning(t('agents.toast.copyBlocked')); }
}

// ── 签发 ─────────────────────────────────────────────────
const showIssue = ref(false);
const submitting = ref(false);
const form = ref({ name: '', scopes: ['field:read'] as string[], instanceIds: [] as string[], ratePerMinute: 60 as number | null, expiry: '90d' as ExpiryChoice });
const issued = ref<{ token: string; name: string } | null>(null);

function openIssue() {
  form.value = { name: '', scopes: ['field:read'], instanceIds: [], ratePerMinute: 60, expiry: '90d' };
  showIssue.value = true;
}

async function submitIssue() {
  const problem = issueProblem(form.value);
  if (problem) { message.warning(t(PROBLEM_KEYS[problem])); return; }
  submitting.value = true;
  try {
    const { token, record } = await agentsApi.issue({
      name: form.value.name.trim(), scopes: form.value.scopes as AgentScope[], instanceIds: form.value.instanceIds,
      ratePerMinute: form.value.ratePerMinute!, expiresAt: expiryAt(form.value.expiry),
    });
    showIssue.value = false;
    issued.value = { token, name: record.name };
    await load();
  } catch (e) {
    message.error(e instanceof ApiError ? e.message : t('agents.toast.issueFailed'));
  } finally { submitting.value = false; }
}

// ── 吊销 ─────────────────────────────────────────────────
function confirmRevoke(record: AgentTokenRecord) {
  dialog.warning({
    title: t('agents.revoke.title', { name: record.name }),
    content: t('agents.revoke.content'),
    positiveText: t('agents.tokens.revoke'), negativeText: t('common.cancel'),
    onPositiveClick: async () => {
      try { await agentsApi.revoke(record.id); message.success(t('agents.toast.revoked')); await load(); }
      catch (e) { message.error(e instanceof ApiError ? e.message : t('agents.toast.revokeFailed')); }
    },
  });
}

onMounted(() => { void load(); });
</script>

<template>
  <div class="page">
    <div class="bar">
      <div>
        <h2>{{ t('agents.title') }}</h2>
        <p class="intro">{{ t('agents.intro') }}</p>
      </div>
      <NButton text type="primary" @click="router.push({ name: 'audit', query: { source: 'agent' } })">{{ t('agents.viewAudit') }}</NButton>
    </div>

    <NAlert v-if="error" type="error" :bordered="false">{{ error }}</NAlert>

    <div class="card">
      <div class="ch"><h3>{{ t('agents.connect.title') }}</h3></div>
      <dl class="conn">
        <dt>{{ t('agents.connect.endpoint') }}</dt>
        <dd class="endpoint">
          <code class="mono">{{ endpoint || '—' }}</code>
          <NButton v-if="endpoint" size="tiny" @click="copy(endpoint)">{{ t('agents.connect.copyEndpoint') }}</NButton>
        </dd>
        <dt>{{ t('agents.connect.transport') }}</dt><dd>{{ t('agents.connect.transportValue') }}</dd>
        <dt>{{ t('agents.connect.auth') }}</dt><dd>{{ t('agents.connect.authValue') }}</dd>
      </dl>
      <ul class="notes">
        <li>{{ t('agents.connect.readOnly') }}</li>
        <li>{{ t('agents.connect.boundary') }}</li>
        <li>{{ t('agents.connect.network') }}</li>
      </ul>
    </div>

    <div class="card">
      <div class="ch">
        <h3>{{ t('agents.tokens.title') }}</h3>
        <NButton size="small" type="primary" class="ch-action" :disabled="loading" @click="openIssue">{{ t('agents.tokens.issue') }}</NButton>
      </div>
      <NSpin :show="loading">
        <NEmpty v-if="!loading && !rows.length" :description="t('agents.tokens.empty')" style="padding: 32px 0" />
        <div v-else-if="rows.length" class="table-scroll">
          <table>
            <thead>
              <tr>
                <th>{{ t('agents.tokens.name') }}</th><th>{{ t('agents.tokens.scopes') }}</th><th>{{ t('agents.tokens.instances') }}</th>
                <th>{{ t('agents.tokens.rate') }}</th><th>{{ t('agents.tokens.created') }}</th><th>{{ t('agents.tokens.lastUsed') }}</th>
                <th>{{ t('agents.tokens.expires') }}</th><th>{{ t('agents.tokens.status') }}</th><th />
              </tr>
            </thead>
            <tbody>
              <tr v-for="{ record, status } in rows" :key="record.id" :class="{ off: status !== 'active' }">
                <td><span class="mono nm">{{ record.name }}</span></td>
                <td><div class="tags"><NTag v-for="s in record.scopes" :key="s" size="small" :bordered="false">{{ scopeLabel(s) }}</NTag></div></td>
                <td class="ids">
                  <span v-for="id in record.instanceIds" :key="id" class="mono" :title="names.get(id) ?? id">{{ id }}</span>
                </td>
                <td>{{ t('agents.tokens.ratePerMinute', { count: record.ratePerMinute }) }}</td>
                <td>{{ t('agents.tokens.createdMeta', { user: record.createdBy, time: formatTime(record.createdAt) }) }}</td>
                <td>{{ record.lastUsedAt ? formatTime(record.lastUsedAt) : t('agents.tokens.neverUsed') }}</td>
                <td>{{ record.expiresAt ? formatTime(record.expiresAt) : t('agents.tokens.never') }}</td>
                <td>
                  <NTag size="small" :type="STATUS_TAG[status]">{{ t(STATUS_KEYS[status]) }}</NTag>
                  <small v-if="record.revokedAt">{{ t('agents.tokens.revokedMeta', { user: record.revokedBy ?? '—', time: formatTime(record.revokedAt) }) }}</small>
                </td>
                <td class="ops">
                  <NButton v-if="status !== 'revoked'" size="tiny" type="error" secondary @click="confirmRevoke(record)">{{ t('agents.tokens.revoke') }}</NButton>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </NSpin>
    </div>

    <!-- 签发 -->
    <NModal v-model:show="showIssue" preset="card" :title="t('agents.form.title')" style="width: 600px">
      <NAlert v-if="!instances.length" type="warning" :bordered="false" size="small" style="margin-bottom: 12px">{{ t('agents.form.noInstances') }}</NAlert>
      <NForm label-placement="top" size="small" @submit.prevent="submitIssue">
        <NFormItem>
          <template #label>
            {{ t('agents.form.name') }}
            <FieldHelp><p>{{ t('agents.form.nameHelp') }}</p></FieldHelp>
          </template>
          <NInput v-model:value="form.name" class="mono" maxlength="64" :placeholder="t('agents.form.namePlaceholder')" />
        </NFormItem>
        <NFormItem :label="t('agents.form.scopes')">
          <NCheckboxGroup v-model:value="form.scopes">
            <div class="scopes">
              <NCheckbox v-for="s in scopes" :key="s" :value="s">
                <span class="scope-label">{{ scopeLabel(s) }}</span>
                <span class="scope-hint">{{ Object.hasOwn(SCOPE_KEYS, s) ? t(SCOPE_KEYS[s].hint) : '' }}</span>
              </NCheckbox>
            </div>
          </NCheckboxGroup>
        </NFormItem>
        <NFormItem :label="t('agents.form.instances')">
          <NSelect v-model:value="form.instanceIds" multiple filterable :options="instanceOptions" :placeholder="t('agents.form.instancesPlaceholder')" />
        </NFormItem>
        <div class="two">
          <NFormItem>
            <template #label>
              {{ t('agents.form.rate') }}
              <FieldHelp><p>{{ t('agents.form.rateHelp') }}</p></FieldHelp>
            </template>
            <NInputNumber v-model:value="form.ratePerMinute" :min="1" :max="600" :precision="0" style="width: 100%" />
          </NFormItem>
          <NFormItem :label="t('agents.form.expiry')">
            <NSelect v-model:value="form.expiry" :options="expiryOptions" />
          </NFormItem>
        </div>
      </NForm>
      <template #footer>
        <div class="foot">
          <NButton size="small" @click="showIssue = false">{{ t('common.cancel') }}</NButton>
          <NButton size="small" type="primary" :loading="submitting" :disabled="!instances.length" @click="submitIssue">{{ t('agents.form.submit') }}</NButton>
        </div>
      </template>
    </NModal>

    <!-- 一次性显示令牌：不许点遮罩关掉，免得一失手就丢 -->
    <NModal :show="issued !== null" preset="card" :title="t('agents.issued.title')" style="width: 680px" :mask-closable="false"
            @update:show="(v) => { if (!v) issued = null; }">
      <template v-if="issued">
        <NAlert type="warning" :bordered="false" size="small" style="margin-bottom: 12px">{{ t('agents.issued.once') }}</NAlert>
        <div class="secret">
          <div class="secret-head"><span>{{ t('agents.issued.token') }}</span><NButton size="tiny" @click="copy(issued.token)">{{ t('common.copy') }}</NButton></div>
          <code class="mono">{{ issued.token }}</code>
        </div>
        <div class="secret">
          <div class="secret-head"><span>{{ t('agents.issued.claudeCode') }}</span><NButton size="tiny" @click="copy(claudeCodeCommand(endpoint, issued.token))">{{ t('common.copy') }}</NButton></div>
          <pre class="mono">{{ claudeCodeCommand(endpoint, issued.token) }}</pre>
        </div>
        <div class="secret">
          <div class="secret-head"><span>{{ t('agents.issued.genericConfig') }}</span><NButton size="tiny" @click="copy(clientConfig(endpoint, issued.token))">{{ t('common.copy') }}</NButton></div>
          <pre class="mono">{{ clientConfig(endpoint, issued.token) }}</pre>
        </div>
      </template>
      <template #footer>
        <div class="foot"><NButton size="small" type="primary" @click="issued = null">{{ t('agents.issued.ack') }}</NButton></div>
      </template>
    </NModal>
  </div>
</template>

<style scoped>
.page { display: flex; flex-direction: column; gap: 18px; }
.bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.bar h2 { margin: 0; font-size: var(--fs-xl); font-weight: 600; }
.intro { margin: 6px 0 0; color: var(--muted); font-size: var(--fs-sm); max-width: 760px; }
.card { background: var(--surface); border-radius: var(--r); box-shadow: var(--shadow); padding: 18px 20px; }
.ch { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
.ch h3 { margin: 0; font-size: var(--fs-lg); font-weight: 600; }
.ch-action { margin-left: auto; }
.conn { display: grid; grid-template-columns: max-content 1fr; gap: 8px 18px; margin: 0; font-size: var(--fs-sm); }
.conn dt { color: var(--muted); }
.conn dd { margin: 0; overflow-wrap: anywhere; }
.endpoint { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.notes { margin: 14px 0 0; padding-left: 18px; color: var(--text-2); font-size: var(--fs-xs); line-height: 1.7; }
.table-scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; min-width: 960px; font-size: var(--fs-sm); }
th, td { text-align: left; padding: 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
thead th { font-size: var(--fs-xs); font-weight: 600; color: var(--text-2); white-space: nowrap; }
tr.off td { color: var(--muted); }
.nm { font-weight: 600; }
.tags { display: flex; gap: 4px; flex-wrap: wrap; }
.ids { max-width: 220px; }
.ids span { display: inline-block; margin: 0 6px 2px 0; }
td small { display: block; margin-top: 4px; font-size: var(--fs-xs); color: var(--muted); }
.ops { text-align: right; white-space: nowrap; }
.scopes { display: flex; flex-direction: column; gap: 8px; }
.scope-label { font-weight: 600; margin-right: 8px; }
.scope-hint { color: var(--muted); font-size: var(--fs-xs); }
.two { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.foot { display: flex; justify-content: flex-end; gap: 8px; }
.secret { background: var(--grey100); border-radius: var(--rs); padding: 10px 12px; margin-bottom: 10px; }
.secret-head { display: flex; align-items: center; justify-content: space-between; font-size: var(--fs-xs); color: var(--text-2); margin-bottom: 6px; }
.secret code, .secret pre { display: block; margin: 0; font-size: var(--fs-sm); white-space: pre-wrap; word-break: break-all; }
@media (max-width: 560px) { .two { grid-template-columns: 1fr; } }
</style>
