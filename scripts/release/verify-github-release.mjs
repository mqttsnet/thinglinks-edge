#!/usr/bin/env node
/**
 * Read a GitHub release back and compare it with the files that were meant to be on it.
 *
 *   node scripts/release/verify-github-release.mjs <tag> <dir>            # the draft, through the API
 *   node scripts/release/verify-github-release.mjs <tag> <dir> --public   # ... and as users get it
 *
 * Every file in <dir> must be on the release with the same size and SHA-256 (GitHub's asset
 * digest), and the release must have no other file. With --public the release must be published,
 * its tag must point at $EXPECTED_COMMIT (when set), every file must download from the public URL,
 * and the public SHA256SUMS must equal the one in <dir>.
 *
 * Needs gh with GH_TOKEN; GITHUB_REPOSITORY names the repository (owner/name).
 * Ported from ThingPrism's scripts/release/verify-github-release.sh.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

class ReadBackError extends Error {}

function gh(args) {
  const result = spawnSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new ReadBackError(`gh ${args.slice(0, 2).join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

async function download(url, options = {}) {
  let last;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const response = await globalThis.fetch(url, { redirect: 'follow', signal: globalThis.AbortSignal.timeout(60000), ...options });
      if (response.ok) return response;
      last = `HTTP ${response.status}`;
      if (response.status === 404) break;
    } catch (error) {
      last = error.message;
    }
    await new Promise((done) => { globalThis.setTimeout(done, attempt * 1000); });
  }
  throw new ReadBackError(`${url} does not download (${last})`);
}

export async function verifyRelease(tag, dir, { publicRelease = false, env = process.env } = {}) {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new ReadBackError('set GITHUB_REPOSITORY=owner/name');
  const release = JSON.parse(gh(['release', 'view', tag, '--repo', repo, '--json', 'apiUrl,isDraft,url']));
  const remote = new Map(gh(['api', '--paginate', `${release.apiUrl}/assets?per_page=100`,
    '--jq', '.[] | [.name, .size, (.digest // "-")] | @tsv'])
    .trim().split('\n').filter(Boolean).map((line) => {
      const [name, size, digest] = line.split('\t');
      return [name, { size: Number(size), digest }];
    }));

  const files = readdirSync(dir).sort();
  if (files.length === 0) throw new ReadBackError(`${dir} is empty`);
  for (const name of files) {
    const asset = remote.get(name);
    if (!asset) throw new ReadBackError(`${tag} has no ${name}`);
    const data = readFileSync(join(dir, name));
    const size = statSync(join(dir, name)).size;
    if (asset.size !== size) throw new ReadBackError(`${tag}: ${name} is ${asset.size} bytes, expected ${size}`);
    const want = `sha256:${createHash('sha256').update(data).digest('hex')}`;
    if (asset.digest === '-') console.log(`::warning::${tag}: GitHub reports no digest for ${name}; checked its size only`);
    else if (asset.digest !== want) throw new ReadBackError(`${tag}: ${name} is ${asset.digest}, expected ${want}`);
  }
  if (remote.size !== files.length) {
    throw new ReadBackError(`${tag} has ${remote.size} files, expected the ${files.length} in ${dir}: ${[...remote.keys()].join(' ')}`);
  }
  console.log(`${tag} has the ${files.length} files of ${dir}, byte for byte`);
  if (!publicRelease) return;

  if (release.isDraft !== false) throw new ReadBackError(`${tag} is still a draft`);
  if (env.EXPECTED_COMMIT) {
    const commit = gh(['api', `repos/${repo}/commits/${tag}`, '--jq', '.sha']).trim();
    if (commit !== env.EXPECTED_COMMIT) throw new ReadBackError(`tag ${tag} points at ${commit}, expected ${env.EXPECTED_COMMIT}`);
  }
  const base = env.TLE_RELEASE_DOWNLOAD_BASE || `https://github.com/${repo}/releases/download`;
  for (const name of files) {
    // The first byte is enough: the content was compared above, by digest.
    const url = `${base}/${tag}/${encodeURIComponent(name)}`;
    try {
      const response = await download(url, { headers: { range: 'bytes=0-0' } });
      await response.arrayBuffer();
    } catch (error) {
      throw new ReadBackError(`${name} does not download: ${error.message}`);
    }
  }
  if (files.includes('SHA256SUMS')) {
    const published = await (await download(`${base}/${tag}/SHA256SUMS`)).text();
    if (published !== readFileSync(join(dir, 'SHA256SUMS'), 'utf8')) {
      throw new ReadBackError(`the public ${base}/${tag}/SHA256SUMS differs from the one built`);
    }
  }
  console.log(`${release.url} is public and serves all ${files.length} files`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [tag, dir, flag] = process.argv.slice(2);
  try {
    if (!tag || !dir || (flag !== undefined && flag !== '--public')) {
      throw new ReadBackError('usage: verify-github-release.mjs <tag> <dir> [--public]');
    }
    await verifyRelease(tag, dir, { publicRelease: flag === '--public' });
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
