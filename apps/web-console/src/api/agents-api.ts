import { request } from './client';

/** 与 Manager 的 AGENT_SCOPES 一一对应；只有读，没有写 */
export type AgentScope = 'field:read' | 'health:read' | 'alerts:read';

export interface AgentTokenRecord {
  id: string;
  name: string;
  scopes: AgentScope[];
  instanceIds: string[];
  ratePerMinute: number;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
}

export interface AgentTokenList { items: AgentTokenRecord[]; scopes: AgentScope[]; endpoint: string }

export interface IssueAgentToken {
  name: string;
  scopes: AgentScope[];
  instanceIds: string[];
  ratePerMinute: number;
  expiresAt: string | null;
}

export const agentsApi = {
  list: () => request<AgentTokenList>('/api/agents/tokens'),
  /** 明文令牌只在这一次响应里出现，之后任何接口都拿不回来 */
  issue: (body: IssueAgentToken) => request<{ token: string; record: AgentTokenRecord }>('/api/agents/tokens', {
    method: 'POST', body: JSON.stringify(body),
  }),
  revoke: (id: string) => request<AgentTokenRecord>(`/api/agents/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};
