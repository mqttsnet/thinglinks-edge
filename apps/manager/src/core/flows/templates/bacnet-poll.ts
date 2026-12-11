import { TemplateError } from '../types.ts';
import type { BacnetPlan } from './bacnet-address.ts';
import { FLOAT32_DECIMAL } from './float32.ts';

/** Unsigned in the fewest big-endian octets, as BACnet encodes unsigned and enumerated values. */
function unsigned(value: number): number[] {
  const bytes: number[] = [];
  do { bytes.unshift(value % 256); value = Math.floor(value / 256); } while (value > 0);
  return bytes;
}
const contextTag = (tag: number, bytes: number[]) => [(tag << 4) | 0x08 | bytes.length, ...bytes];
const objectId = (oid: number) => contextTag(0, [oid >>> 24, (oid >>> 16) & 0xff, (oid >>> 8) & 0xff, oid & 0xff]);

/** ReadPropertyMultiple request: one read-access specification per run of consecutive refs on the same object. */
export function rpmServiceData(refs: { oid: number; property: number }[]): string {
  const bytes: number[] = [];
  for (let at = 0; at < refs.length;) {
    const oid = refs[at]!.oid;
    bytes.push(...objectId(oid), 0x1e);
    for (; at < refs.length && refs[at]!.oid === oid; at++) bytes.push(...contextTag(0, unsigned(refs[at]!.property)));
    bytes.push(0x1f);
  }
  return Buffer.from(bytes).toString('hex');
}

/** ReadProperty request without an array index. */
export function rpServiceData(ref: { oid: number; property: number }): string {
  return Buffer.from([...objectId(ref.oid), ...contextTag(1, unsigned(ref.property))]).toString('hex');
}

export interface BacnetPollRequest { label: string; rpm: string; refs: { oid: number; property: number; label: string; aliases: string[]; rp: string }[] }
export interface BacnetPollConfig { host: string; timeoutMs: number; requests: BacnetPollRequest[] }

export function bacnetRequests(plan: BacnetPlan): BacnetPollRequest[] {
  return plan.requests.map(request => ({ label: request.label, rpm: rpmServiceData(request.refs),
    refs: request.refs.map(ref => ({ ...ref, rp: rpServiceData(ref) })) }));
}

/**
 * Confirmed requests go out one at a time over BACnet/IP (BVLC Original-Unicast-NPDU) and replies are matched by source
 * address and invoke ID. A device that refuses ReadPropertyMultiple for a request is read property by property instead.
 * Transport failures carry stable BACNET_* prefixes for presence; BACNET_ERROR means the device answered.
 */
const PROGRAM = `const state=globalThis.__tleBacnetPoll;
if(!state)return null;
const ERROR_CLASS=['device','object','property','resources','security','services','vt','communication'];
const ERROR_CODE={0:'other',3:'device-busy',27:'read-access-denied',29:'service-request-denied',31:'unknown-object',32:'unknown-property',42:'invalid-array-index',50:'property-is-not-an-array'};
const REJECT={9:'unrecognized-service'},ABORT={4:'segmentation-not-supported',9:'out-of-resources',11:'apdu-too-long'};
const stop=()=>{if(state.timer!==undefined){clearTimeout(state.timer);state.timer=undefined;}};
const fail=(code,text)=>{
 stop();state.round=null;
 node.status({fill:'red',shape:'ring',text:text.slice(0,60)});
 node.error(code+': '+text,{_tleBacnetFailure:code});
 return null;
};
const single=index=>state.rpAll||state.rp[index]===true;
const request=()=>{
 const round=state.round,block=bacnet.requests[round.block],one=round.ref>=0;
 const data=Buffer.from(one?block.refs[round.ref].rp:block.rpm,'hex'),frame=Buffer.alloc(10+data.length);
 state.invoke=(state.invoke+1)%256;
 frame[0]=0x81;frame[1]=0x0a;frame.writeUInt16BE(frame.length,2);
 frame[4]=0x01;frame[5]=0x04;frame[6]=0x00;frame[7]=0x05;frame[8]=state.invoke;frame[9]=one?0x0c:0x0e;
 data.copy(frame,10);
 round.invoke=state.invoke;round.service=frame[9];round.seq=++state.sequence;
 const run=state.run,seq=round.seq,label=one?block.refs[round.ref].label:block.label;
 stop();
 state.timer=setTimeout(()=>{
  const current=globalThis.__tleBacnetPoll;
  if(current!==state||state.run!==run||!state.round||state.round.seq!==seq)return;
  fail('BACNET_TIMEOUT','请求 '+label+' 在 '+bacnet.timeoutMs+' 毫秒内无应答');
 },bacnet.timeoutMs);
 return [{payload:frame},null];
};
const tag=(buf,at,end)=>{
 if(at>=end)throw new Error('报文不完整');
 let num=buf[at]>>4,p=at+1;const ctx=(buf[at]&8)!==0,lvt=buf[at]&7;
 if(num===15){if(p>=end)throw new Error('报文不完整');num=buf[p++];}
 if(ctx&&lvt===6)return {num,ctx,open:true,next:p};
 if(ctx&&lvt===7)return {num,ctx,close:true,next:p};
 if(!ctx&&num===1)return {num,ctx,start:p,len:0,bool:lvt===1,next:p};
 let len=lvt;
 if(lvt===5){
  if(p>=end)throw new Error('报文不完整');
  len=buf[p++];
  if(len===254){if(p+2>end)throw new Error('报文不完整');len=buf.readUInt16BE(p);p+=2;}
  else if(len===255){if(p+4>end)throw new Error('报文不完整');len=buf.readUInt32BE(p);p+=4;}
 }
 if(p+len>end)throw new Error('报文不完整');
 return {num,ctx,start:p,len,next:p+len};
};
const unsignedOf=(buf,t)=>{if(t.open||t.close||t.len<1||t.len>4)throw new Error('无符号数长度无效');return buf.readUIntBE(t.start,t.len);};
const value=(buf,t)=>{
 const s=t.start,n=t.len;
 if(t.num===0)return {error:'值为 NULL'};
 if(t.num===1)return {value:t.bool};
 if(t.num===2||t.num===9)return n>=1&&n<=6?{value:buf.readUIntBE(s,n)}:{error:'整数超出范围'};
 if(t.num===3)return n>=1&&n<=6?{value:buf.readIntBE(s,n)}:{error:'整数超出范围'};
 if(t.num===4){if(n!==4)throw new Error('REAL 长度无效');const v=buf.readFloatBE(s);return Number.isFinite(v)?{value:float32Decimal(v)}:{error:'非有限浮点'};}
 if(t.num===5){if(n!==8)throw new Error('DOUBLE 长度无效');const v=buf.readDoubleBE(s);return Number.isFinite(v)?{value:v}:{error:'非有限浮点'};}
 if(t.num===6)return {value:buf.subarray(s,s+n).toString('hex')};
 if(t.num===7){
  if(n<1)throw new Error('文本长度无效');
  const set=buf[s],body=buf.subarray(s+1,s+n);
  if(set===0)return {value:body.toString('utf8')};
  if(set===5)return {value:body.toString('latin1')};
  if(set===4&&body.length%2===0)return {value:Buffer.from(body).swap16().toString('utf16le')};
  return {error:'不支持的字符集 '+set};
 }
 if(t.num===8){
  if(n<1||buf[s]>7)throw new Error('位串无效');
  const bits=(n-1)*8-buf[s];
  if(bits<0)throw new Error('位串无效');
  if(bits>32)return {error:'位串超过 32 位'};
  let out=0;
  for(let i=0;i<bits;i++)if(buf[s+1+(i>>3)]&(0x80>>(i&7)))out+=2**i;
  return {value:out};
 }
 if(t.num===10){
  if(n!==4)throw new Error('DATE 长度无效');
  const y=buf[s],m=buf[s+1],d=buf[s+2];
  if(y===255||m<1||m>12||d<1||d>31)return {error:'日期未完整指定'};
  return {value:String(1900+y)+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0')};
 }
 if(t.num===11){
  if(n!==4)throw new Error('TIME 长度无效');
  const parts=[buf[s],buf[s+1],buf[s+2]];
  if(parts.some(x=>x===255))return {error:'时间未完整指定'};
  return {value:parts.map(x=>String(x).padStart(2,'0')).join(':')+(buf[s+3]===255?'':'.'+String(buf[s+3]).padStart(2,'0'))};
 }
 if(t.num===12){if(n!==4)throw new Error('对象标识长度无效');const v=buf.readUInt32BE(s);return {value:String(Math.floor(v/4194304))+':'+String(v%4194304)};}
 return {error:'不支持的数据类型 '+t.num};
};
// Values sit between an opening and a closing context tag; only a single primitive becomes a point value.
const propertyValue=(buf,at,end,closing)=>{
 const items=[];let depth=0,p=at;
 for(;;){
  const t=tag(buf,p,end);p=t.next;
  if(t.close&&depth===0){if(t.num!==closing)throw new Error('结束标记不匹配');break;}
  if(t.open)depth++;else if(t.close)depth--;
  items.push(t);
 }
 return {result:items.length===1&&!items[0].ctx?value(buf,items[0]):{error:items.length?'不支持的构造值或数组':'空值'},next:p};
};
const errorText=(buf,at,end)=>{
 const a=tag(buf,at,end),b=tag(buf,a.next,end);
 if(a.ctx||b.ctx||a.num!==9||b.num!==9)throw new Error('错误类别无效');
 const cls=unsignedOf(buf,a),code=unsignedOf(buf,b);
 return {text:(ERROR_CLASS[cls]||('class '+cls))+'/'+(ERROR_CODE[code]||('code '+code)),next:b.next};
};
const rpmAck=(buf,at,end)=>{
 const results=new Map();let p=at;
 while(p<end){
  let t=tag(buf,p,end);
  if(!t.ctx||t.num!==0||t.len!==4)throw new Error('缺少对象标识');
  const oid=buf.readUInt32BE(t.start);
  t=tag(buf,t.next,end);
  if(!t.open||t.num!==1)throw new Error('缺少结果列表');
  p=t.next;
  for(;;){
   t=tag(buf,p,end);
   if(t.close&&t.num===1){p=t.next;break;}
   if(!t.ctx||t.num!==2)throw new Error('缺少属性标识');
   const property=unsignedOf(buf,t);
   t=tag(buf,t.next,end);
   if(t.ctx&&t.num===3&&!t.open&&!t.close)t=tag(buf,t.next,end);
   if(t.open&&t.num===4){const v=propertyValue(buf,t.next,end,4);results.set(oid+':'+property,v.result);p=v.next;}
   else if(t.open&&t.num===5){
    const e=errorText(buf,t.next,end),c=tag(buf,e.next,end);
    if(!c.close||c.num!==5)throw new Error('属性错误未结束');
    results.set(oid+':'+property,{error:e.text});p=c.next;
   }else throw new Error('缺少属性值');
  }
 }
 return results;
};
const rpAck=(buf,at,end,ref)=>{
 let t=tag(buf,at,end);
 if(!t.ctx||t.num!==0||t.len!==4)throw new Error('缺少对象标识');
 const oid=buf.readUInt32BE(t.start);
 t=tag(buf,t.next,end);
 if(!t.ctx||t.num!==1)throw new Error('缺少属性标识');
 const property=unsignedOf(buf,t);
 t=tag(buf,t.next,end);
 if(t.ctx&&t.num===2&&!t.open&&!t.close)t=tag(buf,t.next,end);
 if(!t.open||t.num!==3)throw new Error('缺少属性值');
 if(oid!==ref.oid||property!==ref.property)throw new Error('应答的对象或属性与请求不符');
 const v=propertyValue(buf,t.next,end,3);
 if(v.next!==end)throw new Error('属性值后有多余数据');
 return v.result;
};
const record=(round,ref,result)=>{
 if(result&&Object.prototype.hasOwnProperty.call(result,'value')){for(const alias of ref.aliases)round.values[alias]=result.value;}
 else round.failures.push(ref.label+'（'+(result?result.error:'设备未返回该属性')+'）');
};
const next=()=>{
 const round=state.round;
 if(round.ref>=0&&++round.ref<bacnet.requests[round.block].refs.length)return request();
 if(++round.block<bacnet.requests.length){round.ref=single(round.block)?0:-1;return request();}
 stop();state.round=null;
 if(round.failures.length){
  node.error('BACNET_ERROR: '+round.failures.length+' 个属性读取失败：'+round.failures.slice(0,5).join('；')+(round.failures.length>5?' 等':''),{_tleBacnetFailure:'BACNET_ERROR'});
 }
 node.status(round.failures.length?{fill:'yellow',shape:'dot',text:round.failures.length+' 个属性读取失败'}:{fill:'green',shape:'dot',text:'采集成功'});
 return Object.keys(round.values).length?[null,{payload:round.values}]:null;
};
const fallback=(why,device)=>{
 const round=state.round;
 if(device)state.rpAll=true;else state.rp[round.block]=true;
 node.warn('BACnet 设备未接受批量读取 ReadPropertyMultiple（'+why+'），'+(device?'该设备':'此请求')+'改为逐个属性读取 ReadProperty');
 round.ref=0;
 return request();
};
if(msg._tleBacnetPoll===true){
 if(state.round){state.skipped++;return null;}
 state.round={block:0,ref:single(0)?0:-1,values:{},failures:[]};
 return request();
}
if(msg.error){
 // udp out reports send failures (unreachable host, no route); a quiet period is not a failure.
 if(!state.round)return null;
 return fail('BACNET_SEND_FAILED',String(msg.error.message||'发送失败').slice(0,200));
}
const round=state.round,frame=msg.payload;
if(!round||!Buffer.isBuffer(frame)||msg.ip!==bacnet.host)return null;
// BVLC Original-Unicast-NPDU, or Forwarded-NPDU from a BBMD with the 6-byte original source.
if(frame.length<8||frame[0]!==0x81||(frame[1]!==0x0a&&frame[1]!==0x04)||frame.readUInt16BE(2)!==frame.length)return null;
let at=frame[1]===0x04?10:4;
if(frame[at]!==0x01||at+2>frame.length)return null;
const control=frame[at+1];at+=2;
if(control&0x80)return null;
if(control&0x20){if(at+3>frame.length)return null;at+=3+frame[at+2];}
if(control&0x08){if(at+3>frame.length)return null;at+=3+frame[at+2];}
if(control&0x20)at+=1;
if(at+3>frame.length)return null;
const type=frame[at]>>4;
if((type!==3&&type!==5&&type!==6&&type!==7)||frame[at+1]!==round.invoke)return null;
const rpm=round.ref<0,block=bacnet.requests[round.block],ref=rpm?null:block.refs[round.ref],label=rpm?block.label:ref.label;
try{
 if(type===3){
  // We never accept segmented responses; a device that still segments is read property by property.
  if(frame[at]&0x08)return rpm?fallback('分段应答',false):(record(round,ref,{error:'应答需要分段传输'}),next());
  if(frame[at+2]!==round.service)return fail('BACNET_RESPONSE','请求 '+label+' 收到其他服务的应答');
  if(rpm){const results=rpmAck(frame,at+3,frame.length);for(const item of block.refs)record(round,item,results.get(item.oid+':'+item.property));}
  else record(round,ref,rpAck(frame,at+3,frame.length,ref));
  return next();
 }
 let why;
 if(type===5){
  if(frame[at+2]!==round.service)return fail('BACNET_RESPONSE','请求 '+label+' 收到其他服务的错误应答');
  let p=at+3;const first=tag(frame,p,frame.length);
  if(first.open&&first.num===0)p=first.next;
  why=errorText(frame,p,frame.length).text;
 }else{
  const reason=frame[at+2],names=type===6?REJECT:ABORT;
  why=(type===6?'Reject ':'Abort ')+reason+(names[reason]?' '+names[reason]:'');
 }
 if(rpm)return fallback(why,type===6&&frame[at+2]===9);
 record(round,ref,{error:why});
 return next();
}catch(error){
 return fail('BACNET_RESPONSE','请求 '+label+' 的应答格式无效：'+String(error&&error.message||error).slice(0,80));
}`;

export function bacnetPollScript(config: BacnetPollConfig): string {
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 60000) throw new TemplateError('读取超时应为 100–60000 毫秒');
  if (!config.requests.length) throw new TemplateError('请至少配置一个点位');
  return `const bacnet=${JSON.stringify(config)};\n${FLOAT32_DECIMAL}\n${PROGRAM}`;
}

export const BACNET_POLL_INITIALIZE = `const previous=globalThis.__tleBacnetPoll;if(previous&&previous.timer!==undefined)clearTimeout(previous.timer);globalThis.__tleBacnetPoll={run:String(Date.now())+':'+Math.random().toString(16).slice(2),sequence:0,invoke:Math.floor(Math.random()*256),round:null,skipped:0,rp:{},rpAll:false,timer:undefined};`;
export const BACNET_POLL_FINALIZE = `const current=globalThis.__tleBacnetPoll;if(current&&current.timer!==undefined)clearTimeout(current.timer);delete globalThis.__tleBacnetPoll;`;
