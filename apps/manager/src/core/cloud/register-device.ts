/**
 * 在平台登记一台子设备（`topo/add`），再用 `topo/query` 核对结果。
 *
 * 登记前后都要查询：已经登记过的直接用；登记后核对归属和产品，因为早期版本的平台不认产品标识，
 * 会把子设备建在网关的产品下，那样按物模型上报的数据全都对不上。
 */
import type { SubDeviceInfo } from './topo.ts';
import { matchingResults } from './presence/results.ts';

export interface RegisterCloud {
  status(): { state: string; deviceIdentification: string };
  querySubDevices(deviceIds: string[], expectedGatewayId: string): Promise<unknown>;
  registerSubDevice(device: SubDeviceInfo, expectedGatewayId: string): Promise<{ statusDesc: string } | null>;
}
export interface RegisterInput { nodeId: string; name: string; productIdentification: string; model: string }
export interface RegisterResult {
  /** created：刚登记；exists：之前已经登记在这台网关下 */
  state: 'created' | 'exists';
  /** 平台上实际绑定的产品 */
  productIdentification: string;
  productMatched: boolean;
}

export class RegisterDeviceError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 422) { super(message); this.name = 'RegisterDeviceError'; this.statusCode = statusCode; }
}

function rejection(statusDesc: string): string {
  if (/nodeId is exist/.test(statusDesc)) return '平台上已有这个标识，但不在当前网关下。换一个标识，或者在平台上核对那台设备';
  if (/nodeId is invalid/.test(statusDesc)) return '设备标识的格式不符合平台要求：只能使用字母、数字和下划线，最长 64 个字符';
  if (/name is invalid/.test(statusDesc)) return '设备名称的格式不符合平台要求，请缩短或修改名称';
  if (/productIdentification/.test(statusDesc)) return '平台上没有这个产品，或者产品还没有发布版本';
  return '平台没有登记成功，请稍后重试，或在平台的日志里查看原因';
}

/** 找到网关名下的这台子设备；不存在或不属于这台网关返回 undefined */
async function find(cloud: RegisterCloud, nodeId: string, gatewayId: string): Promise<{ productIdentification: string } | undefined> {
  const item = matchingResults(await cloud.querySubDevices([nodeId], gatewayId), [nodeId]).get(nodeId);
  const info = item?.['deviceInfo'] as Record<string, unknown> | null | undefined;
  if (item?.['statusCode'] !== 0 || info?.['nodeType'] !== 2 || info['gatewayId'] !== gatewayId) return undefined;
  return { productIdentification: typeof info['productIdentification'] === 'string' ? info['productIdentification'] : '' };
}

export async function registerDevice(cloud: RegisterCloud, input: RegisterInput): Promise<RegisterResult> {
  const { state, deviceIdentification: gatewayId } = cloud.status();
  if (state !== 'online') throw new RegisterDeviceError('云平台没有连接，连接后再登记', 503);
  if (input.nodeId === gatewayId) throw new RegisterDeviceError('这是网关自己的标识，请为现场设备另外填写一个');
  const result = (kind: RegisterResult['state'], found: { productIdentification: string }): RegisterResult => ({
    state: kind, productIdentification: found.productIdentification,
    productMatched: found.productIdentification === '' || found.productIdentification === input.productIdentification,
  });

  const existing = await find(cloud, input.nodeId, gatewayId);
  if (existing) return result('exists', existing);
  let lost: Error | undefined;
  try {
    const rejected = await cloud.registerSubDevice({
      nodeId: input.nodeId, name: input.name || input.nodeId, manufacturerId: 'ThingLinks-Edge', model: input.model || 'generic',
      productIdentification: input.productIdentification,
    }, gatewayId);
    if (rejected) throw new RegisterDeviceError(rejection(rejected.statusDesc));
  } catch (error) {
    if (error instanceof RegisterDeviceError) throw error;
    // 没有收到应答不代表没有登记，以查询结果为准
    lost = error as Error;
  }
  const created = await find(cloud, input.nodeId, gatewayId);
  if (!created && lost) throw lost;
  if (!created) throw new RegisterDeviceError('平台已接受登记，但查不到这台设备。请在平台的设备列表里核对它的标识', 502);
  return result('created', created);
}
