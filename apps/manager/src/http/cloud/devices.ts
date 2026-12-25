import type { FastifyInstance } from 'fastify';
import { registerDevice, RegisterDeviceError } from '../../core/cloud/register-device.ts';
import type { HttpContext } from '../context.ts';

const FIELDS = ['instanceId', 'nodeId', 'name', 'productIdentification', 'model'] as const;

/** 部署采集模板时，把现场设备登记成平台上这台网关的子设备。能操作实例的人才能登记。 */
export function registerCloudDevices(api: FastifyInstance, ctx: HttpContext): void {
  api.post(`${ctx.config.basePath}/api/cloud/devices`, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const field = (key: (typeof FIELDS)[number]) => (typeof body[key] === 'string' ? body[key].trim() : '');
    if (!ctx.guard(req, reply, { csrf: true, need: 'instance:operate', instance: field('instanceId') })) return;
    if (FIELDS.some((key) => field(key).length > 128)) return reply.code(400).send({ error: '标识和名称不能超过 128 个字符' });
    if (!field('nodeId') || !field('productIdentification')) return reply.code(400).send({ error: '请先填写子设备标识和产品标识' });
    if (!ctx.cloud) return reply.code(503).send({ error: '云平台没有连接，连接后再登记' });
    try {
      return reply.send(await registerDevice(ctx.cloud, {
        nodeId: field('nodeId'), name: field('name'), productIdentification: field('productIdentification'), model: field('model'),
      }));
    } catch (error) {
      if (error instanceof RegisterDeviceError) return reply.code(error.statusCode).send({ error: error.message });
      return reply.code(502).send({ error: (error as Error).message });
    }
  });
}
