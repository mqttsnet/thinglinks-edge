/**
 * Manager 返回的文字（模板说明、诊断结论、错误提示等）是中文，这里按“中文原文 → 译文”转换。
 *
 * 原文里的 `{0}`、`{1}` 是运行时填进去的值；填进去的值本身也可能是一段要翻译的文字
 * （字段名、另一条错误），所以会继续转换。找不到译文时原样返回，不影响使用。
 */
export type ServerTextDictionary = Readonly<Record<string, string>>;

interface Pattern { readonly expression: RegExp; readonly literal: string; readonly slots: readonly number[]; readonly target: string }

const CJK = /[\u4e00-\u9fff]/;
const SLOT = /\{(\d+)\}/g;
const MAX_DEPTH = 6;
const MAX_CACHE = 2000;
/** 整句没有译文时，按这些分隔符拆开逐段转换 */
const SEPARATORS: ReadonlyArray<readonly [string, string]> = [['\n', '\n'], [' / ', ' / '], ['；', '; '], ['。', '. '], ['、', ', '], ['，', ', '], ['：', ': ']];

function compile(source: string, target: string): Pattern {
  const slots: number[] = [];
  const literals = source.split(SLOT).filter((_, index) => index % 2 === 0);
  const expression = source.split(SLOT).map((part, index) => {
    if (index % 2 === 0) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    slots.push(Number(part));
    return '([\\s\\S]*?)';
  }).join('');
  return { expression: new RegExp(`^${expression}$`), literal: literals.reduce((a, b) => (b.length > a.length ? b : a), ''), slots, target };
}

export function createServerText(dictionary: ServerTextDictionary): (text: string) => string {
  const patterns = Object.entries(dictionary)
    .filter(([source]) => /\{\d+\}/.test(source))
    // 固定文字多的先匹配，“{0}：{1}”这类宽泛的写法放到最后
    .sort(([a], [b]) => b.replace(SLOT, '').length - a.replace(SLOT, '').length)
    .map(([source, target]) => compile(source, target));
  const cache = new Map<string, string>();

  function convert(text: string, depth: number): string {
    if (!CJK.test(text)) return text;
    const exact = Object.hasOwn(dictionary, text) ? dictionary[text] : undefined;
    if (exact !== undefined) return exact;
    if (depth >= MAX_DEPTH) return text;
    for (const { expression, literal, slots, target } of patterns) {
      if (!text.includes(literal)) continue;
      const match = expression.exec(text);
      if (!match) continue;
      const values = new Map(slots.map((slot, index) => [slot, convert(match[index + 1] ?? '', depth + 1)]));
      return target.replace(SLOT, (_, slot: string) => values.get(Number(slot)) ?? '');
    }
    for (const [separator, joiner] of SEPARATORS) {
      const trailing = text.endsWith(separator);
      const parts = (trailing ? text.slice(0, -separator.length) : text).split(separator);
      if (parts.length === 1 && !trailing) continue;
      const converted = parts.map((part) => convert(part, depth + 1));
      if (converted.some((part, index) => part !== parts[index])) return converted.join(joiner) + (trailing ? joiner.trimEnd() || joiner : '');
    }
    return text;
  }

  return (text) => {
    const known = cache.get(text);
    if (known !== undefined) return known;
    const result = convert(text, 0);
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(text, result);
    return result;
  };
}
