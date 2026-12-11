import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../core/db.ts';
import { AuthService } from '../../core/auth/service.ts';
import { InstanceRepo } from '../../core/instance/repo.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerBackup } from './backup.ts';

test('backup preview and background/download routes enforce permissions and CSRF without a buffered export', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tle-bhttp-')); const db = openDb(':memory:');
  const key = Buffer.alloc(32, 9); const auth = new AuthService(db, key); const password = 'backup-fixture-password';
  auth.createFirstAdmin('admin', password);
  const users = new UserRepo(db); auth.changePassword('viewer', users.create('viewer', 'viewer', 'admin'), password);
  const headers = async (username: string) => { const result = await auth.login(username, password); assert.ok('sid' in result); return { cookie: `tle_sid=${result.sid}; tle_csrf=fixture`, 'x-csrf-token': 'fixture' }; };
  const admin = await headers('admin'), viewer = await headers('viewer');
  const app = Fastify(); await app.register(cookie);
  const ctx = createContext({ config: { basePath: '', externalUrl: 'http://localhost', dataDir: root, instanceDataRoot: join(root, 'instances') },
    db, auth, repo: new InstanceRepo(db, key), proxySessions: new ProxySessionRegistry() } as unknown as ServerDeps);
  registerBackup(app, ctx);
  t.after(async () => { await app.close(); ctx.disposeEditorSessions(); db.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal((await app.inject('/api/backup/status')).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/backup/status', headers: viewer })).statusCode, 403);
  const preview = await app.inject({ method: 'POST', url: '/api/backup/inspect', headers: admin });
  assert.equal(preview.statusCode, 200); assert.equal(preview.json().kind, 'estimate');
  assert.equal((await app.inject({ method: 'POST', url: '/api/backup/jobs', headers: { cookie: admin.cookie } })).statusCode, 403);
  const started = await app.inject({ method: 'POST', url: '/api/backup/jobs', headers: admin });
  assert.equal(started.statusCode, 202); const id = started.json().id;
  for (let i = 0; i < 100; i++) {
    const status = (await app.inject({ url: '/api/backup/status', headers: admin })).json();
    if (status.current?.state === 'ready') break;
    assert.notEqual(status.current?.state, 'failed', status.current?.error);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal((await app.inject({ url: `/api/backup/jobs/${id}/download`, headers: viewer })).statusCode, 403);
  const downloaded = await app.inject({ url: `/api/backup/jobs/${id}/download`, headers: admin });
  assert.equal(downloaded.statusCode, 200); assert.equal(downloaded.rawPayload.subarray(0, 8).toString(), 'TLEBACK2');
  assert.equal(downloaded.headers['cache-control'], 'no-store');
  db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('line-bad','fixture','test',256,0.5,'/red/line-bad/','fixture')").run();
  const broken = join(root, 'instances', 'line-bad'); await mkdir(broken, { recursive: true });
  await symlink('missing-target', join(broken, 'broken-link'));
  const invalidPreview = await app.inject({ method: 'POST', url: '/api/backup/inspect', headers: admin });
  assert.equal(invalidPreview.statusCode, 409);
  assert.match(invalidPreview.json().error, /符号链接目标不在备份中/);
  assert.equal(invalidPreview.json().error.includes(root), false, 'preview errors must not expose absolute server paths');
});
