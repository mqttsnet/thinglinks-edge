import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.ts';
import { AuthService, AuthError, type LoginResult } from './service.ts';
import { PasswordBusyError, PasswordGate } from './crypto.ts';
import { UserRepo } from './user-repo.ts';
import { SettingsRepo } from './settings.ts';

const fresh = () => {
  const svc = new AuthService(openDb(':memory:'));
  svc.ensureInitialUser('admin', 'initial-password');
  return svc;
};

function expectSessionLogin(result: LoginResult) {
  assert.ok('sid' in result, '这个测试场景不应要求第二因子');
  return result;
}

test('初始账号只创建一次', async () => {
  const svc = new AuthService(openDb(':memory:'));
  assert.equal(svc.ensureInitialUser('admin', 'pw'), true);
  assert.equal(svc.ensureInitialUser('admin2', 'pw'), false);
});

test('初始账号被标记为必须改密', async () => {
  const { user } = expectSessionLogin(await fresh().login('admin', 'initial-password'));
  assert.equal(user.mustChangePassword, true);
});

test('错误口令被拒绝，且不泄漏用户是否存在', async () => {
  const svc = fresh();
  await assert.rejects(() => svc.login('admin', 'wrong'), (e: unknown) => {
    assert.match((e as Error).message, /用户名或口令错误/);
    return true;
  });
  await assert.rejects(() => svc.login('nobody', 'x'), /用户名或口令错误/);
});

test('连续失败触发锁定', async () => {
  const svc = fresh();
  for (let i = 0; i < 5; i++) {
    await assert.rejects(() => svc.login('admin', 'wrong'));
  }
  await assert.rejects(() => svc.login('admin', 'initial-password'), /已锁定/, '锁定期内正确口令也应被拒');
});

test('会话可解析，登出后立即失效', async () => {
  const svc = fresh();
  const { sid } = expectSessionLogin(await svc.login('admin', 'initial-password'));
  assert.equal(svc.resolve(sid)?.username, 'admin');
  svc.logout(sid);
  assert.equal(svc.resolve(sid), undefined);
});

test('未知或空会话不通过', async () => {
  const svc = fresh();
  assert.equal(svc.resolve(undefined), undefined);
  assert.equal(svc.resolve('deadbeef'), undefined);
});

test('peek checks current credentials and idle expiry without renewing the login session', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const svc = new AuthService(db);
  svc.createFirstAdmin('admin', 'a-long-test-password');
  new SettingsRepo(db).save({ sessionIdleMin: 5 }, 'admin');
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { sid } = expectSessionLogin(await svc.login('admin', 'a-long-test-password'));
  t.mock.timers.tick(4 * 60_000);
  assert.equal(svc.peek(sid)?.username, 'admin');
  t.mock.timers.tick(60_001);
  assert.equal(svc.peek(sid), undefined);
  assert.equal(svc.resolve(sid), undefined);
});

test('peek reflects account role, disabled status, password changes and logout', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const svc = new AuthService(db);
  svc.createFirstAdmin('admin', 'a-long-test-password');
  const users = new UserRepo(db);
  const pw = users.create('lineop', 'operator', 'admin');
  const { sid } = expectSessionLogin(await svc.login('lineop', pw));
  users.setRole('lineop', 'viewer');
  assert.equal(svc.peek(sid)?.role, 'viewer');
  users.setDisabled('lineop', true);
  assert.equal(svc.peek(sid), undefined);
  users.setDisabled('lineop', false);
  const next = expectSessionLogin(await svc.login('lineop', pw));
  users.resetPassword('lineop');
  assert.equal(svc.peek(next.sid), undefined);
  const admin = expectSessionLogin(await svc.login('admin', 'a-long-test-password'));
  svc.logout(admin.sid);
  assert.equal(svc.peek(admin.sid), undefined);
});

test('改密后清除必须改密标记，且旧会话被踢下线', async () => {
  const svc = fresh();
  const { sid } = expectSessionLogin(await svc.login('admin', 'initial-password'));
  svc.changePassword('admin', 'initial-password', 'a-much-longer-password');
  assert.equal(svc.resolve(sid), undefined, '改密后旧会话应失效');
  assert.equal(expectSessionLogin(await svc.login('admin', 'a-much-longer-password')).user.mustChangePassword, false);
});

test('改密需要原口令，且新口令有长度下限', async () => {
  const svc = fresh();
  assert.throws(() => svc.changePassword('admin', 'wrong', 'a-much-longer-password'), AuthError);
  assert.throws(() => svc.changePassword('admin', 'initial-password', 'short'), /至少 12 位/);
});

test('Origin 校验防跨站 WebSocket 劫持', async () => {
  const allowed = ['https://edge.example.com'];
  assert.equal(AuthService.originAllowed('https://edge.example.com', allowed), true);
  assert.equal(AuthService.originAllowed('https://evil.example.com', allowed), false);
  assert.equal(AuthService.originAllowed(undefined, allowed), true, '非浏览器发起不带 Origin');
});

test('CSRF 双提交令牌比对', async () => {
  assert.equal(AuthService.csrfOk('tok', 'tok'), true);
  assert.equal(AuthService.csrfOk('tok', 'other'), false);
  assert.equal(AuthService.csrfOk(undefined, 'tok'), false);
  assert.equal(AuthService.csrfOk('tok', undefined), false);
});

// ── 凭据一变，旧会话立刻作废 ─────────────────────────────

test('管理员重置口令后，那个人手上的旧会话立刻失效', async () => {
  const db = openDb(':memory:');
  const svc = new AuthService(db);
  svc.ensureInitialUser('admin', 'initial-password');
  const users = new UserRepo(db);
  users.create('lineop', 'operator', 'admin');
  // 直接用仓储改口令，模拟「管理员点了重置」这条路径
  const first = users.resetPassword('lineop');
  const { sid } = expectSessionLogin(await svc.login('lineop', first));
  assert.ok(svc.resolve(sid), '刚登录当然有效');

  users.resetPassword('lineop');
  assert.equal(svc.resolve(sid), undefined,
    '口令已经换了，旧会话还能用的话，重置这个动作等于没做');
});

test('revokeUser 踢掉该账号全部会话，不动别人的', async () => {
  const db = openDb(':memory:');
  const svc = new AuthService(db);
  svc.ensureInitialUser('admin', 'initial-password');
  const users = new UserRepo(db);
  const pw = users.create('lineop', 'operator', 'admin');

  const a = expectSessionLogin(await svc.login('lineop', pw)).sid;
  const b = expectSessionLogin(await svc.login('lineop', pw)).sid;
  const other = expectSessionLogin(await svc.login('admin', 'initial-password')).sid;

  assert.equal(svc.revokeUser('lineop'), 2);
  assert.equal(svc.resolve(a), undefined);
  assert.equal(svc.resolve(b), undefined);
  assert.ok(svc.resolve(other), '别人的会话不受影响');
});

// ── 登录失败计数：既不能锁死管理员，也不能无限吃内存 ──────────

test('失败计数按来源分摊 —— 别人输错不影响管理员自己登录', async () => {
  const svc = fresh();
  for (let i = 0; i < 6; i += 1) {
    await assert.rejects(() => svc.login('admin', 'wrong', '10.0.0.9'));
  }
  // 攻击者那条路已经锁了
  await assert.rejects(() => svc.login('admin', 'initial-password', '10.0.0.9'),
    (e: unknown) => e instanceof AuthError && /锁定/.test((e as Error).message));
  // 管理员从自己的机器上照常登录
  assert.ok(expectSessionLogin(await svc.login('admin', 'initial-password', '10.0.0.2')).sid);
});

test('锁定期内继续失败不顺延，到点即可重试', async () => {
  const svc = fresh();
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  try {
    for (let i = 0; i < 5; i += 1) await assert.rejects(() => svc.login('admin', 'wrong', '10.0.0.9'));
    now += 4 * 60_000;
    // 锁定期内又试了一次（这正是「每隔几分钟试一次就永远锁着」的攻击方式）
    await assert.rejects(() => svc.login('admin', 'wrong', '10.0.0.9'));
    now += 61_000; // 距首次锁定已过 5 分钟
    assert.ok(expectSessionLogin(await svc.login('admin', 'initial-password', '10.0.0.9')).sid, '锁定不该被顺延');
  } finally {
    Date.now = real;
  }
});

test('失败记录有条数上限 —— 乱填用户名不能把内存吃穿', async () => {
  // 每次换来源地址，否则来源那一层先锁住，表根本填不满
  const svc = new AuthService(openDb(':memory:'), undefined, { verify: async () => false });
  const size = () => (svc as unknown as { failures: { size: number } }).failures.size;
  for (let i = 0; i < 5000; i += 1) {
    await assert.rejects(() => svc.login(`ghost-${i}`, 'wrong', `10.${i >> 8}.${i & 255}.9`));
  }
  assert.ok(size() <= 4096, `失败表应有上限，实际 ${size()}`);
});

test('过期的失败记录会被清掉，不是只靠上限兜底', async () => {
  const svc = fresh();
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  try {
    await assert.rejects(() => svc.login('admin', 'wrong', '10.0.0.9'));
    const size = () => (svc as unknown as { failures: { size: number } }).failures.size;
    assert.equal(size(), 2, '来源一条、来源加账号一条');
    now += 16 * 60_000; // 超过计数窗口
    await assert.rejects(() => svc.login('someone-else', 'wrong', '10.0.0.8'));
    assert.equal(size(), 2, '过期那两条应当已被清掉');
  } finally {
    Date.now = real;
  }
});

// ── 登录不能被一个客户端拖垮（安全审查 2026-12-07 待跟进第 2 项） ──────────

test('登录的口令校验不占事件循环', async () => {
  const svc = fresh();
  let ticked = false;
  setImmediate(() => { ticked = true; });
  await svc.login('admin', 'initial-password', '10.0.0.2');
  // 同步 scrypt 会在 login 返回前一直占着事件循环，setImmediate 只能排在它后面
  assert.equal(ticked, true, '校验期间事件循环应当还能处理别的事');
});

test('换着用户名试探也会被按来源锁定，别的地址不受影响', async () => {
  const svc = fresh();
  for (let i = 0; i < 20; i += 1) {
    await assert.rejects(() => svc.login(`guess-${i}`, 'wrong', '10.0.0.9'), /用户名或口令错误/);
  }
  await assert.rejects(() => svc.login('admin', 'initial-password', '10.0.0.9'), /该地址登录失败次数过多/);
  assert.ok(expectSessionLogin(await svc.login('admin', 'initial-password', '10.0.0.2')).sid);
});

test('并发发来的一批错误口令不能超过锁定上限', async () => {
  let calls = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const svc = new AuthService(openDb(':memory:'), undefined, {
    gate: new PasswordGate({ concurrency: 20, queue: 20 }),
    verify: async () => { calls += 1; await held; return false; },
  });
  svc.ensureInitialUser('admin', 'initial-password');
  const attempts = Array.from({ length: 12 }, () => svc.login('admin', 'wrong', '10.0.0.9'));
  release();
  const results = await Promise.allSettled(attempts);
  assert.equal(calls, 5, '只有前 5 次真正去校验');
  const busy = results.filter((r) => r.status === 'rejected' && r.reason instanceof PasswordBusyError).length;
  assert.equal(busy, 7);
  await assert.rejects(() => svc.login('admin', 'initial-password', '10.0.0.9'), /已锁定/);
});

test('校验闸门满了当场拒绝，且不算一次失败', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const svc = new AuthService(openDb(':memory:'), undefined, {
    gate: new PasswordGate({ concurrency: 1, queue: 1 }),
    verify: async () => { await held; return false; },
  });
  const first = svc.login('a1', 'x', '10.0.0.1');
  const second = svc.login('a2', 'x', '10.0.0.2');
  await assert.rejects(() => svc.login('a3', 'x', '10.0.0.3'), PasswordBusyError);
  release();
  await Promise.allSettled([first, second]);
  const size = (svc as unknown as { failures: { size: number } }).failures.size;
  assert.equal(size, 4, '被拒的那次不留计数记录');
});

test('失败表满了照样计数：灌满锁定记录之后的新尝试仍会被锁', async () => {
  const svc = new AuthService(openDb(':memory:'), undefined, { failureCapacity: 6 });
  svc.ensureInitialUser('admin', 'initial-password');
  for (const ip of ['10.0.1.1', '10.0.1.2', '10.0.1.3']) {
    for (let i = 0; i < 5; i += 1) await assert.rejects(() => svc.login(`filler-${ip}`, 'wrong', ip));
  }
  for (let i = 0; i < 5; i += 1) await assert.rejects(() => svc.login('admin', 'wrong', '10.0.0.66'));
  await assert.rejects(() => svc.login('admin', 'initial-password', '10.0.0.66'), /已锁定/);
});

test('改密时原口令连续输错也会锁定，锁定期内对的也不认', () => {
  const svc = fresh();
  for (let i = 0; i < 5; i += 1) {
    assert.throws(() => svc.changePassword('admin', 'wrong-old', 'brand-new-password-1'), /原口令不正确/);
  }
  assert.throws(() => svc.changePassword('admin', 'initial-password', 'brand-new-password-1'), /失败次数过多/);
});

test('关闭两步验证的口令复核也计数，与改密共用一条', () => {
  const svc = fresh();
  for (let i = 0; i < 3; i += 1) assert.throws(() => svc.changePassword('admin', 'wrong-old', 'brand-new-password-1'));
  for (let i = 0; i < 2; i += 1) assert.throws(() => svc.disableTotp('admin', 'wrong'), /口令不正确/);
  assert.throws(() => svc.disableTotp('admin', 'initial-password'), /失败次数过多/);
});
