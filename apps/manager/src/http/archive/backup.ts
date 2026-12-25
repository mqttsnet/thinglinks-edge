import type { FastifyInstance, FastifyReply } from 'fastify';
import { join } from 'node:path';
import { BACKUP_CONTENT_TYPE } from '../../core/archive/backup.ts';
import { previewBackup } from '../../core/archive/backup-file.ts';
import { BackupJobs, backupErrorMessage } from '../../core/archive/backup-jobs.ts';
import { BackupSchedule } from '../../core/archive/backup-schedule.ts';
import { BACKUP_SCOPE } from '../../core/archive/backup-scope.ts';
import { recordAudit } from '../../core/db.ts';
import type { HttpContext } from '../context.ts';

export function registerBackup(api: FastifyInstance, ctx: HttpContext): void {
  const { config, db, repo, guard } = ctx;
  const input = () => ({ db, key: repo.key, instanceDataRoot: config.instanceDataRoot,
    instances: repo.list().map(i => ({ id: i.id, name: i.name, imageTag: i.imageTag })),
    schemaVersion: (db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version: number }).version });
  const dir = join(config.dataDir, 'backups');
  const schedule: BackupSchedule = new BackupSchedule({ dir, jobs: () => jobs });
  const jobs: BackupJobs = new BackupJobs({ dir, input, keep: () => schedule.keep(),
    onComplete: job => recordAudit(db, { actor: job.actor, action: 'backup', target: job.id,
      detail: job.state === 'ready' ? `认证校验通过，${job.result?.archiveBytes} 字节，SHA256=${job.result?.sha256}` : job.error ?? '备份未完成',
      result: job.state === 'ready' ? 'ok' : 'fail' }) });
  api.addHook('onReady', async () => { schedule.start(); });
  api.addHook('onClose', async () => { schedule.stop(); await jobs.close(); });
  let inspecting: ReturnType<typeof previewBackup> | undefined;
  const inspect = () => {
    if (!inspecting) inspecting = previewBackup(input()).finally(() => { inspecting = undefined; });
    return inspecting;
  };
  const failure = (reply: FastifyReply, error: unknown) => reply.code(409).send({ error: backupErrorMessage(error) });
  const download = async (id: string, reply: FastifyReply) => {
    const stream = await jobs.download(id);
    return reply.header('cache-control', 'no-store').header('content-type', BACKUP_CONTENT_TYPE)
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `attachment; filename="thinglinks-edge-${id}.tle-backup"`).send(stream);
  };

  api.post(`${config.basePath}/api/backup/inspect`, async (req, reply) => {
    if (!guard(req, reply, { csrf: true, need: 'backup:run' })) return;
    reply.header('cache-control', 'no-store');
    try { return reply.send({ ...await inspect(), scope: BACKUP_SCOPE }); }
    catch (error) { return failure(reply, error); }
  });
  api.get(`${config.basePath}/api/backup/status`, async (req, reply) => {
    if (!guard(req, reply, { csrf: false, need: 'backup:run' })) return;
    reply.header('cache-control', 'no-store');
    try { return reply.send({ ...await jobs.status(), schedule: await schedule.get(), scope: BACKUP_SCOPE }); }
    catch (error) { return failure(reply, error); }
  });
  api.put(`${config.basePath}/api/backup/schedule`, async (req, reply) => {
    if (!guard(req, reply, { csrf: true, need: 'backup:run' })) return;
    try { return reply.header('cache-control', 'no-store').send(await schedule.save(req.body)); }
    catch (error) { return reply.code(400).send({ error: backupErrorMessage(error) }); }
  });
  api.post(`${config.basePath}/api/backup/jobs`, async (req, reply) => {
    const user = guard(req, reply, { csrf: true, need: 'backup:run' });
    if (!user) return;
    try { return reply.header('cache-control', 'no-store').code(202).send(await jobs.start(user.username)); }
    catch (error) { return failure(reply, error); }
  });
  // Downloads only an already verified artifact, with live session authorization.
  // No backup is generated on GET and no bearer token is exposed in the URL.
  api.get(`${config.basePath}/api/backup/jobs/:id/download`, async (req, reply) => {
    if (!guard(req, reply, { csrf: false, need: 'backup:run' })) return;
    try { return await download((req.params as { id: string }).id, reply); }
    catch (error) { return failure(reply, error); }
  });
  // Preserve the original POST contract for automation; the response now streams.
  api.post(`${config.basePath}/api/backup`, async (req, reply) => {
    const user = guard(req, reply, { csrf: true, need: 'backup:run' });
    if (!user) return;
    try {
      const job = await jobs.start(user.username); await jobs.wait();
      const status = await jobs.status();
      if (status.current?.state !== 'ready') throw new Error(status.current?.error ?? '备份未完成');
      return await download(job.id, reply);
    } catch (error) { return failure(reply, error); }
  });
}
