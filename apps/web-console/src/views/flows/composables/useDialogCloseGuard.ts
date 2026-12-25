import { useDialog } from 'naive-ui';
import { t } from '../../../i18n/index.ts';

/**
 * 关闭窗口前，有没保存的内容先确认。Esc、点遮罩和右上角的关闭都走 requestClose。
 *
 * @param content 窗口里填写的内容
 * @param close 真正关闭窗口
 */
export function useDialogCloseGuard(content: () => unknown, close: () => void) {
  const dialog = useDialog();
  const snapshot = () => JSON.stringify(content());
  let saved = '';
  let asking = false;
  return {
    /** 打开、加载完或保存后调用，此时的内容视为没有改动 */
    markSaved() { saved = snapshot(); },
    requestClose() {
      if (snapshot() === saved) { close(); return; }
      if (asking) return;
      asking = true;
      dialog.warning({
        title: t('templates.common.discardTitle'),
        content: t('templates.common.discardContent'),
        positiveText: t('templates.common.discardConfirm'),
        negativeText: t('templates.common.keepEditing'),
        onPositiveClick: close,
        onAfterLeave: () => { asking = false; },
      });
    },
  };
}
