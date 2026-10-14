import type { AcquisitionAction, AcquisitionPreview } from '../../api/acquisition-api';
export function canApplyAcquisition(preview: AcquisitionPreview | null, id: string, action: AcquisitionAction): boolean {
  return Boolean(preview?.revision && preview.deploymentId === id && preview.action === action
    && preview.deployable && preview.compat.checked && preview.compat.ok && !preview.dependencyIssues.length);
}
