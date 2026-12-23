/**
 * 采集情况：健康判断的业务层只看流程日志，而内置模板的采集错误不进日志 ——
 * 设备全断了，健康页仍显示「正常、近期错误 0」。这里从采集节点自己的上报判断。
 *
 * 只看采集还在运行的设备：流程停用或删除后，设备会一直留在台账里显示离线，
 * 那是有意为之的状态，不该让实例永远「降级」。自己编写、没有采集状态节点的流程同样不参与。
 */
import type { FieldDeviceRecord } from '../edge/registry.ts';
import type { PresenceObservers } from '../edge/presence-observers/index.ts';

export interface AcquisitionHealth {
  /** 采集正在运行的设备数 */
  devices: number;
  failing: number;
  /** 异常设备的标识，最多列 10 个 */
  failingDevices: string[];
}

/** 设备还没判为离线时，失败持续这么久才算数：偶尔一次超时不该让实例变成「降级」 */
export const SETTLE_MS = 60_000;
const LISTED = 10;

export function acquisitionHealth(
  devices: ReadonlyArray<Pick<FieldDeviceRecord, 'instanceId' | 'nodeId' | 'lastSeen'>>,
  observers: Pick<PresenceObservers, 'hasLiveObserver' | 'aggregate' | 'failure'>,
  now = Date.now(),
): AcquisitionHealth {
  const running = devices.filter((d) => observers.hasLiveObserver(d.instanceId, d.nodeId));
  const failing = running.filter((d) => {
    const online = observers.aggregate(d.instanceId, d.nodeId);
    if (online === false) return true;
    const failure = observers.failure(d.instanceId, d.nodeId);
    if (!failure || now - failure.since < SETTLE_MS) return false;
    // 仍算在线的设备：最近一次读取是失败的，或者好的数据之间一直夹着失败
    return online !== true || d.lastSeen === null || Date.parse(d.lastSeen) < failure.lastAt || now - failure.lastAt < SETTLE_MS;
  });
  return { devices: running.length, failing: failing.length, failingDevices: failing.slice(0, LISTED).map((d) => d.nodeId) };
}
