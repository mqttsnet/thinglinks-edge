/**
 * 原生模板试读：部署前用模板自己的读取状态机读一次。
 *
 * Manager 按用户填写的模板参数渲染模板，只取读取状态机（函数节点）和它的收发节点放进临时流程页，
 * 不带周期触发、解析映射、在线判定和云端上报。控制器领取租约后触发一次读取：
 * - round（MC、FINS、BACnet、DL/T 645、CoAP）：一次读取走完全部点位，状态机以绿点或黄点结束；
 * - stream（IEC 104）：持续连接，总召唤结束时状态机置点，控制器再触发一次取当前快照。
 * 读取状态机交给解析节点的 `{raw_N: 值}` 改交控制器；状态机报出的「设备已应答但部分点位失败」
 * 记为点位错误，超时、连接失败和报文错误结束本次试读。别名按模板解析节点的映射还原到点表各行。
 * - chain（SNMP、HTTP 定时采集）：复制「组件节点 → 整理应答」这一小段请求链，发一次触发消息，
 *   原本交给解析节点的应答改交控制器，按解析节点的源字段路径取值；组件报出的单个 OID 错误记为点位错误。
 */
import type { FlowNode } from '../../flows/types.ts';
import type { SingleFlowConfig } from '../../flows/admin-client.ts';
import { builtinTemplateTrial, renderBuiltinTemplate } from '../../flows/templates/catalog.ts';
import { transformConfigOf } from '../../flows/templates/transform.ts';
import type { TemplateChainTrial, TemplateTrial } from '../../flows/templates/types.ts';
import type { NodeRequirement } from '../types.ts';
import { modbusDiagnosticFingerprint } from './modbus-flow.ts';
import { diagnosticControllerInitial, diagnosticControllerProgram } from './controller.ts';
import { pointSummary } from './point-status.ts';
import { DiagnosticError, DIAGNOSTIC_FAILURES, type DiagnosticFailureCode, type DiagnosticSampleValue, type SampleDiagnosticResult, type TemplateDiagnosticConnection } from './types.ts';

/** The 370 s task budget minus deployment and cleanup, as for the other sample reads. */
export const TEMPLATE_READ_CAP_MS = 370000 - 13000;
const SETTLE_MS = 500;
const MAX_FAILURES = 20;
const MAX_FAILURE_TEXT = 300;
/** Nodes a native template wires to its read state machine. Poll, decode, presence and cloud nodes stay out. */
const TRANSPORT_IDS = ['transport', 'transport-errors', 'transport-status', 'receiver'];
/** Message property that triggers one request through a chain. */
const CHAIN_TRIGGER = '_tleTrialRead';

interface TemplatePoint { source: string; dataType: string; alias: string }
interface Rendered { name: string; trial: TemplateTrial; nodes: FlowNode[]; points: TemplatePoint[]; requirements: NodeRequirement[] }

const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function render(connection: TemplateDiagnosticConnection): Rendered {
  const trial = builtinTemplateTrial(connection.templateId);
  const rendered = trial && renderBuiltinTemplate(connection.templateId, connection.parameters);
  if (!trial || !rendered) throw new Error('该模板暂不支持部署前试读');
  const decode = transformConfigOf(rendered.flows.find(node => node.id === 'decode')?.func);
  const input = (rendered.parameterValues?.points ?? []) as Record<string, unknown>[];
  if (!decode || decode.points.length !== input.length) throw new Error('模板点位映射与点表不一致');
  const points = input.map((point, index) => {
    const mapped = decode.points[index]!;
    if (mapped.property !== point.property || typeof mapped.source !== 'string') throw new Error('模板点位映射与点表不一致');
    return { source: String(point.source), dataType: String(point.dataType), alias: mapped.source };
  });
  return { name: rendered.name, trial, nodes: rendered.flows, points, requirements: rendered.requirements ?? [] };
}

/** Template nodes the trial copies: the state machine and its transport, or the request chain. */
function trialNodes({ trial, nodes }: Rendered): FlowNode[] {
  if (trial.mode !== 'chain') return nodes.filter(node => node.id === trial.client || TRANSPORT_IDS.includes(node.id));
  return trial.nodes.map(nodeId => {
    const node = nodes.find(item => item.id === nodeId);
    if (!node) throw new Error(`模板缺少试读请求链节点：${nodeId}`);
    return node;
  });
}

/** Installed components the copied nodes come from. Platform nodes stay out of the trial, so they are not needed. */
export function templateTrialRequirements(connection: TemplateDiagnosticConnection): { module: string; version: string; types: string[] }[] {
  const rendered = render(connection);
  const types = new Set(trialNodes(rendered).map(node => node.type));
  return rendered.requirements.flatMap(requirement => {
    const used = requirement.nodeTypes.filter(type => types.has(type));
    return used.length ? [{ module: requirement.module, version: requirement.version, types: used }] : [];
  });
}

export function validateTemplateConnection(input: unknown): TemplateDiagnosticConnection {
  let connection: TemplateDiagnosticConnection, budget: number;
  try {
    if (!plain(input) || Object.keys(input).some(key => !['templateId', 'parameters'].includes(key))) throw new Error('试读只接受模板标识与模板参数');
    const templateId = String(input.templateId ?? '');
    const trial = builtinTemplateTrial(templateId);
    if (!trial) throw new Error('该模板暂不支持部署前试读');
    if (!plain(input.parameters)) throw new Error('模板参数格式无效');
    // The same validation and normalization as deployment; the normalized values are what the task keeps.
    const parameters = renderBuiltinTemplate(templateId, input.parameters)?.parameterValues;
    if (!parameters) throw new Error('模板参数格式无效');
    connection = { templateId, parameters };
    render(connection);
    budget = trial.budgetMs(connection.parameters);
  } catch (error) {
    throw new DiagnosticError('INVALID_CONNECTION', error instanceof Error ? error.message : '试读参数无效');
  }
  if (!Number.isSafeInteger(budget) || budget < 0) throw new DiagnosticError('INVALID_CONNECTION', '试读预计耗时无效');
  if (budget + 5000 > TEMPLATE_READ_CAP_MS) {
    throw new DiagnosticError('READ_BUDGET_EXCEEDED', `按当前点位与超时，一次读取最长约需 ${Math.ceil(budget / 1000)} 秒，超过试读上限 ${TEMPLATE_READ_CAP_MS / 1000} 秒；请缩短超时或减少点位后再试。`);
  }
  return connection;
}

/** Twice the plan's worst case: a read ends as soon as the state machine finishes, so the margin costs nothing. */
export function templateReadDurationMs(connection: TemplateDiagnosticConnection): number {
  return Math.min(TEMPLATE_READ_CAP_MS, 2 * builtinTemplateTrial(connection.templateId)!.budgetMs(connection.parameters) + 5000);
}

const PRELUDE = String.raw`const poll=()=>[null,{[config.poll]:true},null];
const finish=()=>report({values:state.values,failures:state.failures});`;
const START = String.raw`state.values={};state.failures=[];state.endAt=0;return poll();`;
// A green or yellow dot from the state machine marks a complete read; a stream is snapshotted once more.
const ON_STATUS = String.raw`const s=msg.status;
if(state.phase==='reading'&&!state.endAt&&s.source&&s.source.id===config.readerId&&s.shape==='dot'&&(s.fill==='green'||s.fill==='yellow')){
 state.endAt=now;
 if(config.mode==='stream')return poll();
}`;
// X_ERROR / PLC_END_CODE: the device answered, some points failed. Every other failure ends the read.
const ON_ERROR = String.raw`const text=String(msg.error.message||'').replace(/[\x00-\x1f\x7f]/g,' ').slice(0,${MAX_FAILURE_TEXT});
const kind=/^[A-Z0-9]+_(ERROR|END_CODE|TIMEOUT|CONNECT_FAILED|SEND_FAILED|RESPONSE):/.exec(text);
if(kind&&(kind[1]==='ERROR'||kind[1]==='END_CODE')){if(state.failures.length<${MAX_FAILURES})state.failures.push(text);return null;}
return report({errorCode:kind?({TIMEOUT:'READ_TIMEOUT',CONNECT_FAILED:'CONNECT_FAILED',SEND_FAILED:'CONNECT_FAILED',RESPONSE:'INVALID_RESPONSE'})[kind[1]]:'READ_FAILED',errorDetail:text});`;
const TICK = String.raw`if(state.endAt)return now-state.endAt>=config.settleMs?finish():null;
if(config.mode==='stream'&&now-state.startedAt>=config.softMs){state.endAt=now;return poll();}
return null;`;
const READ = String.raw`if(marker||msg.error||!msg.payload||typeof msg.payload!=='object'||Array.isArray(msg.payload)||ArrayBuffer.isView(msg.payload))return null;
for(const alias of config.aliases)if(Object.prototype.hasOwnProperty.call(msg.payload,alias))state.values[alias]=msg.payload[alias];
if(config.mode==='round'&&!state.endAt)state.endAt=now;
return null;`;
// Chains: the component's own error text, plus the socket or HTTP status code the request carried.
const CHAIN_ON_ERROR = String.raw`const code=msg.statusCode;
let text=String(msg.error.message||'');
if(typeof code==='string'&&/^E[A-Z]{2,}$/.test(code))text+='（'+code+'）';else if(Number.isInteger(code))text+='（HTTP '+code+'）';
text=text.replace(/[ -]/g,' ').slice(0,${MAX_FAILURE_TEXT});
const point=config.pointError?new RegExp(config.pointError).exec(text):null;
if(point){if(state.failures.length<${MAX_FAILURES})state.failures.push((point[2]+'（'+point[1]+'）').slice(0,${MAX_FAILURE_TEXT}));return null;}
return report({errorCode:/ETIMEDOUT|ESOCKETTIMEDOUT|RequestTimedOutError|timed out/i.test(text)?'READ_TIMEOUT'
 :/ECONNREFUSED|ECONNRESET|ECONNABORTED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up/i.test(text)?'CONNECT_FAILED':'READ_FAILED',errorDetail:text});`;
// The first answer ends the read. Values follow the decode node's dotted source paths; nested objects are not copied.
const CHAIN_READ = String.raw`if(marker||msg.error||state.endAt)return null;
const answer=msg.payload;
if(answer===null||typeof answer!=='object'||ArrayBuffer.isView(answer))return report({errorCode:'INVALID_RESPONSE',errorDetail:'应答内容不是 JSON 对象，无法按源字段读取'});
for(const alias of config.aliases){
 let value=answer,found=true;
 for(const key of alias.split('.')){if(['__proto__','prototype','constructor'].includes(key)||value==null||!Object.prototype.hasOwnProperty.call(value,key)){found=false;break;}value=value[key];}
 if(found)state.values[alias]=value!==null&&typeof value==='object'?{}:typeof value==='string'&&value.length>4096?value.slice(0,4097):value;
}
state.endAt=now;
return null;`;

/** Copies of the chain nodes; the output's first port goes to the controller and its other ports are dropped. */
function copyChain(trial: TemplateChainTrial, nodes: FlowNode[], id: string, readerId: string, controller: string): FlowNode[] {
  const rename = (nodeId: string) => {
    if (!trial.nodes.includes(nodeId)) throw new Error(`模板请求链连接了试读流程之外的节点：${nodeId}`);
    return nodeId === trial.entry ? readerId : `${id}-${nodeId}`;
  };
  return nodes.map(node => {
    const copy: FlowNode = { ...structuredClone(node), id: rename(node.id), z: id };
    if (Array.isArray(node.wires)) {
      copy.wires = (node.wires as string[][]).map((port, index) => node.id === trial.output ? (index === 0 ? [controller] : []) : port.map(rename));
    }
    return copy;
  });
}

export interface TemplateFlowInput { taskId: string; readerId: string; expiresAt: number; connection: TemplateDiagnosticConnection }
export function buildTemplateDiagnosticFlow(input: TemplateFlowInput): {
  flow: SingleFlowConfig & { id: string }; nodeIds: string[]; fingerprint: string; preflight(existing: FlowNode[]): void;
} {
  const rendered = render(input.connection);
  const { name, trial, points } = rendered;
  const id = `tld-${input.taskId}`, controller = `${id}-control`, claim = `${id}-claim`, result = `${id}-result`;
  const kept = trialNodes(rendered);
  let copied: FlowNode[], watched: string[];
  if (trial.mode === 'chain') {
    copied = copyChain(trial, kept, id, input.readerId, controller);
    if (trial.errors.length > 2 || trial.errors.some(nodeId => !trial.nodes.includes(nodeId))) throw new Error('模板请求链结构无效');
    watched = trial.errors.map(nodeId => nodeId === trial.entry ? input.readerId : `${id}-${nodeId}`);
  } else {
    const keptIds = new Set(kept.map(node => node.id));
    const rename = (nodeId: string) => {
      if (!keptIds.has(nodeId)) throw new Error(`模板读取状态机连接了试读流程之外的节点：${nodeId}`);
      return nodeId === trial.client ? input.readerId : `${id}-${nodeId}`;
    };
    copied = kept.map(node => {
      const copy: FlowNode = { ...structuredClone(node), id: rename(node.id), z: id };
      if (Array.isArray(node.wires)) copy.wires = (node.wires as string[][]).map((port, index) => node.id === trial.client && index === 1 ? [controller] : port.map(rename));
      if (Array.isArray(node.scope)) copy.scope = (node.scope as string[]).map(rename);
      return copy;
    });
    const client = copied.find(node => node.id === input.readerId);
    if (client?.type !== 'function' || (client.wires as string[][]).length !== 2) throw new Error('模板读取状态机结构无效');
    watched = [];
  }

  const chain = trial.mode === 'chain';
  const config = { taskId: input.taskId, readerId: input.readerId, expiresAt: input.expiresAt,
    connectionId: watched[0] ?? input.readerId, triggerId: watched[1] ?? input.readerId,
    poll: chain ? CHAIN_TRIGGER : trial.poll, mode: trial.mode, aliases: [...new Set(points.map(point => point.alias))], settleMs: SETTLE_MS,
    softMs: trial.budgetMs(input.connection.parameters) + 2000, pointError: chain ? trial.pointError ?? '' : '' };
  const script = diagnosticControllerProgram({ config, readDurationMs: templateReadDurationMs(input.connection), readyInitially: true,
    prelude: PRELUDE, onStatus: chain ? '' : ON_STATUS, start: START, read: chain ? CHAIN_READ : READ, tick: TICK, onError: chain ? CHAIN_ON_ERROR : ON_ERROR });
  const http = (nodeId: string): FlowNode => ({ id: nodeId, z: id, type: 'http request', name: '试读回报', method: 'use', ret: 'obj', paytoqs: 'ignore', url: '', tls: '',
    persist: false, proxy: '', authType: '', senderr: true, headers: [], x: 1000, y: nodeId === claim ? 300 : 370, wires: [[controller]] });
  const flowNodes: FlowNode[] = [...copied,
    { id: `${id}-tick`, z: id, type: 'inject', name: '检查试读租约', props: [{ p: '_tleDiagnosticTick', v: 'true', vt: 'bool' }], repeat: '0.25', crontab: '', once: true, onceDelay: 0.1, x: 800, y: 100, wires: [[controller]] },
    // Only a state machine marks the end of its read with a status dot.
    ...(chain ? [] : [{ id: `${id}-status`, z: id, type: 'status', name: '读取结束状态', scope: [input.readerId], x: 800, y: 180, wires: [[controller]] }]),
    { id: controller, z: id, type: 'function', name: '模板单次试读', func: script, outputs: 3, timeout: 1, noerr: 0, initialize: diagnosticControllerInitial(true),
      finalize: 'delete globalThis.__tleDiagnosticState;', libs: [], x: 1000, y: 140, wires: [[claim], [input.readerId], [result]] },
    http(claim), http(result),
    { id: `${id}-errors`, z: id, type: 'catch', name: '读取与回报异常', scope: [input.readerId, ...watched, claim, result], uncaught: false, x: 800, y: 440, wires: [[controller]] }];
  const flow = { id, label: `${name} 临时单次试读`, disabled: false, info: `ThingLinks diagnostic ${input.taskId}. 截止后不再读取；Manager 负责清理专属连接。`, env: [], nodes: flowNodes, configs: [] };

  const target = (host: unknown, port: unknown) => `${String(host ?? '').trim().toLowerCase()}:${String(port ?? '').trim()}`;
  const udpPorts = new Set(copied.flatMap(node => node.type === 'udp in' ? [String(node.port)] : node.type === 'udp out' && node.outport ? [String(node.outport)] : []));
  const tcpTargets = new Set(copied.filter(node => node.type === 'tcp request').map(node => target(node.server, node.port)));
  const conflict = (code: DiagnosticFailureCode) => new DiagnosticError(code, DIAGNOSTIC_FAILURES[code], 409);
  /** Node-RED shares one socket per local UDP port and closes it with either node; a second device connection may evict the first. */
  const preflight = (existing: FlowNode[]) => {
    for (const node of existing) {
      if ((node.type === 'udp in' && udpPorts.has(String(node.port ?? '').trim())) || (node.type === 'udp out' && udpPorts.has(String(node.outport ?? '').trim()))) throw conflict('UDP_PORT_IN_USE');
      const remote = node.type === 'tcp request' ? target(node.server, node.port)
        : (node.type === 'tcp in' && node.server === 'client') || (node.type === 'tcp out' && node.beserver === 'client') ? target(node.host, node.port) : '';
      if (remote && tcpTargets.has(remote)) throw conflict('DEVICE_CONNECTED');
    }
  };
  return { flow, nodeIds: flowNodes.map(node => node.id), fingerprint: modbusDiagnosticFingerprint(flow), preflight };
}

/** "N 项读取失败：a；b 等" lists items by the label each state machine gives them; other texts stay whole. */
function failureItems(text: string): string[] {
  const list = /^\d+ [^：]{1,12}失败：(.+)$/s.exec(text);
  return list ? list[1]!.replace(/ 等$/, '').split('；').filter(Boolean) : [text];
}
/** An item names a point when its label is the point's source, or the resource the point reads a field from. */
function names(item: string, source: string): boolean {
  const label = /^[^ （]+/.exec(item)?.[0];
  return Boolean(label) && (label === source || source.startsWith(`${label}#`));
}

const scalar = (value: unknown): value is string | number | boolean => typeof value === 'boolean' || (typeof value === 'string' && value.length <= 4096)
  || (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));

export function templateDiagnosticResult(connection: TemplateDiagnosticConnection, body: Record<string, unknown>): SampleDiagnosticResult {
  const invalid = () => new DiagnosticError('INVALID_CALLBACK', '试读回报格式无效。');
  const { points, trial } = render(connection);
  const values = body.values, failures = body.failures ?? [];
  if (!plain(values) || Object.keys(values).some(key => !points.some(point => point.alias === key))) throw invalid();
  if (!Array.isArray(failures) || failures.length > MAX_FAILURES || failures.some(text => typeof text !== 'string' || text.length > MAX_FAILURE_TEXT)) throw invalid();
  const texts = (failures as string[]).map(text => text.replace(/^[A-Z0-9]+_(?:ERROR|END_CODE): /, ''));
  const items = texts.flatMap(failureItems);
  // A point the answer does not name individually carries the whole answer.
  const detail = (source: string) => {
    const own = items.filter(item => names(item, source));
    return (own.length ? own : texts).join('；').slice(0, MAX_FAILURE_TEXT);
  };
  const result = points.map((point, index): DiagnosticSampleValue => {
    const base = { source: point.source, dataType: point.dataType, pointIndex: index };
    if (Object.hasOwn(values, point.alias)) {
      const raw = values[point.alias];
      return scalar(raw) ? { ...base, raw, quality: 'good' } : { ...base, quality: 'bad', error: { code: 'type', detail: '返回值不是数值、布尔或文本' } };
    }
    if (trial.mode === 'chain') {
      // The chain's answer is complete: a point it lacks is missing on the device unless an error names it.
      const own = items.filter(item => names(item, point.source));
      return { ...base, quality: 'bad', error: own.length ? { code: 'device', detail: own.join('；').slice(0, MAX_FAILURE_TEXT) } : { code: 'address', detail: trial.missing } };
    }
    return failures.length ? { ...base, quality: 'bad', error: { code: 'device', detail: detail(point.source) } } : { ...base, quality: 'unread' };
  });
  return { points: result, durationMs: body.durationMs as number, summary: pointSummary(result) };
}
