import { TemplateError } from '../types.ts';
import { FLOAT32_DECIMAL } from './float32.ts';
import type { Iec104Plan } from './iec104-address.ts';

export interface Iec104ClientConfig {
  commonAddress: number;
  /** t1: confirmation timeout for STARTDT/TESTFR and for acknowledgement of our I-frames. */
  t1Ms: number;
  /** t3: idle time before a TESTFR link test. */
  t3Ms: number;
  /** General interrogation period; 0 interrogates once per connection. */
  giMs: number;
  /** Counter interrogation period; 0 never asks for integrated totals. */
  ciMs: number;
  objects: Iec104Plan['objects'];
}

/**
 * Controlling-station side of IEC 60870-5-104 (2-octet COT and CA, 3-octet IOA) over a persistent
 * tcp request connection. It only sends STARTDT, TESTFR, S-frames and interrogation commands; the
 * latest valid value of each configured object is reported on every poll tick. Stable IEC104_*
 * prefixes drive presence: IEC104_ERROR means the station answered.
 */
const PROGRAM = `const state=globalThis.__tleIec104;
if(!state)return null;
// element size and decoder for each supported monitor-direction type (time-tagged types carry 7 more octets)
const TYPES={1:[1,'sp'],30:[8,'sp'],3:[1,'dp'],31:[8,'dp'],5:[2,'st'],32:[9,'st'],7:[5,'bo'],33:[12,'bo'],9:[3,'nva'],34:[10,'nva'],
 11:[3,'sva'],35:[10,'sva'],13:[5,'float'],36:[12,'float'],15:[5,'it'],37:[12,'it'],21:[2,'nvaRaw']};
const U=code=>Buffer.from([0x68,4,code,0,0,0]);
const clear=name=>{if(state.timers[name]!==undefined){clearTimeout(state.timers[name]);state.timers[name]=undefined;}};
const fail=(code,text,reset)=>{
 clear('u');clear('ack');state.link=null;state.rx=null;
 node.status({fill:'red',shape:'ring',text:text.slice(0,60)});
 node.error(code+': '+text,{_tleIec104Failure:code});
 // After the station closes the connection the native node holds no socket until the next request.
 return reset&&!state.closed?[{reset:true},null]:null;
};
const arm=(name,text)=>{
 clear(name);
 const run=state.run,link=state.link;
 state.timers[name]=setTimeout(()=>{
  const current=globalThis.__tleIec104;
  if(current!==state||state.run!==run||state.link!==link)return;
  state.timers[name]=undefined;
  const out=fail('IEC104_TIMEOUT',text+' '+cfg.t1Ms+' 毫秒内未'+(name==='u'?'确认':'被子站确认'),true);
  if(out)node.send(out);
 },cfg.t1Ms);
};
const S=link=>{const b=Buffer.from([0x68,4,1,0,0,0]);b.writeUInt16LE(link.vr<<1,4);link.unacked=0;return b;};
const interrogate=(link,type,qualifier)=>{
 const b=Buffer.from([0x68,14,0,0,0,0,type,1,6,0,cfg.commonAddress&255,cfg.commonAddress>>8,0,0,0,qualifier]);
 b.writeUInt16LE(link.vs<<1,2);b.writeUInt16LE(link.vr<<1,4);
 link.vs=(link.vs+1)%32768;link.unacked=0;link.sent++;
 if(type===100)link.giAt=Date.now();else link.ciAt=Date.now();
 if(state.timers.ack===undefined)arm('ack','召唤命令在');
 return b;
};
const report=(link,key,text)=>{
 if(link.reported[key])return;
 link.reported[key]=true;
 node.error('IEC104_ERROR: '+text,{_tleIec104Failure:'IEC104_ERROR'});
};
const acknowledge=(link,nr)=>{
 const count=(nr-link.ackedTo+32768)%32768;
 if(count>link.sent)return fail('IEC104_RESPONSE','子站确认序号无效（确认到 '+nr+'，已发送到 '+link.vs+'）',true);
 link.sent-=count;link.ackedTo=nr;
 if(!link.sent)clear('ack');else if(count)arm('ack','召唤命令在');
 return null;
};
const store=(link,ioa,kind,e)=>{
 const reads=cfg.objects[ioa];
 if(!reads)return;
 link.seen[ioa]=true;
 let value,invalid=false;
 if(kind==='sp'){value=(e[0]&1)===1;invalid=(e[0]&0x80)!==0;}
 else if(kind==='dp'){value=e[0]&3;invalid=(e[0]&0x80)!==0;}
 else if(kind==='st'){value=(e[0]&0x40)?(e[0]&0x7f)-128:e[0]&0x7f;invalid=(e[1]&0x80)!==0;}
 else if(kind==='bo'){value=e.readUInt32LE(0);invalid=(e[4]&0x80)!==0;}
 else if(kind==='nva'){value=e.readInt16LE(0)/32768;invalid=(e[2]&0x80)!==0;}
 else if(kind==='nvaRaw')value=e.readInt16LE(0)/32768;
 else if(kind==='sva'){value=e.readInt16LE(0);invalid=(e[2]&0x80)!==0;}
 else if(kind==='float'){value=e.readFloatLE(0);invalid=(e[4]&0x80)!==0||!Number.isFinite(value);if(!invalid)value=float32Decimal(value);}
 else{value=e.readInt32LE(0);invalid=(e[4]&0x80)!==0;}
 for(const [alias,dataType] of reads){
  let v=value;
  if(invalid){delete link.image[alias];report(link,'iv'+ioa,'信息对象 '+ioa+' 品质无效（IV），暂不上报');continue;}
  if(dataType==='boolean'){
   if(kind==='dp'){
    if(v!==1&&v!==2){delete link.image[alias];report(link,'dp'+ioa,'信息对象 '+ioa+' 双点状态不确定（'+v+'），暂不上报');continue;}
    v=v===2;
   }else if(kind!=='sp'){report(link,'type'+ioa,'信息对象 '+ioa+' 是测量值，不能映射为布尔');continue;}
  }else if(typeof v==='boolean')v=v?1:0;
  link.image[alias]=v;
 }
};
const asdu=(link,a)=>{
 if(a.length<6)return fail('IEC104_RESPONSE','ASDU 长度不足',true);
 const type=a[0],sq=(a[1]&0x80)!==0,count=a[1]&0x7f,cause=a[2]&0x3f,negative=(a[2]&0x40)!==0;
 if(a.readUInt16LE(4)!==cfg.commonAddress)return null;
 if(cause>=44&&cause<=47){
  report(link,'cot'+cause+':'+type,'子站返回未知的'+['类型标识','传送原因','公共地址','信息对象地址'][cause-44]+'（类型 '+type+'）');
  return null;
 }
 if(type===100||type===101){
  const what=type===100?'总召唤':'累计量召唤';
  if(cause===7&&negative){link.reported['neg'+type]=false;report(link,'neg'+type,what+'被子站否定确认，请核对公共地址');}
  if(cause===10)link.done[type]=true;
  // Integrated totals answer the counter interrogation, so check once both interrogations of this connection ended.
  if(cause===10&&!link.checked&&link.done[100]&&(cfg.ciMs===0||link.done[101])){
   link.checked=true;
   const missing=Object.keys(cfg.objects).filter(ioa=>!link.seen[ioa]);
   if(missing.length)node.error('IEC104_ERROR: '+(cfg.ciMs?'总召唤和累计量召唤':'总召唤')+'结束后仍有 '+missing.length+' 个信息对象未收到：'+missing.slice(0,10).join('、')+(missing.length>10?' 等':'')+(cfg.ciMs?'':'（累计量需开启累计量召唤）'),{_tleIec104Failure:'IEC104_ERROR'});
   // A dot marks a complete read, as in the polling templates; trial reads wait for it.
   node.status(missing.length?{fill:'yellow',shape:'dot',text:missing.length+' 个信息对象未收到'}:{fill:'green',shape:'dot',text:'总召唤完成'});
  }
  return null;
 }
 const spec=TYPES[type];
 if(!spec)return null;
 let at=6,ioa=0;
 for(let i=0;i<count;i++){
  if(!sq||i===0){
   if(at+3>a.length)return fail('IEC104_RESPONSE','ASDU 长度与信息对象数量不符（类型 '+type+'）',true);
   ioa=a.readUIntLE(at,3);at+=3;
  }else ioa++;
  if(at+spec[0]>a.length)return fail('IEC104_RESPONSE','ASDU 长度与信息对象数量不符（类型 '+type+'）',true);
  store(link,ioa,spec[1],a.subarray(at,at+spec[0]));at+=spec[0];
 }
 return null;
};
const apdu=(link,f,out)=>{
 const control=f[2];
 if((control&1)===0){
  if(f.length<12)return fail('IEC104_RESPONSE','I 格式报文过短',true);
  const ns=f.readUInt16LE(2)>>1;
  if(ns!==link.vr)return fail('IEC104_RESPONSE','接收序号不连续（收到 '+ns+'，应为 '+link.vr+'）',true);
  link.vr=(link.vr+1)%32768;link.unacked++;
  const error=acknowledge(link,f.readUInt16LE(4)>>1);
  if(error)return error;
  if(link.unacked>=8)out.push(S(link));
  return asdu(link,f.subarray(6));
 }
 if((control&3)===1)return acknowledge(link,f.readUInt16LE(4)>>1);
 if(control===0x43){out.push(U(0x83));return null;}
 if(control===0x83){if(link.test){link.test=false;clear('u');}return null;}
 if(control===0x0b&&!link.started){
  link.started=true;clear('u');
  node.status({fill:'green',shape:'ring',text:'数据传输已启动'});
  out.push(interrogate(link,100,20));
  if(cfg.ciMs>0)out.push(interrogate(link,101,5));
 }
 return null;
};
if(msg.status&&typeof msg.status==='object'){
 // tcp request shows a grey ring when the station ends the connection: fail now instead of waiting for t1.
 const status=msg.status,source=status.source;
 if(!source||source.type!=='tcp request'||status.fill!=='grey'||status.shape!=='ring')return null;
 state.closed=true;
 return state.link?fail('IEC104_CONNECT_FAILED','子站关闭了连接',true):null;
}
if(msg._tleIec104Poll===true){
 if(!state.link){
  state.link={started:false,vs:0,vr:0,ackedTo:0,sent:0,unacked:0,test:false,giAt:0,ciAt:0,lastRx:Date.now(),image:{},seen:{},reported:{},done:{},checked:false};
  state.closed=false;state.rx=null;
  arm('u','STARTDT 在');
  node.status({fill:'yellow',shape:'ring',text:'正在启动数据传输'});
  return [{payload:U(0x07)},null];
 }
 const link=state.link;
 if(!link.started)return null;
 const frames=[],now=Date.now();
 if(!link.test&&now-link.lastRx>=cfg.t3Ms){link.test=true;frames.push(U(0x43));arm('u','链路测试在');}
 if(cfg.giMs>0&&now-link.giAt>=cfg.giMs)frames.push(interrogate(link,100,20));
 if(cfg.ciMs>0&&now-link.ciAt>=cfg.ciMs)frames.push(interrogate(link,101,5));
 const values={};
 let count=0;
 for(const alias of Object.keys(link.image)){values[alias]=link.image[alias];count++;}
 return [frames.length?{payload:Buffer.concat(frames)}:null,count?{payload:values}:null];
}
if(msg.error){
 if(!state.link)return null;
 return fail('IEC104_CONNECT_FAILED',String(msg.error.message||'连接失败').slice(0,200),true);
}
if(!Buffer.isBuffer(msg.payload))return null;
const link=state.link;
if(!link){state.rx=null;return null;}
link.lastRx=Date.now();
state.rx=state.rx?Buffer.concat([state.rx,msg.payload]):msg.payload;
if(state.rx.length>65536)return fail('IEC104_RESPONSE','未处理的接收数据过多',true);
const out=[];
while(state.rx&&state.rx.length>=2){
 if(state.rx[0]!==0x68)return fail('IEC104_RESPONSE','收到的数据不是 IEC 104 报文，请确认端口为子站的 IEC 104 服务端口',true);
 const length=state.rx[1];
 if(length<4)return fail('IEC104_RESPONSE','APDU 长度无效',true);
 if(state.rx.length<length+2)break;
 const frame=state.rx.subarray(0,length+2);
 state.rx=state.rx.length>length+2?state.rx.subarray(length+2):null;
 const error=apdu(link,frame,out);
 if(error||state.link!==link)return error;
}
if(link.unacked>0)out.push(S(link));
return out.length?[{payload:Buffer.concat(out)},null]:null;`;

export function iec104Script(config: Iec104ClientConfig): string {
  if (!Number.isSafeInteger(config.t1Ms) || config.t1Ms < 1000 || config.t1Ms > 255000) throw new TemplateError('t1 确认超时应为 1000–255000 毫秒');
  if (!Number.isSafeInteger(config.t3Ms) || config.t3Ms < 1000) throw new TemplateError('t3 空闲测试间隔至少 1 秒');
  if (!Object.keys(config.objects).length) throw new TemplateError('请至少配置一个信息对象');
  const cfg = { commonAddress: config.commonAddress, t1Ms: config.t1Ms, t3Ms: config.t3Ms, giMs: config.giMs, ciMs: config.ciMs, objects: config.objects };
  return `const cfg=${JSON.stringify(cfg)};\n${FLOAT32_DECIMAL}\n${PROGRAM}`;
}

export const IEC104_INITIALIZE = `const previous=globalThis.__tleIec104;if(previous&&previous.timers){for(const id of Object.values(previous.timers))if(id!==undefined)clearTimeout(id);}globalThis.__tleIec104={run:String(Date.now())+':'+Math.random().toString(16).slice(2),link:null,rx:null,closed:false,timers:{u:undefined,ack:undefined}};`;
export const IEC104_FINALIZE = `const current=globalThis.__tleIec104;if(current&&current.timers){for(const id of Object.values(current.timers))if(id!==undefined)clearTimeout(id);}delete globalThis.__tleIec104;`;
