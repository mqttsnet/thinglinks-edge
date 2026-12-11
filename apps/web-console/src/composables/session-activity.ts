/** No periodic timer: a background tab or an automatic poll cannot manufacture user activity. */
export function createActivityReporter(options: {
  report: () => Promise<void>; active: () => boolean; visible: () => boolean;
  onExpired: () => void; now?: () => number;
}): (event: Pick<Event, 'isTrusted'>) => Promise<void> {
  let lastSent = Number.NEGATIVE_INFINITY;
  let inFlight = false;
  const now = options.now ?? Date.now;
  return async event => {
    if (!event.isTrusted || !options.active() || !options.visible() || inFlight || now() - lastSent < 30_000) return;
    inFlight = true; lastSent = now();
    try { await options.report(); }
    catch (error) {
      if (typeof error === 'object' && error !== null && 'status' in error && error.status === 401) options.onExpired();
      // Transient network failures are retried at the next qualifying interaction.
    } finally { inFlight = false; }
  };
}
