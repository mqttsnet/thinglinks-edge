import { TemplateError } from '../types.ts';
import type { PlcBlock, PlcFamily } from './plc-address.ts';
import { FLOAT32_DECIMAL } from './float32.ts';

/** MC 3E binary batch read in word units (command 0401, subcommand 0000) to the connected station's own CPU. */
export function mcReadFrame(block: PlcBlock, timeoutMs: number): string {
  const frame = Buffer.alloc(21);
  frame.writeUInt16BE(0x5000, 0); // subheader
  frame[2] = 0x00; frame[3] = 0xff; frame.writeUInt16LE(0x03ff, 4); frame[6] = 0x00; // network, PC, I/O, station
  frame.writeUInt16LE(12, 7); // request data length after this field
  frame.writeUInt16LE(Math.min(0xffff, Math.max(1, Math.floor(timeoutMs / 250))), 9); // monitoring timer, 250 ms units
  frame.writeUInt16LE(0x0401, 11); frame.writeUInt16LE(0x0000, 13);
  frame.writeUIntLE(block.bitDevice ? block.start * 16 : block.start, 15, 3);
  frame[18] = block.code;
  frame.writeUInt16LE(block.words, 19);
  return frame.toString('hex');
}

export interface FinsNodeAddress { dna: number; da1: number; da2: number; sna: number; sa1: number; sa2: number }

/** FINS 0101 memory area read; byte 9 (SID) is filled per request at runtime. */
export function finsReadFrame(block: PlcBlock, node: FinsNodeAddress): string {
  const frame = Buffer.alloc(18);
  frame[0] = 0x80; frame[1] = 0x00; frame[2] = 0x02;
  frame[3] = node.dna; frame[4] = node.da1; frame[5] = node.da2; frame[6] = node.sna; frame[7] = node.sa1; frame[8] = node.sa2;
  frame.writeUInt16BE(0x0101, 10);
  frame[12] = block.code; frame.writeUInt16BE(block.start, 13); frame[15] = 0x00;
  frame.writeUInt16BE(block.words, 16);
  return frame.toString('hex');
}

export interface PlcPollConfig {
  family: PlcFamily;
  host: string;
  timeoutMs: number;
  blocks: (PlcBlock & { frame: string; label: string })[];
}

/**
 * One request in flight. MC replies are reassembled from a persistent TCP stream by their length field;
 * FINS replies are datagrams matched by source address and SID. Failures carry stable PLC_* prefixes for presence.
 */
const PROGRAM = `const state=globalThis.__tlePlcPoll;
if(!state)return null;
const stop=()=>{if(state.timer!==undefined){clearTimeout(state.timer);state.timer=undefined;}};
const fail=(code,text,reset)=>{
 stop();state.round=null;state.rx=null;
 node.status({fill:'red',shape:'ring',text:text.slice(0,60)});
 node.error(code+': '+text,{_tlePlcFailure:code});
 // After a device-side close the native node holds no socket until the next request; resetting it then would throw.
 return reset&&plc.family==='mc'&&!state.closed?[{reset:true},null]:null;
};
const request=()=>{
 const round=state.round,block=plc.blocks[round.index],frame=Buffer.from(block.frame,'hex');
 if(plc.family==='fins'){state.sid=state.sid%255+1;frame[9]=state.sid;round.sid=state.sid;}
 state.closed=false;
 round.seq=++state.sequence;
 const run=state.run,seq=round.seq;
 stop();
 state.timer=setTimeout(()=>{
  const current=globalThis.__tlePlcPoll;
  if(current!==state||state.run!==run||!state.round||state.round.seq!==seq)return;
  const out=fail('PLC_TIMEOUT','读取块 '+block.label+' 在 '+plc.timeoutMs+' 毫秒内无应答',true);
  if(out)node.send(out);
 },plc.timeoutMs);
 return {payload:frame,_tlePlcRequest:{run,seq}};
};
const decode=(block,data,values)=>{
 const le=plc.family==='mc';
 const u16=offset=>le?data.readUInt16LE(offset*2):data.readUInt16BE(offset*2);
 const pair=offset=>{const at=offset*2;return le?data.subarray(at,at+4):Buffer.from([data[at+2],data[at+3],data[at],data[at+1]]);};
 for(const read of block.reads){
  let value;
  if(read.type==='BIT')value=((u16(read.offset)>>read.bit)&1)===1;
  else if(read.type==='UINT')value=u16(read.offset);
  else if(read.type==='INT')value=le?data.readInt16LE(read.offset*2):data.readInt16BE(read.offset*2);
  else if(read.type==='STR'){const bytes=data.subarray(read.offset*2,read.offset*2+read.length),end=bytes.indexOf(0);value=(end<0?bytes:bytes.subarray(0,end)).toString('latin1');}
  else{
   const bytes=pair(read.offset);
   value=read.type==='DINT'?(le?bytes.readInt32LE(0):bytes.readInt32BE(0)):read.type==='UDINT'?(le?bytes.readUInt32LE(0):bytes.readUInt32BE(0)):(le?bytes.readFloatLE(0):bytes.readFloatBE(0));
   if(!Number.isFinite(value))continue;
   if(read.type==='REAL')value=float32Decimal(value);
  }
  values[read.alias]=value;
 }
};
const handle=(end,data)=>{
 const round=state.round,block=plc.blocks[round.index];
 if(end!==0){
  round.failed++;
  node.error('PLC_END_CODE: 读取块 '+block.label+' 返回结束代码 0x'+end.toString(16).toUpperCase().padStart(4,'0'),{_tlePlcFailure:'PLC_END_CODE'});
 }else{
  if(data.length!==block.words*2)return fail('PLC_RESPONSE','读取块 '+block.label+' 应答长度 '+data.length+' 字节，应为 '+block.words*2,true);
  decode(block,data,round.values);
 }
 round.index++;
 if(round.index<plc.blocks.length)return [request(),null];
 stop();state.round=null;
 const count=Object.keys(round.values).length;
 node.status(round.failed?{fill:'yellow',shape:'dot',text:round.failed+' 个读取块失败'}:{fill:'green',shape:'dot',text:'采集成功'});
 return count?[null,{payload:round.values}]:null;
};
if(msg.status&&typeof msg.status==='object'){
 // tcp request shows a grey ring when the device ends the connection: fail now instead of waiting for the timeout.
 const status=msg.status,source=status.source;
 if(plc.family!=='mc'||!source||source.type!=='tcp request'||status.fill!=='grey'||status.shape!=='ring')return null;
 state.closed=true;
 return state.round?fail('PLC_CONNECT_FAILED','设备关闭了连接',true):null;
}
if(msg._tlePlcPoll===true){
 if(state.round){state.skipped++;return null;}
 state.round={index:0,values:{},failed:0};
 return [request(),null];
}
if(msg.error){
 // The native socket closed or failed; an idle connection reconnects on the next poll.
 if(!state.round)return null;
 return fail('PLC_CONNECT_FAILED',String(msg.error.message||'连接失败').slice(0,200),true);
}
if(!Buffer.isBuffer(msg.payload))return null;
if(plc.family==='fins'){
 const frame=msg.payload,round=state.round;
 if(!round||frame.length<14||(plc.host&&msg.ip!==plc.host))return null;
 if((frame[0]&0x40)===0||frame[10]!==0x01||frame[11]!==0x01||frame[9]!==round.sid)return null;
 return handle(((frame[12]&0x7f)<<8)|(frame[13]&0x3f),frame.subarray(14));
}
if(!state.round){state.rx=null;return null;}
state.rx=state.rx?Buffer.concat([state.rx,msg.payload]):msg.payload;
if(state.rx.length>4096)return fail('PLC_RESPONSE','应答超长，请确认端口为 MC 3E 二进制协议',true);
if(state.rx[0]!==0xd0||(state.rx.length>1&&state.rx[1]!==0x00))return fail('PLC_RESPONSE','应答不是 MC 3E 二进制帧，请确认 PLC 端口按二进制通信配置',true);
if(state.rx.length<11)return null;
const total=9+state.rx.readUInt16LE(7);
if(total<11)return fail('PLC_RESPONSE','MC 应答长度字段无效',true);
if(state.rx.length<total)return null;
if(state.rx.length>total)return fail('PLC_RESPONSE','收到多余的 MC 应答数据',true);
const frame=state.rx;state.rx=null;
return handle(frame.readUInt16LE(9),frame.subarray(11));`;

export function plcPollScript(config: PlcPollConfig): string {
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 60000) throw new TemplateError('读取超时应为 100–60000 毫秒');
  if (!config.blocks.length) throw new TemplateError('请至少配置一个点位');
  return `const plc=${JSON.stringify(config)};\n${FLOAT32_DECIMAL}\n${PROGRAM}`;
}

export const PLC_POLL_INITIALIZE = `const previous=globalThis.__tlePlcPoll;if(previous&&previous.timer!==undefined)clearTimeout(previous.timer);globalThis.__tlePlcPoll={run:String(Date.now())+':'+Math.random().toString(16).slice(2),sequence:0,sid:0,round:null,rx:null,skipped:0,closed:false,timer:undefined};`;
export const PLC_POLL_FINALIZE = `const current=globalThis.__tlePlcPoll;if(current&&current.timer!==undefined)clearTimeout(current.timer);delete globalThis.__tlePlcPoll;`;

/** Worst case for one round: every block waits for its own timeout. */
export function plcRoundBudgetMs(blocks: number, timeoutMs: number): number {
  return blocks * timeoutMs;
}
