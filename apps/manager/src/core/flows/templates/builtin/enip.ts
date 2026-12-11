import type { TemplateRecipe } from '../types.ts';
import { buildEnipPlan, enipController } from '../enip-address.ts';
import { ENIP_POLL_FINALIZE, ENIP_POLL_INITIALIZE, enipBatches, enipPollScript, enipRoundBudgetMs, type EnipConnection } from '../enip-poll.ts';
import { functionNode, host, hostField, identityFields, injectNode, integer, intervalField, notes, pipeline, pointsOf, pointTable, portField, requirements } from './common.ts';

const connection = (p: Record<string, unknown>): EnipConnection => ({
  controller: enipController(p.controller), slot: integer(p.slot, '控制器槽号'), timeoutMs: integer(p.timeoutMs, '读取超时'),
});

export const enipRecipe: TemplateRecipe = {
  id: 'builtin:enip', name: 'Rockwell Logix 标签采集（EtherNet/IP）', revision: '1.0.0', category: 'industrial', protocols: ['enip'],
  description: '通过 EtherNet/IP 显式消息（CIP 读取标签）按标签名周期读取 ControlLogix、CompactLogix 与 Micro800 控制器的数据，换算后上报。',
  previewParameters: { host: '192.0.2.110', nodeId: 'example-logix', serviceCode: 'telemetry' },
  controlSupported: false, requirements: requirements('enip'),
  trial: { client: 'enip-client', poll: '_tleEnipPoll', mode: 'round',
    budgetMs: p => enipRoundBudgetMs(buildEnipPlan(pointsOf(p), p.serviceCode), connection(p)) },
  parameters: [
    ...identityFields,
    { ...hostField, required: true, default: '', description: 'CompactLogix / Micro800 控制器，或 ControlLogix 机架中以太网模块（如 1756-EN2T）的 IP 地址或主机名。' },
    { ...portField(44818), description: 'EtherNet/IP 显式消息的 TCP 端口，标准为 44818，一般无需修改。' },
    { key: 'controller', label: '控制器类型', type: 'select', default: 'logix', options: [
      { value: 'logix', label: 'ControlLogix / CompactLogix（经背板路由到槽号）' }, { value: 'micro800', label: 'Micro800（直接访问，无需槽号）' },
    ], description: 'Logix 控制器的请求经通信模块按槽号转发（Unconnected Send）；Micro800 直接应答，不使用槽号。' },
    { key: 'slot', label: '控制器槽号', type: 'number', default: 0, min: 0, max: 16,
      description: 'ControlLogix 控制器在机架中的槽号（最左侧为 0）；CompactLogix 填 0。控制器类型为 Micro800 时忽略。' },
    { ...intervalField, description: '所有标签按此周期读取；每批最多 20 个标签合并为一次请求，批次串行执行。' },
    { key: 'timeoutMs', label: '每批读取超时（毫秒）', type: 'number', default: 2000, min: 100, max: 60000, group: 'advanced',
      description: '注册会话和每批读取等待应答的时间。超时后本轮不上报并重建连接，下一个周期重新开始。' },
    { ...pointTable({ sourceLabel: '标签名', sourceDefault: 'Tank_Level' }),
      default: [{ source: 'Tank_Level', property: 'level', dataType: 'number', scale: 1, offset: 0 }],
      description: '按 Studio 5000 / CCW 中的标签名填写，区分程序作用域：控制器标签 Tank_Level，结构体成员 Motor1.Speed，数组元素 Data[5] 或 Grid[1,2]，程序标签 Program:MainProgram.Counter，整数的某一位 Status.3（映射为布尔）。STRING 标签映射为字符串。' },
  ],
  notes: [
    ...notes,
    '只读取，不写入：模板只发送注册会话与读取标签（CIP 0x4C）请求，不包含写标签、切换运行模式等命令。',
    '标签每批最多 20 个合并为一次批量请求（Multiple Service Packet），批次串行执行，一次只有一个请求在途；采集周期内未完成时跳过下一次触发，不堆积请求。',
    '控制器拒绝个别标签（不存在、下标越界、结构体、无外部访问权限）时只跳过这些点位；超时、路由失败或连接中断时本轮整体不上报，下一周期重建连接与会话。',
    '支持 BOOL、SINT、INT、DINT、LINT、USINT、UINT、UDINT、ULINT、REAL、LREAL 与 Logix / Micro800 STRING；结构体（UDT）和整个数组请改为读取成员或单个元素。超出安全整数范围的 64 位整数请映射为字符串。Logix 的 BOOL 数组按 32 位分组读取，第 37 个元素写成 Flags[1].5。',
    '标签的外部访问（External Access）须为只读或读写；Logix 控制器经以太网模块路由到所填槽号，不支持跨网络多跳路由。',
  ],
  build(p) {
    const remote = host(p.host), port = integer(p.port, '端口'), interval = Number(p.interval), config = connection(p);
    const plan = buildEnipPlan(pointsOf(p), p.serviceCode);
    const batches = enipBatches(plan, config);
    const presence = { protocol: 'enip' as const, sourceIds: ['enip-client'],
      failureWindowMs: Math.ceil(Math.max(10000, interval * 3000 + (batches.length + 1) * config.timeoutMs)) };
    return pipeline(p, 'EtherNet/IP 标签采集', 'enip', `${remote}:${port}`, [
      { ...injectNode('enip-poll', interval, [['enip-client']]), props: [{ p: '_tleEnipPoll', v: 'true', vt: 'bool' }] },
      { ...functionNode('enip-client', 'EtherNet/IP 标签读取', enipPollScript({ timeoutMs: config.timeoutMs, controller: config.controller, batches }), [['transport'], ['decode']]),
        initialize: ENIP_POLL_INITIALIZE, finalize: ENIP_POLL_FINALIZE, x: 340 },
      { id: 'transport', type: 'tcp request', z: 'tab', name: 'EtherNet/IP TCP 连接', server: remote, port: String(port), out: 'sit', ret: 'buffer',
        splitc: '0', newline: '', trim: false, tls: '', x: 560, y: 260, wires: [['enip-client']] },
      { id: 'transport-errors', type: 'catch', z: 'tab', name: '连接异常交给读取状态机', scope: ['transport'], uncaught: false, x: 160, y: 470, wires: [['enip-client']] },
      { id: 'transport-status', type: 'status', z: 'tab', name: '控制器断开时立即结束本轮', scope: ['transport'], x: 160, y: 530, wires: [['enip-client']] },
    ], 'json', plan.points, presence, { skipMissing: true });
  },
};
