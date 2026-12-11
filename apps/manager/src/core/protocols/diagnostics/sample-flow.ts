import type { FlowNode } from '../../flows/types.ts';
import type { SingleFlowConfig } from '../../flows/admin-client.ts';
import { s7ScalarAddress } from '../../flows/templates/industrial-address.ts';
import { controlledOpcuaRecipe } from '../../flows/templates/builtin/opcua-controlled.ts';
import { modbusDiagnosticFingerprint } from './modbus-flow.ts';
import { diagnosticControllerInitial, diagnosticControllerProgram } from './controller.ts';
import type { S7DiagnosticConnection, OpcuaDiagnosticConnection } from './types.ts';

export interface SampleFlowInput { taskId: string; readerId: string; expiresAt: number; protocol: 's7' | 'opcua'; connection: S7DiagnosticConnection | OpcuaDiagnosticConnection }
export function sampleReadDurationMs(protocol: 's7' | 'opcua', connection: S7DiagnosticConnection | OpcuaDiagnosticConnection): number {
  // Native S7 can split a variable table, and UA compatibility reads run serially.
  return connection.timeoutMs * connection.points.length + (protocol === 'opcua' ? 10000 : 2000);
}
const validValueProgram = `const valid=(value,type)=>{
 if(type==='boolean'||type==='Boolean')return typeof value==='boolean';
 if(type==='string'||type==='String')return typeof value==='string'&&value.length<=4096;
 if(typeof value!=='number'||!Number.isFinite(value)||(Number.isInteger(value)&&!Number.isSafeInteger(value)))return false;
 const range=({Int16:[-32768,32767],UInt16:[0,65535],Int32:[-2147483648,2147483647],UInt32:[0,4294967295]})[type];
 return range?Number.isInteger(value)&&value>=range[0]&&value<=range[1]:type!=='Float'||(Number.isFinite(Math.fround(value))&&(value===0||Math.fround(value)!==0));
};`;
export function buildSampleDiagnosticFlow(input: SampleFlowInput): { flow: SingleFlowConfig & { id: string }; nodeIds: string[]; fingerprint: string } {
  const id = `tld-${input.taskId}`, connectionId = `${id}-client`, controller = `${id}-control`, triggerId = `${id}-trigger`, claim = `${id}-claim`, result = `${id}-result`;
  const s7 = input.protocol === 's7', connection = input.connection;
  const config = { taskId: input.taskId, readerId: input.readerId, expiresAt: input.expiresAt, connectionId, triggerId,
    points: connection.points.map((point, index) => ({ ...point, alias: `raw_${index}`, rawType: s7 ? s7ScalarAddress(point.source).kind : point.dataType })) };
  let nodes: FlowNode[], configs: FlowNode[], start: string, read: string;
  if (s7) {
    const c = connection as S7DiagnosticConnection;
    configs = [{ id: connectionId, z: id, type: 's7 endpoint', name: '临时 S7 连接', transport: 'iso-on-tcp', address: c.host, port: c.port, rack: c.rack, slot: c.slot,
      connmode: 'rack-slot', localtsaphi: '01', localtsaplo: '00', remotetsaphi: '01', remotetsaplo: '00', adapter: '', busaddr: 2,
      cycletime: 0, timeout: c.timeoutMs, vartable: config.points.map(point => ({ name: point.alias, addr: point.source })) }];
    nodes = [{ id: input.readerId, z: id, type: 's7 in', name: 'S7 单次样本', endpoint: connectionId, mode: 'all', variable: '', diff: false, x: 750, y: 130, wires: [[controller]] },
      { id: triggerId, z: id, type: 's7 control', name: '仅触发一次读取', endpoint: connectionId, function: 'trigger', x: 740, y: 200, wires: [[]] }];
    start = 'return [null,{payload:true,_tleDiagnostic:readMarker()},null];';
    read = `if(!msg.payload||typeof msg.payload!=='object'||Array.isArray(msg.payload))return null;
const values=config.points.map(p=>({source:p.source,dataType:p.dataType,raw:msg.payload[p.alias],quality:'good'}));
if(Object.keys(msg.payload).length!==config.points.length||config.points.some(p=>!valid(msg.payload[p.alias],p.rawType)))return report({errorCode:'INVALID_RESPONSE'});
return report({points:values});`;
  } else {
    const c = connection as OpcuaDiagnosticConnection;
    if (c.driver === 'tier0') {
      const source = controlledOpcuaRecipe.build({ ...c, interval: 60, nodeId: 'diagnostic', serviceCode: 'diagnostic', points: c.points.map((point, index) => ({ ...point, property: `sample_${index}`, scale: 1, offset: 0 })) });
      configs = [{ ...source.find(node => node.type === 'tier0-opcua-connection')!, id: connectionId, z: id, name: '临时安全 OPC UA 连接', connectivityCheckInterval: 0, allowParallelSession: true }];
      nodes = [{ ...source.find(node => node.type === 'tier0-opcua-read')!, id: input.readerId, z: id, connection: connectionId,
        pointList: JSON.stringify(config.points.map(point => ({ nodeId: point.source, alias: point.alias }))), wires: [[controller]] }];
      start = 'return [null,{payload:true,_tleDiagnostic:readMarker()},null];';
      read = `if(!matched||marker.kind!=='read'||marker.leaseToken!==state.leaseToken)return null;
if(msg.error)return report({errorCode:'READ_FAILED'});
if(!Array.isArray(msg.payload)||msg.payload.length!==config.points.length||!msg.opcua||msg.opcua.operation!=='read'||msg.opcua.total!==config.points.length||msg.opcua.good!==config.points.length||msg.opcua.resultDetail!=='compact')return report({errorCode:'INVALID_RESPONSE'});
const seen=new Set(),values=[];
for(const p of config.points){const rows=msg.payload.filter(row=>row&&row.nodeId===p.source&&row.alias===p.alias);if(rows.length!==1||rows[0].statusCode!=='Good'||!valid(rows[0].value,p.rawType))return report({errorCode:'INVALID_RESPONSE'});seen.add(p.alias);values.push({source:p.source,dataType:p.dataType,raw:rows[0].value,quality:'good'});}
return report({points:values});`;
    } else {
      configs = [{ id: connectionId, z: id, type: 'OpcUa-Endpoint', name: '临时匿名 OPC UA 连接', endpoint: c.endpoint, secpol: 'None', secmode: 'None', none: true, login: false, usercert: false }];
      nodes = [{ id: input.readerId, z: id, type: 'OpcUa-Client', name: 'OPC UA 单次样本', endpoint: connectionId, action: 'read', time: 1, timeUnit: 's', deadbandtype: 'a', deadbandvalue: 0, certificate: 'n', localfile: '', localkeyfile: '', securitymode: 'None', securitypolicy: 'None', useTransport: false, maxChunkCount: 1, maxMessageSize: 8192, receiveBufferSize: 8192, sendBufferSize: 8192, setstatusandtime: true, keepsessionalive: false, x: 750, y: 150, wires: [[controller], [], []] }];
      start = "state.index=0;state.values=[];return [null,{topic:config.points[0].source+';datatype='+config.points[0].dataType,payload:'',_tleDiagnostic:{...readMarker(),index:0}},null];";
      read = `if(!matched||marker.kind!=='read'||marker.leaseToken!==state.leaseToken||marker.index!==state.index)return null;
const p=config.points[state.index];
if(msg.error)return report({errorCode:'READ_FAILED'});
if(msg.topic!==p.source||!msg.statusCode||typeof msg.statusCode.value!=='number')return report({errorCode:'INVALID_RESPONSE'});
// 单点 Bad/Uncertain 记在该点上，继续读下一个；值与点表类型不符同样只影响该点
if(msg.statusCode.value!==0)state.values.push({source:p.source,dataType:p.dataType,quality:'bad',status:String(msg.statusCode.name||'Bad').slice(0,120)});
else if(!valid(msg.payload,p.rawType))state.values.push({source:p.source,dataType:p.dataType,quality:'bad',status:'BadTypeMismatch'});
else state.values.push({source:p.source,dataType:p.dataType,raw:msg.payload,quality:'good'});
state.index++;
if(state.index===config.points.length)return report({points:state.values});
const next=config.points[state.index];return [null,{topic:next.source+';datatype='+next.dataType,payload:'',_tleDiagnostic:{...readMarker(),index:state.index}},null];`;
    }
  }
  // nodes7 一个点出错就整组失败，但错误文案带出错的请求范围；交给 Manager 落到具体点位
  const onError = s7 ? `const rejected=/Area \\[(\\d{1,3})\\] DB \\[(\\d{1,5}|undefined)\\] Addr \\[(\\d{1,8})\\] Len \\[(\\d{1,6})\\]: "([^"]{1,64})"/.exec(String(msg.error.message||''));
if(rejected)return report({rejected:{area:Number(rejected[1]),db:rejected[2],address:Number(rejected[3]),length:Number(rejected[4]),reason:rejected[5]}});` : '';
  const script = diagnosticControllerProgram({ config, readDurationMs: sampleReadDurationMs(input.protocol, connection), readyInitially: !s7, prelude: validValueProgram, onError,
    onStatus: s7 ? "if(msg.status.source?.id===config.readerId)state.ready=msg.status.fill==='green'&&msg.status.shape==='dot';" : '', start, read });
  const http = (nodeId: string): FlowNode => ({ id: nodeId, z: id, type: 'http request', name: '试读回报', method: 'use', ret: 'obj', paytoqs: 'ignore', url: '', tls: '', persist: false, proxy: '', authType: '', senderr: true, headers: [], x: 450, y: nodeId === claim ? 300 : 370, wires: [[controller]] });
  nodes.push({ id: `${id}-tick`, z: id, type: 'inject', name: '检查试读租约', props: [{ p: '_tleDiagnosticTick', v: 'true', vt: 'bool' }], repeat: '0.25', crontab: '', once: true, onceDelay: 0.1, x: 150, y: 100, wires: [[controller]] },
    { id: `${id}-status`, z: id, type: 'status', scope: [input.readerId], x: 150, y: 180, wires: [[controller]] },
    { id: controller, z: id, type: 'function', name: '受限单次样本试读', func: script, outputs: 3, timeout: 1, noerr: 0, initialize: diagnosticControllerInitial(!s7), finalize: 'delete globalThis.__tleDiagnosticState;', libs: [], x: 450, y: 140, wires: [[claim], [s7 ? triggerId : input.readerId], [result]] },
    http(claim), http(result), { id: `${id}-errors`, z: id, type: 'catch', scope: [input.readerId, connectionId, ...(s7 ? [triggerId] : []), claim, result], uncaught: false, x: 450, y: 440, wires: [[controller]] });
  const flow = { id, label: `${s7 ? 'S7' : 'OPC UA'} 临时单次试读`, disabled: false, info: `ThingLinks diagnostic ${input.taskId}. 截止后不再读取；Manager 负责清理专属连接。`, env: [], nodes, configs };
  return { flow, nodeIds: [...nodes, ...configs].map(node => node.id), fingerprint: modbusDiagnosticFingerprint(flow) };
}
