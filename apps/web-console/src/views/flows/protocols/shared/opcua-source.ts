/** Mirrors Manager industrial-address.normalizeOpcuaNodeId without importing server dependencies.
 * Invalid values stay unnormalized so the server can return its authoritative validation error.
 */
export function canonicalOpcuaSource(value: unknown): string | null {
  if (typeof value !== 'string' || /\p{Cc}/u.test(value) || value.includes(';datatype=')) return null;
  const match = /^(?:ns=(\d+);)?([isgb])=(.+)$/u.exec(value);
  if (!match) return null;
  const namespace = Number(match[1] ?? 0), kind = match[2]!;
  let identifier = match[3]!;
  if (!Number.isSafeInteger(namespace) || namespace > 65535) return null;
  if (kind === 'i') {
    const numeric = Number(identifier);
    if (!/^\d+$/.test(identifier) || !Number.isSafeInteger(numeric) || numeric > 0xffffffff) return null;
    identifier = String(numeric);
  } else if (kind === 'g') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier)) return null;
    identifier = identifier.toUpperCase();
  } else if (kind === 'b') {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(identifier)) return null;
    try { if (btoa(atob(identifier)) !== identifier) return null; } catch { return null; }
  } else if (identifier.length > 4096) return null;
  return `ns=${namespace};${kind}=${identifier}`;
}
export function sameSampleSource(first: unknown, second: string): boolean {
  if (first === second) return true;
  const canonical = canonicalOpcuaSource(first);
  return canonical !== null && canonical === canonicalOpcuaSource(second);
}
