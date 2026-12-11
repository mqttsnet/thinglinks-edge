import { onBeforeUnmount, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { dashboardApi } from '../../api/dashboard-api';
import { safeReturnPath } from '../../auth/navigation';
import { createDashboardState } from './dashboard-state';

export function useDashboard() {
  const route = useRoute();
  const router = useRouter();
  const state = createDashboardState({
    load: dashboardApi.read,
    unauthorized: () => { void router.replace({ name: 'login', query: { redirect: safeReturnPath(route.fullPath) ?? '/dashboard' } }); },
    schedule: (tick) => { const timer = setInterval(tick, 15_000); return () => clearInterval(timer); },
  });
  const visibility = () => state.setVisible(!document.hidden);
  onMounted(() => { visibility(); document.addEventListener('visibilitychange', visibility); state.start(); });
  onBeforeUnmount(() => { document.removeEventListener('visibilitychange', visibility); state.dispose(); });
  return state;
}
