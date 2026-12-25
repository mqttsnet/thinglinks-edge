import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.ts';
import { AuthService } from './service.ts';
import { assertTerminal, resetAdmin } from './reset-admin.ts';

async function login(service: AuthService, username: string, password: string) {
  const result = await service.login(username, password);
  assert.ok('sid' in result);
  return result;
}

test('重置后旧口令和旧会话失效，新口令能登录并要求改密', async () => {
  const db = openDb(':memory:'), service = new AuthService(db);
  service.ensureInitialUser('admin', 'initial-password');
  const { sid } = await login(service, 'admin', 'initial-password');

  const result = resetAdmin(db, 'admin');

  assert.equal(service.resolve(sid), undefined);
  await assert.rejects(() => service.login('admin', 'initial-password'));
  assert.equal((await login(service, 'admin', result.password)).user.mustChangePassword, true);
  assert.equal(result.role, 'admin');
  const audit = db.prepare("SELECT detail FROM audit WHERE action = 'reset-password-cli'").get() as { detail: string };
  assert.ok(audit && !audit.detail.includes(result.password), '审计里不能有口令');
  db.close();
});

test('输出不是终端时拒绝，口令不会留在文件或日志里', () => {
  assert.throws(() => assertTerminal({}), /终端/);
  assert.throws(() => assertTerminal({ isTTY: false }), /终端/);
  assert.doesNotThrow(() => assertTerminal({ isTTY: true }));
});

test('停用的账号会恢复，两步验证会解绑', () => {
  const db = openDb(':memory:'), service = new AuthService(db);
  service.ensureInitialUser('admin', 'initial-password');
  db.prepare("UPDATE app_user SET disabled = 1, totp_enabled = 1, totp_secret_enc = 'x'").run();
  assert.equal(resetAdmin(db, 'admin').hadTotp, true);
  assert.deepEqual(db.prepare('SELECT disabled, totp_enabled, totp_secret_enc FROM app_user').get(), { disabled: 0, totp_enabled: 0, totp_secret_enc: '' });
  db.close();
});

test('账号不存在时列出现有账号，不会新建', () => {
  const db = openDb(':memory:');
  assert.throws(() => resetAdmin(db, 'admin'), /还没有任何账号/);
  new AuthService(db).ensureInitialUser('owner', 'initial-password');
  assert.throws(() => resetAdmin(db, 'admin'), /现有账号：owner/);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM app_user').get() as { n: number }).n, 1);
  db.close();
});
