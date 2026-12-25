import semver from 'semver';
import { NodePolicyError } from './policy.ts';

/**
 * 从节点源的版本里挑出要下载的那一个：符合批准范围的最高正式版。
 *
 * 范围的写法和 Node-RED 安装时的判断一致（两边都用 semver）。挑错的后果是下载了一个不在批准范围里的包，
 * 离线现场要到安装时才发现装不上。
 */
export function pickApprovedVersion(versions: readonly string[], range: string | undefined): string {
  const pick = semver.maxSatisfying([...versions], range ?? '*');
  if (pick) return pick;
  if (versions.length === 0) throw new NodePolicyError('源里没有可用版本');
  throw new NodePolicyError(range ? `源里没有符合 ${range} 的版本` : '源里只有预发布版本，请指定要批准的版本');
}
