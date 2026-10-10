import { redact, MASK } from '../diag/redact.ts';
const sensitive = /pass|pwd|secret|token|key|cred|salt|authorization|cookie|certificate|pem|private|script|func|payload|params|body/i;
export function auditText(value: string, secrets: readonly string[] = [], max = 1024): string {
  let text = value;
  for (const secret of [...new Set(secrets)].filter(s => s.length >= 4).sort((a, b) => b.length - a.length)) text = text.split(secret).join(MASK);
  const safe = redact(text, { secrets }).replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, MASK);
  return [...safe].filter(char => { const code = char.charCodeAt(0); return code >= 32 || code === 9 || code === 10 || code === 13; }).join('').slice(0, max);
}
export function auditValue(value: unknown, secrets: readonly string[] = [], depth = 0): unknown {
  if (depth > 8) return '[内容过深，已省略]';
  if (typeof value === 'string') return auditText(value, secrets);
  if (Array.isArray(value)) return value.slice(0, 100).map(item => auditValue(item, secrets, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, item]) => [
      auditText(key, secrets, 128), sensitive.test(key) ? '已隐藏' : auditValue(item, secrets, depth + 1),
    ]));
  }
  return value;
}
function sensitiveChanges(before: unknown, after: unknown, path = '', depth = 0): string[] {
  if (depth > 8 || JSON.stringify(before) === JSON.stringify(after)) return [];
  const left = before && typeof before === 'object' && !Array.isArray(before) ? before as Record<string, unknown> : {};
  const right = after && typeof after === 'object' && !Array.isArray(after) ? after as Record<string, unknown> : {};
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].slice(0, 100).flatMap(key => {
    const a = Object.hasOwn(left, key) ? left[key] : undefined;
    const b = Object.hasOwn(right, key) ? right[key] : undefined;
    const field = path ? `${path}.${key}` : key;
    if (JSON.stringify(a) === JSON.stringify(b)) return [];
    return sensitive.test(key) ? [auditText(field, [], 128)] : sensitiveChanges(a, b, field, depth + 1);
  }).slice(0, 100);
}
export function auditDetail(text: string, secrets: readonly string[] = []): string {
  if (text.length > 32768) return '[详情过长，已省略]';
  try {
    const parsed = JSON.parse(text) as unknown;
    const safe = auditValue(parsed, secrets);
    if (parsed && typeof parsed === 'object' && 'before' in parsed && 'after' in parsed && safe && typeof safe === 'object') {
      const fields = sensitiveChanges(parsed.before, parsed.after);
      if (fields.length) Object.assign(safe, { sensitiveChanges: fields });
    }
    const packed = JSON.stringify(safe);
    return Buffer.byteLength(packed) <= 8192 ? packed : '[详情超过8KiB，已省略；未保存原始内容]';
  }
  catch { return auditText(text, secrets, 8192); }
}
export function requestSecrets(value: unknown, depth = 0): string[] {
  if (!value || typeof value !== 'object' || depth > 5 || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return [];
  if (Array.isArray(value)) return value.slice(0, 100).flatMap(item => requestSecrets(item, depth + 1)).slice(0, 100);
  return Object.entries(value).slice(0, 100).flatMap(([key, item]) => {
    if (sensitive.test(key) && typeof item === 'string') return item.length >= 4 ? [item] : [];
    return requestSecrets(item, depth + 1);
  }).slice(0, 100);
}
