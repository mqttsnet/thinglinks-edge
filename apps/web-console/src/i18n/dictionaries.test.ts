/**
 * 词典与源码的一致性守卫：
 * - 英文词典不能残留中文、不能有空串；
 * - 两种语言同一条文案的 {占位} 必须一致，否则插值会露出花括号或丢变量；
 * - 页面源码（注释除外）不能再出现硬编码中文，新文案必须进词典。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import zhCN from './locales/zh-CN/index.ts';
import enUS from './locales/en-US/index.ts';
import type { Dictionary } from './core.ts';

const CJK = /[\u3400-\u9fff\uff01-\uff5e\u3000-\u303f]/;
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

function flatten(dict: Dictionary, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(dict)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') out.set(path, value);
    else for (const [k, v] of flatten(value, path)) out.set(k, v);
  }
  return out;
}
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

const zh = flatten(zhCN as unknown as Dictionary);
const en = flatten(enUS as unknown as Dictionary);

/**
 * 英文里有意保留中文的条目：引用的是服务端模板目录里的中文名称，英文用户要靠它找到模板。
 */
const EN_KEEPS_CJK = new Set(['protocols.review.opcuaCompat']);
/** 中文量词（个、台、次、批）在英文里没有对应词，以 Unit 结尾的键允许为空。 */
const mayBeEmpty = (key: string) => /Unit$/.test(key);

test('英文词典每条都有译文、没有残留中文', () => {
  const problems = [...en]
    .filter(([k, v]) => (v.trim() === '' && !mayBeEmpty(k)) || (CJK.test(v) && !EN_KEEPS_CJK.has(k)))
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  assert.deepEqual(problems, []);
});

test('中英文的占位变量一致', () => {
  const problems: string[] = [];
  for (const [key, source] of zh) {
    const target = en.get(key);
    if (target === undefined) problems.push(`${key}: 英文缺失`);
    else if (placeholders(source) !== placeholders(target)) problems.push(`${key}: {${placeholders(source)}} ≠ {${placeholders(target)}}`);
  }
  assert.deepEqual(problems, []);
});

/** 去掉注释后仍含中文的行。粗略但够用：不处理字符串里的 `//`。 */
function hardcoded(file: string): string[] {
  const src = readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  return src.split('\n').flatMap((line, i) => (/[一-鿿]/.test(line) ? [`${i + 1}: ${line.trim()}`] : []));
}
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'locales' ? [] : sources(path);
    return /\.(vue|ts)$/.test(name) && !/\.(test|d)\.ts$/.test(name) ? [path] : [];
  });
}

/**
 * 有意保留中文的位置，键是相对 src 的路径，值是这些行必须满足的形状：
 * - 语言列表里中文的自称；
 * - 点表导入的列名别名：要原样匹配用户 CSV/Excel 里的中文表头，是解析输入，不是界面文案。
 */
const ALIAS_ROW = /^\w+: \[\s*'[a-z]+'/;
const ALLOWED: Record<string, RegExp> = {
  'i18n/core.ts': /'简体中文'/,
  'views/flows/protocols/shared/point-import-columns.ts': ALIAS_ROW,
  'views/flows/protocols/modbus/sparse-point-import.ts': ALIAS_ROW,
};

test('页面源码没有硬编码中文（注释除外）', () => {
  const problems: string[] = [];
  for (const file of sources(SRC)) {
    const rel = relative(SRC, file);
    const allowed = ALLOWED[rel];
    for (const line of hardcoded(file)) {
      if (!allowed?.test(line.replace(/^\d+: /, ''))) problems.push(`${rel}:${line}`);
    }
  }
  assert.deepEqual(problems, []);
});
