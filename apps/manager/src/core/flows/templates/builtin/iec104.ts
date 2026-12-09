import type { TemplateRecipe } from '../types.ts';
import { buildIec104Plan, commonAddress } from '../iec104-address.ts';
import { IEC104_FINALIZE, IEC104_INITIALIZE, iec104Script } from '../iec104-client.ts';
import { functionNode, host, hostField, identityFields, injectNode, integer, intervalField, notes, pipeline, pointsOf, pointTable, portField, requirements } from './common.ts';

const seconds = (value: unknown, label: string) => integer(value, label) * 1000;

export const iec104Recipe: TemplateRecipe = {
  id: 'builtin:iec104', name: 'IEC 60870-5-104 子站采集', revision: '1.0.0', category: 'power', protocols: ['iec104'],
  description: '作为主站连接 RTU、保护测控装置或通信管理机，启动数据传输后总召唤，接收遥信、遥测、累计量等变化数据，按周期上报最新值。',
  previewParameters: { host: '192.0.2.80', nodeId: 'example-rtu', serviceCode: 'telemetry' },
  controlSupported: false, requirements: requirements('iec104'),
  // STARTDT waits at most t1; a station normally finishes its general interrogation well within 30 s.
  trial: { client: 'iec104-client', poll: '_tleIec104Poll', mode: 'stream', budgetMs: p => integer(p.timeoutMs, 't1 确认超时') + 30000 },
  parameters: [
    ...identityFields,
    { ...hostField, required: true, default: '', description: '子站的 IP 地址或主机名。子站通常只接受已配置的主站 IP 连接，并限制同时连接数；请先在子站登记实例所在主机的地址。' },
    { ...portField(2404), description: '子站的 IEC 104 服务端口，默认 2404。' },
    { key: 'commonAddress', label: '公共地址（ASDU 地址）', type: 'number', default: 1, min: 1, max: 65534,
      description: '子站的公共地址（站地址）。只接收该地址的数据，总召唤也发往该地址。' },
    { ...intervalField, description: '按此周期上报子站各信息对象的最新值（总召唤与变化数据合并后的当前值）；数据变化后最迟一个周期上报。' },
    { key: 'giInterval', label: '总召唤周期（秒）', type: 'number', default: 600, min: 0, max: 86400, group: 'advanced',
      description: '启动数据传输后立即总召唤，之后按此周期重复。0 表示每次连接只召唤一次。' },
    { key: 'counterInterval', label: '累计量召唤周期（秒）', type: 'number', default: 0, min: 0, max: 86400, group: 'advanced',
      description: '电能等累计量（M_IT）通常不随总召唤上送；需要时填写周期，连接后与总召唤一起召唤。0 表示不召唤。' },
    { key: 'timeoutMs', label: 't1 确认超时（毫秒）', type: 'number', default: 15000, min: 1000, max: 255000, group: 'advanced',
      description: '等待子站确认启动、链路测试和召唤命令的时间，与子站的 t1 保持一致。超时后断开并在下一个周期重新连接。' },
    { key: 'testInterval', label: 't3 空闲测试（秒）', type: 'number', default: 20, min: 1, max: 172800, group: 'advanced',
      description: '超过此时间没有收到任何报文时发送链路测试（TESTFR）。按采集周期检查，周期较长时测试相应推迟。' },
    { ...pointTable({ sourceLabel: '信息对象地址（IOA）', sourceDefault: '1001', types: ['number', 'boolean'] }),
      default: [{ source: '1001', property: 'voltage', dataType: 'number', scale: 1, offset: 0 }],
      description: '十进制或 0x 开头的十六进制信息对象地址。遥信（单点/双点）可映射为布尔或数值，双点 1 为分、2 为合；遥测（归一化、标度化、短浮点）、步位置、32 位串和累计量映射为数值，归一化值为 -1～1 的小数。' },
  ],
  notes: [
    ...notes,
    '只读取，不控制：模板只发送启动数据传输、链路测试、确认（S 帧）和总召唤/累计量召唤，不发送遥控、设点、时钟同步等命令。',
    '使用标准参数：传送原因 2 字节、公共地址 2 字节、信息对象地址 3 字节；k、w 采用标准值，收到数据后立即确认。只连接一个子站地址，不支持冗余通道切换。',
    '支持单点、双点、步位置、32 位串、归一化/标度化/短浮点测量值、累计量及其带 CP56Time2a 时标的类型；时标不使用，按接收时间上报。品质无效（IV）的值暂停上报，直到收到有效值。',
    '启动确认、召唤确认或链路测试超过 t1 未应答、序号不连续或报文格式错误时断开连接，下一个采集周期重新连接并总召唤。',
  ],
  build(p) {
    const remote = host(p.host), port = integer(p.port, '端口'), interval = Number(p.interval);
    const t1Ms = integer(p.timeoutMs, 't1 确认超时');
    const plan = buildIec104Plan(pointsOf(p), p.serviceCode);
    const script = iec104Script({ commonAddress: commonAddress(p.commonAddress), t1Ms, t3Ms: seconds(p.testInterval, 't3 空闲测试'),
      giMs: seconds(p.giInterval, '总召唤周期'), ciMs: seconds(p.counterInterval, '累计量召唤周期'), objects: plan.objects });
    const presence = { protocol: 'iec104' as const, sourceIds: ['iec104-client'],
      failureWindowMs: Math.ceil(Math.max(10000, interval * 3000 + 2 * t1Ms)) };
    return pipeline(p, 'IEC 104 子站采集', 'iec104', `${remote}:${port}`, [
      { ...injectNode('iec104-poll', interval, [['iec104-client']]), props: [{ p: '_tleIec104Poll', v: 'true', vt: 'bool' }] },
      { ...functionNode('iec104-client', 'IEC 104 主站链路', script, [['transport'], ['decode']]),
        initialize: IEC104_INITIALIZE, finalize: IEC104_FINALIZE, x: 340 },
      { id: 'transport', type: 'tcp request', z: 'tab', name: 'IEC 104 TCP 连接', server: remote, port: String(port), out: 'sit', ret: 'buffer',
        splitc: '0', newline: '', trim: false, tls: '', x: 560, y: 260, wires: [['iec104-client']] },
      { id: 'transport-errors', type: 'catch', z: 'tab', name: '连接异常交给链路状态机', scope: ['transport'], uncaught: false, x: 160, y: 470, wires: [['iec104-client']] },
      { id: 'transport-status', type: 'status', z: 'tab', name: '子站断开时立即结束链路', scope: ['transport'], x: 160, y: 530, wires: [['iec104-client']] },
    ], 'json', plan.points, presence, { skipMissing: true });
  },
};
