import { isIPv4 } from 'node:net';
import { TemplateError } from '../../types.ts';
import type { TemplateRecipe } from '../types.ts';
import { buildBacnetPlan, MAX_BACNET_BATCH } from '../bacnet-address.ts';
import { BACNET_POLL_FINALIZE, BACNET_POLL_INITIALIZE, bacnetPollScript, bacnetRequests } from '../bacnet-poll.ts';
import { functionNode, hostField, identityFields, injectNode, integer, intervalField, notes, pipeline, pointsOf, pointTable, portField, requirements } from './common.ts';

export const bacnetRecipe: TemplateRecipe = {
  id: 'builtin:bacnet', name: 'BACnet/IP 楼宇设备采集', revision: '1.0.0', category: 'building', protocols: ['bacnet'],
  description: '通过 BACnet/IP 周期读取空调、新风、冷热源与照明控制器等设备的对象属性，换算后上报。',
  previewParameters: { host: '192.0.2.60', nodeId: 'example-bacnet', serviceCode: 'telemetry' },
  controlSupported: false, requirements: requirements('bacnet'),
  trial: { client: 'bacnet-client', poll: '_tleBacnetPoll', mode: 'round',
    budgetMs: p => buildBacnetPlan(pointsOf(p), p.serviceCode, integer(p.batchSize, '每次请求的属性数')).requests.length * integer(p.timeoutMs, '请求超时') },
  parameters: [
    ...identityFields,
    { ...hostField, required: true, default: '', description: '填写 BACnet/IP 设备的 IPv4 地址（不支持主机名，应答按来源地址核对）。' },
    { ...portField(47808), description: '设备的 BACnet/IP UDP 端口，默认 47808（0xBAC0）。' },
    { key: 'localPort', label: '本地 UDP 端口', type: 'number', default: 47808, min: 1024, max: 65535, group: 'advanced',
      description: '接收设备应答的端口。部分设备固定把应答发回 47808；同一实例内的多个 BACnet 模板须使用不同端口。' },
    { ...intervalField, description: '所有请求按此周期串行发送；点位较多或设备较慢时一次读取耗时更长。' },
    { key: 'timeoutMs', label: '每个请求超时（毫秒）', type: 'number', default: 3000, min: 100, max: 60000, group: 'advanced',
      description: '每个请求等待应答的时间。超时后本轮不上报，下一个周期重新开始。' },
    { key: 'batchSize', label: '每次请求的属性数', type: 'number', default: 16, min: 1, max: MAX_BACNET_BATCH, group: 'advanced',
      description: '一次 ReadPropertyMultiple 读取的属性数。设备应答受 APDU 长度限制，读取文本属性较多或设备较小时可调低。' },
    { ...pointTable({ sourceLabel: 'BACnet 对象与属性', sourceDefault: 'AI:1' }),
      description: 'AI:1（模拟输入当前值）、AO、AV、BI/BO/BV（二进制，可映射为布尔）、MI/MO/MV（多态）、CSV（文本）、IV/PIV/LAV/ACC；AV:7/status-flags、BI:4/out-of-service、AI:1/object-name；也可写成 对象类型号:实例号/属性号，如 130:5/85。' },
  ],
  notes: [
    ...notes,
    '只读取，不写入：模板只发送 ReadPropertyMultiple / ReadProperty 请求，不写优先级数组、不订阅 COV、不发送 Who-Is。',
    '直接按 IP 单播访问设备；不支持经 BACnet 路由器访问 MS/TP 等其他网络上的设备，也不注册 BBMD 外部设备。',
    '设备拒绝批量读取或应答过长时，自动改为逐个属性读取；个别属性返回错误时只跳过这些点位，超时或应答无效时本轮整体不上报。',
    'status-flags 按位上报为数值：1 报警、2 故障、4 被手动覆盖、8 停用（out-of-service）。浮点以与设备相同的 32 位数值的最短十进制表示上报。',
    '设备应答须能回到实例所在主机的本地 UDP 端口；如经 NAT 或防火墙，需放行 UDP 应答。',
  ],
  build(p) {
    const remote = String(p.host ?? '').trim();
    if (!isIPv4(remote)) throw new TemplateError('BACnet 设备地址须为 IPv4 地址');
    const port = integer(p.port, '端口'), localPort = integer(p.localPort, '本地 UDP 端口'), timeoutMs = integer(p.timeoutMs, '请求超时');
    if (localPort < 1024 || localPort > 65535) throw new TemplateError('本地 UDP 端口应为 1024–65535');
    const interval = Number(p.interval);
    const plan = buildBacnetPlan(pointsOf(p), p.serviceCode, integer(p.batchSize, '每次请求的属性数'));
    const presence = { protocol: 'bacnet' as const, sourceIds: ['bacnet-client'],
      failureWindowMs: Math.ceil(Math.max(10000, interval * 3000 + plan.requests.length * timeoutMs)) };
    return pipeline(p, 'BACnet/IP 采集', 'bacnet', `${remote}:${port}`, [
      { ...injectNode('bacnet-poll', interval, [['bacnet-client']]), props: [{ p: '_tleBacnetPoll', v: 'true', vt: 'bool' }] },
      { ...functionNode('bacnet-client', 'BACnet 串行读取', bacnetPollScript({ host: remote, timeoutMs, requests: bacnetRequests(plan) }), [['transport'], ['decode']]),
        initialize: BACNET_POLL_INITIALIZE, finalize: BACNET_POLL_FINALIZE, x: 340 },
      { id: 'transport-errors', type: 'catch', z: 'tab', name: '发送异常交给读取状态机', scope: ['transport'], uncaught: false, x: 160, y: 470, wires: [['bacnet-client']] },
      { id: 'transport', type: 'udp out', z: 'tab', name: '发送 BACnet 请求', addr: remote, port: String(port), outport: String(localPort),
        iface: '', ipv: 'udp4', multicast: 'false', base64: false, x: 560, y: 260, wires: [] },
      { id: 'receiver', type: 'udp in', z: 'tab', name: '接收 BACnet 应答', port: String(localPort), iface: '', ipv: 'udp4', multicast: 'false',
        group: '', datatype: 'buffer', x: 160, y: 260, wires: [['bacnet-client']] },
    ], 'json', plan.points, presence, { skipMissing: true });
  },
};
