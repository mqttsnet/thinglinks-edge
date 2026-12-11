import type { InstalledModule } from '../flows/admin-client.ts';
import type { NodeRequirement, ProtocolComponentStatus, ProtocolDefinition, ProtocolPackageFacts } from './types.ts';

/** Published registry tarballs inspected and SHA512 verified on 2026-09-09 (node-red-node-snmp on 2026-12-09). */
export const PROTOCOL_PACKAGE_PINS = [
  { module: 'node-red-contrib-modbus', version: '5.60.2',
    integrity: 'sha512-CaYWEUMUx0meGt58SJoMSvPQA0iAd9zT+EdFQbo5cjNjnZ+5Z5U/0RR1TMrJ65Edoqk+UavC4sxd34wW19LtCQ==',
    nodeTypes: ['modbus-client', 'modbus-flex-getter'] },
  { module: 'node-red-contrib-opcua', version: '0.2.355',
    integrity: 'sha512-QUCiOhl7EYeR9FNDNUd/3OsnWD3Ytib7+FuWA5UQKCViSl/0ZyR5FJlC8KT5pjFIoAnLi4bQ9nGSgXq6vYD+Fw==',
    nodeTypes: ['OpcUa-Endpoint', 'OpcUa-Client', 'OpcUa-Item'] },
  { module: 'node-red-contrib-s7', version: '3.1.3',
    integrity: 'sha512-+aCb96HPFzW750n8TDFEyVZNzbKEBwNqDJMAreD3pdinGrVFg3RyJ4gRisgF4vBX1Shx+JVfuKXtPe3f/oPAgA==',
    nodeTypes: ['s7 endpoint', 's7 in'] },
  { module: 'node-red-node-snmp', version: '2.1.0',
    integrity: 'sha512-ZpmERT3f1wi4Jo6Tl5ey2msRAsKW/I1WQbChHW1Q9IGJqY1CEXFj+9S4XLfLrNingV3phAPwRP/YToDAmD5ZKA==',
    nodeTypes: ['snmp'] },
] as const;

/**
 * Single official npm archive, verified 2026-09-10 against dist.integrity:
 * https://registry.npmjs.org/@tier0%2fopcua-client/0.6.0
 * This is not an offline dependency closure or a bundled ARM64 native artifact.
 */
export const CONTROLLED_OPCUA_ARCHIVE = {
  module: '@tier0/opcua-client', version: '0.6.0',
  integrity: 'sha512-XR7rYjJvX3dQx1Z9d7OnmSSg4l3UdOPqKGc+px/+9voyXdXIhTXOtAMzN2VenLgloq+y6lXe55e92OC/YngMpg==',
} as const;

/** Archive verification covers extra standalone packages without changing the offline seed inputs. */
export const PROTOCOL_ARCHIVE_PINS = [...PROTOCOL_PACKAGE_PINS, CONTROLLED_OPCUA_ARCHIVE] as const;

/** Existing published component; ARM64 requires a separately qualified native build. */
export const CONTROLLED_OPCUA_REQUIREMENT: NodeRequirement = {
  module: CONTROLLED_OPCUA_ARCHIVE.module, version: CONTROLLED_OPCUA_ARCHIVE.version,
  nodeTypes: ['tier0-opcua-connection', 'tier0-opcua-read'],
};

export function protocolRequirement(module: string): NodeRequirement {
  const pin = PROTOCOL_PACKAGE_PINS.find((p) => p.module === module);
  if (!pin) throw new Error(`未知协议组件：${module}`);
  return { module: pin.module, version: pin.version, nodeTypes: [...pin.nodeTypes] };
}

const base = (id: string, name: string, builtinNodeTypes: string[]): ProtocolDefinition => ({
  id, name, category: 'network', status: 'available', description: 'Node-RED 基础通信节点',
  notes: ['设备地址、网络可达性和实际数据收发需单独验证。'], requirements: [], builtinNodeTypes,
});
const driver = (id: string, name: string, module: string): ProtocolDefinition => ({
  id, name, category: 'industrial', status: 'available', description: '按实例安装的固定版本协议组件',
  notes: ['先批准并下发节点策略，再显式安装；不会自动重启实例。', '已加载节点不等于设备采集或云端接入已验收。'],
  requirements: [protocolRequirement(module)], builtinNodeTypes: [],
});

export const PROTOCOL_COMPONENTS: readonly ProtocolDefinition[] = [
  base('tcp', 'TCP', ['tcp in', 'tcp out']),
  base('udp', 'UDP', ['udp in', 'udp out']),
  base('http', 'HTTP / HTTPS', ['http in', 'http response', 'http request']),
  { ...base('mqtt', 'MQTT', ['mqtt in', 'mqtt-broker']), description: 'Node-RED 内置 MQTT 节点，订阅设备发布到 Broker 的数据',
    notes: ['Broker 地址、账号与主题授权需现场确认；用户名密码在实例的 Node-RED 凭据中配置。'] },
  driver('modbus-tcp', 'Modbus-TCP', 'node-red-contrib-modbus'),
  { ...driver('modbus-rtu', 'Modbus-RTU', 'node-red-contrib-modbus'), status: 'blocked',
    notes: ['受管实例尚未提供安全串口设备透传，安装节点包不会解除此限制。'] },
  driver('opcua', 'OPC UA', 'node-red-contrib-opcua'),
  { id: 'opcua-controlled', name: 'OPC UA 安全采集与控制', category: 'industrial', status: 'available',
    description: '现成 Node-RED 组件，读写与安全连接由组件负责',
    requirements: [CONTROLLED_OPCUA_REQUIREMENT], builtinNodeTypes: [],
    notes: ['固定 @tier0/opcua-client 0.6.0；ARM64 需使用本轮由原始发行源码构建的原生构件。',
      '仅已验证场景；不代表所有型号兼容。密码和私钥口令在 Node-RED 凭据中配置。'] },
  driver('s7', 'Siemens S7', 'node-red-contrib-s7'),
  { ...base('mc', '三菱 MC 协议（SLMP）', ['tcp request']), category: 'industrial',
    description: 'Node-RED 内置 TCP 节点 + 模板内的 3E 二进制读取状态机，无需安装第三方组件',
    notes: ['只读批量读取（0401），二进制 3E 帧；PLC 须开放 MC 协议端口。', '设备地址、网络可达性和实际数据需现场验证。'] },
  { ...base('fins', '欧姆龙 FINS', ['udp in', 'udp out']), category: 'industrial',
    description: 'Node-RED 内置 UDP 节点 + 模板内的 FINS 读取状态机，无需安装第三方组件',
    notes: ['只读内存区读取（0101），FINS/UDP；PLC 应答须能回到实例主机。', '设备地址、网络可达性和实际数据需现场验证。'] },
  { ...base('enip', 'EtherNet/IP（Rockwell Logix 标签）', ['tcp request']), category: 'industrial',
    description: 'Node-RED 内置 TCP 节点 + 模板内的 CIP 读取标签状态机，无需安装第三方组件',
    notes: ['只读：注册会话与按标签名读取（CIP 0x4C，批量打包），支持 ControlLogix / CompactLogix（按槽号路由）与 Micro800。', '控制器槽号、标签名与外部访问权限需现场验证。'] },
  { ...driver('snmp', 'SNMP', 'node-red-node-snmp'), category: 'network',
    notes: ['只读 GET 轮询 SNMPv1/v2c；固定 UDP 161 端口。', '先批准并下发节点策略，再显式安装；不会自动重启实例。'] },
  { ...base('bacnet', 'BACnet/IP', ['udp in', 'udp out']), category: 'building',
    description: 'Node-RED 内置 UDP 节点 + 模板内的 BACnet 读取状态机，无需安装第三方组件',
    notes: ['只读 ReadPropertyMultiple / ReadProperty，按 IP 单播访问设备；设备应答须能回到实例主机。', '设备地址、网络可达性和实际数据需现场验证。'] },
  { ...base('dlt645', 'DL/T 645 电能表（2007 / 1997）', ['tcp request']), category: 'power',
    description: 'Node-RED 内置 TCP 节点 + 模板内的 DL/T 645 读取状态机，经串口服务器访问 RS-485 电表，无需安装第三方组件',
    notes: ['只读数据项读取（控制码 11H）；串口服务器须工作在 TCP 服务器、透明传输模式。', '电表地址、串口参数和实际数据需现场验证。'] },
  { ...base('iec104', 'IEC 60870-5-104', ['tcp request']), category: 'power',
    description: 'Node-RED 内置 TCP 节点 + 模板内的主站链路状态机，无需安装第三方组件',
    notes: ['只读：启动数据传输、总召唤/累计量召唤与链路测试，不发送遥控和设点。', '子站地址、公共地址、主站 IP 登记和实际数据需现场验证。'] },
  { ...base('hj212', 'HJ 212 环保数采仪', ['tcp in', 'tcp out']), category: 'environment',
    description: 'Node-RED 内置 TCP 节点 + 模板内的 HJ 212 分包、校验与应答逻辑，无需安装第三方组件',
    notes: ['只接收：作为上位机接收数采仪上传的实时、分钟、小时与日数据，要求应答时回复 9014；不下发参数设置与反控命令。', '需为实例配置 TCP 入站映射；数采仪的上位机地址、MN 与上传字段需现场确认。'] },
  { ...base('coap', 'CoAP', ['udp in', 'udp out']), category: 'network',
    description: 'Node-RED 内置 UDP 节点 + 模板内的 CoAP 请求状态机，无需安装第三方组件',
    notes: ['只读：可靠（CON）GET 轮询，支持单独应答与分块传输；不支持 DTLS、Observe 与资源发现。', '设备地址、资源路径和实际数据需现场验证。'] },
];

export function getProtocol(id: string): ProtocolDefinition | undefined {
  return PROTOCOL_COMPONENTS.find((protocol) => protocol.id === id);
}

function loadedTypes(module: string, types: string[], installed: readonly InstalledModule[]): string[] {
  return types.filter((type) => {
    const owners = installed.flatMap((m) => m.nodeSets.filter((set) => set.types.includes(type)));
    return owners.length === 1 && owners[0]!.module === module
      && owners[0]!.enabled && owners[0]!.enabledKnown !== false && owners[0]!.err === '';
  });
}

/** Pure evidence evaluation. Cache and approvals cannot stand in for runtime observations. */
export function protocolStatuses(
  facts: (requirement: NodeRequirement) => ProtocolPackageFacts,
  installed?: readonly InstalledModule[],
): ProtocolComponentStatus[] {
  return PROTOCOL_COMPONENTS.map((protocol) => {
    const blockers: string[] = [];
    if (protocol.status !== 'available') blockers.push(protocol.notes[0]!);
    const packages = protocol.requirements.map((requirement) => {
      const observed = installed?.find((m) => m.module === requirement.module);
      const exact = observed?.version === requirement.version
        && observed.observedVersions.length === 1 && observed.observedVersions[0] === requirement.version;
      const loaded = installed === undefined ? [] : loadedTypes(requirement.module, requirement.nodeTypes, installed);
      const missingNodeTypes = requirement.nodeTypes.filter((t) => !loaded.includes(t));
      const installation = installed === undefined ? 'not-inspected' as const
        : !observed ? 'not-observed' as const : !exact ? 'version-mismatch' as const : 'installed' as const;
      const ready = !!exact && observed.health === 'healthy' && missingNodeTypes.length === 0;
      if (installed !== undefined && !ready) blockers.push(`${requirement.module}@${requirement.version} 未确认完整加载`);
      return { ...requirement, ...facts(requirement), installedVersion: observed?.version || null,
        installation, loaded: installed === undefined ? null : ready, missingNodeTypes };
    });
    if (installed !== undefined && protocol.builtinNodeTypes.length > 0) {
      const loaded = loadedTypes('node-red', protocol.builtinNodeTypes, installed);
      if (loaded.length !== protocol.builtinNodeTypes.length) blockers.push('基础通信节点未确认完整加载');
    }
    return { ...protocol, packages, ready: installed === undefined ? null : blockers.length === 0, blockers };
  });
}
