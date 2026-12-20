import { formatTime, t, type Key } from '../../i18n/index.ts';
// 取值是后端的编码，不翻译；标签存键名，用到时再按当前语言取，切换语言后跟着变
const MODULES: Record<string, Key> = {
  instances: 'audit.modules.instances', editor: 'audit.modules.editor', flows: 'audit.modules.flows', nodes: 'audit.modules.nodes',
  cloud: 'audit.modules.cloud', commands: 'audit.modules.commands', security: 'audit.modules.security', users: 'audit.modules.users',
  settings: 'audit.modules.settings', backup: 'audit.modules.backup', diagnostics: 'audit.modules.diagnostics', agents: 'audit.modules.agents', alarms: 'audit.modules.alarms', other: 'audit.modules.other',
};
const STATES: Record<string, Key> = { running: 'audit.states.running', accepted: 'audit.states.accepted', ok: 'audit.states.ok', fail: 'audit.states.fail', unknown: 'audit.states.unknown' };
const SOURCES: Record<string, Key> = { console: 'audit.sources.console', editor: 'audit.sources.editor', cloud: 'audit.sources.cloud', system: 'audit.sources.system', legacy: 'audit.sources.legacy', agent: 'audit.sources.agent' };
const options = (table: Record<string, Key>) => Object.entries(table).map(([value, key]) => ({ value, label: t(key) }));
/** 下拉选项：在模板或 computed 里调用，标签随语言切换 */
export const moduleOptions = () => options(MODULES);
export const stateOptions = () => options(STATES);
export const sourceOptions = () => options(SOURCES);
const lookup = (table: Record<string, Key>, value: string) => Object.hasOwn(table, value) ? t(table[value]!) : value;
export const moduleLabel = (value: string) => lookup(MODULES, value);
export const resultLabel = (value: string) => lookup(STATES, value);
export const sourceLabel = (value: string) => lookup(SOURCES, value);
export const timeLabel = (value: string | null) => formatTime(value);
const actions: Record<string, Key> = {
  'flow-preview': 'audit.actions.flowPreview',
  'create-user': 'audit.actions.createUser', 'set-role': 'audit.actions.setRole', 'grant-instance': 'audit.actions.grantInstance', 'revoke-instance': 'audit.actions.revokeInstance',
  'disable-user': 'audit.actions.disableUser', 'enable-user': 'audit.actions.enableUser', 'reset-user-password': 'audit.actions.resetUserPassword',
  'totp-enable': 'audit.actions.totpEnable', 'totp-disable': 'audit.actions.totpDisable',
  login: 'audit.actions.login', logout: 'audit.actions.logout', 'login-2fa': 'audit.actions.login2fa', 'change-password': 'audit.actions.changePassword', settings: 'audit.actions.securitySettings',
  'data-policy-save': 'audit.actions.dataPolicySave', 'audit-policy-save': 'audit.actions.auditPolicySave', 'audit-export': 'audit.actions.auditExport',
  'audit-retention': 'audit.actions.auditRetention', 'start-instance': 'audit.actions.startInstance', 'stop-instance': 'audit.actions.stopInstance',
  'create-instance': 'audit.actions.createInstance', 'remove-instance': 'audit.actions.removeInstance', 'cloud-config': 'audit.actions.cloudConfig', 'template-apply': 'audit.actions.templateApply',
  'editor.post.flows': 'audit.actions.editorDeployFlows', 'editor.post.inject': 'audit.actions.editorInject', 'editor.post.nodes': 'audit.actions.editorInstallNodes',
  'editor.delete.nodes': 'audit.actions.editorRemoveNodes', 'editor.post.flow': 'audit.actions.editorAddFlow', 'editor.put.flow': 'audit.actions.editorUpdateFlow',
  'command-received': 'audit.actions.commandReceived', 'command-rejected': 'audit.actions.commandRejected', 'command-result': 'audit.actions.commandResult',
  'agent-token-create': 'audit.actions.agentTokenCreate', 'agent-token-revoke': 'audit.actions.agentTokenRevoke',
  'mcp.initialize': 'audit.actions.mcpInitialize', 'mcp.discover': 'audit.actions.mcpDiscover', 'mcp.tools/call': 'audit.actions.mcpToolCall',
  'mcp.resources/read': 'audit.actions.mcpResourceRead', 'mcp.auth-rejected': 'audit.actions.mcpAuthRejected',
  'mcp.prompts/get': 'audit.actions.mcpPromptGet', 'mcp.completion/complete': 'audit.actions.mcpCompletion',
  'point-rule-create': 'audit.actions.pointRuleCreate', 'point-rule-update': 'audit.actions.pointRuleUpdate', 'point-rule-delete': 'audit.actions.pointRuleDelete',
  'point-rule-relearn': 'audit.actions.pointRuleRelearn', 'point-rule-anomaly-bulk': 'audit.actions.pointRuleAnomalyBulk',
  'point-alarm-ack': 'audit.actions.pointAlarmAck', 'point-alarm-suppress': 'audit.actions.pointAlarmSuppress',
  'alarm-webhook-update': 'audit.actions.alarmWebhookUpdate', 'alarm-webhook-test': 'audit.actions.alarmWebhookTest',
  'device-identity-grant': 'audit.actions.deviceIdentityGrant', 'device-identity-revoke': 'audit.actions.deviceIdentityRevoke',
};
const routeActions: Array<[RegExp, Key]> = [
  [/^POST \/api\/users$/, 'audit.actions.createUser'], [/\/users\/:username\/role$/, 'audit.actions.setRole'],
  [/\/start$/, 'audit.actions.startInstance'], [/\/stop$/, 'audit.actions.stopInstance'], [/\/flows$/, 'audit.actions.deployFlows'], [/\/settings$/, 'audit.actions.securitySettings'],
  [/\/system\/data-policy$/, 'audit.actions.dataPolicySave'], [/\/system\/alerts\/config$/, 'audit.actions.alertPolicySave'],
  [/\/audit\/policy$/, 'audit.actions.auditPolicySave'], [/\/audit\/export$/, 'audit.actions.auditExport'],
  [/^POST \/api\/alarms\/rules\/:id\/relearn$/, 'audit.actions.pointRuleRelearn'], [/^POST \/api\/alarms\/anomaly\/enable$/, 'audit.actions.pointRuleAnomalyBulk'],
  [/^PUT \/api\/device-identities\//, 'audit.actions.deviceIdentityGrant'], [/^DELETE \/api\/device-identities\//, 'audit.actions.deviceIdentityRevoke'],
  [/\/cloud$/, 'audit.actions.cloudConfig'], [/\/backup$/, 'audit.actions.downloadBackup'], [/\/logout$/, 'audit.actions.logout'],
];
export function actionLabel(value: string): string {
  if (Object.hasOwn(actions, value)) return t(actions[value]!);
  const key = routeActions.find(([pattern]) => pattern.test(value))?.[1];
  return key ? t(key) : value;
}
const fieldLabels: Record<string, Key> = { sessionIdleMin: 'audit.fields.sessionIdleMin', loginMaxFailures: 'audit.fields.loginMaxFailures', loginLockMin: 'audit.fields.loginLockMin', require2fa: 'audit.fields.require2fa', historyMaxRows: 'audit.fields.historyMaxRows', historyMinGapSec: 'audit.fields.historyMinGapSec', spoolMaxBytes: 'audit.fields.spoolMaxBytes', spoolFullPolicy: 'audit.fields.spoolFullPolicy', replayRatePerSec: 'audit.fields.replayRatePerSec', retentionDays: 'audit.fields.retentionDays', maxRows: 'audit.fields.maxRows', enabled: 'audit.fields.enabled' };
export function changesFrom(detail: string): Array<{ field: string; before: string; after: string }> {
  let parsed: unknown; try { parsed = JSON.parse(detail); } catch { return []; }
  if (!parsed || typeof parsed !== 'object' || !('before' in parsed) || !('after' in parsed)) return [];
  const changes: Array<{ field: string; before: string; after: string }> = [];
  const display = (value: unknown) => value === undefined ? t('audit.values.unset') : typeof value === 'boolean' ? t(value ? 'audit.values.on' : 'audit.values.off') : typeof value === 'string' ? value : JSON.stringify(value);
  const walk = (before: unknown, after: unknown, path: string, depth: number) => {
    if (JSON.stringify(before) === JSON.stringify(after) || changes.length >= 100) return;
    if (depth < 4 && before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (['revision', 'updatedAt', 'updatedBy'].includes(key)) continue;
        walk(Object.hasOwn(before, key) ? (before as Record<string, unknown>)[key] : undefined,
          Object.hasOwn(after, key) ? (after as Record<string, unknown>)[key] : undefined, path ? `${path}.${key}` : key, depth + 1);
      }
    } else changes.push({ field: Object.hasOwn(fieldLabels, path) ? t(fieldLabels[path]!) : path, before: display(before), after: display(after) });
  };
  walk(parsed.before, parsed.after, '', 0); return changes;
}

export function sensitiveChangesFrom(detail: string): string[] {
  try { const value = JSON.parse(detail)?.sensitiveChanges as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 100) : [];
  } catch { return []; }
}
