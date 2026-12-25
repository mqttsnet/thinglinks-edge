import type { TemplateRecipe } from '../types.ts';
import { buildModbusPointPlan } from '../modbus-point-plan.ts';
import { modbusPointAcquisitionScript, modbusPointReadDurationMs, MODBUS_POINT_INITIALIZE, MODBUS_POINT_FINALIZE } from '../modbus-point-acquisition.ts';
import { modbusPointTransformScript } from '../modbus-point-transform.ts';
import { MODBUS_SERIAL_DEFAULTS, modbusFraming, modbusFramingField, modbusTcpType } from '../modbus-framing.ts';
import { binaryTypes, functionNode, host, hostField, identityFields, injectNode, integer, intervalField, notes, pipeline, pointsOf, pointTable, portField, requirements } from './common.ts';

const points = pointTable({ sourceLabel: '绝对协议地址（从 0 开始）', sourceDefault: '0', types: [...binaryTypes, 'boolean'] });
points.description = '按手册填写每个点的绝对协议地址。相邻或重叠点自动合并；地址空隙不会读取。Unit ID 和周期留空时继承设备默认值。';
points.columns!.splice(1, 0,
  { key: 'functionCode', label: '读取区域', type: 'select', default: '3', options: [
    { value: '1', label: '线圈（FC1）' }, { value: '2', label: '离散输入（FC2）' },
    { value: '3', label: '保持寄存器（FC3）' }, { value: '4', label: '输入寄存器（FC4）' },
  ] },
  { key: 'unitId', label: 'Unit ID（留空继承）', type: 'number', min: 0, max: 255 },
  { key: 'pollInterval', label: '采集周期秒数（留空继承）', type: 'number', min: 0.1, max: 86400 },
);

/** Separate recipe identity keeps archived continuous-range configurations editable without migration. */
export const modbusPointsRecipe: TemplateRecipe = {
  id: 'builtin:modbus-points', name: 'Modbus-TCP 点表采集', revision: '1.1.0', category: 'industrial', protocols: ['modbus-tcp'],
  description: '按绝对地址配置分散点位，支持线圈、离散输入、寄存器、多站号和不同采集周期，自动分组串行读取。',
  previewParameters: { host: '192.0.2.1' }, controlSupported: false, requirements: requirements('modbus-tcp'),
  parameters: [
    ...identityFields,
    { ...hostField, required: true, default: '', description: '填写实例可访问的设备或串口网关地址；127.0.0.1 指实例自身。' },
    { ...portField(502), description: '远端 Modbus-TCP 端口；主动采集不需要实例入站端口映射。' },
    modbusFramingField,
    { key: 'unitId', label: '默认 Unit ID', type: 'number', default: 1, min: 0, max: 255,
      description: '点位可单独指定站号。串口网关一般使用 1–247；直连设备可按手册使用 0 或 255。只读取，不执行写入。' },
    { ...intervalField, description: '点位周期留空时继承。按站号、区域和周期自动分组；读取串行执行，繁忙时跳过错过的周期，不堆积请求。' },
    { key: 'clientTimeout', label: '每块读取超时（毫秒）', type: 'number', default: 2000, min: 100, max: 60000, group: 'advanced' },
    { key: 'reconnectTimeout', label: '重连间隔（毫秒）', type: 'number', default: 5000, min: 100, max: 60000, group: 'advanced' },
    points,
  ],
  notes: [
    ...notes,
    '每个点使用绝对协议地址，不直接填写 40001/30001 等手册编号；请按设备说明确认从 0 开始的实际地址。',
    '最多 300 个点位。按 Unit ID、功能码和采集周期分组，组内只合并相邻或重叠地址；每次最多 125 个寄存器或 2000 位，32 位点不会拆开。',
    '每个分组全部读取成功后才上报；任一块失败则本轮整组不报，其他分组继续采集，不补入旧值。现场页面保留最后一次成功值及其更新时间。',
    '各组与各块不构成同一时刻的原子快照；设备内部一致性需其锁存或快照机制保证。串行耗时可能延长实际采集周期。',
    '线圈与离散输入使用布尔类型，倍率为 1、偏移为 0。寄存器使用 16/32 位数值类型；不同区域可以使用相同的地址。',
    'RTU over TCP 用于只做透传的串口服务器：站号须为 1–247，同一串口上的从站逐个应答，读取始终串行。',
  ],
  build(p) {
    const remote = host(p.host), port = integer(p.port, '端口'), unitId = integer(p.unitId, '默认 Unit ID');
    const clientTimeout = integer(p.clientTimeout, '读取超时'), reconnectTimeout = integer(p.reconnectTimeout, '重连间隔');
    const plan = buildModbusPointPlan(pointsOf(p), { unitId, interval: Number(p.interval), serviceCode: p.serviceCode });
    const tcpType = modbusTcpType(modbusFraming(p.framing), [unitId, ...plan.groups.map(group => group.unitId)]);
    const flows = pipeline(p, 'Modbus-TCP 点表采集', 'modbus-tcp', `${remote}:${port}`, [
      { id: 'connection', z: 'tab', type: 'modbus-client', name: 'Modbus 点表连接', clienttype: 'tcp', ...MODBUS_SERIAL_DEFAULTS,
        bufferCommands: false, stateLogEnabled: false, queueLogEnabled: false, failureLogEnabled: true,
        tcpHost: remote, tcpPort: port, tcpType, unit_id: unitId, commandDelay: 10,
        clientTimeout, reconnectOnTimeout: true, reconnectTimeout, parallelUnitIdsAllowed: false },
      { ...injectNode('modbus-point-poll', Math.min(1, ...plan.groups.map(group => group.intervalMs / 1000)), [['modbus-point-cycle']]),
        name: '检查到期采集组', props: [{ p: '_tleModbusPointPoll', v: 'true', vt: 'bool' }] },
      { ...functionNode('modbus-point-cycle', '按周期分组与串行采集', modbusPointAcquisitionScript(plan, clientTimeout), [['input'], ['decode']]),
        initialize: MODBUS_POINT_INITIALIZE, finalize: MODBUS_POINT_FINALIZE },
      { id: 'input', z: 'tab', type: 'modbus-flex-getter', name: '读取点表数据块', topic: '', server: 'connection',
        showStatusActivities: true, logIOActivities: false, showErrors: true, showWarnings: true, delayOnStart: false, startDelayTime: 1,
        useIOFile: false, ioFile: '', useIOForPayload: false, emptyMsgOnFail: true, keepMsgProperties: true, enableDeformedMessages: false,
        x: 160, y: 160, wires: [['modbus-point-cycle'], []] },
      { id: 'modbus-point-errors', type: 'catch', z: 'tab', name: '终止失败采集组并继续下一组', scope: ['input'], uncaught: false,
        x: 160, y: 410, wires: [['modbus-point-cycle']] },
      { id: 'modbus-point-status', type: 'status', z: 'tab', name: '等待原生连接就绪', scope: ['input'],
        x: 160, y: 470, wires: [['modbus-point-connection']] },
      { id: 'modbus-point-connection', type: 'change', z: 'tab', name: '标记连接调度状态',
        rules: [{ t: 'set', p: '_tleModbusPointStatus', pt: 'msg', to: 'true', tot: 'bool' }],
        x: 400, y: 470, wires: [['modbus-point-cycle']] },
    ], 'json', plan.points, {
      protocol: 'modbus', sourceIds: ['input', 'connection'],
      failureWindowMs: Math.max(10000, ...plan.groups.map(group => group.intervalMs * 3 + modbusPointReadDurationMs(group, clientTimeout))),
    });
    flows.find(node => node.id === 'decode')!.func = modbusPointTransformScript(plan, String(p.nodeId));
    return flows;
  },
};
