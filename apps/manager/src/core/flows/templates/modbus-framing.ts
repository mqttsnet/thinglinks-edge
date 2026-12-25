import { TemplateError } from '../types.ts';
import type { TemplateParameter } from './types.ts';

/**
 * Framing on the TCP link. `tcp` is Modbus-TCP with the MBAP header; `rtu-over-tcp` is a raw RTU frame
 * (unit, function, data, CRC16) carried by a transparent serial device server.
 */
export type ModbusFraming = 'tcp' | 'rtu-over-tcp';

/**
 * Values of node-red-contrib-modbus 5.60.2 `modbus-client.tcpType`, checked against its bundled
 * @openp4nr/modbus-serial 8.4.0 ports: `TELNET` writes the RTU frame (CRC included) unchanged and matches the
 * reply by station and function code. `TCP-RTU-BUFFERED` is not RTU over TCP: it strips the CRC and adds MBAP.
 */
const NATIVE_TCP_TYPE: Record<ModbusFraming, string> = { tcp: 'DEFAULT', 'rtu-over-tcp': 'TELNET' };

export const modbusFramingField: TemplateParameter = {
  key: 'framing',
  label: '报文格式',
  type: 'select',
  default: 'tcp',
  options: [
    { label: 'Modbus-TCP（MBAP 报文头）', value: 'tcp' },
    { label: 'RTU over TCP（串口服务器透传）', value: 'rtu-over-tcp' },
  ],
  description: 'TCP 设备和做协议转换的网关选 Modbus-TCP；串口服务器只把 RTU 帧原样转发（帧尾带 CRC，没有 MBAP 头）时选 RTU over TCP。格式选错通常表现为读取超时。',
};

export function modbusFraming(value: unknown): ModbusFraming {
  const framing = value === undefined ? 'tcp' : value;
  if (framing !== 'tcp' && framing !== 'rtu-over-tcp') throw new TemplateError('Modbus 报文格式只支持 Modbus-TCP 或 RTU over TCP');
  return framing;
}

/**
 * modbus-client 的串口字段在 TCP 方式下用不到，但编辑器把它们设为必填；留空时节点带红色三角，看起来像配置有误。
 * 取值和 5.60.2 新建节点时的默认值相同。
 */
export const MODBUS_SERIAL_DEFAULTS = {
  serialPort: '/dev/ttyUSB', serialType: 'RTU-BUFFERD', serialBaudrate: 9600, serialDatabits: 8, serialStopbits: 1,
  serialParity: 'none', serialConnectionDelay: 100, serialAsciiResponseStartDelimiter: '0x3A',
} as const;

/** An RTU frame addresses one serial slave: 0 is broadcast and never answered, 248–255 are reserved. */
export function modbusTcpType(framing: ModbusFraming, unitIds: Iterable<number>): string {
  if (framing === 'rtu-over-tcp') {
    for (const unitId of unitIds) {
      if (!Number.isSafeInteger(unitId) || unitId < 1 || unitId > 247) {
        throw new TemplateError(`RTU over TCP 的站号须为 1–247，当前为 ${unitId}`);
      }
    }
  }
  return NATIVE_TCP_TYPE[framing];
}
