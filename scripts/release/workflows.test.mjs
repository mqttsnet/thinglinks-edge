/**
 * Contracts of the CI and Release workflows, read from the YAML text (the repository convention,
 * see the workflow tests in apps/manager/scripts/verify-all.test.mjs). A workflow cannot run before
 * it is on main; these lock what it does until then, and every change after.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFileSync(join(REPO, file), 'utf8');
const CI = read('.github/workflows/ci.yml');
const RELEASE = read('.github/workflows/release.yml');

/** The text of each job under `jobs:`, by job id. */
function jobs(workflow) {
  const body = workflow.slice(workflow.indexOf('\njobs:\n') + 7);
  const blocks = {};
  let current;
  for (const line of body.split('\n')) {
    const match = /^ {2}([a-z][\w-]*):\s*$/.exec(line);
    if (match) {
      current = match[1];
      blocks[current] = '';
    } else if (current) {
      blocks[current] += `${line}\n`;
    }
  }
  return blocks;
}

const header = (workflow) => workflow.slice(0, workflow.indexOf('\njobs:\n'));
const composeDefault = (name) => new RegExp(`\\$\\{${name}:-([^}]+)\\}`).exec(read('docker-compose.yml'))?.[1];

test('CI can be called by Release, without cancelling or being cancelled by other runs', () => {
  assert.match(header(CI), /\n {2}workflow_call:\n/);
  assert.match(header(CI), /\npermissions:\n {2}contents: read\n/);
  assert.match(header(CI), /group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.workflow == 'CI' && github\.ref \|\| github\.run_id \}\}/);
  assert.match(CI, /^name: CI$/m, 'the concurrency group relies on this name');
  // CI also runs on pull requests from forks: it holds no secret and publishes nothing.
  assert.doesNotMatch(CI, /secrets\.|docker push|push: true|contents: write/);
});

test('every pull request checks the version files and the release scripts', () => {
  const check = jobs(CI).check;
  assert.match(check, /run: node scripts\/release\/version\.mjs --check/);
  assert.match(check, /run: node --test scripts\/release\/\*\.test\.mjs/);
  // Before installing dependencies: it needs none, and a mismatch should fail fast.
  assert.ok(check.indexOf('version.mjs --check') < check.indexOf('pnpm install'));
});

test('every self-test of the full regression entry also runs in the required check job', () => {
  const entry = read('apps/manager/scripts/verify-all.sh');
  const check = jobs(CI).check;
  const tokens = [...new Set(entry.match(/scripts\/[\w./*-]+\.test\.c?mjs|scripts\/[\w./*-]+\.test\.cjs/g))];
  assert.ok(tokens.length >= 20, 'verify-all.sh self-test list not found');
  const missing = tokens.filter((token) => {
    // verify-all.sh runs the Manager's own scripts from apps/manager, the repository's from the root.
    const manager = existsSync(join(REPO, 'apps/manager', token.includes('*') ? dirname(token) : token));
    return !check.includes(manager ? `apps/manager/${token}` : token);
  });
  assert.deepEqual(missing, [], 'self-tests that only the non-required verify job would run');
});

test('the self-tests that import the Manager build run after it', () => {
  const check = jobs(CI).check;
  const build = check.indexOf('run: pnpm build');
  assert.ok(build > 0);
  for (const test of ['verify-temp-parent.test.mjs', 'verify-nodes.test.mjs', 'real-instance-fixture.test.mjs']) {
    assert.ok(check.indexOf(test) > build, `${test} must run after pnpm build`);
  }
});

test('Release runs on every push to main and by hand, never on a tag push', () => {
  assert.match(header(RELEASE), /\non:\n {2}push:\n {4}branches: \[main\]\n {2}workflow_dispatch:\n {4}inputs:\n {6}publish:\n/);
  assert.match(header(RELEASE), /publish:\n\s+description: .+\n\s+type: boolean\n\s+default: false\n/);
  assert.doesNotMatch(header(RELEASE), /tags:/);
  assert.match(header(RELEASE), /\npermissions:\n {2}contents: read\n/);
  assert.match(header(RELEASE), /group: \$\{\{ \(github\.event_name == 'push' \|\| inputs\.publish\) && 'release' \|\| format\('release-rehearsal-\{0\}', github\.ref\) \}\}/);
  assert.match(header(RELEASE), /cancel-in-progress: false/);
});

test('the jobs run in order: prepare, then CI and the candidate, verify, release', () => {
  const all = jobs(RELEASE);
  assert.deepEqual(Object.keys(all), ['prepare', 'ci', 'candidate', 'verify', 'release']);
  assert.match(all.prepare, /fetch-depth: 0/);
  assert.match(all.prepare, /run: node scripts\/release\/plan\.mjs/);
  assert.match(all.ci, /needs: prepare\n\s+if: needs\.prepare\.outputs\.release == 'true'\n\s+uses: \.\/\.github\/workflows\/ci\.yml\n/);
  assert.match(all.release, /needs: \[prepare, ci, candidate, verify\]/);
  for (const gate of ["needs.ci.result == 'success'", "needs.verify.result == 'success'", "needs.prepare.outputs.release == 'true'"]) {
    assert.ok(all.release.includes(gate), gate);
  }
  // Nothing after prepare runs when the version is already released.
  for (const job of ['ci', 'candidate', 'verify', 'release']) assert.ok(all[job].includes("needs.prepare.outputs.release == 'true'"), job);
});

test('only the release job can write to the repository', () => {
  const all = jobs(RELEASE);
  assert.equal(RELEASE.match(/^\s+contents: write$/gm)?.length, 1);
  assert.doesNotMatch(RELEASE, /^\s+(?:actions|packages|id-token|pull-requests|issues|deployments): write$/m);
  assert.match(all.release, /permissions:\n\s+contents: write\n/);
});

test('the candidate is pushed by digest only, once, and only when publishing', () => {
  const { candidate } = jobs(RELEASE);
  assert.match(candidate, /if: needs\.prepare\.outputs\.release == 'true' && needs\.prepare\.outputs\.publish == 'true'/);
  assert.match(candidate, /platforms: linux\/amd64,linux\/arm64/);
  assert.match(candidate, /outputs: type=image,name=\$\{\{ env\.IMAGE \}\},push-by-digest=true,name-canonical=true,push=true/);
  assert.doesNotMatch(candidate, /\n\s+tags:/);
  assert.match(candidate, /IMAGE_REVISION=\$\{\{ github\.sha \}\}/);
  assert.match(candidate, /IMAGE_VERSION=\$\{\{ needs\.prepare\.outputs\.version \}\}/);
});

test('each architecture smoke-tests the candidate and builds and checks its offline bundle', () => {
  const { verify } = jobs(RELEASE);
  assert.match(verify, /- arch: amd64\n\s+runner: ubuntu-latest\n\s+- arch: arm64\n\s+runner: ubuntu-24\.04-arm\n/);
  assert.match(verify, /docker pull "\$IMAGE@\$DIGEST"/);
  assert.match(verify, /node scripts\/release\/smoke-image\.mjs --image "mqttsnet\/thinglinks-edge:\$VERSION" --version "\$VERSION" --revision "\$GITHUB_SHA"/);
  assert.match(verify, /bash scripts\/build-offline-bundle\.sh --out dist-offline/);
  assert.match(verify, /node apps\/manager\/scripts\/verify-offline-bundle\.mjs "\$bundle" "mqttsnet\/thinglinks-edge:\$VERSION" "\$config"/);
  // A rehearsal builds on each runner and never pushes.
  assert.match(verify, /load: true\n\s+push: false\n/);
});

test('the offline bundles carry exactly the images the Compose file defaults to', () => {
  const tags = /OFFLINE_NODE_RED_TAGS: (\S+)/.exec(RELEASE)?.[1];
  const init = /OFFLINE_INIT_IMAGE: (\S+)/.exec(RELEASE)?.[1];
  assert.equal(tags, composeDefault('ALLOWED_IMAGE_TAGS'));
  assert.equal(init, composeDefault('INIT_IMAGE'));
  const bundle = read('scripts/build-offline-bundle.sh');
  assert.ok(bundle.includes(`ALLOWED_IMAGE_TAGS="\${ALLOWED_IMAGE_TAGS:-${tags}}"`));
  assert.ok(bundle.includes(`INIT_IMAGE="\${INIT_IMAGE:-${init}}"`));
});

test('release: draft with assets read back, image tags on the verified digest read back, then public', () => {
  const { release } = jobs(RELEASE);
  const order = [
    'node scripts/release/notes.mjs',
    'gh release create "$TAG" --draft --target "$GITHUB_SHA"',
    'node scripts/release/verify-github-release.mjs "$TAG" dist/release\n',
    'docker buildx imagetools create "${args[@]}" "$IMAGE@$DIGEST"',
    'docker buildx imagetools inspect "$IMAGE:$tag"',
    'gh release edit "$TAG" --draft=false',
    'node scripts/release/verify-github-release.mjs "$TAG" dist/release --public',
    'peter-evans/dockerhub-description@v4',
  ];
  const positions = order.map((step) => release.indexOf(step));
  for (const [i, step] of order.entries()) assert.ok(positions[i] > 0, step);
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'release steps out of order');
  assert.match(release, /readme-filepath: \.\/docs\/dockerhub-overview\.md/);
  assert.match(release, /EXPECTED_COMMIT: \$\{\{ github\.sha \}\}/);
  // Edge tags have no v; a rehearsal only ever touches its own draft.
  assert.match(release, /TAG: \$\{\{ needs\.prepare\.outputs\.publish == 'true' && needs\.prepare\.outputs\.version \|\| format\('rehearsal-\{0\}-\{1\}', github\.run_id, github\.run_attempt\) \}\}/);
  assert.doesNotMatch(RELEASE, /format\('v\{0\}'/);
  assert.match(release, /- name: 删除演练草稿\n\s+if: always\(\) && env\.PUBLISH != 'true'/);
  for (const step of ['imagetools create', 'gh release edit', 'dockerhub-description', 'docker/login-action']) {
    const at = release.indexOf(step);
    const block = release.slice(release.lastIndexOf('\n      - ', at), release.indexOf('\n      - ', at));
    assert.match(block, /if: env\.PUBLISH == 'true'/, `${step} must be publish-only`);
  }
});

test('Release is the only publishing path', () => {
  const workflows = readdirSync(join(REPO, '.github/workflows'));
  assert.deepEqual(workflows.sort(), ['ci.yml', 'release.yml']);
  assert.equal(existsSync(join(REPO, 'scripts/publish-image.sh')), false);
  for (const workflow of workflows) assert.doesNotMatch(read(`.github/workflows/${workflow}`), /docker push/);
  for (const file of ['CONTRIBUTING.md', 'docs/README.md', 'docs/dockerhub-overview.md', 'apps/manager/Dockerfile',
    'README.md', 'README.zh-CN.md']) {
    assert.doesNotMatch(read(file), /publish-image/, file);
  }
});
