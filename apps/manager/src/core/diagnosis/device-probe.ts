/**
 * 离线设备的地址探测（C3）。
 *
 * 模板流程把采集错误交给 catch 节点，实例日志里看不到失败原因，只看日志会把
 * 「设备断电」说成「流程没有采集」。这里对离线设备登记的地址各做一次 TCP 连接，
 * 让规则先分清是地址连不上、端口拒绝，还是连得上却读不到数据。
 *
 * 只测确定走 TCP 的地址：对 UDP 协议或认不出的协议做 TCP 连接，会得出「端口拒绝」这种错误结论。
 */
import { parseEndpoint } from '../diag/endpoint.ts';

export interface DeviceEndpoint { host: string; port: number }
export type ProbeOutcome = 'reachable' | 'refused' | 'unreachable' | 'dns';

/** 登记为「主机:端口」且走 TCP 的协议 */
const TCP_PROTOCOLS = new Set(['modbus-tcp', 'modbus', 's7', 'mc', 'dlt645', 'iec104', 'enip', 'opcua', 'tcp']);
const TCP_SCHEMES = /^(?:opc\.tcp|https?|mqtts?|tcp|ssl|wss?):\/\//i;
/** 实例里的本机地址指实例自己，Manager 连过去是另一台主机 */
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1?\]?)$/i;

/** 能用 TCP 验证的地址；监听地址、UDP 协议、认不出的写法返回 null */
export function deviceEndpoint(protocol: string, address: string, proxied = false): DeviceEndpoint | null {
  const value = address.trim();
  if (!TCP_SCHEMES.test(value) && !TCP_PROTOCOLS.has(protocol.trim().toLowerCase())) return null;
  // 配了出网代理时，HTTP 采集可能经代理出去，直连不通不代表设备不通
  if (proxied && /^https?:/i.test(value)) return null;
  try {
    const { host, port } = parseEndpoint(value);
    return host === '' || LOOPBACK.test(host) ? null : { host: host.replace(/^\[|\]$/g, ''), port };
  } catch {
    return null;
  }
}

/** 设备主动连过来或经 Broker 上报，网关不去读它：监听端口、推送路径、MQTT 主题 */
export const isPushDevice = (protocol: string, address: string): boolean =>
  /^(?:[:/]|mqtts?:)/i.test(address.trim()) || /^(?:mqtt|hj212)$/i.test(protocol.trim());

/** 连接错误码归类；认不出的错误（如本机资源不足）不说明设备的状态，返回 null */
export function probeOutcome(error: string | null): ProbeOutcome | null {
  if (error === null) return 'reachable';
  if (error === 'ECONNREFUSED') return 'refused';
  if (error === 'ENOTFOUND' || error === 'EAI_AGAIN') return 'dns';
  return ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN'].includes(error) ? 'unreachable' : null;
}
