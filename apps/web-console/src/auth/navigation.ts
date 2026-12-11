/** Keep login returns inside this console, even after repeated URI decoding. */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return null;
  let decoded = value;
  for (let round = 0; round < 6; round++) {
    if (!decoded.startsWith('/') || decoded.startsWith('//') || /[\\\s]/u.test(decoded.split(/[?#]/u)[0] ?? '')) return null;
    if (decoded.includes('\\') || [...decoded].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return null;
    try {
      const path = new URL(decoded, 'https://edge.invalid').pathname.toLowerCase();
      if (path === '/login' || path.startsWith('/login/')) return null;
      const next = decodeURIComponent(decoded);
      if (next === decoded) return value;
      decoded = next;
    } catch { return null; }
  }
  return null;
}

export function loginDestination(value: unknown): string {
  const path = safeReturnPath(value);
  return path && path !== '/' ? path : '/dashboard';
}
