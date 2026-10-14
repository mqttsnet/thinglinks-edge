import type { Db } from '../db.ts';
import type { DashboardField } from './types.ts';

export type VisibleInstances = 'all' | ReadonlySet<string>;
export type InstanceRuntimeEvidence = ReadonlyMap<string, 'running' | 'unavailable' | 'unknown'>;

/** Count in SQLite: dashboard reads neither point JSON nor device addresses. */
export function readFieldSummary(db: Db, visible: VisibleInstances, runtime?: InstanceRuntimeEvidence): DashboardField {
  const args = visible === 'all' ? [] : [JSON.stringify([...visible])];
  const where = (alias: string) => visible === 'all' ? '' : `WHERE ${alias}.instance_id IN (SELECT value FROM json_each(?))`;
  // Match PresenceObservers.aggregate exactly, including retired observers and the
  // unknown-source capacity fence. Expiring leases is the existing observer job's
  // responsibility; this read-only dashboard must not create presence transitions.
  const devices = db.prepare(`WITH runtime AS (SELECT key instance_id, value state FROM json_each(?)), observed AS (
    SELECT d.instance_id, CASE
      WHEN od.instance_id IS NULL THEN CASE WHEN d.online=1 THEN 'online' WHEN d.last_seen IS NULL THEN 'unknown' ELSE 'offline' END
      WHEN EXISTS(SELECT 1 FROM presence_observer o WHERE o.instance_id=d.instance_id AND o.node_id=d.node_id AND o.state='online') THEN 'online'
      WHEN od.blocked_unknown=0
        AND EXISTS(SELECT 1 FROM presence_observer o WHERE o.instance_id=d.instance_id AND o.node_id=d.node_id)
        AND NOT EXISTS(SELECT 1 FROM presence_observer o WHERE o.instance_id=d.instance_id AND o.node_id=d.node_id AND o.state!='offline') THEN 'offline'
      ELSE 'unknown' END AS state
    FROM field_device d LEFT JOIN presence_observer_device od ON od.instance_id=d.instance_id AND od.node_id=d.node_id
    ${where('d')}
  ), states AS (
    SELECT CASE WHEN r.state='unavailable' THEN 'offline'
      WHEN o.state='online' AND coalesce(r.state,'unknown')!='running' THEN 'unknown'
      ELSE o.state END AS state
    FROM observed o LEFT JOIN runtime r ON r.instance_id=o.instance_id
  ) SELECT count(*) total, coalesce(sum(state='online'),0) online,
    coalesce(sum(state='offline'),0) offline, coalesce(sum(state='unknown'),0) unknown FROM states`)
    .get(JSON.stringify(Object.fromEntries(runtime ?? [])), ...args) as DashboardField['devices'];
  const tags = db.prepare(`SELECT count(*) total,
    coalesce(sum(t.last_at IS NOT NULL AND t.quality='good'),0) good,
    coalesce(sum(t.last_at IS NOT NULL AND t.quality NOT IN ('good','','unknown')),0) bad,
    coalesce(sum(t.last_at IS NULL OR t.quality IN ('','unknown')),0) unknown,
    max(t.last_at) lastReportedAt FROM field_tag t ${where('t')}`).get(...args) as DashboardField['tags'] & { lastReportedAt: string | null };
  return { devices, tags: { total: tags.total, good: tags.good, bad: tags.bad, unknown: tags.unknown }, lastReportedAt: tags.lastReportedAt };
}
