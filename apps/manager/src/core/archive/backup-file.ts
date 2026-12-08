/** Bounded-memory backup IO. v2 bytes remain compatible with existing .tle-backup files. */
import { constants, type Stats } from 'node:fs';
import { open, mkdir, mkdtemp, rm, chmod, symlink, lstat, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { BACKUP_FORMAT, BackupError, backupEncryptionKey, keyFingerprint, parseBackupManifest,
  validateRestoreEntries, type BackupManifest, type CreateBackupOptions } from './backup.ts';
import { snapshotInstance } from './backup-snapshot.ts';
import { validateBackupLinks } from './backup-links.ts';
import { parsePaxHeader, parseTarBlock, tarEntryPrefix, type TarEntry } from './tar.ts';
import { withRestoreTransaction } from './restore-transaction.ts';
import { assertValidId } from '../instance/container-spec.ts';
import { openDb } from '../db.ts';

const MAGIC = Buffer.from('TLEBACK2');
const HEADER_SIZE = 36, CHUNK_SIZE = 64 * 1024, MAX_ENTRIES = 200_000;
export interface BackupProgress { phase: 'snapshot' | 'archiving' | 'verifying'; files: number; bytes: number }
export interface BackupFileInfo {
  manifest: BackupManifest; files: number; bytes: number; archiveBytes: number; sha256: string;
}
export interface BackupPreview {
  kind: 'estimate'; manifest: BackupManifest; files: number; bytes: number;
}

function manifestFor(opts: CreateBackupOptions, directories: string[]): BackupManifest {
  return { format: BACKUP_FORMAT, product: 'thinglinks-edge', createdAt: new Date().toISOString(),
    schemaVersion: opts.schemaVersion, masterKeyFingerprint: keyFingerprint(opts.key), instances: opts.instances, directories };
}

/** Metadata only: no SQLite backup, encryption or file-content reads. */
export async function previewBackup(opts: CreateBackupOptions): Promise<BackupPreview> {
  const entries: TarEntry[] = [], directories: string[] = [];
  const pageCount = Number(opts.db.pragma('page_count', { simple: true }));
  const pageSize = Number(opts.db.pragma('page_size', { simple: true }));
  let bytes = pageCount * pageSize;
  for (const instance of opts.instances) {
    assertValidId(instance.id);
    const item = await snapshotInstance(join(opts.instanceDataRoot, instance.id), `instances/${instance.id}`, opts.excludeNodeModules, { metadataOnly: true });
    entries.push(...item.entries); directories.push(...item.directories); bytes += item.bytes;
  }
  validateBackupLinks(entries, directories);
  const manifest = manifestFor(opts, []); delete manifest.directories;
  return { kind: 'estimate', manifest, files: entries.length + 2, bytes: bytes + Buffer.byteLength(JSON.stringify(manifest, null, 2)) };
}

async function writeAll(handle: FileHandle, bytes: Buffer, position?: number): Promise<void> {
  let at = 0;
  while (at < bytes.length) {
    const result = await handle.write(bytes, at, bytes.length - at, position === undefined ? null : position + at);
    if (!result.bytesWritten) throw new BackupError('备份文件写入未完成');
    at += result.bytesWritten;
  }
}

async function readExact(handle: FileHandle, size: number, at: number): Promise<Buffer> {
  const out = Buffer.alloc(size); let offset = 0;
  while (offset < size) {
    const result = await handle.read(out, offset, size - offset, at + offset);
    if (!result.bytesRead) throw new BackupError('备份文件被截断');
    offset += result.bytesRead;
  }
  return out;
}

async function* fileChunks(handle: FileHandle, size: number, start = 0): AsyncGenerator<Buffer> {
  for (let offset = 0; offset < size; offset += CHUNK_SIZE) {
    yield await readExact(handle, Math.min(CHUNK_SIZE, size - offset), start + offset);
  }
}

export async function createBackupFile(opts: CreateBackupOptions & {
  path: string; signal?: AbortSignal; onProgress?: (value: BackupProgress) => void;
}): Promise<BackupFileInfo> {
  opts.signal?.throwIfAborted();
  const scratch = await mkdtemp(join(dirname(opts.path), `.backup-build-${basename(opts.path)}-`));
  let output: FileHandle | undefined, created = false;
  let files = 0, bytes = 0;
  const progress = (phase: BackupProgress['phase']) => { opts.signal?.throwIfAborted(); opts.onProgress?.({ phase, files, bytes }); };
  try {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', backupEncryptionKey(opts.key), iv);
    cipher.setAAD(MAGIC);
    output = await open(opts.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    created = true;
    await writeAll(output, Buffer.concat([MAGIC, iv, Buffer.alloc(16)]));
    const encrypted = async (chunk: Buffer) => { opts.signal?.throwIfAborted(); await writeAll(output!, cipher.update(chunk)); };
    const member = async (entry: Omit<TarEntry, 'content'>, size: number, chunks: AsyncIterable<Buffer>) => {
      await encrypted(tarEntryPrefix(entry, size)); let written = 0;
      for await (const chunk of chunks) { written += chunk.length; bytes += chunk.length; await encrypted(chunk); progress('archiving'); }
      if (written !== size) throw new BackupError('备份条目大小发生变化');
      await encrypted(Buffer.alloc((512 - size % 512) % 512)); files += 1; progress('archiving');
    };
    progress('snapshot');
    const database = join(scratch, 'edge.db'); await opts.db.backup(database);
    const frozen = new Database(database, { readonly: true, fileMustExist: true });
    try {
      const actual = frozen.prepare('SELECT id, name, image_tag AS imageTag FROM instance ORDER BY id').all();
      const expected = opts.instances.map(({ id, name, imageTag }) => ({ id, name, imageTag })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new BackupError('备份期间实例清单发生变化，请刷新后重新生成');
    } finally { frozen.close(); }
    const dbFile = await open(database, 'r');
    try { await member({ name: 'manager/edge.db', mode: 0o600 }, (await dbFile.stat()).size, fileChunks(dbFile, (await dbFile.stat()).size)); }
    finally { await dbFile.close(); }
    const entries: TarEntry[] = [], directories: string[] = [];
    for (const instance of opts.instances) {
      assertValidId(instance.id);
      const item = await snapshotInstance(join(opts.instanceDataRoot, instance.id), `instances/${instance.id}`, opts.excludeNodeModules, {
        onFile: async (entry, chunks) => member(entry, entry.size, chunks),
      });
      entries.push(...item.entries); directories.push(...item.directories);
      if (entries.length + directories.length > MAX_ENTRIES) throw new BackupError('备份条目过多，请分批维护实例数据');
    }
    validateBackupLinks(entries, directories);
    for (const entry of entries) if (entry.symlink !== undefined) await member(entry, 0, (async function*() {})());
    const manifest = manifestFor(opts, directories); const raw = Buffer.from(JSON.stringify(manifest, null, 2));
    if (raw.length > 4 * 1024 * 1024) throw new BackupError('备份清单过大');
    await member({ name: 'manifest.json', mode: 0o600 }, raw.length, (async function*() { yield raw; })());
    await encrypted(Buffer.alloc(1024)); await writeAll(output, cipher.final());
    await writeAll(output, cipher.getAuthTag(), 20); await output.sync(); await output.close(); output = undefined;
    progress('verifying');
    const result = await inspectBackupFile(opts.path, opts.key, { signal: opts.signal, scratchRoot: scratch });
    if (result.files !== files || result.bytes !== bytes) throw new BackupError('备份校验计数不一致');
    return result;
  } catch (error) {
    await output?.close(); output = undefined;
    if (created) await rm(opts.path, { force: true });
    throw error;
  } finally { await output?.close(); await rm(scratch, { recursive: true, force: true }); }
}

interface FileEntry extends TarEntry { size: number; offset: number }
interface VerifiedTar { handle: FileHandle; manifest: BackupManifest; entries: FileEntry[]; files: number; bytes: number; archiveBytes: number; sha256: string; encrypted: boolean }
function unchanged(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Plaintext is private scratch only and is not parsed until GCM authentication succeeds. */
async function withVerifiedTar<T>(path: string, key: Buffer, use: (tar: VerifiedTar) => Promise<T>, options: { signal?: AbortSignal | undefined; scratchRoot?: string } = {}): Promise<T> {
  const scratch = await mkdtemp(join(options.scratchRoot ?? tmpdir(), 'tle-verify-'));
  let input: FileHandle | undefined, plain: FileHandle | undefined;
  try {
    input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await input.stat();
    if (!before.isFile() || before.size < 8) throw new BackupError('备份必须是完整普通文件');
    plain = await open(join(scratch, 'authenticated.tar'), 'wx+', 0o600);
    const hash = createHash('sha256');
    const magic = await readExact(input, 8, 0);
    const encrypted = magic.equals(MAGIC);
    if (encrypted) {
      if (before.size <= HEADER_SIZE) throw new BackupError('备份加密封装不完整');
      const header = await readExact(input, HEADER_SIZE, 0); hash.update(header);
      const decipher = createDecipheriv('aes-256-gcm', backupEncryptionKey(key), header.subarray(8, 20));
      decipher.setAAD(MAGIC); decipher.setAuthTag(header.subarray(20, HEADER_SIZE));
      for await (const chunk of fileChunks(input, before.size - HEADER_SIZE, HEADER_SIZE)) {
        options.signal?.throwIfAborted(); hash.update(chunk); await writeAll(plain, decipher.update(chunk));
      }
      try { await writeAll(plain, decipher.final()); }
      catch { throw new BackupError('备份解密失败：主密钥不匹配或文件已被篡改'); }
    } else {
      for await (const chunk of fileChunks(input, before.size)) {
        options.signal?.throwIfAborted(); hash.update(chunk); await writeAll(plain, chunk);
      }
    }
    if (!unchanged(before, await input.stat())) throw new BackupError('校验期间备份文件发生变化');
    const parsed = await scanTar(plain, encrypted, options.signal);
    return await use({ handle: plain, ...parsed, archiveBytes: before.size, sha256: hash.digest('hex'), encrypted });
  } finally { await input?.close(); await plain?.close(); await rm(scratch, { recursive: true, force: true }); }
}

async function scanTar(handle: FileHandle, encrypted: boolean, signal?: AbortSignal): Promise<Pick<VerifiedTar, 'manifest' | 'entries' | 'files' | 'bytes'>> {
  const size = (await handle.stat()).size; const entries: FileEntry[] = [];
  let offset = 0, bytes = 0, manifest: BackupManifest | undefined, trailer = false;
  let pax: ReturnType<typeof parsePaxHeader> | undefined;
  while (offset + 512 <= size) {
    signal?.throwIfAborted(); const block = await readExact(handle, 512, offset);
    if (block.every(v => v === 0)) {
      if (pax || offset + 1024 > size) throw new BackupError('tar 结束标记不完整');
      for await (const tail of fileChunks(handle, size - offset, offset)) if (tail.some(v => v !== 0)) throw new BackupError('tar 结束标记后存在其他内容');
      trailer = true; break;
    }
    const header = parseTarBlock(block); const start = offset + 512;
    const next = start + Math.ceil(header.size / 512) * 512;
    if (!Number.isSafeInteger(next) || next > size) throw new BackupError('tar 条目被截断');
    if (header.type === 'x') {
      if (pax || header.size > 8192) throw new BackupError('PAX 头非法');
      pax = parsePaxHeader(await readExact(handle, header.size, start));
    } else if (header.type === '0' || header.type === '\0' || header.type === '2') {
      const name = pax?.path ?? header.name;
      if (header.type !== '2' && pax?.linkpath !== undefined) throw new BackupError('PAX linkpath 不能用于普通文件');
      const link = header.type === '2' ? pax?.linkpath ?? header.link : undefined;
      if (link !== undefined && (!link || header.size !== 0)) throw new BackupError('tar 符号链接内容非法');
      const entry: FileEntry = { name, mode: header.mode, size: header.size, offset: start, content: Buffer.alloc(0),
        ...(link === undefined ? {} : { symlink: link }) };
      entries.push(entry); bytes += header.size; pax = undefined;
      if (entries.length > MAX_ENTRIES) throw new BackupError('备份条目过多');
      if (name === 'manifest.json') {
        if (manifest || link !== undefined || header.size > 4 * 1024 * 1024) throw new BackupError('备份清单非法或重复');
        manifest = parseBackupManifest(await readExact(handle, header.size, start), encrypted);
      }
    } else if (header.type !== '5' || pax || header.size !== 0) throw new BackupError('备份包含不支持的条目');
    offset = next;
  }
  if (!trailer || !manifest) throw new BackupError('备份缺少清单或完整结束标记');
  if (!Number.isSafeInteger(manifest.schemaVersion) || manifest.schemaVersion < 0
    || typeof manifest.masterKeyFingerprint !== 'string' || !/^[a-f0-9]{16}$/.test(manifest.masterKeyFingerprint)
    || typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt))) throw new BackupError('备份清单字段无效');
  validateRestoreEntries(entries, manifest);
  return { manifest, entries, files: entries.length, bytes };
}

export async function inspectBackupFile(path: string, key: Buffer, options: { signal?: AbortSignal | undefined; scratchRoot?: string } = {}): Promise<BackupFileInfo> {
  return withVerifiedTar(path, key, async ({ manifest, files, bytes, archiveBytes, sha256 }) => ({ manifest, files, bytes, archiveBytes, sha256 }), options);
}

/** Offline restore retains the existing durable rename/rollback transaction. */
export async function restoreBackupFile(opts: {
  path: string; key: Buffer; dataRoot: string; ignoreKeyMismatch?: boolean;
  /** v1 明文 TAR 没有任何认证，谁都能伪造；只有运维明确知情时才恢复，且不能再叠加跳过指纹 */
  allowLegacyPlaintext?: boolean;
  assertQuiesced: () => Promise<void> | void;
}): Promise<BackupManifest> {
  if (opts.allowLegacyPlaintext && opts.ignoreKeyMismatch) throw new BackupError('--allow-legacy-plaintext 不能与 --force 同时使用');
  await opts.assertQuiesced();
  const rootInfo = await lstat(opts.dataRoot).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (rootInfo && (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())) throw new BackupError('恢复数据根必须是普通目录');
  return withVerifiedTar(opts.path, opts.key, async ({ manifest, entries, handle, encrypted }) => {
    if (!encrypted && !opts.allowLegacyPlaintext) {
      throw new BackupError('这是未加密的旧版（v1）备份，内容没有任何认证，可能被替换或篡改。'
        + '确认文件来源可信后，加 --allow-legacy-plaintext 重新执行');
    }
    if (manifest.masterKeyFingerprint !== keyFingerprint(opts.key) && !opts.ignoreKeyMismatch) throw new BackupError('MASTER_KEY 与备份指纹不符');
    const schemaDb = openDb(':memory:');
    try {
      const supported = (schemaDb.prepare('SELECT version FROM schema_version').get() as { version: number }).version;
      if (manifest.schemaVersion > supported) throw new BackupError('备份数据库版本高于当前程序支持范围，请使用匹配版本恢复');
    } finally { schemaDb.close(); }
    const links = validateBackupLinks(entries, manifest.directories ?? []);
    await opts.assertQuiesced();
    await withRestoreTransaction(opts.dataRoot, async root => {
      await mkdir(join(root, 'manager')); await mkdir(join(root, 'instances'));
      for (const instance of manifest.instances) await mkdir(join(root, 'instances', instance.id));
      for (const directory of manifest.directories ?? []) await mkdir(join(root, directory), { recursive: true });
      for (const entry of entries) {
        if (entry.name === 'manifest.json' || entry.symlink !== undefined) continue;
        const target = join(root, entry.name); await mkdir(dirname(target), { recursive: true });
        const mode = Number.isInteger(entry.mode) && entry.mode! >= 0 && entry.mode! <= 0o777 ? entry.mode! : 0o600;
        const output = await open(target, 'wx', mode);
        try { for await (const chunk of fileChunks(handle, entry.size, entry.offset)) await writeAll(output, chunk); }
        finally { await output.close(); }
        await chmod(target, mode);
      }
      for (const [name, destination] of links) { const target = join(root, name); await mkdir(dirname(target), { recursive: true }); await symlink(destination, target); }
      await opts.assertQuiesced();
    }, { symlinks: links });
    return manifest;
  }, { scratchRoot: rootInfo ? opts.dataRoot : dirname(opts.dataRoot) });
}
