import { recordAudit, type Db } from '../db.ts';
import { generatePassword, hashPassword } from './crypto.ts';

export interface ResetAdminResult { role: string; password: string; hadTotp: boolean }

/**
 * 一次性口令只能显示在终端上。输出接到文件、管道或日志采集时，口令会一直留在那里，所以重置之前就拒绝。
 */
export function assertTerminal(output: { isTTY?: boolean }): void {
  if (!output.isTTY) throw new Error('请在终端里直接运行，不要加 -T，也不要把输出转到文件：一次性口令只显示在屏幕上。口令没有改动');
}

/**
 * 重置一个账号的口令，用在没有人能登录控制台的时候。
 *
 * 初始口令只在库里一个账号都没有时生效，所以忘记口令后改部署文件、删掉账号再重启都没有用。
 * 能执行这个命令的人已经有宿主机权限，这里不是绕过安全，是补上运维入口。
 *
 * 同时解除停用、解绑两步验证：忘记口令和换手机常常一起发生，只重置口令还是会卡在第二步。
 * 会话版本跟着口令摘要走，改完后旧会话立即失效。
 */
export function resetAdmin(db: Db, username: string): ResetAdminResult {
  const row = db.prepare('SELECT role, totp_enabled FROM app_user WHERE username = ?').get(username) as { role: string; totp_enabled: number } | undefined;
  if (!row) {
    const all = (db.prepare('SELECT username FROM app_user ORDER BY username').all() as { username: string }[]).map((r) => r.username);
    throw new Error(all.length ? `没有账号 ${username}，现有账号：${all.join('、')}` : '还没有任何账号，按部署文件里的初始密码登录即可');
  }
  const password = generatePassword();
  const { hash, salt } = hashPassword(password);
  db.transaction(() => {
    db.prepare(`UPDATE app_user SET pwd_hash = ?, pwd_salt = ?, must_change_pwd = 1, disabled = 0,
      totp_secret_enc = '', totp_enabled = 0, totp_last_step = 0 WHERE username = ?`).run(hash, salt, username);
    db.prepare('DELETE FROM recovery_code WHERE username = ?').run(username);
    recordAudit(db, { actor: 'system', action: 'reset-password-cli', target: username, detail: '在主机上执行重置命令', result: 'ok' });
  })();
  return { role: row.role, password, hadTotp: row.totp_enabled === 1 };
}
