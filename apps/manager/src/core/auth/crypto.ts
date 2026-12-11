/**
 * 凭据处理 —— 三类凭据三种方式，不可混用。
 *
 * | 凭据                     | 处理           | 原因                              |
 * |--------------------------|----------------|-----------------------------------|
 * | 管理面登录口令           | 单向哈希       | 永不需要还原                      |
 * | 实例 Node-RED 凭据       | 可逆加密       | 编辑器二次验证与受控管理调用需要认证 |
 * | 写入 settings.js 的口令  | bcrypt         | Node-RED adminAuth 的格式要求     |
 *
 * 主密钥缺失时拒绝启动 —— 静默回落到默认密钥是「看起来加密了其实没有」的典型陷阱。
 */
import {
  randomBytes, scrypt, scryptSync, timingSafeEqual,
  createCipheriv, createDecipheriv,
} from 'node:crypto';

export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CryptoError';
  }
}

const KEY_LEN = 32;
const IV_LEN = 12;
const TAG_LEN = 16;

/** 由主密钥派生工作密钥；用 KDF 而非直接哈希，避免弱主密钥直接成为密钥 */
export function deriveKey(masterKey: string, salt: string): Buffer {
  if (!masterKey) throw new CryptoError('主密钥为空');
  return scryptSync(masterKey, salt, KEY_LEN);
}

/** 读取主密钥；生产环境缺失即拒绝启动，绝不回落默认值 */
export function requireMasterKey(env: NodeJS.ProcessEnv = process.env): string {
  const key = env['MASTER_KEY']?.trim();
  if (key) return key;
  if (env['NODE_ENV'] === 'production') {
    throw new CryptoError(
      'MASTER_KEY 未提供，拒绝启动。它用于加密实例凭据，应由安装脚本生成随机值' +
        '并落到独立密钥文件（权限 0600），且不得与数据库同备份。',
    );
  }
  return 'dev-only-insecure-key';
}

// ── 管理面登录口令：单向哈希 ───────────────────────────────

export interface PasswordHash {
  hash: string;
  salt: string;
}

export function hashPassword(password: string): PasswordHash {
  const salt = randomBytes(16).toString('hex');
  return { hash: scryptSync(password, salt, KEY_LEN).toString('hex'), salt };
}

function sameHash(candidate: Buffer, stored: PasswordHash): boolean {
  let expected: Buffer;
  try {
    expected = Buffer.from(stored.hash, 'hex');
  } catch {
    return false;
  }
  if (expected.length !== candidate.length) return false;
  return timingSafeEqual(candidate, expected);
}

/**
 * 同步校验。只给**已登录**且有失败计数的复核路径用（改密、关闭两步验证、换恢复码）：
 * 每次占住事件循环一个 scrypt 的时间，但次数被锁定上限卡住。
 * 未登录就能触发的登录必须用 {@link verifyPasswordAsync}。
 */
export function verifyPassword(password: string, stored: PasswordHash): boolean {
  return sameHash(scryptSync(password, stored.salt, KEY_LEN), stored);
}

/**
 * 异步校验：scrypt 在 libuv 线程池里算，不占事件循环。
 *
 * 同步版每次十几到上百毫秒（看 CPU），登录接口不需要先登录，
 * 一个客户端用随机用户名连发就能让 Manager 的所有接口和 WebSocket 一起卡住。
 */
export function verifyPasswordAsync(password: string, stored: PasswordHash): Promise<boolean> {
  return new Promise((resolve, reject) => {
    scrypt(password, stored.salt, KEY_LEN, (error, candidate) => {
      if (error) reject(error);
      else resolve(sameHash(candidate, stored));
    });
  });
}

export class PasswordBusyError extends Error {
  constructor(message = '登录请求过多，请稍后重试') {
    super(message);
    this.name = 'PasswordBusyError';
  }
}

/**
 * 口令校验闸门：同时最多几个 scrypt 在算，排队有上限，满了当场拒绝。
 *
 * 线程池默认只有 4 个线程，文件读写、DNS 解析也用它；不设闸门的话，
 * 一波登录请求能把线程池占满，静态页面和日志读取跟着卡住。
 * 排队满了直接拒绝而不是无限排队 —— 无限排队等于把内存交给请求方。
 */
export class PasswordGate {
  readonly #concurrency: number;
  readonly #queueLimit: number;
  #running = 0;
  readonly #queue: Array<() => void> = [];

  constructor(options: { concurrency?: number; queue?: number } = {}) {
    this.#concurrency = options.concurrency ?? 2;
    this.#queueLimit = options.queue ?? 32;
  }

  get running(): number { return this.#running; }
  get queued(): number { return this.#queue.length; }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#concurrency) {
      if (this.#queue.length >= this.#queueLimit) throw new PasswordBusyError();
      await new Promise<void>((resolve) => this.#queue.push(resolve));
    } else {
      this.#running += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.#queue.shift();
      // 名额直接交给排队的下一个，running 不变；没人排队才释放
      if (next) next(); else this.#running -= 1;
    }
  }
}

// ── 实例凭据：可逆加密 ─────────────────────────────────────

/**
 * AES-256-GCM 加密。输出 iv.tag.ciphertext（均 base64），
 * GCM 自带完整性校验，篡改会在解密时失败而非静默返回错误明文。
 */
export function encryptSecret(plain: string, key: Buffer): string {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const out = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), out].map((b) => b.toString('base64')).join('.');
}

export function decryptSecret(packed: string, key: Buffer): string {
  const parts = packed.split('.');
  if (parts.length !== 3) throw new CryptoError('密文格式非法');
  const [iv, tag, data] = parts.map((s) => Buffer.from(s, 'base64'));
  if (!iv || !tag || !data) throw new CryptoError('密文格式非法');
  // 标签和 IV 长度必须写死：GCM 默认接受截短的标签，短标签可被暴力伪造
  if (iv.length !== IV_LEN || tag.length !== TAG_LEN) throw new CryptoError('密文格式非法');
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    throw new CryptoError('解密失败：密钥不匹配或密文已被篡改');
  }
}

/** 生成实例的随机口令；用于自动创建账号 */
export function generatePassword(bytes = 18): string {
  return randomBytes(bytes).toString('base64url');
}
