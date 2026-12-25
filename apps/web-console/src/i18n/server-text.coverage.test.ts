/**
 * 后端文字的英文译文是否齐全：
 * - Manager 源码里可能显示到控制台的中文都要有译文，已经删掉的原文不留译文；
 * - 内置模板、协议目录按页面的方式转换后不能还有中文。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import dictionary from './locales/en-US/server/index.ts';
import { createServerText } from './server-text.ts';
import { localizedFields } from '../views/flows/template-model.ts';
import { loadServerTexts, serverText, setLocale } from './index.ts';
import type { TemplateParameter } from '../api/types.ts';
import { listBuiltinTemplates } from '../../../manager/src/core/flows/templates/catalog.ts';
import { PROTOCOL_COMPONENTS } from '../../../manager/src/core/protocols/catalog.ts';

const MANAGER = join(dirname(fileURLToPath(import.meta.url)), '../../../manager/src');
const CJK = /[\u4e00-\u9fff]/;
/** 只进启动日志、命令行或 AI 工具说明，不会显示在控制台 */
const NOT_SHOWN = [/^core\/agent\//, /^http\/agents\/mcp\.ts$/, /^index\.ts$/, /^shutdown\.ts$/, /^core\/(config|db|proxy|version)\.ts$/, /^core\/network-isolation\//,
  /^core\/instance\/(container-isolation|settings-template)\.ts$/, /^core\/auth\/(reset-admin|master-key)\.ts$/];
const LOG_OR_FLOW_CALL = /^(console\.\w+|functionNode|pipeline|(\w+\.)?log(ger)?\.\w+)$/;
/** 写进流程的脚本和建表语句 */
const CODE = /\b(function|const|return|let|CREATE TABLE|node\.send)\b/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.ts$/.test(name) && !/\.(test|fixtures|d)\.ts$/.test(name) && !NOT_SHOWN.some((rule) => rule.test(relative(MANAGER, path))) ? [path] : [];
  });
}
type Part = string | ts.Expression;
const isPlus = (node: ts.Node): node is ts.BinaryExpression => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken;
function flatten(node: ts.Expression): Part[] {
  if (ts.isParenthesizedExpression(node)) return flatten(node.expression);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.flatMap((span): Part[] => [span.expression, span.literal.text])];
  return isPlus(node) ? [...flatten(node.left), ...flatten(node.right)] : [node];
}
/** 流程节点自己的名称，部署后存在流程里，不是页面文字 */
function flowNodeText(node: ts.Node): boolean {
  return ts.isPropertyAssignment(node) && ['name', 'info', 'label'].includes(node.name.getText())
    && node.parent.properties.some((item) => ['z', 'wires'].includes(item.name?.getText() ?? ''));
}
function collect(path: string, found: Map<string, string>) {
  const file = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (flowNodeText(node) || (ts.isCallExpression(node) && LOG_OR_FLOW_CALL.test(node.expression.getText()))) return;
    if (!ts.isStringLiteralLike(node) && !ts.isTemplateExpression(node) && !isPlus(node)) { ts.forEachChild(node, visit); return; }
    const parts = flatten(node);
    let slot = 0;
    const text = parts.map((part) => (typeof part === 'string' ? part : `{${slot++}}`)).join('');
    if (CJK.test(text) && text.length <= 700 && !CODE.test(text) && !found.has(text)) {
      found.set(text, `${relative(MANAGER, path)}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
    }
    for (const part of parts) if (typeof part !== 'string') visit(part);
  };
  visit(file);
}
const slots = (text: string) => [...text.matchAll(/\{(\d+)\}/g)].map((match) => match[1]).sort().join();

test('后端会显示到页面的中文都有英文译文，占位一致，没有多余条目', () => {
  const found = new Map<string, string>();
  for (const path of sources(MANAGER)) collect(path, found);
  assert.ok(found.size > 1000, `只扫到 ${found.size} 条，提取规则可能失效`);
  assert.deepEqual([...found].filter(([text]) => !Object.hasOwn(dictionary, text)).map(([text, at]) => `${at} ${text}`), [], '缺少译文');
  assert.deepEqual(Object.keys(dictionary).filter((text) => !found.has(text)), [], '原文已经不存在');
  assert.deepEqual(Object.entries(dictionary).filter(([source, target]) => slots(source) !== slots(target)).map(([source]) => source), [], '占位不一致');
  assert.deepEqual(Object.values(dictionary).filter((target) => /[\u3000-\u303f\u3400-\u9fff\uff01-\uff5e]/.test(target)), [], '译文里有中文或全角标点');
});

test('内置模板和协议目录转换后没有残留中文', () => {
  const text = createServerText(dictionary);
  const shown = (field: TemplateParameter): string[] => [field.label, field.description ?? '', field.disabledReason ?? '',
    ...(field.options ?? []).map((option) => option.label), ...(field.columns ?? []).flatMap(shown)];
  const problems = listBuiltinTemplates().flatMap((template) => [template.name, template.description, ...(template.notes ?? []),
    ...((template.parameters ?? []) as TemplateParameter[]).flatMap(shown)].map(text).filter((value) => CJK.test(value)).map((value) => `${template.id}: ${value}`));
  assert.deepEqual(problems, []);
  assert.deepEqual(PROTOCOL_COMPONENTS.map((protocol) => text(protocol.name)).filter((value) => CJK.test(value)), []);
});

test('部署检查的几段说明拼在一起时，每一段都有译文', () => {
  const text = createServerText(dictionary);
  const saved = '已登记可单独维护的采集配置，部署后可在现场设备中更新';
  for (const note of ['检查通过，将保留现有流程并新增采集流程', '检查通过，将整体替换当前实例流程', '缺少节点：modbus-client，这些节点将无法运行']) {
    for (const value of [note, `${note}。${saved}`, `已追加并部署。${note}。${saved}`, `已整体替换并部署。${note}。${saved}`]) assert.doesNotMatch(text(value), CJK, value);
  }
});

test('切换语言后模板参数和错误提示跟着变，取值不变', async () => {
  const fields = [...(listBuiltinTemplates()[0]!.parameters ?? [])] as TemplateParameter[];
  assert.deepEqual(localizedFields(fields), fields);
  setLocale('en-US');
  try {
    await loadServerTexts();
    const english = localizedFields(fields);
    assert.ok(english.every((field) => !CJK.test(field.label)));
    assert.deepEqual(english.map((field) => [field.key, field.type, field.default]), fields.map((field) => [field.key, field.type, field.default]));
    assert.equal(serverText('用户自己写的名称'), '用户自己写的名称');
    assert.equal(serverText(undefined), undefined);
  } finally { setLocale('zh-CN'); }
  assert.deepEqual(localizedFields(fields), fields);
});
