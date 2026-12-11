/**
 * Give a verifier run root back to the (non-root) verifier user before removing it.
 *
 * The Manager, the restore maintenance process and Node-RED all run as uid 1000 and
 * keep their data private (0700 directories, 0600 files: npm seeds, spool, restored
 * snapshots). On native Linux a non-root CI runner cannot remove those files from its
 * own temporary root. Docker Desktop maps ownership and never needs this.
 *
 * The helper only ever runs after the caller has proven the root is its own (owner
 * marker, canonical temp parent, random name). It has no network, drops every
 * capability except CHOWN and DAC_OVERRIDE, and never dereferences symbolic links, so
 * a link planted inside the root cannot redirect the ownership change outside it.
 */
import { execFileSync } from 'node:child_process';

export const RECLAIM_OWNER = process.platform === 'linux' && typeof process.getuid === 'function'
  && process.getuid() !== 0
  ? `${process.getuid()}:${process.getgid()}`
  : undefined;

/**
 * @param {{ root: string, image: string, name: string, labels?: Record<string, string> }} input
 * @returns {boolean} whether ownership was reclaimed (false where it is never needed)
 */
export function reclaimRunRoot({ root, image, name, labels = {} }) {
  if (!RECLAIM_OWNER) return false;
  if (!root.startsWith('/') || root === '/') throw new Error(`refusing to reclaim an unsafe root: ${root}`);
  if (!image) throw new Error('reclaiming a verifier root requires the image under test');
  execFileSync('docker', [
    'run', '--rm', '--name', name,
    ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    '--user', '0:0', '--network', 'none', '--read-only',
    '--cap-drop', 'ALL', '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE',
    '--security-opt', 'no-new-privileges:true',
    '-v', `${root}:${root}`,
    '--entrypoint', 'chown', image, '-R', '-h', RECLAIM_OWNER, root,
  ], { stdio: 'pipe' });
  return true;
}
