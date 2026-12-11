import { request } from './client';
import type { FlowTemplate, CompatResult } from './types';
export interface AcquisitionSummary {
  id: string; nodeId: string; name: string; updatedAt: string; templateId: string; templateRevision: string;
  canRollback: boolean; canUpdate: boolean; conflict: string | null;
}
export interface AcquisitionDetail extends AcquisitionSummary {
  parameters: Record<string, unknown>; template: FlowTemplate | null;
}
export type AcquisitionAction = 'update' | 'rollback';
export interface AcquisitionPreview {
  revision: string; action: AcquisitionAction; deploymentId: string; nodeId: string; name: string;
  changedFields: Array<{ field: string; label: string; before: string; after: string }>;
  nodeCount: number; replacedNodeCount: number; retainedNodeCount: number;
  compat: CompatResult; dependencyIssues: string[]; deployable: boolean; modelChecked: boolean; note: string;
}
const path = (instance: string, id?: string) => `/api/instances/${encodeURIComponent(instance)}/acquisitions${id ? `/${encodeURIComponent(id)}` : ''}`;
export const acquisitionApi = {
  list: (instance: string, nodeId: string) => request<{ acquisitions: AcquisitionSummary[] }>(`${path(instance)}?${new URLSearchParams({ nodeId })}`),
  detail: (instance: string, id: string) => request<{ acquisition: AcquisitionDetail }>(path(instance, id)),
  preview: (instance: string, id: string, action: AcquisitionAction, parameters?: Record<string, unknown>) =>
    request<AcquisitionPreview>(path(instance, id), { method: 'POST', body: JSON.stringify({ action, parameters, dryRun: true }) }),
  apply: (instance: string, id: string, action: AcquisitionAction, parameters: Record<string, unknown> | undefined, expectedRevision: string) =>
    request<AcquisitionPreview & { applied: true }>(path(instance, id), { method: 'POST', body: JSON.stringify({ action, parameters, expectedRevision }) }),
};
