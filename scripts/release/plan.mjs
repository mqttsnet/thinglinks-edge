#!/usr/bin/env node
/**
 * The prepare step of the Release workflow: is there something to release, and may it be.
 *
 *   node scripts/release/plan.mjs
 *
 * Reads the GitHub Actions environment (GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA, and
 * PUBLISH_INPUT / DOCKERHUB_CONFIGURED from the workflow), asks git and Docker Hub, and writes
 * release, publish, version, tags, prerelease and latest_digest to GITHUB_OUTPUT.
 *
 *   · Every push to main runs it. When the git tag X.Y.Z already exists the version is released:
 *     the run ends successfully with release=false and a summary saying nothing was published.
 *     Ordinary merges without a version bump therefore never fail and never republish.
 *   · A published image X.Y.Z is never overwritten. An image pushed outside this workflow without
 *     a git tag ends the run the same way, with a warning.
 *   · X.Y and latest only move forward along main: the commit each was built from (the image's
 *     org.opencontainers.image.revision label) must be an ancestor of the release commit, or be
 *     recorded in scripts/release/accepted-revisions.txt, and its version must be older.
 *   · Every migration the image would ship is recorded in apps/manager/src/core/released-migrations.txt
 *     (scripts/release/migrations.mjs --all): once users' databases have run one, it never changes.
 *   · A manual run without "publish" is a rehearsal on any branch: what would stop a release is
 *     reported as a warning, and nothing is published.
 *
 * Problems with the version files themselves (scripts/release/version.mjs --check) stop a
 * release and a rehearsal alike.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { checkVersions } from './version.mjs';

const DEFAULT_IMAGE = 'docker.io/mqttsnet/thinglinks-edge';
const COMMIT = /^[0-9a-f]{40}$/;

/** Semver order: a positive number when a is newer. A prerelease sorts before its release. */
export function compareVersions(a, b) {
  const split = (v) => {
    const [core, pre] = String(v).replace(/^v/i, '').split(/-(.*)/s);
    return { core: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre ? pre.split('.') : [] };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (x.core[i] ?? 0) - (y.core[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

/** `<40-hex commit>  <reason>` per line; # starts a comment. */
export function parseAcceptedRevisions(text) {
  const accepted = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*/, '').trim();
    if (line === '') continue;
    const [commit, ...reason] = line.split(/\s+/);
    if (!COMMIT.test(commit)) throw new Error(`accepted-revisions.txt: "${commit}" is not a full 40-character commit hash`);
    if (reason.length === 0) throw new Error(`accepted-revisions.txt: ${commit} needs a reason`);
    accepted[commit] = reason.join(' ');
  }
  return accepted;
}

export function tagsFor(version) {
  if (version.includes('-')) return [version];
  return [version, version.split('.').slice(0, 2).join('.'), 'latest'];
}

/**
 * Pure decision over the facts the command line gathers. Returns what to do and why; errors
 * stop the run, warnings and notices are shown, the summary goes to the step summary.
 */
export function decide(facts) {
  const publishing = facts.mode === 'publish';
  const { version, sha } = facts;
  const image = facts.image ?? DEFAULT_IMAGE;
  const errors = [...facts.versionProblems];
  const warnings = [];
  const notices = [];
  const tags = tagsFor(version);
  const prerelease = version.includes('-');
  const problem = (message) => {
    if (publishing) errors.push(message);
    else warnings.push(`A release would stop here: ${message}`);
  };
  const plan = (release, summary) => ({
    release, publish: publishing && release, version, tags, prerelease,
    latestDigest: facts.images?.latest?.digest ?? '', errors, warnings, notices, summary,
  });

  if (facts.ref !== 'refs/heads/main') {
    problem(`Releases are published from main only, and this run is on ${facts.ref}.`);
  }
  if (!facts.onMain) problem(`${sha} is not on main. Releases are published from main only.`);

  if (facts.tagCommit) {
    const message = `${version} is already released (tag ${version} is commit ${facts.tagCommit}).`;
    if (publishing && errors.length === 0) {
      notices.push(message);
      return plan(false, `${message} Nothing was published by this run. To release, raise the version `
        + '(`node scripts/release/version.mjs --set X.Y.Z`) and write both changelogs in a pull request to dev, '
        + 'then merge dev into main.');
    }
    problem(`${message} Every release needs a new version.`);
  }

  const own = facts.images?.[version];
  if (own) {
    const message = `${image}:${version} is already on Docker Hub (built from ${own.revision || 'an unknown commit'}, `
      + `${own.digest}) but there is no git tag ${version}. A published version is never overwritten.`;
    if (publishing && errors.length === 0) {
      warnings.push(`${message} Nothing was published. Raise the version for a new release; if that image is the `
        + `release, tag its commit as ${version} and create the GitHub release by hand.`);
      return plan(false, `${message} Nothing was published by this run.`);
    }
    problem(message);
  }

  if (!facts.dockerhubConfigured) {
    problem('The repository secrets DOCKERHUB_USERNAME and DOCKERHUB_TOKEN are not set: the images cannot be published.');
  }
  for (const message of facts.migrationProblems) problem(message);

  for (const tag of tags.slice(1)) {
    const current = facts.images?.[tag];
    if (!current) continue;
    const from = `${image}:${tag}`;
    if (current.version && compareVersions(version, current.version) <= 0) {
      problem(`${from} is ${current.version}; ${version} is not newer, and moving ${tag} would make it older.`);
      continue;
    }
    if (!COMMIT.test(current.revision ?? '')) {
      problem(`${from} has no revision label (org.opencontainers.image.revision), so it cannot be shown to be on main.`);
    } else if (facts.ancestors?.[current.revision]) {
      notices.push(`${from} moves forward from ${current.revision} (${current.version || 'unknown version'}).`);
    } else if (facts.accepted?.[current.revision]) {
      notices.push(`${from} moves forward from ${current.revision}, recorded in scripts/release/accepted-revisions.txt: `
        + facts.accepted[current.revision]);
    } else {
      problem(`${from} was built from ${current.revision}, which is not an ancestor of ${sha}. Moving it would put its `
        + 'users on a build that lacks theirs. If that commit is known and moving on from it is intended, record it '
        + 'in scripts/release/accepted-revisions.txt.');
    }
  }

  const summary = publishing
    ? `Releasing ThingLinks Edge ${version} from \`${sha}\`: image tags \`${tags.join(' ')}\`.`
    : `Rehearsal of the ThingLinks Edge ${version} release from \`${sha}\` (${facts.ref}). Nothing is published.`;
  return plan(errors.length === 0, summary);
}

// ── Gathering the facts ─────────────────────────────────────────────────────

function sh(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The digest, version and revision behind an image tag, or null when the tag does not exist. */
export function inspectImage(ref, { attempts = 4, retryMs = 5000 } = {}) {
  const query = (format) => {
    for (let attempt = 1; ; attempt += 1) {
      const result = sh('docker', ['buildx', 'imagetools', 'inspect', ref, '--format', format]);
      if (result.status === 0) return JSON.parse(result.stdout);
      const message = `${result.stderr}${result.stdout}`.trim();
      // Only the registry saying so means "not published": a network error must not pass for it.
      if (/not found|manifest unknown/i.test(message)) return null;
      if (attempt >= attempts) throw new Error(`docker buildx imagetools inspect ${ref}: ${message}`);
      sleep(retryMs * attempt);
    }
  };
  const manifest = query('{{json .Manifest}}');
  if (manifest === null) return null;
  const image = query('{{json .Image}}') ?? {};
  const configs = 'config' in image ? [image] : Object.values(image);
  const label = (name) => [...new Set(configs.map((c) => c?.config?.Labels?.[name] ?? ''))];
  const versions = label('org.opencontainers.image.version');
  const revisions = label('org.opencontainers.image.revision');
  return {
    digest: manifest.digest,
    version: versions.length === 1 ? versions[0] : '',
    // Platforms built from different commits cannot be shown to be on main.
    revision: revisions.length === 1 ? revisions[0] : '',
  };
}

/** scripts/release/migrations.mjs --all on `root`: what keeps its migrations from being published. */
export function migrationProblems(root, env) {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'migrations.mjs');
  const result = spawnSync(process.execPath, [script, '--all'], { encoding: 'utf8', env: { ...env, TLE_VERSION_ROOT: root } });
  if (result.error) throw result.error;
  if (result.status === 0) return [];
  const prefix = 'migrations: ';
  const found = result.stderr.split('\n').filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length));
  return found.length > 0 ? found : [`scripts/release/migrations.mjs --all failed: ${`${result.stderr}${result.stdout}`.trim()}`];
}

function isAncestor(commit, of) {
  const result = sh('git', ['merge-base', '--is-ancestor', commit, of]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`git merge-base --is-ancestor ${commit} ${of}: ${result.stderr.trim()}`);
}

export function gather(env, root) {
  const event = env.GITHUB_EVENT_NAME ?? '';
  const mode = event === 'push' || (event === 'workflow_dispatch' && env.PUBLISH_INPUT === 'true') ? 'publish' : 'rehearsal';
  const sha = env.GITHUB_SHA ?? '';
  const image = env.IMAGE || DEFAULT_IMAGE;
  const { version, problems } = checkVersions(root);
  const registry = { attempts: Number(env.TLE_PLAN_ATTEMPTS ?? 4), retryMs: Number(env.TLE_PLAN_RETRY_MS ?? 5000) };

  const tag = sh('git', ['rev-parse', '-q', '--verify', `refs/tags/${version}^{commit}`]);
  const images = {};
  const ancestors = {};
  for (const name of tagsFor(version)) {
    images[name] = inspectImage(`${image}:${name}`, registry);
    const revision = images[name]?.revision;
    if (revision && COMMIT.test(revision) && !(revision in ancestors)) {
      ancestors[revision] = sh('git', ['cat-file', '-e', `${revision}^{commit}`]).status === 0 && isAncestor(revision, sha);
    }
  }
  return {
    mode, version, versionProblems: problems, migrationProblems: migrationProblems(root, env),
    ref: env.GITHUB_REF ?? '', sha, image,
    onMain: isAncestor(sha, 'origin/main'),
    tagCommit: tag.status === 0 ? tag.stdout.trim() : null,
    images, ancestors,
    accepted: parseAcceptedRevisions(readFileSync(join(root, 'scripts/release/accepted-revisions.txt'), 'utf8')),
    dockerhubConfigured: env.DOCKERHUB_CONFIGURED === 'true',
  };
}

function main(env) {
  const root = env.TLE_VERSION_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const plan = decide(gather(env, root));
  for (const notice of plan.notices) console.log(`::notice::${notice}`);
  for (const warning of plan.warnings) console.log(`::warning::${warning}`);
  for (const error of plan.errors) console.log(`::error::${error}`);
  const lines = [plan.summary, '', ...[...plan.errors, ...plan.warnings, ...plan.notices].map((line) => `- ${line}`)];
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  console.log(plan.summary);
  if (plan.errors.length > 0) return 1;
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, [
      `release=${plan.release}`, `publish=${plan.publish}`, `version=${plan.version}`, `tags=${plan.tags.join(' ')}`,
      `prerelease=${plan.prerelease}`, `latest_digest=${plan.latestDigest}`, '',
    ].join('\n'));
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.env);
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
