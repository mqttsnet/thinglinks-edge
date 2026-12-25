/**
 * 界面语言与显示时区：全局响应式状态 + `t()`。
 *
 * 偏好按浏览器保存（localStorage），不跟账号走：同一个人在现场平板和办公室电脑上
 * 往往要看不同的时区。网关时区由登录后的 `/api/me` 带回来。
 */
import { computed, ref, shallowRef, watch } from 'vue';
import {
  DEFAULT_LOCALE, detectLocale, formatInstant, parseServerTime, resolveTimeZone, translate,
  type Dictionary, type Locale, type MessageKey, type Params, type TimeStyle, type TimeZonePreference,
} from './core.ts';
import { createServerText } from './server-text.ts';
import zhCN, { type Messages } from './locales/zh-CN/index.ts';
import enUS from './locales/en-US/index.ts';

export { LOCALES, availableTimeZones, type Locale, type TimeZonePreference } from './core.ts';
export type Key = MessageKey<Messages>;

const LOCALE_KEY = 'tle.locale';
const TZ_KEY = 'tle.timeZone';
const dicts: Record<Locale, Dictionary> = { 'zh-CN': zhCN, 'en-US': enUS as unknown as Dictionary };

const storage = typeof localStorage === 'undefined' ? undefined : localStorage;
// 只认浏览器：Node 22 也有 navigator（固定 en-US），测试环境要稳定落在源语言
const browserLanguages = typeof window === 'undefined' ? [] : (navigator.languages ?? [navigator.language]);

export const locale = ref<Locale>(detectLocale(storage?.getItem(LOCALE_KEY), browserLanguages));
export const timeZonePref = ref<TimeZonePreference>(storage?.getItem(TZ_KEY) || 'browser');
/** Manager 容器的时区（Compose 的 TZ），登录后才知道 */
export const gatewayTimeZone = ref<string | undefined>(undefined);
export const browserTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** 实际用于显示的时区；undefined 表示浏览器本地 */
export const displayTimeZone = computed(() => resolveTimeZone(timeZonePref.value, gatewayTimeZone.value));

function applyDocumentLanguage(value: Locale) {
  if (typeof document !== 'undefined') document.documentElement.lang = value;
}
applyDocumentLanguage(locale.value);
watch(locale, applyDocumentLanguage);

export function setLocale(value: Locale) {
  locale.value = value;
  storage?.setItem(LOCALE_KEY, value);
}
export function setTimeZonePreference(value: TimeZonePreference) {
  timeZonePref.value = value;
  storage?.setItem(TZ_KEY, value);
}

/** 读 `locale.value`，所以在模板和 computed 里调用会随语言切换自动更新 */
export function t(key: Key, params?: Params): string {
  return translate(dicts, locale.value, key, params);
}

/** 统一的时间显示：解析后端两种时间格式，按当前语言和显示时区输出 */
export function formatTime(raw: string | number | Date | null | undefined, style: TimeStyle = 'datetime', empty = '—'): string {
  const date = parseServerTime(raw);
  if (!date) return raw === null || raw === undefined || raw === '' ? empty : String(raw);
  return formatInstant(date, locale.value, displayTimeZone.value, style);
}

/** 数字按当前语言分组（12,345 / 12,345） */
export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return value.toLocaleString(locale.value, options);
}

const serverTexts = shallowRef<(text: string) => string>();
let loadingServerTexts: Promise<void> | undefined;
/** 译文体积较大，只在英文界面加载；加载失败时后端文字保持中文，下次切换再试 */
export function loadServerTexts(): Promise<void> {
  if (locale.value !== 'en-US') return Promise.resolve();
  loadingServerTexts ??= import('./locales/en-US/server/index.ts')
    .then((module) => { serverTexts.value = createServerText(module.default); })
    .catch(() => { loadingServerTexts = undefined; });
  return loadingServerTexts;
}
watch(locale, () => { void loadServerTexts(); });

/** 后端返回的文字（模板说明、诊断结论、错误提示）按当前语言显示。用户自己填的内容不要传进来 */
export function serverText(text: string): string;
export function serverText(text: string | null | undefined): string | undefined;
export function serverText(text: string | null | undefined): string | undefined {
  if (!text || locale.value !== 'en-US') return text ?? undefined;
  return serverTexts.value?.(text) ?? text;
}

export const isDefaultLocale = computed(() => locale.value === DEFAULT_LOCALE);
