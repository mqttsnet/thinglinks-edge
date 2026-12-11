import { request } from './client';
import type { DashboardSnapshot } from './dashboard-types';

export const dashboardApi = {
  read: (signal: AbortSignal) => request<DashboardSnapshot>('/api/dashboard', { signal }),
};
