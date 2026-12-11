/**
 * 后端时间戳的显示转换。
 *
 * 解析和格式化都在 `i18n/`：两种后端时间格式（ISO 带 Z、SQLite 不带 Z 的 UTC）的处理、
 * 当前界面语言和用户选择的显示时区都在那里统一决定。这里保留原来的名字，调用方不用改。
 */
import { formatTime } from '../i18n/index.ts';

export function localTime(raw: string | null | undefined): string {
  return formatTime(raw);
}
