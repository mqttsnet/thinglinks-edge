import type { CloudRuntime } from '../../cloud/runtime.ts';
import type { ProductModel } from '../../cloud/model-client.ts';
import { AlertError, type AlertCloudConfig, type AlertCloudPort, type AlertCloudTarget, type AlertDestination, type AlertEvent } from './types.ts';

function destination(runtime: CloudRuntime): AlertDestination {
  const status = runtime.status();
  if (status.state !== 'online') throw new AlertError('云连接未连接，事件将保留待恢复后上报', 503);
  return { brokerUrl: status.brokerUrl, gatewayId: status.deviceIdentification, clientId: status.clientId };
}

function propertyLimit(model: ProductModel, version: string | undefined, mapping: AlertCloudConfig): number {
  if (model.productIdentification !== mapping.productIdentification || version !== mapping.versionNo) throw new AlertError('填写的产品或绑定版本与当前网关真实物模型不一致', 422);
  const services = model.services?.filter(service => service.serviceCode === mapping.serviceCode) ?? [];
  // Cloud ProductServiceStatusEnum: ACTIVATED=0, LOCKED=1.
  if (services.length !== 1 || services[0]!.serviceStatus !== undefined && services[0]!.serviceStatus !== 0) throw new AlertError('网关物模型服务不存在、停用或重复', 422);
  const properties = services[0]!.properties?.filter(property => property.propertyCode === mapping.propertyCode) ?? [];
  if (properties.length !== 1 || !['string', 'text'].includes(properties[0]!.datatype?.toLowerCase() ?? '') || properties[0]!.enumlist) throw new AlertError('运维事件属性必须是唯一、无枚举限制的文本属性', 422);
  const limit = Number(properties[0]!.maxlength);
  // Cloud defaults missing lengths to a small database column; requiring an explicit length avoids silent truncation.
  if (!Number.isSafeInteger(limit) || limit < 1024) throw new AlertError('运维事件文本属性 maxlength 至少需要 1024，请在云端发布并绑定相应版本', 422);
  return limit;
}

/** MQTT completion means published, not Cloud storage or a user's notification being delivered. */
export class AlertCloudAdapter implements AlertCloudPort {
  #runtime: CloudRuntime;
  #modelTimeoutMs: number;
  #cache: { revision: number; expires: number; model: ProductModel; version: string | undefined } | undefined;
  constructor(runtime: CloudRuntime, options: { modelTimeoutMs?: number } = {}) { this.#runtime = runtime; this.#modelTimeoutMs = options.modelTimeoutMs ?? 15_000; }

  async #model(force: boolean) {
    const revision = this.#runtime.connectionRevision;
    if (!force && this.#cache?.revision === revision && this.#cache.expires > Date.now()) return this.#cache;
    // Omitted product/version explicitly asks Cloud for this gateway's real bound product version.
    let timer: NodeJS.Timeout | undefined;
    let response: Awaited<ReturnType<CloudRuntime['fetchModel']>>;
    try {
      response = await Promise.race([
        this.#runtime.fetchModel({}),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new AlertError('网关物模型校验超时，请检查云连接后重试', 503)), this.#modelTimeoutMs); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
    if (revision !== this.#runtime.connectionRevision) throw new AlertError('云连接已变更，请重新校验网关物模型', 409);
    this.#cache = { revision, expires: Date.now() + 60_000, model: response.model, version: response.versionNo };
    return this.#cache;
  }

  async validate(mapping: AlertCloudConfig): Promise<AlertDestination> {
    const target = destination(this.#runtime);
    const own = await this.#model(true);
    propertyLimit(own.model, own.version, mapping);
    if (JSON.stringify(target) !== JSON.stringify(destination(this.#runtime))) throw new AlertError('目标网关已改变，请重新校验', 409);
    return target;
  }

  async publish(event: AlertEvent, target: AlertCloudTarget): Promise<void> {
    if (JSON.stringify(destination(this.#runtime)) !== JSON.stringify(target.destination)) throw new AlertError('当前连接与事件目标网关不一致，保留原事件等待恢复', 409);
    const own = await this.#model(false);
    const maxLength = propertyLimit(own.model, own.version, target.mapping);
    const { id, incidentId, kind, source, phase, message, occurredAt } = event;
    const value = JSON.stringify({ id, incidentId, kind, source, phase, message, occurredAt });
    if (value.length > maxLength) throw new AlertError('事件超过云端属性文本长度，原事件已保留', 422);
    await this.#runtime.publishGatewayData({ devices: [{ deviceId: target.destination.gatewayId, services: [{ serviceCode: target.mapping.serviceCode, data: { [target.mapping.propertyCode]: value }, eventTime: Date.parse(event.occurredAt) }] }] }, { revision: own.revision, deviceIdentification: target.destination.gatewayId, brokerUrl: target.destination.brokerUrl, clientId: target.destination.clientId });
  }
}
