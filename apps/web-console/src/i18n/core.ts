/**
 * 多语言与时区的纯函数部分：不依赖 Vue 和浏览器，单测直接 import。
 *
 * 文案以 zh-CN 为源：键的类型从中文词典推出来，英文词典少一个键就编译不过，
 * 不会在运行时才发现某处空着。
 */

export type Locale = 'zh-CN' | 'en-US';
export const LOCALES: ReadonlyArray<{ value: Locale; label: string }> = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en-US', label: 'English' },
];
export const DEFAULT_LOCALE: Locale = 'zh-CN';

/** 词典是任意层嵌套的字符串表 */
export interface Dictionary { [key: string]: string | Dictionary }

/** 把嵌套词典的叶子路径拼成 `a.b.c` 形式的键类型 */
export type MessageKey<T, P extends string = ''> = {
  [K in keyof T & string]: T[K] extends string ? `${P}${K}` : MessageKey<T[K], `${P}${K}.`>
}[keyof T & string];

/** 与源词典同形、值都是字符串：英文词典按它声明，缺键或多键都会被类型检查拦下 */
export type SameShape<T> = { [K in keyof T]: T[K] extends string ? string : SameShape<T[K]> };

export type Params = Record<string, string | number>;

function lookup(dict: Dictionary, key: string): string | undefined {
  let node: string | Dictionary | undefined = dict;
  for (const part of key.split('.')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

/** `{name}` 占位替换；参数缺失时保留占位，便于一眼看出漏传 */
export function interpolate(template: string, params?: Params): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole);
}

/** 先查当前语言，缺了回落到源语言，再缺就把键本身显示出来，而不是空白 */
export function translate(dicts: Record<Locale, Dictionary>, locale: Locale, key: string, params?: Params): string {
  const text = lookup(dicts[locale], key) ?? lookup(dicts[DEFAULT_LOCALE], key) ?? key;
  return interpolate(text, params);
}

/** 显式保存过就用保存的；否则看浏览器语言，中文系一律简体中文，其余英文 */
export function detectLocale(stored: string | null | undefined, preferred: ReadonlyArray<string>): Locale {
  if (stored === 'zh-CN' || stored === 'en-US') return stored;
  for (const lang of preferred) {
    const lower = lang.toLowerCase();
    if (lower.startsWith('zh')) return 'zh-CN';
    if (lower.startsWith('en')) return 'en-US';
  }
  return DEFAULT_LOCALE;
}

// ── 时区 ─────────────────────────────────────────────

/**
 * 显示时区的三种取法：
 * - `browser`：跟随看页面的这台电脑，默认值，与以前的行为一致；
 * - `gateway`：跟随网关（Manager 容器的 TZ），远程看现场时与现场日志、设备时间对得上；
 * - 具体的 IANA 时区名，例如 `Europe/Berlin`。
 */
export type TimeZonePreference = 'browser' | 'gateway' | string;

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** 返回 Intl 用的时区名；undefined 表示用运行环境本地时区 */
export function resolveTimeZone(pref: TimeZonePreference, gatewayZone: string | undefined): string | undefined {
  if (pref === 'browser') return undefined;
  if (pref === 'gateway') return gatewayZone && isValidTimeZone(gatewayZone) ? gatewayZone : undefined;
  return isValidTimeZone(pref) ? pref : undefined;
}

/**
 * 后端时间戳有两种形态，必须分开解析：
 *   1. `toISOString()` → `2026-08-28T01:31:26.000Z`，自带时区；
 *   2. SQLite `datetime('now')` → `2026-08-27 17:31:26`，是 UTC 但不带 Z。
 * 第二种直接交给 `new Date()` 会被当成本地时间，东八区差整整 8 小时，且不报错。
 */
export function parseServerTime(raw: string | number | Date | null | undefined): Date | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === 'number') { const d = new Date(raw); return Number.isNaN(d.getTime()) ? null : d; }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw;
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

export type TimeStyle = 'datetime' | 'date' | 'time' | 'clock' | 'clockSeconds';

const STYLE_OPTIONS: Record<TimeStyle, Intl.DateTimeFormatOptions> = {
  datetime: { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' },
  date: { year: 'numeric', month: '2-digit', day: '2-digit' },
  time: { hour: '2-digit', minute: '2-digit', second: '2-digit' },
  clock: { hour: '2-digit', minute: '2-digit' },
  clockSeconds: { hour: '2-digit', minute: '2-digit', second: '2-digit' },
};

/** 一律 24 小时制：现场排障按日志对时间，上午下午反而容易看错 */
export function formatInstant(date: Date, locale: Locale, timeZone: string | undefined, style: TimeStyle = 'datetime'): string {
  return new Intl.DateTimeFormat(locale, { ...STYLE_OPTIONS[style], hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) }).format(date);
}

/** 可选的 IANA 时区列表；老浏览器没有 supportedValuesOf 时给一个常用清单 */
export function availableTimeZones(): string[] {
  const intl = Intl as typeof Intl & { supportedValuesOf?: (key: 'timeZone') => string[] };
  if (typeof intl.supportedValuesOf === 'function') {
    const zones = intl.supportedValuesOf('timeZone');
    return zones.includes('UTC') ? zones : ['UTC', ...zones];
  }
  return ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'Asia/Singapore', 'Asia/Kolkata', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles'];
}
