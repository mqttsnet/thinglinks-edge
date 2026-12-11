import { FieldRegistry } from '../../core/edge/registry.ts';
import { deployedObserverFilter } from '../../core/flows/presence-retirement.ts';
import type { FlowNode } from '../../core/flows/types.ts';
import type { HttpContext } from '../context.ts';

/**
 * Called only after Node-RED accepted a deploy. Retiring removed collectors publishes their device
 * state at once instead of after the collector lease lapses. A failure here leaves the lease as the
 * fallback and never turns a completed deploy into an error.
 */
export function retireDeployedObservers(ctx: Pick<HttpContext, 'db' | 'presence'> & { presenceObservers?: HttpContext['presenceObservers'] | undefined },
  instanceId: string, before: readonly FlowNode[] | null | undefined, after: readonly FlowNode[]): void {
  const observers = ctx.presenceObservers;
  if (!observers) return;
  try {
    const changed = observers.retireObservers(instanceId, deployedObserverFilter(before, after));
    if (!changed.length) return;
    const registry = new FieldRegistry(ctx.db);
    for (const item of changed) {
      if (item.state !== undefined) registry.setObservedOnline(item.instanceId, item.nodeId, item.state);
      ctx.presence?.observeAggregate(item.instanceId, item.nodeId, item.state, false);
    }
  } catch (error) {
    console.warn(`[field-presence] 部署后未能退役已移除的采集观察者，将等待其租约过期：${(error as Error).message}`);
  }
}
