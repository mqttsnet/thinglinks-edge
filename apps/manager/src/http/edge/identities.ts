/**
 * 设备编码归属的管理接口：看归属与最近的冲突、给实例授权、撤销授权。
 *
 * 只给有 system:manage 的人：授权等于允许一个实例以这个编码向云端说话、接收发给它的命令，
 * 影响的是别的实例的设备，不是哪个实例自己的事。
 */
import type { FastifyInstance } from 'fastify';
import { recordAudit } from '../../core/db.ts';
import { DeviceIdentities, DeviceIdentityError } from '../../core/edge/device-identity.ts';
import type { HttpContext } from '../context.ts';

export function registerDeviceIdentities(api: FastifyInstance, ctx: HttpContext): DeviceIdentities {
  const base = ctx.config.basePath;
  const identities = ctx.deviceIdentities ?? new DeviceIdentities(ctx.db);
  const failed = (reply: any, error: unknown) => {
    if (error instanceof DeviceIdentityError) return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  };

  api.get(`${base}/api/device-identities`, async (req, reply) => {
    if (!ctx.guard(req, reply, { csrf: false, need: 'system:manage' })) return;
    return reply.send({ identities: identities.list(), conflicts: identities.conflicts() });
  });

  api.put(`${base}/api/device-identities/:nodeId/instances/:instanceId`, async (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    const { nodeId, instanceId } = req.params as { nodeId: string; instanceId: string };
    try {
      identities.grant(nodeId, instanceId, user.username);
      recordAudit(ctx.db, { actor: user.username, action: 'device-identity-grant', target: nodeId, instanceId, module: 'cloud',
        detail: `设备编码 ${nodeId} 授权给实例 ${instanceId}`, result: 'ok' });
      return reply.code(204).send();
    } catch (error) { return failed(reply, error); }
  });

  api.delete(`${base}/api/device-identities/:nodeId/instances/:instanceId`, async (req, reply) => {
    const user = ctx.guard(req, reply, { csrf: true, need: 'system:manage' });
    if (!user) return;
    const { nodeId, instanceId } = req.params as { nodeId: string; instanceId: string };
    try {
      if (!identities.revoke(nodeId, instanceId)) return reply.code(404).send({ error: '该实例没有这个设备编码的授权' });
      recordAudit(ctx.db, { actor: user.username, action: 'device-identity-revoke', target: nodeId, instanceId, module: 'cloud',
        detail: `撤销实例 ${instanceId} 对设备编码 ${nodeId} 的授权`, result: 'ok' });
      return reply.code(204).send();
    } catch (error) { return failed(reply, error); }
  });

  return identities;
}
