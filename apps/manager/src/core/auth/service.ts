/**
 * 管理面鉴权 —— 账号、会话、首次强制改密。
 *
 * 上游 PoC 的三个致命缺陷在此处一并规避：
 *   口令明文写死在源码、WebSocket 完全无鉴权、containerId 未校验归属。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { recordAudit, type Db } from '../db.ts';
import {
  hashPassword, verifyPassword, verifyPasswordAsync, encryptSecret, decryptSecret,
  PasswordGate, PasswordBusyError, type PasswordHash,
} from './crypto.ts';
import { FailureCounter, FAILURE_CAPACITY, type FailureLimit } from './throttle.ts';
import { SettingsRepo } from './settings.ts';
import {
  generateSecret, verifyTotp, otpauthUrl, groupSecret,
  generateRecoveryCodes, hashRecoveryCode,
} from './totp.ts';

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthError';
  }
}

export interface SessionUser {
  username: string;
  role: string;
  mustChangePassword: boolean;
  /**
   * 全站强制两步验证、而这个人还没绑。
   *
   * 与 `mustChangePassword` 同一套处理方式：会话照发，但 guard 拦下除
   * 绑定接口以外的一切。不发会话是做不到的 —— 绑定本身就需要一个已登录的身份。
   */
  mustEnroll2fa: boolean;
  /** 这个账号自己有没有开两步验证。界面据此显示「已开启 / 去绑定」 */
  totpEnabled: boolean;
}

interface Session {
  username: string;
  createdAt: number;
  lastSeen: number;
  /**
   * 登录那一刻这个账号的口令哈希。
   *
   * 每次校验会话都拿它跟库里现在的值比一次：**口令一变，旧会话立刻作废**。
   * 不做成「改口令时顺手把会话删掉」是有原因的 —— 改口令的路径不止一条
   * （自己改、管理员重置、以后可能还有别的），漏掉任何一条都是一个
   * 「口令都换了，旧会话还能用」的洞，而这种洞不会有任何报错。
   * 放在校验侧就不需要每条路径都记得。
   */
  credential: string;
}

/**
 * 登录失败限速。
 *
 * 计数键是 **来源 IP + 用户名**，不是只按用户名：只按用户名的话，
 * 网络里任何人都能对着 `admin` 连输五次错口令，把真正的管理员锁在门外 ——
 * 那不是防护，那是一个谁都能按的拒绝服务按钮。分到 IP 上之后，
 * 攻击者锁住的只有他自己那一条路。
 *
 * 代价是分布式暴力破解每个 IP 还有五次机会。这是有意的取舍：
 * 口令最少 12 位，五次/IP 的成本远高于收益；而把现场管理员锁在门外的代价，
 * 是产线停在那儿等人打电话。
 *
 * ⚠ 部署在**不透传 `X-Forwarded-For`** 的反代后面时，所有请求看起来同源，
 * 这里会退化回按账号锁定（也就是上面那个 DoS 按钮又回来了）。
 * 那种部署必须在反代上开启 XFF，并在 Manager 上用 `TRUST_PROXY` 写明代理地址（app.ts `trustProxySetting`，留空时不信任转发头）。
 */
/*
 * 登录失败阈值与锁定时长由「系统设置」定（`system_setting` 表），
 * 默认值写在 `settings.ts` 的 DEFAULTS 里（5 次 / 5 分钟），本文件不再留副本 ——
 * 两处各存一份必然漂移，而漂移的表现是「界面上改了阈值但不生效」。
 */
/**
 * 单个来源（IP）在计数窗口内允许的失败次数 = 单账号上限 × 这个倍数。
 *
 * 只按「IP + 用户名」计数时，一个客户端换着用户名试就永远不会被锁，
 * 每次还都要算一遍 scrypt。按来源再计一层，换用户名也逃不掉；
 * 倍数留出余量，是为了同一出口 IP 后面的几个人各自输错几次不至于互相连坐。
 */
export const SOURCE_FAILURE_FACTOR = 4;
/**
 * 用户名不存在时拿来空跑一次校验的假哈希。
 *
 * 不空跑的话，「用户不存在」会比「口令错误」快一个 scrypt 的时间（几十毫秒），
 * 试探者据此就能枚举出哪些用户名是真的 —— 那正是下面那段注释想避免的事。
 */
const DUMMY_HASH = hashPassword('\u0000no-such-user');
/**
 * 口令长度下限。首次设置与改密共用 —— 两处各写一个数字，迟早出现
 * 「设置时能填 8 位、改密时又说要 12 位」这种自相矛盾。
 */
export const MIN_PASSWORD_LEN = 12;
/** 与 UserRepo 同一条：字母开头、3~32 位、仅字母数字与 . _ - */
const USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9._-]{2,31}$/;

/**
 * 口令过了、但还差第二因子时发的临时票据。
 *
 * 存在的理由：第二步得知道「刚才是谁通过了口令」，而这时**还不能发会话** ——
 * 发了就等于一步登录，第二因子成了摆设。票据一次性、五分钟过期、
 * 只能换一个会话，换完即焚。
 */
interface Pending {
  username: string;
  expiresAt: number;
}

/** 第二因子的等待时长。太短会让手忙脚乱的人反复重来，太长等于把口令这一关的成果挂着 */
const PENDING_TTL_MS = 5 * 60_000;

export type LoginResult =
  | { sid: string; user: SessionUser }
  /** 口令对了，但这个账号开了两步验证。拿 ticket 去 `verifySecondFactor` */
  | { mfa: true; ticket: string };

export interface AuthServiceOptions {
  /** 口令校验闸门；不传用默认（同时 2 个、排队 32 个） */
  gate?: PasswordGate;
  /** 失败计数表的条数上限 */
  failureCapacity?: number;
  /** 登录用的口令校验。单测换成快的假实现，免得每次都真算 scrypt */
  verify?: (password: string, stored: PasswordHash) => Promise<boolean>;
}

export class AuthService {
  private readonly db: Db;
  private readonly sessions = new Map<string, Session>();
  /** 失败计数。字段名保留 failures，单测按它查表的大小 */
  private readonly failures: FailureCounter;
  private readonly gate: PasswordGate;
  private readonly verify: (password: string, stored: PasswordHash) => Promise<boolean>;
  private readonly pending = new Map<string, Pending>();
  private readonly settings: SettingsRepo;
  /**
   * 主密钥。只用来加密 TOTP 密钥，与实例凭据、云端 signKey 同一套。
   *
   * 可缺省是为了让不碰两步验证的装配（老单测、诊断工具）不必造一把密钥；
   * `index.ts` always 传，所以生产上一定有。缺了就一律拒绝启用两步验证，
   * 而不是悄悄用一个明文密钥顶上。
   */
  private readonly key: Buffer | undefined;

  constructor(db: Db, key?: Buffer, options: AuthServiceOptions = {}) {
    this.db = db;
    this.key = key;
    this.settings = new SettingsRepo(db);
    this.failures = new FailureCounter({ capacity: options.failureCapacity ?? FAILURE_CAPACITY });
    this.gate = options.gate ?? new PasswordGate();
    this.verify = options.verify ?? verifyPasswordAsync;
  }

  /** 登录、第二因子与口令复核共用的锁定阈值，来自系统设置 */
  private loginLimit(): FailureLimit {
    const { loginMaxFailures, loginLockMin } = this.settings.get();
    return { max: loginMaxFailures, lockMs: loginLockMin * 60_000 };
  }

  private sourceLimit(limit: FailureLimit): FailureLimit {
    return { max: limit.max * SOURCE_FAILURE_FACTOR, lockMs: limit.lockMs };
  }

  /** 主密钥缺失时不让启用两步验证 —— 密钥明文落库比不开两步验证更糟 */
  private requireKey(): Buffer {
    if (!this.key) {
      throw new AuthError('本部署未提供主密钥，无法启用两步验证');
    }
    return this.key;
  }

  /** 首次启动创建初始账号，标记必须改密 */
  ensureInitialUser(username: string, password: string): boolean {
    const exists = this.db.prepare('SELECT 1 FROM app_user LIMIT 1').get();
    if (exists) return false;
    const { hash, salt } = hashPassword(password);
    this.db.prepare(
      'INSERT INTO app_user (username, pwd_hash, pwd_salt, role, must_change_pwd) VALUES (?, ?, ?, ?, 1)',
    ).run(username, hash, salt, 'admin');
    return true;
  }

  /**
   * 还没有任何账号 —— 也就是「这台设备还没被认领」。
   *
   * 首次设置接口据此决定放不放行。判据是**一个用户都没有**，
   * 而不是「没有 admin」：留着一个 operator 的库不是未认领状态，
   * 那种情况该走 `reset-admin` 而不是重新认领。
   */
  needsSetup(): boolean {
    return this.db.prepare('SELECT 1 FROM app_user LIMIT 1').get() === undefined;
  }

  /**
   * 首次设置：由**用户自己**定第一个管理员的账号与口令。
   *
   * 这条路取代了「随机生成口令打进启动日志」。日志那套有两个毛病：
   * 口令会跟着日志进聚合系统、进备份、进随手一截的图（脱敏模块里专门为它
   * 留了一条规则，就是这个原因）；而且用户还得先去 `docker logs` 里翻。
   *
   * 定完即用，**不再强制改密** —— 口令本来就是他自己选的，再逼一次没有意义。
   */
  createFirstAdmin(username: string, password: string): void {
    if (!this.needsSetup()) {
      throw new AuthError('已经有账号了，首次设置只能在全新部署上做一次');
    }
    if (!USERNAME_RE.test(username)) {
      throw new AuthError('用户名需 3~32 位，字母开头，仅含字母数字与 . _ -');
    }
    if (password.length < MIN_PASSWORD_LEN) {
      throw new AuthError(`口令至少 ${MIN_PASSWORD_LEN} 位`);
    }
    const { hash, salt } = hashPassword(password);
    this.db.prepare(
      'INSERT INTO app_user (username, pwd_hash, pwd_salt, role, must_change_pwd) VALUES (?, ?, ?, ?, 0)',
    ).run(username, hash, salt, 'admin');
  }

  /** 计数键：同一个用户名从不同来源来的失败互不牵连 */
  private static failureKey(username: string, client: string): string {
    return `${client}\u0000${username}`;
  }

  /** 只按来源计的那一层。前缀与上面的键不会撞：上面的键里一定有 \u0000 */
  private static sourceKey(client: string): string {
    return `source:${client}`;
  }

  /** 已登录之后的口令复核（改密、关闭两步验证）。按账号计：会话可能是被人捡到的 */
  private static reauthKey(username: string): string {
    return `reauth:${username}`;
  }

  private assertReauthOpen(username: string, now: number): void {
    const wait = this.failures.remaining(AuthService.reauthKey(username), now);
    if (wait > 0) throw new AuthError(`口令验证失败次数过多，请 ${Math.ceil(wait / 1000)} 秒后重试`);
  }

  /**
   * 登录。
   *
   * `client` 是来源标识（通常是对端 IP），用于把失败计数分摊到来源上，
   * 见 settings.ts 的 DEFAULTS 说明。取不到时退回 `unknown`，行为等同于旧的按用户名计数。
   */
  async login(username: string, password: string, client = 'unknown'): Promise<LoginResult> {
    const now = Date.now();
    const key = AuthService.failureKey(username, client);
    const source = AuthService.sourceKey(client);
    const limit = this.loginLimit();
    const sourceLimit = this.sourceLimit(limit);
    const sourceWait = this.failures.remaining(source, now);
    if (sourceWait > 0) {
      throw new AuthError(`该地址登录失败次数过多，请 ${Math.ceil(sourceWait / 1000)} 秒后重试`);
    }
    const remaining = this.failures.remaining(key, now);
    if (remaining > 0) {
      throw new AuthError(`账号已锁定，请 ${Math.ceil(remaining / 1000)} 秒后重试`);
    }
    // 预占：并发发来的一批请求不能在任何一次失败落账之前全部放行
    if (!this.failures.begin(source, sourceLimit.max, now)) throw new PasswordBusyError('登录尝试过于频繁，请稍后重试');
    if (!this.failures.begin(key, limit.max, now)) {
      this.failures.end(source, 'aborted', sourceLimit, now);
      throw new PasswordBusyError('登录尝试过于频繁，请稍后重试');
    }

    let outcome: 'failed' | 'passed' | 'aborted' = 'aborted';
    let row: Record<string, unknown> | undefined;
    try {
      row = this.db.prepare('SELECT * FROM app_user WHERE username = ?').get(username) as
        Record<string, unknown> | undefined;
      /*
       * 停用的账号一律按「用户名或口令错误」处理，**不单独提示「账号已停用」** ——
       * 那等于告诉试探者这个用户名存在。口令校验照跑，避免响应时间上的差异泄漏。
       *
       * 用户不存在时拿假哈希空跑一次：不跑的话，「查无此人」会比「口令错误」
       * 快一个 scrypt 的时间，响应时间本身就成了一个用户名枚举接口。
       */
      const disabled = row !== undefined && Number(row['disabled'] ?? 0) === 1;
      const stored = row === undefined
        ? DUMMY_HASH
        : { hash: row['pwd_hash'] as string, salt: row['pwd_salt'] as string };
      const passwordOk = await this.gate.run(() => this.verify(password, stored));
      outcome = row !== undefined && passwordOk && !disabled ? 'passed' : 'failed';
    } finally {
      const end = Date.now();
      this.failures.end(source, outcome, sourceLimit, end);
      this.failures.end(key, outcome, limit, end);
    }

    if (outcome !== 'passed' || row === undefined) throw new AuthError('用户名或口令错误');
    // 只清这个账号这条路的计数；来源计数留着，免得用一个已知账号反复登录来洗掉换用户名试探的记录
    this.failures.clear(key);

    /*
     * 开了两步验证就到此为止，**不发会话**，只发一张一次性票据。
     *
     * 这里是两步验证成立与否的分界：只要在这一步把 sid 发出去，
     * 后面那一步验不验都无所谓了 —— 拿着 Cookie 直接调接口就行。
     */
    if (Number(row['totp_enabled'] ?? 0) === 1) {
      return { mfa: true, ticket: this.issuePending(username, Date.now()) };
    }

    return this.issueSession(username, row, Date.now());
  }

  /** 发会话。登录与第二因子两条路都汇到这里，凭据快照只在这一处取 */
  private issueSession(username: string, row: Record<string, unknown>, now: number):
  { sid: string; user: SessionUser } {
    const sid = randomBytes(24).toString('hex');
    this.sessions.set(sid, {
      username, createdAt: now, lastSeen: now,
      credential: String(row['pwd_hash'] ?? ''),
    });
    const totpEnabled = Number(row['totp_enabled'] ?? 0) === 1;
    return {
      sid,
      user: {
        username,
        role: row['role'] as string,
        mustChangePassword: row['must_change_pwd'] === 1,
        mustEnroll2fa: this.settings.get().require2fa && !totpEnabled,
        totpEnabled,
      },
    };
  }

  private issuePending(username: string, now: number): string {
    // 顺手清掉过期票据。数量本来就少，不值得单起一个定时器
    for (const [t, p] of this.pending) if (p.expiresAt <= now) this.pending.delete(t);
    const ticket = randomBytes(24).toString('hex');
    this.pending.set(ticket, { username, expiresAt: now + PENDING_TTL_MS });
    return ticket;
  }

  /**
   * 第二因子。验证码或恢复码都收。
   *
   * 失败同样计入登录限速 —— 只挡口令不挡验证码的话，六位数字就成了
   * 一个可以无限次尝试的接口，一百万种组合撑不了多久。
   */
  verifySecondFactor(ticket: string, code: string, client = 'unknown'): { sid: string; user: SessionUser } {
    const now = Date.now();
    const p = this.pending.get(ticket);
    if (!p || p.expiresAt <= now) {
      this.pending.delete(ticket);
      throw new AuthError('验证已超时，请重新登录');
    }

    const key = AuthService.failureKey(p.username, client);
    const source = AuthService.sourceKey(client);
    const limit = this.loginLimit();
    const sourceWait = this.failures.remaining(source, now);
    if (sourceWait > 0) {
      throw new AuthError(`该地址登录失败次数过多，请 ${Math.ceil(sourceWait / 1000)} 秒后重试`);
    }
    const remaining = this.failures.remaining(key, now);
    if (remaining > 0) {
      throw new AuthError(`账号已锁定，请 ${Math.ceil(remaining / 1000)} 秒后重试`);
    }

    const row = this.db.prepare('SELECT * FROM app_user WHERE username = ?').get(p.username) as
      Record<string, unknown> | undefined;
    if (!row || Number(row['disabled'] ?? 0) === 1) {
      this.pending.delete(ticket);
      throw new AuthError('用户名或口令错误');
    }

    const secret = this.readSecret(row);
    const trimmed = code.trim();
    const result = verifyTotp(secret, trimmed, {
      lastStep: Number(row['totp_last_step'] ?? 0),
    });

    let ok = result.ok;
    if (ok) {
      // 记下用过的时间步，同一个码再提交一次就不认了
      this.db.prepare('UPDATE app_user SET totp_last_step = ? WHERE username = ?')
        .run(result.step, p.username);
    } else {
      ok = this.consumeRecoveryCode(p.username, trimmed);
    }

    if (!ok) {
      this.failures.fail(key, limit, now);
      this.failures.fail(source, this.sourceLimit(limit), now);
      throw new AuthError('验证码不正确');
    }

    // 票据一次性：换到会话就作废，截到也重放不了
    this.pending.delete(ticket);
    this.failures.clear(key);
    return this.issueSession(p.username, row, now);
  }

  /** 会话校验；空闲超时即失效 */
  resolve(sid: string | undefined): SessionUser | undefined {
    return this.resolveSession(sid, true);
  }

  /** Background authorization checks must not turn idle WebSockets into permanent sessions. */
  peek(sid: string | undefined): SessionUser | undefined {
    return this.resolveSession(sid, false);
  }

  private resolveSession(sid: string | undefined, touch: boolean): SessionUser | undefined {
    if (!sid) return undefined;
    const s = this.sessions.get(sid);
    if (!s) return undefined;
    const idleMs = this.settings.get().sessionIdleMin * 60_000;
    if (Date.now() - s.lastSeen > idleMs) {
      this.sessions.delete(sid);
      return undefined;
    }
    if (touch) s.lastSeen = Date.now();
    const row = this.db.prepare(
      'SELECT role, must_change_pwd, disabled, pwd_hash, totp_enabled FROM app_user WHERE username = ?',
    ).get(s.username) as
      { role: string; must_change_pwd: number; disabled: number; pwd_hash: string;
        totp_enabled: number } | undefined;
    if (!row) { this.sessions.delete(sid); return undefined; }
    // 停用要**立即**生效，不能等会话自然过期 —— 否则「已停用」在现场是句空话
    if (Number(row.disabled) === 1) return undefined;
    /*
     * 口令变了就作废旧会话。管理员重置某人口令之后，那个人手上的会话
     * 必须当场失效 —— 重置口令的场景往往就是「这个人不该再进来了」或
     * 「他的凭据可能泄漏了」，旧会话还活着的话，重置这个动作等于没做。
     */
    if (row.pwd_hash !== s.credential) { this.sessions.delete(sid); return undefined; }
    const totpEnabled = row.totp_enabled === 1;
    return {
      username: s.username,
      role: row.role,
      mustChangePassword: row.must_change_pwd === 1,
      // 每次都重算：管理员刚打开「强制两步验证」，在线的人下一个请求就该被拦去绑定
      mustEnroll2fa: this.settings.get().require2fa && !totpEnabled,
      totpEnabled,
    };
  }

  /** 登出：服务端销毁会话，而不只是让浏览器删 Cookie */
  logout(sid: string | undefined): void {
    if (sid) this.sessions.delete(sid);
  }

  /**
   * 改密。原口令校验失败要计数、到上限锁定 —— 否则捡到一个已登录会话的人
   * 可以拿这个接口无限次猜原口令，登录页的锁定就被绕开了。
   */
  changePassword(username: string, oldPassword: string, newPassword: string): void {
    if (newPassword.length < MIN_PASSWORD_LEN) {
      throw new AuthError(`新口令至少 ${MIN_PASSWORD_LEN} 位`);
    }
    const now = Date.now();
    this.assertReauthOpen(username, now);
    const row = this.db.prepare('SELECT pwd_hash, pwd_salt FROM app_user WHERE username = ?')
      .get(username) as { pwd_hash: string; pwd_salt: string } | undefined;
    if (!row || !verifyPassword(oldPassword, { hash: row.pwd_hash, salt: row.pwd_salt })) {
      this.failures.fail(AuthService.reauthKey(username), this.loginLimit(), now);
      throw new AuthError('原口令不正确');
    }
    this.failures.clear(AuthService.reauthKey(username));
    const { hash, salt } = hashPassword(newPassword);
    this.db.prepare('UPDATE app_user SET pwd_hash = ?, pwd_salt = ?, must_change_pwd = 0 WHERE username = ?')
      .run(hash, salt, username);
    // 改密后一律踢下线，避免旧会话继续可用。
    // resolve 里的凭据比对已经能兜住，这里主动删是为了立刻释放内存
    this.revokeUser(username);
  }

  /** 踢掉某个账号的全部会话。管理员重置口令、停用账号时调 */
  revokeUser(username: string): number {
    let n = 0;
    for (const [sid, s] of this.sessions) {
      if (s.username === username) { this.sessions.delete(sid); n += 1; }
    }
    // 半路的第二因子票据一并作废：会话都踢了，留着票据等于留了一扇后门
    for (const [t, p] of this.pending) if (p.username === username) this.pending.delete(t);
    return n;
  }

  // ── 两步验证 ──────────────────────────────────────────

  private readSecret(row: Record<string, unknown>): string {
    const enc = String(row['totp_secret_enc'] ?? '');
    if (enc === '' || !this.key) return '';
    try {
      return decryptSecret(enc, this.key);
    } catch {
      // 主密钥换过、或者库被改坏。回空串让验证失败，而不是把异常抛到登录路径上
      return '';
    }
  }

  /**
   * 开始绑定：生成密钥并**暂存**，但不启用。
   *
   * 分两步是必须的 —— 直接启用的话，用户的验证器要是没扫成功（扫错、时钟不对、
   * 中途关掉），账号立刻就进不去了。必须先证明他能算出正确的码，再启用。
   *
   * 重复调用会换一把新密钥，之前扫的那个二维码随即失效。这是有意的：
   * 「我重新来一遍」是最自然的补救动作，不该还认着上一次的密钥。
   */
  beginTotpEnroll(username: string, issuer = 'ThingLinks Edge'):
  { secret: string; grouped: string; otpauth: string } {
    const key = this.requireKey();
    const row = this.db.prepare('SELECT totp_enabled FROM app_user WHERE username = ?')
      .get(username) as { totp_enabled: number } | undefined;
    if (!row) throw new AuthError('账号不存在');
    if (row.totp_enabled === 1) throw new AuthError('已经绑定过两步验证，请先解绑再重新绑定');

    const secret = generateSecret();
    this.db.prepare('UPDATE app_user SET totp_secret_enc = ?, totp_last_step = 0 WHERE username = ?')
      .run(encryptSecret(secret, key), username);
    return {
      secret,
      grouped: groupSecret(secret),
      otpauth: otpauthUrl({ issuer, account: username, secret }),
    };
  }

  /**
   * 确认绑定：验一次码，通过才真正启用，并一次性给出恢复码。
   *
   * 恢复码**只在这一刻给一次**，之后库里只有哈希。这不是苛刻 ——
   * 能随时再看一遍的恢复码，和把它写在便签上贴屏幕没有区别。
   */
  confirmTotpEnroll(username: string, code: string): string[] {
    this.requireKey();
    const row = this.db.prepare('SELECT * FROM app_user WHERE username = ?').get(username) as
      Record<string, unknown> | undefined;
    if (!row) throw new AuthError('账号不存在');
    if (Number(row['totp_enabled'] ?? 0) === 1) throw new AuthError('已经绑定过两步验证');

    const secret = this.readSecret(row);
    if (secret === '') throw new AuthError('还没有开始绑定，请先获取密钥');

    const result = verifyTotp(secret, code.trim(), { lastStep: Number(row['totp_last_step'] ?? 0) });
    if (!result.ok) throw new AuthError('验证码不正确，请确认手机时间准确后重试');

    const codes = generateRecoveryCodes();
    const insert = this.db.prepare('INSERT INTO recovery_code (username, code_hash) VALUES (?, ?)');
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM recovery_code WHERE username = ?').run(username);
      for (const c of codes) insert.run(username, hashRecoveryCode(c));
      this.db.prepare('UPDATE app_user SET totp_enabled = 1, totp_last_step = ? WHERE username = ?')
        .run(result.step, username);
    })();
    return codes;
  }

  /**
   * 自己解绑。要口令 —— 会话可能是别人趁人离座时用的，
   * 只凭一个已登录的会话就能关掉两步验证，那这层防护形同虚设。
   */
  disableTotp(username: string, password: string): void {
    const now = Date.now();
    this.assertReauthOpen(username, now);
    const row = this.db.prepare('SELECT pwd_hash, pwd_salt FROM app_user WHERE username = ?')
      .get(username) as { pwd_hash: string; pwd_salt: string } | undefined;
    if (!row || !verifyPassword(password, { hash: row.pwd_hash, salt: row.pwd_salt })) {
      this.failures.fail(AuthService.reauthKey(username), this.loginLimit(), now);
      throw new AuthError('口令不正确');
    }
    this.failures.clear(AuthService.reauthKey(username));
    if (this.settings.get().require2fa) {
      throw new AuthError('系统已要求全员启用两步验证，不能自行解绑');
    }
    this.clearTotp(username);
  }

  /**
   * 管理员强制解绑。用于「验证器丢了、恢复码也没了」——
   * 这条路必须存在，否则一台手机丢失就意味着一个账号永久锁死。
   */
  clearTotp(username: string): void {
    this.db.transaction(() => {
      this.db.prepare(
        'UPDATE app_user SET totp_secret_enc = \'\', totp_enabled = 0, totp_last_step = 0 WHERE username = ?',
      ).run(username);
      this.db.prepare('DELETE FROM recovery_code WHERE username = ?').run(username);
    })();
    this.revokeUser(username);
  }

  /** 还剩几条没用过的恢复码。界面要能提醒「只剩两条了」 */
  recoveryCodesLeft(username: string): number {
    const r = this.db.prepare(
      'SELECT COUNT(*) AS n FROM recovery_code WHERE username = ? AND used_at IS NULL',
    ).get(username) as { n: number };
    return r.n;
  }

  /** Replace recovery codes after password and a fresh second-factor proof, without disabling MFA. */
  rotateRecoveryCodes(username: string, password: string, code: string, client = ''): string[] {
    const failureKey = `recovery:${AuthService.failureKey(username, client)}`;
    const now = Date.now();
    if (this.failures.remaining(failureKey, now) > 0) throw new AuthError('验证失败次数过多，已锁定，请稍后再试');
    try {
      const codes = this.db.transaction(() => {
        const row = this.db.prepare('SELECT * FROM app_user WHERE username = ?').get(username) as Record<string, unknown> | undefined;
        if (!row || row['disabled'] === 1 || !verifyPassword(password, { hash: String(row['pwd_hash']), salt: String(row['pwd_salt']) })) {
          throw new AuthError('口令不正确');
        }
        if (row['totp_enabled'] !== 1) throw new AuthError('请先开启两步验证');
        const result = verifyTotp(this.readSecret(row), code.trim(), { lastStep: Number(row['totp_last_step'] ?? 0) });
        if (result.ok) {
          this.db.prepare('UPDATE app_user SET totp_last_step = ? WHERE username = ?').run(result.step, username);
        } else if (!this.consumeRecoveryCode(username, code.trim())) {
          throw new AuthError('验证码或恢复码不正确，已使用的验证码不能重复使用');
        }
        const replacement = generateRecoveryCodes();
        this.db.prepare('DELETE FROM recovery_code WHERE username = ?').run(username);
        const insert = this.db.prepare('INSERT INTO recovery_code (username, code_hash) VALUES (?, ?)');
        for (const value of replacement) insert.run(username, hashRecoveryCode(value));
        recordAudit(this.db, { actor: username, action: 'totp-recovery-rotate', target: username,
          detail: '恢复码已换新，旧恢复码全部失效', result: 'ok' });
        return replacement;
      }).immediate();
      this.failures.clear(failureKey);
      return codes;
    } catch (error) {
      if (error instanceof AuthError) this.failures.fail(failureKey, this.loginLimit(), now);
      throw error;
    }
  }

  /**
   * 核销一条恢复码。
   *
   * 用掉即作废（标 `used_at` 而不是删行）—— 留着痕迹，管理员事后能看出
   * 「这个账号是靠恢复码进来的」，那往往意味着某人的验证器出了问题。
   */
  private consumeRecoveryCode(username: string, code: string): boolean {
    const hash = hashRecoveryCode(code);
    const info = this.db.prepare(
      'UPDATE recovery_code SET used_at = datetime(\'now\') WHERE username = ? AND code_hash = ? AND used_at IS NULL',
    ).run(username, hash);
    return info.changes > 0;
  }

  /**
   * Origin 校验 —— 浏览器不对 WebSocket 施加同源策略，
   * 仅靠 Cookie 会被跨站 WebSocket 劫持（CSWSH）。
   */
  static originAllowed(origin: string | undefined, allowed: string[]): boolean {
    if (!origin) return true; // 非浏览器发起（如脚本、探针）不带 Origin
    return allowed.includes(origin);
  }

  /** CSRF：比对双提交令牌，定长比较避免时序泄漏 */
  static csrfOk(headerToken: string | undefined, cookieToken: string | undefined): boolean {
    if (!headerToken || !cookieToken) return false;
    const a = Buffer.from(headerToken);
    const b = Buffer.from(cookieToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
