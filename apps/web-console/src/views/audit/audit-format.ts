export const modules = [
  ['instances', '实例'], ['editor', 'Node-RED 编辑器'], ['flows', '流程与模板'], ['nodes', '节点管理'],
  ['cloud', '云连接'], ['commands', 'Cloud 命令'], ['security', '登录安全'], ['users', '用户与权限'],
  ['settings', '系统设置'], ['backup', '备份恢复'], ['diagnostics', '诊断'], ['other', '其他'],
].map(([value, label]) => ({ value: value!, label: label! }));
export const states = [ ['running', '执行中'], ['accepted', '已受理'], ['ok', '成功'], ['fail', '失败'], ['unknown', '结果未知'] ].map(([value, label]) => ({ value: value!, label: label! }));
export const sources = [ ['console', '控制台'], ['editor', 'Node-RED 编辑器'], ['cloud', 'Cloud'], ['system', '系统任务'], ['legacy', '历史记录'] ].map(([value, label]) => ({ value: value!, label: label! }));
const lookup = (options: typeof modules, value: string) => options.find(item => item.value === value)?.label ?? value;
export const moduleLabel = (value: string) => lookup(modules, value);
export const resultLabel = (value: string) => lookup(states, value);
export const sourceLabel = (value: string) => lookup(sources, value);
export const timeLabel = (value: string | null) => value ? new Date(value).toLocaleString() : '—';
const actions: Record<string, string> = {
  'flow-preview': '预检流程（未部署）',
  'create-user': '创建用户', 'set-role': '修改用户角色', 'grant-instance': '授予实例权限', 'revoke-instance': '撤销实例权限',
  'disable-user': '停用用户', 'enable-user': '启用用户', 'reset-user-password': '重置用户口令',
  'totp-enable': '开启两步验证', 'totp-disable': '关闭两步验证',
  login: '登录', logout: '登出', 'login-2fa': '两步验证登录', 'change-password': '修改口令', settings: '修改安全策略',
  'data-policy-save': '修改数据策略', 'audit-policy-save': '修改审计保留策略', 'audit-export': '导出审计日志',
  'audit-retention': '按策略清理过期记录', 'start-instance': '启动实例', 'stop-instance': '停止实例',
  'create-instance': '创建实例', 'remove-instance': '删除实例', 'cloud-config': '修改云连接', 'template-apply': '部署流程模板',
  'editor.post.flows': '编辑器部署流程', 'editor.post.inject': '编辑器触发节点', 'editor.post.nodes': '编辑器安装节点',
  'editor.delete.nodes': '编辑器删除节点', 'editor.post.flow': '编辑器新增流程', 'editor.put.flow': '编辑器修改流程',
  'command-received': '接收 Cloud 命令', 'command-result': '记录 Cloud 命令结果',
};
export function actionLabel(value: string): string {
  if (actions[value]) return actions[value];
  const routeActions: Array<[RegExp, string]> = [
    [/^POST \/api\/users$/, '创建用户'], [/\/users\/:username\/role$/, '修改用户角色'],
    [/\/start$/, '启动实例'], [/\/stop$/, '停止实例'], [/\/flows$/, '部署流程'], [/\/settings$/, '修改安全策略'],
    [/\/system\/data-policy$/, '修改数据策略'], [/\/system\/alerts\/config$/, '修改告警策略'],
    [/\/audit\/policy$/, '修改审计保留策略'], [/\/audit\/export$/, '导出审计日志'],
    [/\/cloud$/, '修改云连接'], [/\/backup$/, '下载备份'], [/\/logout$/, '登出'],
  ];
  return routeActions.find(([pattern]) => pattern.test(value))?.[1] ?? value;
}
const fieldLabels: Record<string, string> = { sessionIdleMin: '会话空闲上限', loginMaxFailures: '登录失败锁定次数', loginLockMin: '锁定时长', require2fa: '强制两步验证', historyMaxRows: '历史记录上限', historyMinGapSec: '恒定值记录间隔', spoolMaxBytes: '缓存容量', spoolFullPolicy: '缓存写满策略', replayRatePerSec: '补传速率', retentionDays: '保留天数', maxRows: '记录上限', enabled: '是否开启' };
export function changesFrom(detail: string): Array<{ field: string; before: string; after: string }> {
  let parsed: unknown; try { parsed = JSON.parse(detail); } catch { return []; }
  if (!parsed || typeof parsed !== 'object' || !('before' in parsed) || !('after' in parsed)) return [];
  const changes: Array<{ field: string; before: string; after: string }> = [];
  const display = (value: unknown) => value === undefined ? '未设置' : typeof value === 'boolean' ? value ? '开启' : '关闭' : typeof value === 'string' ? value : JSON.stringify(value);
  const walk = (before: unknown, after: unknown, path: string, depth: number) => {
    if (JSON.stringify(before) === JSON.stringify(after) || changes.length >= 100) return;
    if (depth < 4 && before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (['revision', 'updatedAt', 'updatedBy'].includes(key)) continue;
        walk(Object.hasOwn(before, key) ? (before as Record<string, unknown>)[key] : undefined,
          Object.hasOwn(after, key) ? (after as Record<string, unknown>)[key] : undefined, path ? `${path}.${key}` : key, depth + 1);
      }
    } else changes.push({ field: fieldLabels[path] ?? path, before: display(before), after: display(after) });
  };
  walk(parsed.before, parsed.after, '', 0); return changes;
}

export function sensitiveChangesFrom(detail: string): string[] {
  try { const value = JSON.parse(detail)?.sensitiveChanges as unknown;
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, 100) : [];
  } catch { return []; }
}
