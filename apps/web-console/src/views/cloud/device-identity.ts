/**
 * 设备编码归属卡片的纯函数：排序、过滤、哪些冲突还值得显示。
 */
import type { DeviceIdentityConflict, DeviceIdentityEntry, DeviceIdentityOverview } from '../../api/types.ts';

export interface IdentityRow extends DeviceIdentityEntry {
  /** 授权给了不止一个实例 */
  shared: boolean;
  /** 最近有别的实例用它被拒 */
  conflicted: boolean;
}

/**
 * 冲突里已经被授权的那几条不再显示：授权之后服务端会清掉对应记录，
 * 但页面上拿到的是同一次请求的快照，留着会让人以为还要再点一次。
 */
export function openConflicts(overview: DeviceIdentityOverview): DeviceIdentityConflict[] {
  const granted = new Set(overview.identities.flatMap(entry => entry.instances.map(item => `${entry.nodeId}\u0000${item.instanceId}`)));
  return overview.conflicts.filter(item => !granted.has(`${item.nodeId}\u0000${item.instanceId}`));
}

/** 有冲突的排最前，其次是多实例共享的，其余按编码；关键字同时匹配编码与实例 */
export function identityRows(overview: DeviceIdentityOverview, keyword = ''): IdentityRow[] {
  const conflicted = new Set(openConflicts(overview).map(item => item.nodeId));
  const needle = keyword.trim().toLowerCase();
  const rows = overview.identities
    .filter(entry => !needle || entry.nodeId.toLowerCase().includes(needle)
      || entry.instances.some(item => item.instanceId.toLowerCase().includes(needle)))
    .map(entry => ({ ...entry, shared: entry.instances.length > 1, conflicted: conflicted.has(entry.nodeId) }));
  const rank = (row: IdentityRow) => (row.conflicted ? 0 : row.shared ? 1 : 2);
  return rows.sort((a, b) => rank(a) - rank(b) || a.nodeId.localeCompare(b.nodeId));
}
