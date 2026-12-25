/** 批准对话框里的版本选择：哪些可选、默认选哪个。 */
export interface KnownVersions {
  /** 节点源里的版本，新的在前 */
  versions: Array<{ version: string; date: string }>;
  /** 本地库里已有的版本，旧的在前；离线也装得上 */
  local: string[];
  /** 内置模板使用的版本 */
  recommended?: string;
}

export interface VersionChoice {
  version: string;
  date: string;
  local: boolean;
  recommended: boolean;
}

const MAX_CHOICES = 60;

/** 本地库里有而源里查不到的排在最前，其余按源的顺序。源连不上时至少还有本地库的版本可选。 */
export function versionChoices(known: KnownVersions): VersionChoice[] {
  const published = new Set(known.versions.map((item) => item.version));
  const localOnly = known.local.filter((version) => !published.has(version)).reverse().map((version) => ({ version, date: '' }));
  const all = [...localOnly, ...known.versions];
  const shown = all.slice(0, MAX_CHOICES);
  // 模板用的、本地库已有的版本可能比较旧，截断后也要能选到
  const kept = new Set(shown.map((item) => item.version));
  shown.push(...all.filter((item) => !kept.has(item.version) && (item.version === known.recommended || known.local.includes(item.version))));
  return shown.map((item) => ({ ...item, local: known.local.includes(item.version), recommended: item.version === known.recommended }));
}

/**
 * 默认选中的版本：正在批准的那个版本 → 模板使用的版本 → 本地库里最新的版本。
 * 都没有时返回 null，由用户自己选，不替用户决定“任意版本”。
 */
export function defaultVersion(known: KnownVersions, wanted?: string): string | null {
  if (wanted) return wanted;
  const available = new Set([...known.local, ...known.versions.map((item) => item.version)]);
  if (known.recommended && (available.size === 0 || available.has(known.recommended))) return known.recommended;
  return known.local.at(-1) ?? null;
}
