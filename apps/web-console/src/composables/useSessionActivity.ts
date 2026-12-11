import { onMounted, onUnmounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '../api/client';
import { createActivityReporter } from './session-activity';

export function useSessionActivity(): void {
  const route = useRoute(); const router = useRouter();
  const report = createActivityReporter({ report: api.sessionActivity,
    active: () => route.name !== 'login', visible: () => document.visibilityState === 'visible',
    onExpired: () => { void router.replace({ name: 'login' }); } });
  const onActivity = (event: Event) => { void report(event); };
  const events = ['pointerdown', 'keydown', 'wheel'] as const;
  onMounted(() => { for (const event of events) document.addEventListener(event, onActivity, { capture: true, passive: true }); });
  onUnmounted(() => { for (const event of events) document.removeEventListener(event, onActivity, true); });
}
