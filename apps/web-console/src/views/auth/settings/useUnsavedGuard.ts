import { onBeforeUnmount, onMounted, type Ref } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { useDialog } from 'naive-ui';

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
      title: '有未保存的设置',
      content: '离开后本页未保存的修改会丢失。',
      positiveText: '放弃修改并离开',
      negativeText: '继续编辑',
      onPositiveClick: () => resolve(true),
      onNegativeClick: () => resolve(false),
      onClose: () => resolve(false),
      onMaskClick: () => resolve(false),
    }));
  });
}
