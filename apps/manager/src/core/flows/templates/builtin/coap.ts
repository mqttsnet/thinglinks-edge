import { isIPv4 } from 'node:net';
import { TemplateError } from '../../types.ts';
import type { TemplateRecipe } from '../types.ts';
import { buildCoapPlan, MAX_COAP_RESOURCES } from '../coap-address.ts';
import { COAP_FINALIZE, COAP_INITIALIZE, coapScript } from '../coap-client.ts';
import { functionNode, hostField, identityFields, injectNode, integer, intervalField, notes, pipeline, pointsOf, pointTable, portField, requirements } from './common.ts';

export const coapRecipe: TemplateRecipe = {
  id: 'builtin:coap', name: 'CoAP 资源定时采集', revision: '1.0.0', category: 'network', protocols: ['coap'],
  description: '通过 CoAP（RFC 7252）周期 GET 读取传感器与网关的资源，解析 JSON 或文本内容后上报。',
  previewParameters: { host: '192.0.2.70', nodeId: 'example-coap', serviceCode: 'telemetry' },
  controlSupported: false, requirements: requirements('coap'),
  trial: { client: 'coap-client', poll: '_tleCoapPoll', mode: 'round',
    budgetMs: p => buildCoapPlan(pointsOf(p), p.serviceCode).resources.length * integer(p.timeoutMs, '请求超时') },
  parameters: [
    ...identityFields,
    { ...hostField, required: true, default: '', description: '填写 CoAP 设备的 IPv4 地址（不支持主机名，应答按来源地址核对）。' },
    { ...portField(5683), description: '设备的 CoAP UDP 端口，默认 5683。不支持 DTLS（coaps，5684）。' },
    { key: 'localPort', label: '本地 UDP 端口', type: 'number', default: 56830, min: 1024, max: 65535, group: 'advanced',
      description: '发送请求并接收应答的本地端口；同一实例内的多个 CoAP 模板须使用不同端口。' },
    { ...intervalField, description: `每个周期按顺序读取各资源（最多 ${MAX_COAP_RESOURCES} 个），上一轮未结束时跳过本次触发。` },
    { key: 'timeoutMs', label: '每个资源超时（毫秒）', type: 'number', default: 5000, min: 500, max: 247000, group: 'advanced',
      description: '每个资源从首次发送到收到应答的总时间；期间按 1、2、4… 秒间隔重发同一可靠（CON）请求。超时后本轮不上报。' },
    { ...pointTable({ sourceLabel: '资源路径', sourceDefault: '/sensors/temperature' }),
      description: '填写资源路径，返回纯文本数值时直接读取，如 /sensors/temperature；返回 JSON 时用 # 指定字段，如 /env#temperature、/env#data.humidity；可带查询参数，如 /env?unit=c#temperature。同一资源只请求一次。' },
  ],
  notes: [
    ...notes,
    '只读取：模板只发送可靠（CON）GET 请求，不发送 PUT/POST/DELETE，不使用 Observe 订阅，也不做资源发现。',
    '支持捎带应答、单独应答（先空确认再推送结果）与分块传输（Block2）；内容格式支持 text/plain 与 application/json，其他格式（如 CBOR）记录错误并跳过。',
    '个别资源返回 4.xx/5.xx、被设备复位或字段缺失时只跳过这些点位；超时或发送失败时本轮整体不上报，下一个周期重新开始。',
    '不支持 DTLS（coaps）、OSCORE 与经代理访问；设备应答须能回到实例所在主机的本地 UDP 端口。',
  ],
  build(p) {
    const remote = String(p.host ?? '').trim();
    if (!isIPv4(remote)) throw new TemplateError('CoAP 设备地址须为 IPv4 地址');
    const port = integer(p.port, '端口'), localPort = integer(p.localPort, '本地 UDP 端口'), timeoutMs = integer(p.timeoutMs, '请求超时');
    if (localPort < 1024 || localPort > 65535) throw new TemplateError('本地 UDP 端口应为 1024–65535');
    const interval = Number(p.interval);
    const plan = buildCoapPlan(pointsOf(p), p.serviceCode);
    const presence = { protocol: 'coap' as const, sourceIds: ['coap-client'],
      failureWindowMs: Math.ceil(Math.max(10000, interval * 3000 + plan.resources.length * timeoutMs)) };
    return pipeline(p, 'CoAP 资源采集', 'coap', `coap://${remote}:${port}`, [
      { ...injectNode('coap-poll', interval, [['coap-client']]), props: [{ p: '_tleCoapPoll', v: 'true', vt: 'bool' }] },
      { ...functionNode('coap-client', 'CoAP 串行读取', coapScript({ host: remote, timeoutMs, resources: plan.resources }), [['transport'], ['decode']]),
        initialize: COAP_INITIALIZE, finalize: COAP_FINALIZE, x: 340 },
      { id: 'transport-errors', type: 'catch', z: 'tab', name: '发送异常交给读取状态机', scope: ['transport'], uncaught: false, x: 160, y: 470, wires: [['coap-client']] },
      { id: 'transport', type: 'udp out', z: 'tab', name: '发送 CoAP 请求', addr: remote, port: String(port), outport: String(localPort),
        iface: '', ipv: 'udp4', multicast: 'false', base64: false, x: 560, y: 260, wires: [] },
      { id: 'receiver', type: 'udp in', z: 'tab', name: '接收 CoAP 应答', port: String(localPort), iface: '', ipv: 'udp4', multicast: 'false',
        group: '', datatype: 'buffer', x: 160, y: 260, wires: [['coap-client']] },
    ], 'json', plan.points, presence, { skipMissing: true });
  },
};
