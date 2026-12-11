import type { AuditItem } from './types.ts';
/** Excel must treat all fields as text, including attacker-controlled actor/target names. */
export function auditCsv(items: AuditItem[]): string {
  const cell = (value: unknown) => {
    let text = String(value ?? '');
    if (/^[\s]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  const rows: unknown[][] = [['时间', '操作人', '模块', '操作', '目标', '实例', '来源', '来源IP', '结果', 'HTTP状态', '操作ID', '详情']];
  for (const item of items) rows.push([item.at, item.actor, item.module, item.action, item.target, item.instanceId, item.source, item.ip, item.state, item.httpStatus, item.operationId, item.detail]);
  return '\uFEFF' + rows.map(row => row.map(cell).join(',')).join('\r\n');
}
