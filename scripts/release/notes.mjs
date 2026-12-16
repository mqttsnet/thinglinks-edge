#!/usr/bin/env node
/**
 * The GitHub release notes of one version, from its two changelog files.
 *
 *   node scripts/release/notes.mjs --version 1.0.3 --repo mqttsnet/thinglinks-edge \
 *     --commit <sha> --tags "1.0.3 1.0 latest" --digest sha256:… --assets dist/release
 *
 * changelogs/vX.Y.Z.md (developers, English) comes first, changelogs/vX.Y.Z.zh-CN.md (operators,
 * Chinese; the dialog the console shows after an upgrade) follows under its own heading. Relative
 * links are rewritten to the released commit, because a release page resolves them against
 * /releases/. Then how to install: the image tags and the digest they were put on, the Compose
 * file shipped in the image, and each offline bundle with the checksum from SHA256SUMS. An empty
 * --digest means a rehearsal: nothing was published.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HUB = 'mqttsnet/thinglinks-edge';

/** Rewrites relative markdown links of a file under `base` to the commit on GitHub. */
export function absolutizeLinks(text, { repo, commit, base }) {
  return text.replace(/(!?)\[([^\]]*)\]\(([^)\s]+)\)/g, (match, bang, label, target) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(target)) return match;
    const [path, anchor] = target.split(/(#.*)/s);
    const resolved = posix.normalize(posix.join(base, path));
    if (resolved.startsWith('..')) return match;
    const url = bang
      ? `https://raw.githubusercontent.com/${repo}/${commit}/${resolved}`
      : `https://github.com/${repo}/blob/${commit}/${resolved}`;
    return `${bang}[${label}](${url}${anchor ?? ''})`;
  });
}

function changelog(root, file) {
  let text;
  try {
    text = readFileSync(join(root, file), 'utf8');
  } catch {
    throw new Error(`${file} is missing: every release needs both changelogs`);
  }
  // The release page has its own title; the file's version heading would repeat it.
  return text.replace(/^\uFEFF?# .*\n+/, '').trim();
}

function size(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

function bundles(assets) {
  const sums = new Map(readFileSync(join(assets, 'SHA256SUMS'), 'utf8').trim().split('\n').filter(Boolean).map((line) => {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match) throw new Error(`SHA256SUMS: unexpected line "${line}"`);
    return [match[2], match[1]];
  }));
  const files = readdirSync(assets).filter((name) => name !== 'SHA256SUMS').sort();
  for (const name of files) {
    if (!sums.has(name)) throw new Error(`${name} is not listed in SHA256SUMS`);
  }
  return files.map((name) => ({
    name,
    platform: /-linux-([a-z0-9]+)\.tar\.gz$/.exec(name)?.[1] ?? '',
    size: size(statSync(join(assets, name)).size),
    sha256: sums.get(name),
  }));
}

export function releaseNotes({ root, version, repo, commit, tags, digest, assets }) {
  const links = { repo, commit, base: 'changelogs' };
  const developer = absolutizeLinks(changelog(root, `changelogs/v${version}.md`), links);
  const operator = absolutizeLinks(changelog(root, `changelogs/v${version}.zh-CN.md`), links)
    .replace(/^(#{1,5}) /gm, '#$1 ');
  const files = bundles(assets);
  const published = digest !== '';
  const image = `${HUB}:${version}`;
  const name = files[0]?.name.replace(/\.tar\.gz$/, '').replace(/-linux-[a-z0-9]+$/, '-linux-<arch>') ?? '';

  return [
    `<!-- Written by the Release workflow from changelogs/v${version}.md and changelogs/v${version}.zh-CN.md. -->`,
    developer,
    '',
    '## 简体中文',
    '',
    operator,
    '',
    '## Install · 安装',
    '',
    '### Docker image · Docker 镜像',
    '',
    ...(published ? ['```bash', `docker pull ${image}`, '```', ''] : []),
    '| | |',
    '| --- | --- |',
    `| Image | [\`${HUB}\`](https://hub.docker.com/r/${HUB}) |`,
    `| Tags | ${tags.map((tag) => `\`${tag}\``).join(' ')} |`,
    `| Digest | ${published ? `\`${digest}\`` : '(not published by a rehearsal)'} |`,
    '| Platforms | linux/amd64, linux/arm64 |',
    `| Commit | \`${commit}\` |`,
    '',
    'The image ships the Compose file that pins this version · 镜像内附带固定本版本的 Compose 文件：',
    '',
    '```bash',
    `docker run --rm --entrypoint cat ${image} /app/docker-compose.yml > docker-compose.yml`,
    '```',
    '',
    '### Offline bundles · 离线安装包',
    '',
    'Each bundle carries every image it needs and installs without internet access. Pick the architecture of the target machine · 每个包自带所需镜像，安装全程不联网；按目标机器架构选择：',
    '',
    '| File | Platform | Size | SHA-256 |',
    '| --- | --- | --- | --- |',
    ...files.map((file) => `| \`${file.name}\` | linux/${file.platform} | ${file.size} | \`${file.sha256}\` |`),
    '',
    '```bash',
    'sha256sum -c --ignore-missing SHA256SUMS      # Linux',
    'shasum -a 256 -c --ignore-missing SHA256SUMS  # macOS',
    `tar xzf ${name}.tar.gz && cd ${name} && ./install.sh`,
    '```',
    '',
    `See [scripts/offline/README.md](https://github.com/${repo}/blob/${commit}/scripts/offline/README.md) and `
      + `[docs/guides/upgrade.md](https://github.com/${repo}/blob/${commit}/docs/guides/upgrade.md) · `
      + '离线安装与升级步骤见以上两份文档。',
    '',
  ].join('\n');
}

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) throw new Error(`unexpected argument ${argv[i]}`);
    out[argv[i].slice(2)] = argv[i + 1];
  }
  for (const key of ['version', 'repo', 'commit', 'tags', 'assets']) {
    if (!out[key]) throw new Error(`--${key} is required`);
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const a = args(process.argv.slice(2));
    process.stdout.write(releaseNotes({
      root: process.env.TLE_VERSION_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
      version: a.version, repo: a.repo, commit: a.commit, tags: a.tags.split(/\s+/).filter(Boolean),
      digest: a.digest ?? '', assets: a.assets,
    }));
  } catch (error) {
    console.error(`notes: ${error.message}`);
    process.exitCode = 1;
  }
}
