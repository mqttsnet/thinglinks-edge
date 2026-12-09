import { TemplateError } from '../../types.ts';
import type { TemplateRecipe } from '../types.ts';
import { rawPointMappings, resolvePoints } from '../service-mapping.ts';
import {
  identityFields,
  hostField,
  intervalField,
  pointTable,
  scalarTypes,
  requirements,
  notes,
  integer,
  host,
  pipeline,
  pointsOf,
  functionNode,
  injectNode,
} from './common.ts';

/** One GET carries every OID; agents commonly answer tooBig above a few dozen varbinds. */
export const MAX_SNMP_OIDS = 40;

/** Numeric dotted OID per X.660: first arc 0–2, at least two arcs, no leading zeros. */
export function snmpOid(value: unknown): string {
  const oid = String(value ?? '');
  const arcs = oid.split('.');
  if (oid.length > 128 || arcs.length < 2 || arcs.some(arc => !/^(0|[1-9]\d{0,9})$/.test(arc)) || Number(arcs[0]) > 2) {
    throw new TemplateError(`OID 须为数字点分形式，如 1.3.6.1.2.1.1.3.0，不带开头的点：${oid}`);
  }
  return oid;
}

/**
 * node-red-node-snmp 2.1.0 returns net-snmp varbinds. OctetString and Counter64 arrive as raw
 * big-endian Buffers (Counter64 is not always 8 bytes). Missing or errored OIDs stay absent so
 * the shared decoder drops the whole sample instead of reporting a partial one.
 */
const VARBIND_SCRIPT = `if(!Array.isArray(msg.payload))return null;
const byOid=new Map();
for(const vb of msg.payload){if(vb&&typeof vb.oid==='string')byOid.set(vb.oid.replace(/^\\./,''),vb);}
const out={};
for(const read of config.reads){
 const vb=byOid.get(read.oid);
 if(!vb||vb._error||vb.type>=128)continue;
 let value=vb.value;
 if(Buffer.isBuffer(value)){
  if(vb.type===70){
   const big=value.length?BigInt('0x'+value.toString('hex')):0n;
   value=big<=BigInt(Number.MAX_SAFE_INTEGER)?Number(big):big.toString();
  }else value=value.toString('utf8').replace(/\\u0000+$/,'');
 }else if(typeof value==='bigint')value=value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):value.toString();
 if(value===null||value===undefined)continue;
 out[read.alias]=value;
}
msg.payload=out;
return msg;`;

export const snmpRecipe: TemplateRecipe = {
  id: 'builtin:snmp',
  name: 'SNMP 设备轮询上云',
  description: '按周期用 SNMP GET 读取 UPS、精密空调、交换机等设备的 OID，换算后上报。',
  category: 'network',
  protocols: ['snmp'],
  revision: '1.0.0',
  previewParameters: { host: '192.0.2.1' },
  controlSupported: false,
  requirements: requirements('snmp'),
  // One GET with one retry; the component names each OID the agent rejected in its own error.
  trial: { mode: 'chain', entry: 'input', nodes: ['input', 'snmp-values'], output: 'snmp-values', errors: ['snmp-values'],
    pointError: '^(NoSuchObject|NoSuchInstance|EndOfMibView): ([0-9]+(?:\\.[0-9]+)+)$', missing: '设备应答中没有这个 OID 的值',
    budgetMs: p => integer(p.timeout, '请求超时') * 2000 },
  parameters: [
    ...identityFields,
    { ...hostField, required: true, description: '设备的 IP 或主机名。组件固定使用 UDP 161 端口，不能修改；Edge 主动查询，不需要实例入站端口映射。' },
    {
      key: 'version', label: 'SNMP 版本', type: 'select', default: '2c',
      options: [{ label: 'SNMPv2c', value: '2c' }, { label: 'SNMPv1', value: '1' }],
      description: '优先使用 v2c；只有老设备不支持时选 v1。SNMPv3 暂不提供。',
    },
    {
      key: 'community', label: '只读团体名', type: 'text', default: 'public', max: 64,
      description: '填写设备上配置的只读团体名。团体名按 SNMP 组件的方式明文保存在流程中，不要填写可写团体名。',
    },
    { ...intervalField, default: 10, description: '每个周期发送一次 GET，包含全部 OID。' },
    {
      key: 'timeout', label: '请求超时（秒）', type: 'number', default: 5, min: 1, max: 60, group: 'advanced',
      description: '组件超时后会重试 1 次，所以一次无应答最长约为 2 倍超时。建议小于采集周期的一半。',
    },
    {
      ...pointTable({ sourceLabel: 'OID（如 1.3.6.1.2.1.1.3.0）', sourceDefault: '1.3.6.1.2.1.1.3.0', types: scalarTypes }),
      description: `每行填写一个标量 OID（通常以 .0 或表索引结尾），最多 ${MAX_SNMP_OIDS} 个不同 OID。计数器、时间刻度等整数按数值上报，超出安全整数范围的 Counter64 以文本上报；字符串 OID 选文本类型。`,
    },
  ],
  notes: [
    ...notes,
    '每个周期一次 GET 读取全部 OID；v2c 设备不支持的 OID 只跳过对应点位，其余点位照常上报，缺失原因写入采集异常日志。v1 协议下任一 OID 不存在会让整轮失败，保存前请先确认 OID。',
    '组件固定使用 UDP 161 端口，超时后重试 1 次；不支持 SNMPv3、Trap 接收和表遍历。',
    '团体名明文保存在流程中，与 SNMP 组件自身的保存方式一致；只使用只读团体名，并在设备上限制可访问的来源地址。',
    'TimeTicks 以百分之一秒为单位，需要秒时把倍率设为 0.01。',
  ],
  build(p) {
    const target = host(p.host), timeout = integer(p.timeout, '请求超时'), version = String(p.version);
    if (!['1', '2c'].includes(version)) throw new TemplateError('SNMP 版本只支持 v1 或 v2c');
    const community = String(p.community ?? '');
    if (!/^[\x21-\x7e]{1,64}$/.test(community)) throw new TemplateError('团体名须为 1–64 个可见 ASCII 字符，不能含空格');
    const raw = rawPointMappings(resolvePoints(pointsOf(p), p.serviceCode));
    const reads = raw.reads.map(read => ({ oid: snmpOid(read.source), alias: read.alias }));
    const oids = [...new Set(reads.map(read => read.oid))];
    if (oids.length > MAX_SNMP_OIDS) throw new TemplateError(`一次 GET 最多 ${MAX_SNMP_OIDS} 个不同 OID，当前 ${oids.length} 个；请拆分为多个模板`);
    const interval = Number(p.interval);
    return pipeline(
      p,
      'SNMP 采集',
      'snmp',
      `${target}:161`,
      [
        injectNode('snmp-poll', interval, [['input']]),
        {
          id: 'input', z: 'tab', type: 'snmp', name: 'SNMP GET', host: target, version, timeout, community,
          auth: 'noAuthNoPriv', authprot: 'MD5', privprot: 'DES', oids: oids.join(','), x: 340, y: 160,
          wires: [['snmp-values']],
        },
        { ...functionNode('snmp-values', '整理 SNMP 返回值', `const config=${JSON.stringify({ reads })};\n${VARBIND_SCRIPT}`, [['decode']]), x: 520, y: 100 },
      ],
      'json',
      raw.points.map(point => ({ ...point, source: point.rawAlias })),
      { protocol: 'snmp', sourceIds: ['input'], failureWindowMs: Math.ceil(Math.max(10000, interval * 3000 + timeout * 2000)) },
      { skipMissing: true },
    );
  },
};
