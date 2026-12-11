/**
 * 最小 tar 打包与解包。
 *
 * 起初只为把 settings.js 写进容器数据卷；备份恢复（T4.3）需要多文件归档与解包，
 * 因此在同一格式子集上扩了 `tarArchive` / `untar`。
 *
 * 不引第三方 tar 库：本项目已被三个停更包坑过（两个 Mongo 包、http-proxy），
 * 而这里只需要 tar 的一个最简子集（普通文件、USTAR prefix 长名、无稀疏），
 * 自己实现 40 行并有测试覆盖，比引入一个可能停更的依赖更可控。
 */

import { createHash } from 'node:crypto';

const BLOCK = 512;
const USTAR_NAME_BYTES = 100;
const USTAR_PREFIX_BYTES = 155;
const USTAR_PATH_BYTES = 255;
const PAX_PATH_BYTES = 4096;
const PAX_HEADER_BYTES = 8192;
const PAX_KEY_BYTES = 128;

function assertWellFormedUtf16(value: string, label: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error(`${label} 含孤立 UTF-16 高代理项`);
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error(`${label} 含孤立 UTF-16 低代理项`);
    }
  }
}

function writeField(buf: Buffer, offset: number, len: number, value: string): void {
  buf.write(value.slice(0, len - 1), offset, 'utf8');
}

/** USTAR 文本字段允许占满全部字节；短值由已清零的 header 自动 NUL 终止。 */
function writeTextField(
  buf: Buffer,
  offset: number,
  len: number,
  value: string,
  label: string,
): void {
  assertWellFormedUtf16(value, label);
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > len) throw new Error(`${label} 超过 USTAR 字段上限 ${len} 字节`);
  bytes.copy(buf, offset);
}

function splitUstarPath(path: string): { name: string; prefix: string } | undefined {
  const total = Buffer.byteLength(path);
  if (total > USTAR_PATH_BYTES) return undefined;
  if (total <= USTAR_NAME_BYTES) return { name: path, prefix: '' };

  let slash = path.lastIndexOf('/');
  while (slash >= 0) {
    const prefix = path.slice(0, slash);
    const name = path.slice(slash + 1);
    if (
      prefix.length > 0
      && name.length > 0
      && Buffer.byteLength(prefix) <= USTAR_PREFIX_BYTES
      && Buffer.byteLength(name) <= USTAR_NAME_BYTES
    ) return { name, prefix };
    slash = path.lastIndexOf('/', slash - 1);
  }
  return undefined;
}

function readTextField(header: Buffer, offset: number, len: number): string {
  const bytes = header.subarray(offset, offset + len);
  const nul = bytes.indexOf(0);
  return bytes.subarray(0, nul < 0 ? bytes.length : nul).toString('utf8');
}

function readOctalField(header: Buffer, offset: number, len: number, label: string): number {
  const value = header.subarray(offset, offset + len).toString('utf8')
    .replace(/\0.*$/, '').trim();
  if (value === '') return 0;
  if (!/^[0-7]+$/.test(value)) throw new Error(`tar ${label} 字段非法`);
  const parsed = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`tar ${label} 字段非法`);
  return parsed;
}

function paxRecord(key: string, value: string): Buffer {
  assertWellFormedUtf16(key, 'PAX key');
  assertWellFormedUtf16(value, 'PAX value');
  const keyBytes = Buffer.from(key, 'utf8');
  const valueBytes = Buffer.from(value, 'utf8');
  if (
    keyBytes.length === 0
    || keyBytes.length > PAX_KEY_BYTES
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)
    || keyBytes.includes(0)
    || valueBytes.includes(0)
  ) throw new Error('PAX key/value 非法');
  const suffix = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let length = suffix.length + 1;
  while (true) {
    const record = Buffer.concat([Buffer.from(String(length), 'ascii'), suffix]);
    if (record.length === length) {
      if (record.length > PAX_HEADER_BYTES) throw new Error('PAX record 过长');
      return record;
    }
    length = record.length;
  }
}

function paxPathRecord(path: string): Buffer {
  const bytes = Buffer.from(path, 'utf8');
  if (bytes.length === 0 || bytes.length > PAX_PATH_BYTES || bytes.includes(0)) {
    throw new Error(`文件名过长或非法（PAX 路径上限 ${PAX_PATH_BYTES} 字节）：${path}`);
  }
  return paxRecord('path', path);
}

function writeOctal(buf: Buffer, offset: number, len: number, value: number): void {
  // tar 数值字段为八进制字符串，右对齐补零，末位留 NUL
  writeField(buf, offset, len, value.toString(8).padStart(len - 1, '0'));
}

export interface TarOwner {
  mode?: number;
  /** 属主必须能指定：容器内以 node-red(1000) 读取，属主不对就打不开 */
  uid?: number;
  gid?: number;
}

export interface TarEntry extends TarOwner {
  name: string;
  content: string | Buffer;
  /** Opt-in archive metadata; never followed by the TAR reader/writer. */
  symlink?: string;
}

export interface TarOptions { allowSymlinks?: boolean }

/** 一个 USTAR 头 + 数据 + 补齐，不含结尾空块。 */
function ustarMember(
  path: { name: string; prefix: string },
  data: Buffer,
  opts: TarOwner,
  typeflag: '0' | 'x' | '2',
  linkname = '',
): Buffer {
  const { mode = 0o644, uid = 0, gid = 0 } = opts;

  const header = Buffer.alloc(BLOCK, 0);
  writeTextField(header, 0, USTAR_NAME_BYTES, path.name, 'USTAR name');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, uid);
  writeOctal(header, 116, 8, gid);
  writeOctal(header, 124, 12, data.length);
  writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
  header.write(typeflag, 156);
  if (linkname) writeTextField(header, 157, 100, linkname, 'USTAR linkname');
  header.write('ustar\0', 257, 'utf8');
  header.write('00', 263, 'utf8');
  writeTextField(header, 345, USTAR_PREFIX_BYTES, path.prefix, 'USTAR prefix');

  // 校验和：先以 8 个空格填充该字段，求和后按 tar 规范写回
  // 字段布局为 6 位八进制 + NUL + 空格，写满 7 位会破坏格式
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0'), 148, 'utf8');
  header[154] = 0x00;
  header[155] = 0x20;

  const padding = Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK, 0);
  return Buffer.concat([header, data, padding]);
}

/** 单个逻辑文件；超出 USTAR 时先写本地 PAX path，再写安全占位普通头。 */
function tarMember(name: string, content: string | Buffer, opts: TarOwner = {}, symlink?: string): Buffer {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  assertWellFormedUtf16(name, '文件名');
  const nameBytes = Buffer.from(name, 'utf8');
  if (nameBytes.length === 0 || nameBytes.length > PAX_PATH_BYTES || nameBytes.includes(0)) {
    throw new Error(`文件名过长或非法（PAX 路径上限 ${PAX_PATH_BYTES} 字节）：${name}`);
  }
  const ustar = splitUstarPath(name);
  const typeflag = symlink === undefined ? '0' : '2';
  if (symlink !== undefined) {
    assertWellFormedUtf16(symlink, '链接目标');
    if (!symlink || Buffer.byteLength(symlink) > PAX_PATH_BYTES || symlink.includes('\0') || data.length) {
      throw new Error('tar 符号链接目标或内容非法');
    }
  }
  const longLink = symlink !== undefined && Buffer.byteLength(symlink) > 100;
  if (ustar && !longLink) return ustarMember(ustar, data, opts, typeflag, symlink);

  const pathRecord = Buffer.concat([
    ...(!ustar ? [paxPathRecord(name)] : []),
    ...(longLink ? [paxRecord('linkpath', symlink!)] : []),
  ]);
  if (pathRecord.length > PAX_HEADER_BYTES) throw new Error('PAX header 过长');
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 32);
  const paxName = splitUstarPath(`PaxHeaders/${digest}`);
  const placeholder = splitUstarPath(`PaxFiles/${digest}`);
  if (!paxName || !placeholder) throw new Error('PAX 占位路径构造失败');
  return Buffer.concat([
    ustarMember(paxName, pathRecord, { ...opts, mode: 0o600 }, 'x'),
    // libarchive treats a type-2 header with an empty linkname as a regular file
    // before applying PAX; a nonempty placeholder keeps the type unambiguous.
    ustarMember(ustar ?? placeholder, data, opts, typeflag, longLink ? 'PaxLink' : symlink),
  ]);
}

/** tar 以两个空块结尾 */
const TRAILER = () => Buffer.alloc(BLOCK * 2, 0);

/** 打包单个普通文件为 tar 字节流 */
export function tarFile(name: string, content: string | Buffer, opts: TarOwner = {}): Buffer {
  return Buffer.concat([tarMember(name, content, opts), TRAILER()]);
}

/** 打包多个文件。条目顺序即归档顺序，解包时按同序还原 */
export function tarArchive(entries: TarEntry[], options: TarOptions = {}): Buffer {
  return Buffer.concat([
    ...entries.map((e) => {
      if (e.symlink !== undefined && !options.allowSymlinks) throw new Error('tar 符号链接必须显式启用');
      return tarMember(e.name, e.content, e, e.symlink);
    }),
    TRAILER(),
  ]);
}

/** Metadata prefix for a streamed member; caller writes exactly size bytes and padding. */
export function tarEntryPrefix(entry: Omit<TarEntry, 'content'>, size: number): Buffer {
  if (!Number.isSafeInteger(size) || size < 0 || size > 0o77777777777) throw new Error('tar 条目大小超出格式范围');
  if (entry.symlink !== undefined && size !== 0) throw new Error('符号链接不能含内容');
  const prefix = tarMember(entry.name, Buffer.alloc(0), entry, entry.symlink);
  const header = prefix.subarray(prefix.length - BLOCK);
  writeOctal(header, 124, 12, size);
  header.fill(0x20, 148, 156);
  let sum = 0; for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0'), 148); header[154] = 0; header[155] = 0x20;
  return prefix;
}

/** Shared bounded metadata decoder for the file-backed backup reader. */
export function parseTarBlock(header: Buffer): { name: string; size: number; mode: number; type: string; link: string } {
  if (header.length !== BLOCK) throw new Error('tar 头被截断');
  const checksum = readOctalField(header, 148, 8, 'checksum');
  const check = Buffer.from(header); check.fill(0x20, 148, 156);
  if (check.reduce((sum, value) => sum + value, 0) !== checksum) throw new Error('tar 校验和不符');
  const leaf = readTextField(header, 0, 100);
  const prefix = readTextField(header, 257, 6) === 'ustar' ? readTextField(header, 345, 155) : '';
  return { name: prefix ? `${prefix}/${leaf}` : leaf, size: readOctalField(header, 124, 12, 'size'),
    mode: readOctalField(header, 100, 8, 'mode'), type: String.fromCharCode(header[156]!), link: readTextField(header, 157, 100) };
}

// `ignoreBOM: true` means U+FEFF is ordinary path/key content and is not stripped.
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodePaxText(bytes: Buffer, label: string): string {
  try {
    return utf8.decode(bytes);
  } catch {
    throw new Error(`PAX ${label} 不是合法 UTF-8`);
  }
}

export function parsePaxHeader(content: Buffer): { path?: string; linkpath?: string } {
  if (content.length === 0 || content.length > PAX_HEADER_BYTES) {
    throw new Error(`PAX header 大小非法或超过 ${PAX_HEADER_BYTES} 字节`);
  }
  let offset = 0;
  let path: string | undefined;
  let linkpath: string | undefined;
  while (offset < content.length) {
    const space = content.indexOf(0x20, offset);
    if (space < 0) throw new Error('PAX record 缺少长度分隔符');
    const lengthBytes = content.subarray(offset, space);
    if (
      lengthBytes.length === 0
      || lengthBytes[0] === 0x30
      || [...lengthBytes].some((byte) => byte < 0x30 || byte > 0x39)
    ) throw new Error('PAX record 长度不是正十进制');
    const lengthText = lengthBytes.toString('ascii');
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length > PAX_HEADER_BYTES) {
      throw new Error('PAX record 长度超限');
    }
    const end = offset + length;
    if (end > content.length || end <= space + 2) throw new Error('PAX record 被截断');
    const record = content.subarray(offset, end);
    if (record[record.length - 1] !== 0x0a) throw new Error('PAX record 未以换行结束');
    const payload = content.subarray(space + 1, end - 1);
    const equals = payload.indexOf(0x3d);
    if (equals <= 0) throw new Error('PAX record 缺少 key=value');
    const keyBytes = payload.subarray(0, equals);
    const valueBytes = payload.subarray(equals + 1);
    if (keyBytes.includes(0)) throw new Error('PAX record 含 NUL');
    const key = decodePaxText(keyBytes, 'key');
    if (
      keyBytes.length > PAX_KEY_BYTES
      || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(key)
    ) throw new Error('PAX record key 非法');
    if (key === 'path' || key === 'linkpath') {
      if ((key === 'path' ? path : linkpath) !== undefined) throw new Error(`PAX ${key} 重复`);
      if (valueBytes.includes(0)) throw new Error('PAX record 含 NUL');
      if (valueBytes.length === 0 || valueBytes.length > PAX_PATH_BYTES) {
        throw new Error('PAX path 大小非法');
      }
      if (key === 'path') path = decodePaxText(valueBytes, 'path');
      else linkpath = decodePaxText(valueBytes, 'linkpath');
    }
    // 其它 key 只校验 key 本身与 record 长度，值按不透明字节有界忽略：
    // bsdtar/star 的 SCHILY.xattr.* 写入原始 xattr 字节（可含 NUL、非 UTF-8），
    // 而 record 按十进制长度分帧，值里的任何字节都无法影响后续 record 的边界。
    offset = end;
  }
  return { ...(path === undefined ? {} : { path }), ...(linkpath === undefined ? {} : { linkpath }) };
}

/**
 * 解包。
 *
 * 默认仅返回普通文件（typeflag `0` / `\0`）；普通调用方不会得到可还原链接。
 * 备份显式启用 allowSymlinks 后才返回 typeflag `2` 与 PAX linkpath，
 * 并拒绝硬链接及特殊条目。PAX 只绑定紧邻的一个普通文件或已启用的符号链接。
 * 校验和不符直接抛错：备份文件损坏必须当场知道，而不是恢复出半个系统。
 */
export function untar(archive: Buffer, options: TarOptions = {}): TarEntry[] {
  const out: TarEntry[] = [];
  let off = 0;
  let pendingPax: { path?: string; linkpath?: string } | undefined;
  while (off + BLOCK <= archive.length) {
    const header = archive.subarray(off, off + BLOCK);
    if (header.every((b) => b === 0)) {
      if (pendingPax) throw new Error('PAX header 后缺少普通文件');
      break;
    }

    const stored = header.subarray(148, 156);
    const check = Buffer.from(header);
    check.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of check) sum += b;
    const expected = parseInt(stored.toString('utf8').replace(/\0.*$/, '').trim() || '-1', 8);
    if (sum !== expected) {
      throw new Error(`tar 校验和不符（偏移 ${off}），归档已损坏`);
    }

    const leaf = readTextField(header, 0, USTAR_NAME_BYTES);
    const magic = readTextField(header, 257, 6);
    const prefix = magic === 'ustar' ? readTextField(header, 345, USTAR_PREFIX_BYTES) : '';
    const name = prefix ? `${prefix}/${leaf}` : leaf;
    const size = parseInt(
      header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('tar 条目大小非法');
    const typeflag = String.fromCharCode(header[156] ?? 0x30);
    const mode = readOctalField(header, 100, 8, 'mode');
    const uid = readOctalField(header, 108, 8, 'uid');
    const gid = readOctalField(header, 116, 8, 'gid');
    const start = off + BLOCK;
    if (start + size > archive.length) throw new Error('tar 条目内容被截断');
    const regular = typeflag === '0' || typeflag === '\0' || header[156] === 0;
    if (typeflag === 'x') {
      if (pendingPax) throw new Error('PAX header 未绑定文件前重复出现');
      pendingPax = parsePaxHeader(archive.subarray(start, start + size));
    } else if (regular) {
      if (pendingPax?.linkpath !== undefined) throw new Error('PAX linkpath 只能绑定符号链接');
      out.push({
        name: pendingPax?.path ?? name,
        content: archive.subarray(start, start + size),
        mode,
        uid,
        gid,
      });
      pendingPax = undefined;
    } else if (typeflag === '2' && options.allowSymlinks) {
      if (size !== 0) throw new Error('tar 符号链接不能包含文件内容');
      const symlink = pendingPax?.linkpath ?? readTextField(header, 157, 100);
      if (!symlink) throw new Error('tar 符号链接目标为空');
      out.push({ name: pendingPax?.path ?? name, content: Buffer.alloc(0), symlink, mode, uid, gid });
      pendingPax = undefined;
    } else if (pendingPax) {
      throw new Error('PAX header 后的条目不是普通文件');
    } else if (options.allowSymlinks && typeflag !== '5') {
      throw new Error('备份 tar 包含不支持的条目类型');
    }
    off = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  if (pendingPax) throw new Error('PAX header 后缺少普通文件');
  return out;
}
