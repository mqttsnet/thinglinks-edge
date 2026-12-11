import { presenceObserverDevice } from './templates/presence-flow.ts';
import type { FlowNode } from './types.ts';

export interface DeployedObserver { nodeId: string; observerId: string; live: boolean }

/**
 * Which presence collectors a completed deploy left behind. Node-RED now runs only `after`, so a
 * collector removed by this deploy can no longer renew, and a node that now observes another device
 * never uses its old device scope again. An absent collector that was not in `before` but still holds
 * a lease is kept: it may be a runtime copy whose id never appears in flow JSON (a subflow instance),
 * and its lease still lapses on its own. Absent collectors whose lease already lapsed are stale.
 */
export function deployedObserverFilter(before: readonly FlowNode[] | null | undefined, after: readonly FlowNode[]) {
  const deployed = new Set(after.map(node => node.id));
  const removed = new Set((before ?? []).map(node => node.id).filter(id => !deployed.has(id)));
  const targets = new Map<string, string>();
  for (const node of after) {
    const device = presenceObserverDevice(node);
    if (device !== undefined) targets.set(node.id, device);
  }
  return (observer: DeployedObserver): boolean => deployed.has(observer.observerId)
    ? targets.has(observer.observerId) && targets.get(observer.observerId) !== observer.nodeId
    : removed.has(observer.observerId) || !observer.live;
}
