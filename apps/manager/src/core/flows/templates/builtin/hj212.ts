import type { TemplateRecipe } from '../types.ts';
import { buildHj212Plan, hj212Mn } from '../hj212-address.ts';
import { HJ212_SERVER_FINALIZE, HJ212_SERVER_INITIALIZE, HJ212_TRIAL_INITIALIZE, hj212ServerScript } from '../hj212-server.ts';
import { functionNode, identityFields, integer, listenSeconds, listenTrialMs, notes, pipeline, pointsOf, pointTable, portField, requirements, scalarTypes, silenceTimeoutField } from './common.ts';

export const hj212Recipe: TemplateRecipe = {
  id: 'builtin:hj212', name: 'HJ 212 环保数采仪接收', revision: '1.0.0', category: 'environment', protocols: ['hj212'],
  description: '作为上位机接收污染源在线监测、环境空气、水质等数采仪按 HJ 212-2017（兼容 HJ/T 212-2005）上传的实时、分钟、小时与日数据，校验后按字段映射上报，并按要求回复数据应答。',
  previewParameters: { nodeId: 'example-station', serviceCode: 'telemetry' },
  controlSupported: false, requirements: requirements('hj212'),
  parameters: [
    ...identityFields,
    { ...portField(9001), description: '实例监听的 TCP 端口，需为实例配置 TCP 入站映射；数采仪“上位机地址”填写宿主机地址和映射到该端口的宿主机端口。' },
    { key: 'mn', label: '数采仪 MN（设备唯一标识）', type: 'text', default: '', max: 24,
      description: '填写后只接收该 MN 的数据，其他 MN 的数据忽略并提示；该端口只连接一台数采仪时可留空。' },
    { ...silenceTimeoutField, description: '数采仪多久没有上传有效数据判离线；建议填实时数据上传间隔的 3–5 倍（如每 30 秒上传填 150），0 表示不按静默判离线。' },
    { ...pointTable({ sourceLabel: '数据字段', sourceDefault: 'a34004-Rtd', types: scalarTypes }),
      default: [{ source: 'a34004-Rtd', property: 'pm25', dataType: 'number', scale: 1, offset: 0 }],
      description: '填写 CP 中等号前的字段名：污染物编码加后缀，如 a34004-Rtd（实时值）、a34004-Avg / -Min / -Max（时段均值、最小、最大）、w01018-Cou（累计量）、a34004-Flag（数据标记 N/F/M/S/D/C/T/B，映射为字符串）、SB1-RS（设备运行状态）、DataTime（数据时间，映射为字符串）。同一字段在不同命令中含义不同时写成 命令编码:字段，如 2061:a34004-Avg 只取小时数据、2051:a34004-Avg 只取分钟数据。' },
  ],
  notes: [
    ...notes,
    '只接收：模板作为上位机接收数采仪主动上传的数据（实时数据 2011、分钟数据 2051、小时数据 2061、日数据 2031 等），不下发参数设置、提取数据、校时和反控命令。',
    '数据包按 ## 包头、4 位数据段长度、CRC16 与回车换行校验；校验失败的包整体丢弃并提示。要求应答的上传（Flag 应答位为 1）回复数据应答 9014，系统交互命令（9xxx）不应答。',
    '每个有效数据包上报一次，按接收时间计时；数据包里的 DataTime 可作为字符串点位单独映射。数值字段不是数字、布尔字段不是 0/1 时只跳过该字段。不写命令编码的字段在任何上传命令中出现都会上报。',
    '每个模板对应一台数采仪和一个监听端口；同时最多缓冲 128 个连接的半包，空闲 60 秒清除。',
  ],
  trial: {
    mode: 'listen', entry: 'input', nodes: ['input', 'hj212-server', 'ack'], overrides: { 'hj212-server': { initialize: HJ212_TRIAL_INITIALIZE } },
    silent: p => `数采仪已连接实例 TCP ${String(p.port)} 端口，但 ${listenSeconds(p)} 秒内没有收到与点位命令编码相符的 HJ 212 数据上传；请确认上传间隔短于试读时长（小时、日数据可先用不带命令编码的实时字段试读），以及数据包的长度与 CRC 正确`,
    unlinked: p => ({ code: 'READ_TIMEOUT', detail: `${listenSeconds(p)} 秒内没有数采仪连接实例 TCP ${String(p.port)} 端口；请确认数采仪的上位机地址和端口，以及实例已映射该 TCP 端口` }),
    budgetMs: listenTrialMs,
  },
  build(p) {
    const port = integer(p.port, '端口'), mn = hj212Mn(p.mn);
    const plan = buildHj212Plan(pointsOf(p), p.serviceCode);
    return pipeline(p, 'HJ 212 数采仪接收', 'hj212', `:${port}`, [
      { id: 'input', type: 'tcp in', z: 'tab', name: '数采仪 TCP 连接', server: 'server', host: '', port: String(port), datamode: 'stream', datatype: 'buffer',
        newline: '', topic: '', trim: false, base64: false, tls: '', x: 130, y: 160, wires: [['hj212-server']] },
      { ...functionNode('hj212-server', 'HJ 212 分包、校验与应答', hj212ServerScript({ mn, reads: plan.reads }), [['ack'], ['decode']]),
        initialize: HJ212_SERVER_INITIALIZE, finalize: HJ212_SERVER_FINALIZE, x: 340 },
      { id: 'ack', type: 'tcp out', z: 'tab', name: '回复数据应答', host: '', port: '', beserver: 'reply', base64: false, end: false, tls: '', x: 560, y: 100, wires: [] },
    ], 'json', plan.points, { protocol: 'push', sourceIds: [], failureWindowMs: 1000, silenceTimeoutMs: Number(p.silenceTimeout ?? 0) * 1000 }, { skipMissing: true });
  },
};
