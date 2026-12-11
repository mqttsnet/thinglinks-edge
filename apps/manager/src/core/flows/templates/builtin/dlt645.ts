import type { TemplateRecipe } from '../types.ts';
import { buildDlt645Plan, dlt645Version, meterAddress } from '../dlt645-address.ts';
import { DLT645_POLL_FINALIZE, DLT645_POLL_INITIALIZE, dlt645PollScript, dlt645Requests } from '../dlt645-poll.ts';
import { functionNode, host, hostField, identityFields, injectNode, integer, intervalField, notes, pipeline, pointsOf, pointTable, portField, requirements } from './common.ts';

export const dlt645Recipe: TemplateRecipe = {
  id: 'builtin:dlt645', name: 'DL/T 645 电能表采集（串口服务器）', revision: '1.1.0', category: 'power', protocols: ['dlt645'],
  description: '经串口服务器（RS-485 转以太网，透明传输）周期读取 DL/T 645-2007 或 1997 多功能电能表的电能、电压、电流、功率等数据项，换算后上报。',
  previewParameters: { host: '192.0.2.70', meterAddress: '000000000001', nodeId: 'example-meter', serviceCode: 'telemetry' },
  controlSupported: false, requirements: requirements('dlt645'),
  trial: { client: 'dlt645-client', poll: '_tleDlt645Poll', mode: 'round',
    budgetMs: p => dlt645Requests(buildDlt645Plan(pointsOf(p), p.serviceCode, dlt645Version(p.version)), meterAddress(p.meterAddress, dlt645Version(p.version)),
      integer(p.preamble, '前导字节个数'), dlt645Version(p.version)).length * integer(p.timeoutMs, '读取超时') },
  parameters: [
    ...identityFields,
    { ...hostField, required: true, default: '', description: '串口服务器的 IP 地址或主机名。串口服务器须工作在 TCP 服务器、透明传输模式，波特率与校验按电表设置（常见 2400 bps、8 数据位、偶校验、1 停止位）。' },
    { ...portField(4001), description: '串口服务器为该 RS-485 口开放的 TCP 端口，以串口服务器配置为准（如 Moxa NPort 默认 4001）。' },
    { key: 'meterAddress', label: '电表通信地址', type: 'text', required: true, default: '', max: 12,
      description: '电表铭牌或液晶上的 12 位通信地址（不足 12 位时前补 0）。总线上只有这一块表时可填 AAAAAAAAAAAA。1997 版电表高位存 AA 时照写，如 AAAA12345678。' },
    { key: 'version', label: '规约版本', type: 'select', default: '2007', options: [
      { value: '2007', label: 'DL/T 645-2007（数据标识 8 位，如 00010000）' }, { value: '1997', label: 'DL/T 645-1997（数据标识 4 位，如 9010）' },
    ], description: '以电表铭牌或说明书为准。2007 版用控制码 11H 读取，1997 版用控制码 01H 读取；两版的数据标识和数据格式不同，切换后请按对应版本填写点表。' },
    { ...intervalField, description: '所有数据项按此周期逐个读取；串口速率低，数据项较多时一次读取耗时更长。' },
    { key: 'timeoutMs', label: '每个数据项超时（毫秒）', type: 'number', default: 2000, min: 100, max: 60000, group: 'advanced',
      description: '每个读取请求等待电表应答的时间，含串口服务器转发与 RS-485 传输时间。超时后本轮不上报并重建连接，下一个周期重新开始。' },
    { key: 'preamble', label: '前导字节 FE 个数', type: 'number', default: 4, min: 0, max: 4, group: 'advanced',
      description: '每个请求前发送的唤醒字节 FE。多数电表要求 4 个；个别设备不接受前导字节时改为 0。' },
    { ...pointTable({ sourceLabel: '数据标识（DI）', sourceDefault: '00010000', types: ['number'] }),
      default: [{ source: '00010000', property: 'energy', dataType: 'number', scale: 1, offset: 0 }],
      description: '2007 版按标准顺序填写 8 位数据标识：00010000 正向有功总电能（kWh）、00020000 反向有功总电能、02010100–02010300 A/B/C 相电压（V）、02020100–02020300 相电流（A）、02030000 总有功功率（kW）、02040000 总无功功率（kvar）、02060000 总功率因数、02800002 电网频率（Hz）。1997 版填写 4 位数据标识：9010 正向有功总电能、9020 反向有功总电能、9410 上月正向有功总电能、A010 正向有功总最大需量（kW）、B611–B613 相电压（V，整数）、B621–B623 相电流（A）、B630 总有功功率（kW）、B640 总无功功率（kvar）、B650 总功率因数。其他数据标识写成 DI/XXX.XX 并注明格式，如 02800007/-XXX.X 或 B214/XXXXXX。' },
  ],
  notes: [
    ...notes,
    '只读取，不写入：模板只发送读数据命令（2007 版控制码 11H，1997 版控制码 01H），不包含校时、拉合闸、清零等命令，也不需要电表密码。',
    '数据项逐个串行读取，一次只有一个请求在途；采集周期内未完成时跳过下一次触发，不堆积请求。电表对个别数据项返回异常应答时只跳过这些点位；超时、校验错误或连接失败时本轮整体不上报。',
    '数值按标准规定的 BCD 格式和小数位换算，单位以标准为准（电能 kWh、功率 kW、电压 V、电流 A）；1997 版的功率和功率因数按无符号读取，电表用最高位表示方向时写成 B630/-XX.XXXX。不支持数据块（2007 含 FF、1997 含 F 的标识）和后续帧。',
    '每个模板对应一块电表。同一 RS-485 总线上的多块电表分别部署模板时，各模板的请求互不协调，可能在总线上冲突；请确认串口服务器支持多连接排队，或为每条总线只部署一个模板。',
  ],
  build(p) {
    const remote = host(p.host), port = integer(p.port, '端口'), timeoutMs = integer(p.timeoutMs, '读取超时'), interval = Number(p.interval);
    const version = dlt645Version(p.version), address = meterAddress(p.meterAddress, version);
    const plan = buildDlt645Plan(pointsOf(p), p.serviceCode, version);
    const requests = dlt645Requests(plan, address, integer(p.preamble, '前导字节个数'), version);
    const presence = { protocol: 'dlt645' as const, sourceIds: ['dlt645-client'],
      failureWindowMs: Math.ceil(Math.max(10000, interval * 3000 + requests.length * timeoutMs)) };
    return pipeline(p, 'DL/T 645 电能表采集', 'dlt645', `${remote}:${port}`, [
      { ...injectNode('dlt645-poll', interval, [['dlt645-client']]), props: [{ p: '_tleDlt645Poll', v: 'true', vt: 'bool' }] },
      { ...functionNode('dlt645-client', 'DL/T 645 串行读取', dlt645PollScript({ timeoutMs, address, requests, version }), [['transport'], ['decode']]),
        initialize: DLT645_POLL_INITIALIZE, finalize: DLT645_POLL_FINALIZE, x: 340 },
      { id: 'transport', type: 'tcp request', z: 'tab', name: '串口服务器 TCP 连接', server: remote, port: String(port), out: 'sit', ret: 'buffer',
        splitc: '0', newline: '', trim: false, tls: '', x: 560, y: 260, wires: [['dlt645-client']] },
      { id: 'transport-errors', type: 'catch', z: 'tab', name: '连接异常交给读取状态机', scope: ['transport'], uncaught: false, x: 160, y: 470, wires: [['dlt645-client']] },
      { id: 'transport-status', type: 'status', z: 'tab', name: '串口服务器断开时立即结束本轮', scope: ['transport'], x: 160, y: 530, wires: [['dlt645-client']] },
    ], 'json', plan.points, presence, { skipMissing: true });
  },
};
