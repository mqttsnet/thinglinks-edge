/*
 * Agent 接入页的纯逻辑：状态判断、到期换算、表单校验、客户端配置片段。
 * 与界面分开，便于单测；文案一律走词典，这里只返回编码。
 */
import type { AgentTokenRecord } from '../../api/agents-api.ts';

export type TokenStatus = 'active' | 'expired' | 'revoked';

/** 吊销优先于过期：吊销是有人主动做的事，审计时更有意义 */
export function tokenStatus(record: AgentTokenRecord, now = Date.now()): TokenStatus {
  if (record.revokedAt) return 'revoked';
  if (record.expiresAt && Date.parse(record.expiresAt) <= now) return 'expired';
  return 'active';
}

export const EXPIRY_CHOICES = ['30d', '90d', '365d', 'never'] as const;
export type ExpiryChoice = typeof EXPIRY_CHOICES[number];

export function expiryAt(choice: ExpiryChoice, now = Date.now()): string | null {
  if (choice === 'never') return null;
  const days = Number(choice.slice(0, -1));
  return new Date(now + days * 86_400_000).toISOString();
}

export interface IssueForm { name: string; scopes: string[]; instanceIds: string[]; ratePerMinute: number | null }
export type IssueProblem = 'name' | 'scopes' | 'instances' | 'rate';

/** 只拦明显填错的；名称字符集、实例是否存在等以后端为准 */
export function issueProblem(form: IssueForm): IssueProblem | undefined {
  if (!form.name.trim()) return 'name';
  if (form.scopes.length === 0) return 'scopes';
  if (form.instanceIds.length === 0) return 'instances';
  const rate = form.ratePerMinute;
  if (rate === null || !Number.isInteger(rate) || rate < 1 || rate > 600) return 'rate';
  return undefined;
}

const SERVER_NAME = 'thinglinks-edge';

/** 通用 MCP 客户端的 JSON 配置（远程 HTTP 服务器写法） */
export function clientConfig(endpoint: string, token: string): string {
  return JSON.stringify({
    mcpServers: { [SERVER_NAME]: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } } },
  }, null, 2);
}

/** Claude Code 命令行一步添加 */
export function claudeCodeCommand(endpoint: string, token: string): string {
  return `claude mcp add --transport http ${SERVER_NAME} ${endpoint} --header "Authorization: Bearer ${token}"`;
}
