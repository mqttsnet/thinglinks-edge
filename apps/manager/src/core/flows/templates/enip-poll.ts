import { TemplateError } from '../types.ts';
import { FLOAT32_DECIMAL } from './float32.ts';
import type { EnipController, EnipPlan, EnipRead } from './enip-address.ts';

const le16 = (value: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b.toString('hex'); };

/** Multiple Service Packet (0x0A) to the Message Router: one Read Tag (0x4C, one element) per tag path. */
export function enipMultipleService(paths: string[]): string {
  const requests = paths.map(path => `4c${(path.length / 4).toString(16).padStart(2, '0')}${path}0100`);
  let offset = 2 + requests.length * 2;
  const offsets = requests.map(request => { const at = offset; offset += request.length / 2; return le16(at); });
  return `0a0220022401${le16(requests.length)}${offsets.join('')}${requests.join('')}`;
}

/**
 * Unconnected Send (0x52) to the Connection Manager, routed out of the communication module's
 * backplane port 1 to the controller's slot. Ticks of 1024 ms, at least one and at most 255.
 */
export function enipUnconnectedSend(message: string, slot: number, timeoutMs: number): string {
  const size = message.length / 2, ticks = Math.min(255, Math.max(1, Math.ceil(timeoutMs / 1024)));
  return `5202200624010a${ticks.toString(16).padStart(2, '0')}${le16(size)}${message}${size % 2 ? '00' : ''}0100` + `01${slot.toString(16).padStart(2, '0')}`;
}

/** SendRRData command data: interface handle 0, timeout 0, a Null Address item and an Unconnected Data item. */
export function enipSendRRData(cip: string): string {
  return `00000000` + `0000` + `0200` + `00000000` + `b200${le16(cip.length / 2)}${cip}`;
}

export interface EnipConnection { controller: EnipController; slot: number; timeoutMs: number }
export interface EnipBatch { reads: EnipRead[]; data: string }

/** Logix unconnected messages carry about 500 bytes each way; leave room for the routing wrapper. */
const MAX_BATCH_READS = 20, REQUEST_LIMIT = 480, REPLY_LIMIT = 480;
const requestBytes = (read: EnipRead) => 2 + 2 + read.path.length / 2 + 2;
/** Reply size is unknown before reading: a Logix STRING takes 2 + 88 bytes, any atomic type at most 8. */
const replyBytes = (read: EnipRead) => 2 + 6 + 2 + (read.outputs.some(output => output.as === 'string') ? 90 : 8);

function connection(config: EnipConnection): EnipConnection {
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 60000) throw new TemplateError('读取超时应为 100–60000 毫秒');
  if (!Number.isSafeInteger(config.slot) || config.slot < 0 || config.slot > 16) throw new TemplateError('控制器槽号应为 0–16 的整数');
  return config;
}

export function enipBatches(plan: Pick<EnipPlan, 'reads'>, config: EnipConnection): EnipBatch[] {
  const { controller, slot, timeoutMs } = connection(config);
  const groups: EnipRead[][] = [];
  let group: EnipRead[] = [], request = 8, reply = 6;
  for (const read of plan.reads) {
    if (group.length && (group.length >= MAX_BATCH_READS || request + requestBytes(read) > REQUEST_LIMIT || reply + replyBytes(read) > REPLY_LIMIT)) {
      groups.push(group); group = []; request = 8; reply = 6;
    }
    group.push(read); request += requestBytes(read); reply += replyBytes(read);
  }
  if (group.length) groups.push(group);
  return groups.map(reads => {
    const msp = enipMultipleService(reads.map(read => read.path));
    return { reads, data: enipSendRRData(controller === 'micro800' ? msp : enipUnconnectedSend(msp, slot, timeoutMs)) };
  });
}

/** Registering the session and every batch each wait at most one timeout. */
export function enipRoundBudgetMs(plan: Pick<EnipPlan, 'reads'>, config: EnipConnection): number {
  return (enipBatches(plan, config).length + 1) * config.timeoutMs;
}

/**
 * One request in flight over a persistent TCP connection: RegisterSession once, then one SendRRData per
 * batch. Replies are reassembled from the stream and matched by the sender context. A tag the controller
 * rejects fails only its rows; transport faults carry stable ENIP_* prefixes for presence and reset the
 * connection, which also drops the session.
 */
const PROGRAM = `const state=globalThis.__tleEnipPoll;
if(!state)return null;
const stop=()=>{if(state.timer!==undefined){clearTimeout(state.timer);state.timer=undefined;}};
const hex2=n=>'0x'+n.toString(16).toUpperCase().padStart(2,'0');
const hex4=n=>'0x'+n.toString(16).toUpperCase().padStart(4,'0');
const statusText=(general,ext)=>'状态 '+hex2(general)+(ext===undefined?'':'/'+hex4(ext));
const fail=(code,text)=>{
 stop();state.round=null;state.rx=null;state.session=0;
 node.status({fill:'red',shape:'ring',text:text.slice(0,60)});
 node.error(code+': '+text,{_tleEnipFailure:code});
 // After the controller closes the connection the native node holds no socket until the next request.
 return state.closed?null:[{reset:true},null];
};
const send=(command,data,label)=>{
 const round=state.round;
 state.closed=false;
 round.seq=(++state.sequence)>>>0;round.command=command;
 const run=state.run,seq=round.seq;
 stop();
 state.timer=setTimeout(()=>{
  const current=globalThis.__tleEnipPoll;
  if(current!==state||state.run!==run||!state.round||state.round.seq!==seq)return;
  const out=fail('ENIP_TIMEOUT',label+' 在 '+plc.timeoutMs+' 毫秒内无应答');
  if(out)node.send(out);
 },plc.timeoutMs);
 const head=Buffer.alloc(24);
 head.writeUInt16LE(command,0);head.writeUInt16LE(data.length,2);head.writeUInt32LE(state.session>>>0,4);
 head.writeUInt32LE(seq,12);head.write('tle',16,'latin1');
 return {payload:Buffer.concat([head,data]),_tleEnipRequest:{run,seq}};
};
const register=()=>send(0x65,Buffer.from('01000000','hex'),'注册会话');
const read=()=>send(0x6f,Buffer.from(plc.batches[state.round.index].data,'hex'),'第 '+(state.round.index+1)+' 批标签');
const finish=()=>{
 const round=state.round;
 stop();state.round=null;
 if(round.failures.length)node.error('ENIP_ERROR: '+round.failures.length+' 个标签读取失败：'+round.failures.join('；'),{_tleEnipFailure:'ENIP_ERROR'});
 node.status(round.failures.length?{fill:'yellow',shape:'dot',text:round.failures.length+' 个标签失败'}:{fill:'green',shape:'dot',text:'采集成功'});
 return Object.keys(round.values).length?[null,{payload:round.values}]:null;
};
const EXTENDED={0x2104:'起始偏移超出数据范围',0x2105:'数组下标超出范围',0x2107:'数据类型与标签不符'};
const reason=(general,ext)=>general===0x04?'标签不存在或路径无效':general===0x05?'标签不存在（路径目标未知）'
 :general===0x06?'数据过长，不能读取整个数组或大型结构体':general===0x08?'设备不支持读取标签服务':general===0x0f?'无访问权限'
 :general===0x13?'请求数据不足':general===0x26?'路径长度无效':general===0xff&&EXTENDED[ext]?EXTENDED[ext]:'读取失败';
const ROUTE={0x0204:'目标无应答',0x0311:'端口不存在',0x0312:'该槽号上没有模块',0x0315:'路由路径无效'};
const SIZES={0xc1:1,0xc2:1,0xc3:2,0xc4:4,0xc5:8,0xc6:1,0xc7:2,0xc8:4,0xc9:8,0xca:4,0xcb:8,0xd1:1,0xd2:2,0xd3:4,0xd4:8};
const decode=(tag,type,data)=>{
 if(type===0x02a0){
  if(data.length<2)return '应答数据不完整';
  const handle=data.readUInt16LE(0),body=data.subarray(2);
  // Handle 0x0FCE is the predefined Logix STRING: DINT LEN followed by SINT[82].
  if(handle!==0x0fce)return '结构体（句柄 '+hex4(handle)+'）不能直接读取，请改为读取其原子成员，如 '+tag+'.成员名';
  if(body.length<4)return '应答数据不完整';
  const length=body.readInt32LE(0);
  if(length<0||length>body.length-4)return '字符串长度无效';
  return {text:body.subarray(4,4+length).toString('latin1')};
 }
 if(type===0xda){if(!data.length||data[0]>data.length-1)return '字符串长度无效';return {text:data.subarray(1,1+data[0]).toString('latin1')};}
 if(type===0xd0){if(data.length<2||data.readUInt16LE(0)>data.length-2)return '字符串长度无效';return {text:data.subarray(2,2+data.readUInt16LE(0)).toString('latin1')};}
 const size=SIZES[type];
 if(!size)return '数据类型 '+hex4(type)+' 暂不支持';
 if(data.length<size)return '应答数据不完整';
 const raw=data.subarray(0,size);
 if(type===0xc1)return {value:raw[0]!==0,raw,bits:false};
 if(type===0xca||type===0xcb){
  const value=type===0xca?raw.readFloatLE(0):raw.readDoubleLE(0);
  if(!Number.isFinite(value))return '数值不是有限数（NaN 或无穷大）';
  return {value:type===0xca?float32Decimal(value):value,raw,bits:false};
 }
 if(size===8){const big=type===0xc5?raw.readBigInt64LE(0):raw.readBigUInt64LE(0);return {value:Number(big),big:big.toString(),raw,bits:true};}
 const value=type===0xc2?raw.readInt8(0):type===0xc3?raw.readInt16LE(0):type===0xc4?raw.readInt32LE(0)
  :size===1?raw.readUInt8(0):size===2?raw.readUInt16LE(0):raw.readUInt32LE(0);
 return {value,raw,bits:true};
};
const collect=(item,reply)=>{
 const round=state.round,problems=[];
 const problem=text=>{if(!problems.includes(text))problems.push(text);};
 if(reply.length<4||reply[0]!==0xcc)problem('应答格式无效');
 else if(reply[2]!==0){
  const general=reply[2],ext=reply[3]&&reply.length>=6?reply.readUInt16LE(4):undefined;
  problem(reason(general,ext)+'（'+statusText(general,ext)+'）');
 } else {
  const body=reply.subarray(4+reply[3]*2);
  const type=body.length<2?0:body.readUInt16LE(0);
  const result=body.length<2?'应答数据不完整':decode(item.tag,type,body.subarray(2));
  if(typeof result==='string')problem(result);
  else for(const output of item.outputs){
   // Logix has no DWORD tags: 0xD3 is a BOOL array, returned in 32-bit groups indexed by group, not by bit.
   if(type===0xd3&&plc.logix&&output.bit===null){problem('BOOL 数组按 32 位分组返回：第 n 个元素请写成 名称[n÷32 取整].(n÷32 的余数)，如 Flags[37] 写成 Flags[1].5');continue;}
   if(result.text!==undefined){
    if(output.as!=='string'||output.bit!==null)problem('字符串标签只能映射为字符串类型');
    else round.values[output.alias]=result.text;
   } else if(output.bit!==null){
    if(!result.bits)problem('不是整数，不能按位读取');
    else if(output.bit>=result.raw.length*8)problem('位号 '+output.bit+' 超出 '+result.raw.length*8+' 位整数范围');
    else {const on=((result.raw[output.bit>>3]>>(output.bit&7))&1)===1;round.values[output.alias]=output.as==='number'?(on?1:0):on;}
   } else if(output.as==='string'){
    round.values[output.alias]=result.big!==undefined?result.big:String(result.value);
   } else if(result.big!==undefined&&!Number.isSafeInteger(result.value)){
    problem('64 位整数超出安全整数范围，请映射为字符串类型');
   } else if(output.as==='boolean'){
    round.values[output.alias]=typeof result.value==='boolean'?result.value:result.value!==0;
   } else round.values[output.alias]=typeof result.value==='boolean'?(result.value?1:0):result.value;
  }
 }
 for(const text of problems)round.failures.push(item.tag+' '+text);
};
const answer=frame=>{
 const round=state.round;
 if(frame.readUInt32LE(12)!==round.seq)return null;
 const command=frame.readUInt16LE(0),status=frame.readUInt32LE(8);
 if(command!==round.command)return fail('ENIP_RESPONSE','应答命令 '+hex4(command)+' 与请求不符');
 if(command===0x65){
  if(status!==0)return fail('ENIP_RESPONSE','注册会话被拒绝（封装状态 '+hex2(status)+'）');
  const session=frame.readUInt32LE(4);
  if(!session)return fail('ENIP_RESPONSE','设备未分配会话句柄');
  state.session=session;
  return [read(),null];
 }
 if(status===0x64){
  // The controller forgot the session (it restarted, or dropped an idle connection unnoticed): register once more.
  if(!round.renewed){round.renewed=true;state.session=0;return [register(),null];}
  return fail('ENIP_RESPONSE','会话已失效（封装状态 0x64），下一周期重新建立连接');
 }
 if(status!==0)return fail('ENIP_RESPONSE','设备拒绝了请求（封装状态 '+hex2(status)+'）');
 const body=frame.subarray(24);
 let cip=null;
 if(body.length>=8)for(let i=0,at=8,count=body.readUInt16LE(6);i<count&&at+4<=body.length;i++){
  const type=body.readUInt16LE(at),length=body.readUInt16LE(at+2);
  if(type===0xb2)cip=body.subarray(at+4,at+4+length);
  at+=4+length;
 }
 if(!cip||cip.length<4)return fail('ENIP_RESPONSE','应答缺少 CIP 数据');
 const service=cip[0],general=cip[2],words=cip[3],ext=words&&cip.length>=6?cip.readUInt16LE(4):undefined;
 if(service===0xd2&&general===0x08)return fail('ENIP_RESPONSE','设备不支持经槽号路由（'+statusText(general,ext)+'）；Micro800 请把控制器类型选为 Micro800');
 if(service===0xd2)return fail('ENIP_RESPONSE','路由到控制器失败（'+(ROUTE[ext]||'路由失败')+'，'+statusText(general,ext)+'），请核对控制器所在槽号与通信模块状态');
 if(service!==0x8a)return fail('ENIP_RESPONSE','应答服务 '+hex2(service)+' 不是批量读取应答');
 if(general!==0&&general!==0x1e)return fail('ENIP_RESPONSE','批量读取被拒绝（'+reason(general,ext)+'，'+statusText(general,ext)+'），请确认设备是 Logix 或 Micro800 控制器');
 const data=cip.subarray(4+words*2),batch=plc.batches[round.index];
 if(data.length<2||data.readUInt16LE(0)!==batch.reads.length||data.length<2+batch.reads.length*2)return fail('ENIP_RESPONSE','批量读取应答的条数与请求不符');
 for(let i=0;i<batch.reads.length;i++){
  const start=data.readUInt16LE(2+i*2),end=i+1<batch.reads.length?data.readUInt16LE(4+i*2):data.length;
  collect(batch.reads[i],data.subarray(start,Math.max(start,end)));
 }
 round.index++;
 return round.index<plc.batches.length?[read(),null]:finish();
};
if(msg.status&&typeof msg.status==='object'){
 // tcp request shows a grey ring when the controller ends the connection: fail now instead of waiting for the timeout.
 const status=msg.status,source=status.source;
 if(!source||source.type!=='tcp request'||status.fill!=='grey'||status.shape!=='ring')return null;
 state.closed=true;state.session=0;
 return state.round?fail('ENIP_CONNECT_FAILED','控制器关闭了连接'):null;
}
if(msg._tleEnipPoll===true){
 if(state.round){state.skipped++;return null;}
 state.round={index:0,values:{},failures:[],seq:0,command:0,renewed:false};state.rx=null;
 return [state.session?read():register(),null];
}
if(msg.error){
 if(!state.round)return null;
 return fail('ENIP_CONNECT_FAILED',String(msg.error.message||'连接失败').slice(0,200));
}
if(!Buffer.isBuffer(msg.payload))return null;
if(!state.round){state.rx=null;return null;}
state.rx=state.rx?Buffer.concat([state.rx,msg.payload]):msg.payload;
for(;;){
 const rx=state.rx;
 if(!rx||rx.length<4)return null;
 const command=rx.readUInt16LE(0),length=rx.readUInt16LE(2);
 if(![0x04,0x63,0x64,0x65,0x66,0x6f,0x70].includes(command)||length>4096)return fail('ENIP_RESPONSE','应答不是 EtherNet/IP 封装，请确认端口连接的是 EtherNet/IP 设备（标准端口 44818）');
 if(rx.length<24+length)return null;
 state.rx=rx.length>24+length?rx.subarray(24+length):null;
 const result=answer(rx.subarray(0,24+length));
 if(result||!state.round||!state.rx)return result;
}`;

export function enipPollScript(config: { timeoutMs: number; batches: EnipBatch[]; controller?: EnipController }): string {
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 60000) throw new TemplateError('读取超时应为 100–60000 毫秒');
  if (!config.batches.length) throw new TemplateError('请至少配置一个标签');
  const plc = { timeoutMs: config.timeoutMs, logix: (config.controller ?? 'logix') === 'logix',
    batches: config.batches.map(batch => ({ data: batch.data, reads: batch.reads.map(read => ({ tag: read.tag, outputs: read.outputs })) })) };
  return `const plc=${JSON.stringify(plc)};\n${FLOAT32_DECIMAL}\n${PROGRAM}`;
}

export const ENIP_POLL_INITIALIZE = `const previous=globalThis.__tleEnipPoll;if(previous&&previous.timer!==undefined)clearTimeout(previous.timer);globalThis.__tleEnipPoll={run:String(Date.now())+':'+Math.random().toString(16).slice(2),sequence:0,round:null,rx:null,skipped:0,closed:false,session:0,timer:undefined};`;
export const ENIP_POLL_FINALIZE = `const current=globalThis.__tleEnipPoll;if(current&&current.timer!==undefined)clearTimeout(current.timer);delete globalThis.__tleEnipPoll;`;
