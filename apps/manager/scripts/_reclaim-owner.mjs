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
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const RUNNER_OWNER = process.platform === 'linux' && typeof process.getuid === 'function'
  ? `${process.getuid()}:${process.getgid()}`
  : undefined;
/** Set only where the verifier is neither root nor already the data owner (1000:1000). */
export const RECLAIM_OWNER = RUNNER_OWNER && process.getuid() !== 0 && RUNNER_OWNER !== '1000:1000'
  ? RUNNER_OWNER
  : undefined;

/**
 * @param {{ root: string, image?: string, name?: string, labels?: Record<string, string> }} input
 *   image defaults to the Manager image under test (verify-all exports MANAGER_IMAGE).
 * @returns {boolean} whether ownership was reclaimed (false where it is never needed)
 */
export function reclaimRunRoot({
  root,
  image = process.env.MANAGER_IMAGE?.trim(),
  name = `tle-reclaim-${randomBytes(6).toString('hex')}`,
  labels = {},
}) {
  if (!RECLAIM_OWNER) return false;
  if (!root.startsWith('/') || root === '/') throw new Error(`refusing to reclaim an unsafe root: ${root}`);
  if (!image) throw new Error('reclaiming a verifier root on Linux requires MANAGER_IMAGE');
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

/** The uid:gid the Manager, restore maintenance and Node-RED write instance data as. */
export const DATA_OWNER = '1000:1000';

/**
 * Read one file of live instance data for an assertion. Instance directories are
 * 1000:1000 0770, so on native Linux a non-root verifier cannot even traverse them;
 * reclaiming ownership would break the running instance. Read it as the data owner
 * instead, in a container with no network and no capabilities, mounted read-only.
 * `--mount` (unlike `-v`) refuses a missing source instead of creating it as root.
 *
 * @param {string} path absolute file path
 * @param {{ image?: string }} [options] defaults to the Manager image under test
 * @returns {Promise<Buffer>} file bytes; rejects with code ENOENT if the file is missing
 */
export async function readDataOwnerFile(path, { image = process.env.MANAGER_IMAGE?.trim() } = {}) {
  if (!RECLAIM_OWNER) return readFile(path);
  if (!path.startsWith('/') || path.endsWith('/')) throw new Error(`refusing to read an unsafe path: ${path}`);
  if (!image) throw new Error('reading instance data on Linux requires MANAGER_IMAGE');
  const dir = dirname(path);
  try {
    return execFileSync('docker', [
      'run', '--rm', '--user', DATA_OWNER, '--network', 'none', '--read-only',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
      '--mount', `type=bind,source=${dir},target=${dir},readonly`,
      '--entrypoint', 'sh', image, '-c', 'test -f "$1" || exit 44; exec cat -- "$1"', 'sh', path,
    ], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    const stderr = String(error?.stderr ?? '');
    if (error?.status === 44 || /bind source path does not exist|no such file or directory/i.test(stderr)) {
      throw Object.assign(new Error(`ENOENT: no such file, open '${path}'`), { code: 'ENOENT', path });
    }
    throw error;
  }
}
