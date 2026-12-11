import { isIPv4 } from 'node:net';
import { TemplateError, type FlowNode } from '../../types.ts';
import type { TemplateParameter, TemplateRecipe } from '../types.ts';
import { buildPlcPlan, type McNumbering, type PlcFamily, type PlcPlan } from '../plc-address.ts';
import { finsReadFrame, mcReadFrame, plcPollScript, plcRoundBudgetMs, PLC_POLL_FINALIZE, PLC_POLL_INITIALIZE } from '../plc-poll.ts';
import { functionNode, host, hostField, identityFields, injectNode, integer, intervalField, notes, pipeline, pointsOf, pointTable, portField, requirements } from './common.ts';

const timeoutField: TemplateParameter = {
  key: 'timeoutMs', label: '每块读取超时（毫秒）', type: 'number', default: 2000, min: 100, max: 60000, group: 'advanced',
  description: '每个读取块等待应答的时间。超时后本轮不上报并重建连接，下一个周期重新开始。',
};
const pollingNotes = [
  '只读取，不写入：模板只发送批量读取命令，不包含写入、远程运行/停止等控制命令。',
  '相近地址自动合并为一个读取块（同一区域内间隔不超过 32 个字），读取串行执行，一次只有一个请求在途；采集周期内未完成时跳过下一次触发，不堆积请求。',
  '某个读取块返回错误代码时只跳过该块的点位，其余照常上报；超时、连接失败或应答格式错误时本轮整体不上报。',
  '32 位整数和浮点按 PLC 惯例低字在前；非有限浮点（NaN/Inf）不上报。文本按字节读取，遇到 0 截止。',
];

function plcPresence(plan: PlcPlan, interval: number, timeoutMs: number) {
  return { protocol: 'plc-poll' as const, sourceIds: ['plc-client'],
    failureWindowMs: Math.ceil(Math.max(10000, interval * 3000 + plcRoundBudgetMs(plan.blocks.length, timeoutMs))) };
}

function pollNodes(family: PlcFamily, remote: string, timeoutMs: number, plan: PlcPlan, frame: (block: PlcPlan['blocks'][number]) => string, interval: number): FlowNode[] {
  const blocks = plan.blocks.map(block => ({ ...block, frame: frame(block), label: `${block.area}${block.start}×${block.words}` }));
  return [
    { ...injectNode('plc-poll', interval, [['plc-client']]), props: [{ p: '_tlePlcPoll', v: 'true', vt: 'bool' }] },
    { ...functionNode('plc-client', family === 'mc' ? 'MC 串行读取' : 'FINS 串行读取', plcPollScript({ family, host: family === 'fins' ? remote : '', timeoutMs, blocks }), [['transport'], ['decode']]),
      initialize: PLC_POLL_INITIALIZE, finalize: PLC_POLL_FINALIZE, x: 340 },
    { id: 'transport-errors', type: 'catch', z: 'tab', name: '连接异常交给读取状态机', scope: ['transport'], uncaught: false, x: 160, y: 470, wires: [['plc-client']] },
  ];
}

export const mcRecipe: TemplateRecipe = {
  id: 'builtin:mc', name: '三菱 PLC（MC 协议）采集', revision: '1.0.0', category: 'industrial', protocols: ['mc'],
  description: '通过 MC 协议（SLMP）3E 二进制帧周期读取 Q/L/iQ-R/iQ-F 系列 PLC 的软元件，换算后上报。',
  previewParameters: { host: '192.0.2.40', nodeId: 'example-mc', serviceCode: 'telemetry' },
  controlSupported: false, requirements: requirements('mc'),
  trial: { client: 'plc-client', poll: '_tlePlcPoll', mode: 'round',
    budgetMs: p => plcRoundBudgetMs(buildPlcPlan('mc', pointsOf(p), p.serviceCode, p.series === 'fx5' ? 'octal' : 'hex').blocks.length, integer(p.timeoutMs, '读取超时')) },
  parameters: [
    ...identityFields,
    { ...hostField, required: true, default: '', description: 'PLC 或以太网模块的 IP 地址或主机名；127.0.0.1 指实例自身。' },
    { ...portField(5001), description: '填写 PLC 参数中为 MC 协议（SLMP）打开的 TCP 端口，通信数据代码须为二进制。MC 协议没有统一端口，请以 PLC 设置为准。' },
    { key: 'series', label: 'PLC 系列', type: 'select', default: 'q', options: [
      { value: 'q', label: 'Q / L / iQ-R（X、Y 十六进制编号）' }, { value: 'fx5', label: 'iQ-F FX5（X、Y 八进制编号）' },
    ], description: '只影响 X、Y 的编号进制。读取统一使用 Q/L 兼容的批量读取命令（0401），iQ-R 的扩展软元件（如 LZ、RD）不在范围内。' },
    { ...intervalField, description: '所有读取块按此周期串行读取；点位分散时一次读取耗时更长。' },
    timeoutField,
    { ...pointTable({ sourceLabel: 'PLC 软元件地址', sourceDefault: 'D100' }),
      description: 'D100（16 位有符号）、D100,UINT、D100,DINT、D100,UDINT、D100,REAL、D100,STR10（10 字节文本）、D100.A（字的第 A 位）、M10、X1F。位软元件和字的位映射为布尔或文本。' },
  ],
  notes: [
    ...notes,
    ...pollingNotes,
    '使用 3E 帧二进制通信访问所连接 CPU 本站（网络号 0、PC 号 FF）；不支持 1E 帧、ASCII 通信和经其他站中转。',
    'PLC 侧须在以太网参数中开放该端口，并选择 MC 协议（SLMP）与二进制代码；模板不会修改 PLC 参数。',
  ],
  build(p) {
    const remote = host(p.host), port = integer(p.port, '端口'), timeoutMs = integer(p.timeoutMs, '读取超时'), interval = Number(p.interval);
    const series = String(p.series ?? 'q');
    if (!['q', 'fx5'].includes(series)) throw new TemplateError('PLC 系列只支持 Q/L/iQ-R 或 iQ-F FX5');
    const numbering: McNumbering = series === 'fx5' ? 'octal' : 'hex';
    const plan = buildPlcPlan('mc', pointsOf(p), p.serviceCode, numbering);
    return pipeline(p, '三菱 MC 采集', 'mc', `${remote}:${port}`, [
      ...pollNodes('mc', remote, timeoutMs, plan, block => mcReadFrame(block, timeoutMs), interval),
      { id: 'transport', type: 'tcp request', z: 'tab', name: 'MC 协议 TCP 连接', server: remote, port: String(port), out: 'sit', ret: 'buffer',
        splitc: '0', newline: '', trim: false, tls: '', x: 560, y: 260, wires: [['plc-client']] },
      { id: 'transport-status', type: 'status', z: 'tab', name: '设备断开连接时立即结束本轮', scope: ['transport'], x: 160, y: 530, wires: [['plc-client']] },
    ], 'json', plan.points, plcPresence(plan, interval, timeoutMs), { skipMissing: true });
  },
};

const nodeNumber = (key: string, label: string, description: string): TemplateParameter =>
  ({ key, label, type: 'number', default: 0, min: 0, max: 254, group: 'advanced', description });

export const finsRecipe: TemplateRecipe = {
  id: 'builtin:fins', name: '欧姆龙 PLC（FINS/UDP）采集', revision: '1.0.0', category: 'industrial', protocols: ['fins'],
  description: '通过 FINS/UDP 周期读取 CS/CJ/CP/NJ/NX 系列 PLC 的 DM、CIO、W、H、A、EM 等区域，换算后上报。',
  previewParameters: { host: '192.0.2.50', nodeId: 'example-fins', serviceCode: 'telemetry' },
  controlSupported: false, requirements: requirements('fins'),
  trial: { client: 'plc-client', poll: '_tlePlcPoll', mode: 'round',
    budgetMs: p => plcRoundBudgetMs(buildPlcPlan('fins', pointsOf(p), p.serviceCode).blocks.length, integer(p.timeoutMs, '读取超时')) },
  parameters: [
    ...identityFields,
    { ...hostField, required: true, default: '', description: '填写 PLC 的 IPv4 地址（不支持主机名，应答按来源地址核对）。' },
    { ...portField(9600), description: 'PLC 的 FINS/UDP 端口，默认 9600。' },
    { key: 'localPort', label: '本地 UDP 端口', type: 'number', default: 9600, min: 1024, max: 65535, group: 'advanced',
      description: '接收 PLC 应答的端口。部分 PLC 固定把应答发回 9600；同一实例内的多个 FINS 模板须使用不同端口。' },
    nodeNumber('destinationNode', 'PLC 节点号（DA1）', '多数直连场景保持 0；PLC 拒绝或无应答时填写 PLC 的 FINS 节点号（常为 IP 最后一段）。'),
    nodeNumber('sourceNode', '本机节点号（SA1）', 'PLC 使用 IP 地址表或静态自动生成方式时，填写边缘主机 IP 的最后一段，且不能与网络中其他节点重复。'),
    { ...intervalField, description: '所有读取块按此周期串行读取；点位分散时一次读取耗时更长。' },
    timeoutField,
    { ...pointTable({ sourceLabel: 'PLC 地址', sourceDefault: 'D100' }),
      description: 'D100（16 位有符号）、D100,UINT、D100,DINT、D100,REAL、D100,STR10（10 字节文本）、D100.05（位）、CIO0.01、W10、H5、A100、T0/C0（当前值）、E0_100（EM 区组 0）。' },
  ],
  notes: [
    ...notes,
    ...pollingNotes,
    '只支持 FINS/UDP 与 CS/CJ/CP/NJ/NX 内存区代码；不支持 FINS/TCP、CV 系列和经路由的跨网络访问。NJ/NX 只能读取已分配到 CJ 兼容区域的变量。',
    'PLC 应答回到实例所在主机；如经 NAT 或防火墙，需放行 UDP 应答。',
  ],
  build(p) {
    const remote = String(p.host ?? '').trim();
    if (!isIPv4(remote)) throw new TemplateError('FINS 设备地址须为 IPv4 地址');
    const port = integer(p.port, '端口'), localPort = integer(p.localPort, '本地 UDP 端口'), timeoutMs = integer(p.timeoutMs, '读取超时');
    const da1 = integer(p.destinationNode, 'PLC 节点号'), sa1 = integer(p.sourceNode, '本机节点号'), interval = Number(p.interval);
    if (da1 < 0 || da1 > 254 || sa1 < 0 || sa1 > 254) throw new TemplateError('FINS 节点号应为 0–254');
    const plan = buildPlcPlan('fins', pointsOf(p), p.serviceCode);
    const node = { dna: 0, da1, da2: 0, sna: 0, sa1, sa2: 0 };
    return pipeline(p, '欧姆龙 FINS 采集', 'fins', `${remote}:${port}`, [
      ...pollNodes('fins', remote, timeoutMs, plan, block => finsReadFrame(block, node), interval),
      { id: 'transport', type: 'udp out', z: 'tab', name: '发送 FINS 请求', addr: remote, port: String(port), outport: String(localPort),
        iface: '', ipv: 'udp4', multicast: 'false', base64: false, x: 560, y: 260, wires: [] },
      { id: 'receiver', type: 'udp in', z: 'tab', name: '接收 FINS 应答', port: String(localPort), iface: '', ipv: 'udp4', multicast: 'false',
        group: '', datatype: 'buffer', x: 160, y: 260, wires: [['plc-client']] },
    ], 'json', plan.points, plcPresence(plan, interval, timeoutMs), { skipMissing: true });
  },
};
