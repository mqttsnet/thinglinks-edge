#!/usr/bin/env node
/**
 * The product version, kept in step everywhere it is written down.
 *
 *   node scripts/release/version.mjs              # print the version (root package.json)
 *   node scripts/release/version.mjs --check      # every place agrees and both changelogs exist
 *   node scripts/release/version.mjs --set 1.0.3  # write 1.0.3 into every place (not the changelogs)
 *
 * The root package.json is the source. The same number also lives in the other two
 * package.json files, in the runtime constant the console footer and /api/version report
 * (apps/manager/src/core/version.ts), and in the Manager image named by the Compose files,
 * .env.example and the install instructions. The image ships its own docker-compose.yml
 * (/app/docker-compose.yml), so a stale default there would install the previous Manager from
 * the new image's own instructions; a stale one in .env.example overrides the right default.
 *
 * CI runs --check on every pull request; the Release workflow runs it again on the commit
 * it releases. A mismatch never builds into an image that contradicts itself.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const VERSION_FILES = [
  'package.json',
  'apps/manager/package.json',
  'apps/web-console/package.json',
  'apps/manager/src/core/version.ts',
  'docker-compose.yml',
  'docker-compose.build.yml',
  '.env.example',
  'docs/architecture/deployment.md',
];
/** Files that name the version only as the tag of the published Manager image. */
const IMAGE_FILES = VERSION_FILES.slice(4);

/** X.Y.Z or X.Y.Z-prerelease, without a leading v and without leading zeros. */
export const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;

const PACKAGE_VERSION = /^(\s*"version"\s*:\s*")([^"]*)(")/m;
const RUNTIME_VERSION = /^(export const VERSION = ')([^']*)(';)$/m;
// The empty third group keeps the three patterns interchangeable in setVersion.
const COMPOSE_IMAGE = /(mqttsnet\/thinglinks-edge:)([^}\s"']+)()/g;

function read(root, file) {
  return readFileSync(join(root, file), 'utf8');
}

/** Every place the version is written, with the value found there. */
export function readVersions(root) {
  const places = [];
  for (const file of VERSION_FILES.slice(0, 3)) {
    places.push({ file, value: String(JSON.parse(read(root, file)).version ?? '') });
  }
  places.push({
    file: 'apps/manager/src/core/version.ts',
    value: RUNTIME_VERSION.exec(read(root, 'apps/manager/src/core/version.ts'))?.[2] ?? '',
  });
  for (const file of IMAGE_FILES) {
    const values = [...read(root, file).matchAll(COMPOSE_IMAGE)].map((match) => match[2]);
    if (values.length === 0) places.push({ file, value: '' });
    for (const value of values) places.push({ file, value });
  }
  return places;
}

export function checkVersions(root) {
  const places = readVersions(root);
  const version = places[0].value;
  const problems = [];
  if (!SEMVER.test(version)) {
    problems.push(`package.json version "${version}" is not X.Y.Z or X.Y.Z-prerelease (no leading v)`);
  }
  for (const { file, value } of places.slice(1)) {
    if (value === '') problems.push(`${file} no longer names the version (expected ${version})`);
    else if (value !== version) problems.push(`${file} has ${value}, package.json has ${version}`);
  }
  // Both files, in the same pull request as the bump. The zh-CN one is the dialog the console
  // shows after an upgrade; a missing file is not an error at runtime, the dialog just never
  // appears. The English one is the release notes on GitHub.
  for (const file of [`changelogs/v${version}.md`, `changelogs/v${version}.zh-CN.md`]) {
    const path = join(root, file);
    if (!existsSync(path)) problems.push(`${file} is missing`);
    else if (readFileSync(path, 'utf8').trim() === '') problems.push(`${file} is empty`);
  }
  return { version, problems };
}

export function setVersion(root, version) {
  if (!SEMVER.test(version)) throw new Error(`${version} is not X.Y.Z or X.Y.Z-prerelease (no leading v)`);
  const replace = (file, pattern) => {
    const text = read(root, file);
    if (!new RegExp(pattern.source, pattern.flags.replace('g', '')).test(text)) {
      throw new Error(`${file}: the version is no longer where version.mjs expects it`);
    }
    writeFileSync(join(root, file), text.replace(pattern, (_match, before, _old, after) => `${before}${version}${after}`));
  };
  for (const file of VERSION_FILES.slice(0, 3)) replace(file, PACKAGE_VERSION);
  replace('apps/manager/src/core/version.ts', RUNTIME_VERSION);
  for (const file of IMAGE_FILES) replace(file, COMPOSE_IMAGE);
}

function main(argv) {
  const root = process.env.TLE_VERSION_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const [command, value] = argv;
  if (command === undefined) {
    console.log(readVersions(root)[0].value);
    return 0;
  }
  if (command === '--check' && value === undefined) {
    const { version, problems } = checkVersions(root);
    for (const problem of problems) console.error(`version: ${problem}`);
    if (problems.length > 0) {
      console.error('version: run `node scripts/release/version.mjs --set X.Y.Z` and write both changelogs');
      return 1;
    }
    console.log(`version ${version}: ${VERSION_FILES.length} files and both changelogs agree`);
    return 0;
  }
  if (command === '--set' && value !== undefined) {
    if (!SEMVER.test(value)) {
      console.error(`version: ${value} is not X.Y.Z or X.Y.Z-prerelease (no leading v)`);
      return 2;
    }
    setVersion(root, value);
    console.log(`version ${value} written to ${VERSION_FILES.join(', ')}`);
    console.log(`next: write changelogs/v${value}.md and changelogs/v${value}.zh-CN.md`);
    return 0;
  }
  console.error('usage: version.mjs [--check | --set X.Y.Z]');
  return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
