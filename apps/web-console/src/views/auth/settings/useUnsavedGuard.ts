import { onBeforeUnmount, onMounted, type Ref } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { useDialog } from 'naive-ui';
import { t } from '../../../i18n/index.ts';

export function useUnsavedGuard(dirty: Readonly<Ref<boolean>>) {
  const dialog = useDialog();
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (dirty.value) {
      event.preventDefault();
      event.returnValue = '';
    }
  };

  onMounted(() => window.addEventListener('beforeunload', beforeUnload));
  onBeforeUnmount(() => window.removeEventListener('beforeunload', beforeUnload));
  onBeforeRouteLeave(() => {
    if (!dirty.value) return true;
    return new Promise<boolean>(resolve => dialog.warning({
      title: t('settings.common.unsavedTitle'),
      content: t('settings.common.unsavedContent'),
      positiveText: t('settings.common.discardLeave'),
      negativeText: t('settings.common.keepEditing'),
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false),
      onMaskClick: () => resolve(false),
    }));
  });
}
