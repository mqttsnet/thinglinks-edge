import { TemplateError } from '../types.ts';
import type { CoapResource } from './coap-address.ts';

export interface CoapClientConfig { host: string; timeoutMs: number; resources: CoapResource[] }

/**
 * RFC 7252 client over udp out / udp in: one confirmable GET in flight, matched by source address,
 * Message ID and token. Retransmits with doubling back-off inside the timeout, acknowledges separate
 * responses and follows Block2 (RFC 7959). Stable COAP_* prefixes drive presence: COAP_ERROR means the
 * device answered.
 */
const PROGRAM = `const state=globalThis.__tleCoap;
if(!state)return null;
const MAX_BODY=65536;
const stop=()=>{if(state.timer!==undefined){clearTimeout(state.timer);state.timer=undefined;}};
const fail=(code,text)=>{
 stop();state.round=null;
 node.status({fill:'red',shape:'ring',text:text.slice(0,60)});
 node.error(code+': '+text,{_tleCoapFailure:code});
 return null;
};
const option=(bytes,number,last,value)=>{
 const nibble=n=>n<13?[n,[]]:n<269?[13,[n-13]]:[14,[(n-269)>>8,(n-269)&255]];
 const d=nibble(number-last),l=nibble(value.length);
 bytes.push((d[0]<<4)|l[0],...d[1],...l[1],...value);
};
const encode=()=>{
 const round=state.round,resource=coap.resources[round.index];
 state.mid=(state.mid+1)&0xffff;round.mid=state.mid;
 const bytes=[0x40|round.token.length,0x01,round.mid>>8,round.mid&255,...round.token];
 let last=0;
 for(const segment of resource.path){option(bytes,11,last,[...Buffer.from(segment)]);last=11;}
 for(const part of resource.query){option(bytes,15,last,[...Buffer.from(part)]);last=15;}
 if(round.block>0){
  const value=(round.block<<4)|round.szx,octets=[];
  for(let v=value;v>0;v=Math.floor(v/256))octets.unshift(v&255);
  option(bytes,23,last,octets);
 }
 return Buffer.from(bytes);
};
const wait=(frame,delay,spent)=>{
 stop();
 const run=state.run,round=state.round,mid=round.mid;
 const last=spent+delay*2>coap.timeoutMs||!frame;
 const ms=last?coap.timeoutMs-spent:delay;
 state.timer=setTimeout(()=>{
  state.timer=undefined;
  if(globalThis.__tleCoap!==state||state.run!==run||state.round!==round||round.mid!==mid)return;
  if(last){fail('COAP_TIMEOUT',coap.resources[round.index].resource+' 在 '+coap.timeoutMs+' 毫秒内无应答');return;}
  node.send([{payload:frame},null]);
  wait(frame,delay*2,spent+delay);
 },ms);
};
const send=()=>{
 const round=state.round;
 round.separate=false;
 const frame=encode();
 wait(frame,Math.min(1000,Math.floor(coap.timeoutMs/2)),0);
 return [{payload:frame},null];
};
const start=index=>{
 const round=state.round;
 round.index=index;round.block=0;round.szx=6;round.body=[];round.size=0;
 round.token=[0,0,0,0].map(()=>Math.floor(Math.random()*256));
 return send();
};
const finish=()=>{
 const round=state.round;
 if(round.index+1<coap.resources.length)return start(round.index+1);
 stop();state.round=null;
 if(round.failures.length)node.error('COAP_ERROR: '+round.failures.length+' 项读取失败：'+round.failures.join('；'),{_tleCoapFailure:'COAP_ERROR'});
 node.status(round.failures.length?{fill:'yellow',shape:'dot',text:round.failures.length+' 项失败'}:{fill:'green',shape:'dot',text:'采集成功'});
 return Object.keys(round.values).length?[null,{payload:round.values}]:null;
};
const extract=(resource,body,format)=>{
 const round=state.round,text=body.toString('utf8');
 let root,json=false;
 if(format===50||format===undefined){try{root=JSON.parse(text);json=true;}catch(error){if(format===50){round.failures.push(resource.resource+' 不是有效的 JSON');return;}}}
 else if(format!==0){round.failures.push(resource.resource+' 内容格式 '+format+' 不受支持');return;}
 if(!json)root=text.trim();
 for(const [alias,field] of resource.reads){
  const label=resource.resource+(field.length?'#'+field.join('.'):'');
  if(field.length&&!json){round.failures.push(label+' 文本内容不能按 JSON 路径读取');continue;}
  let value=root,found=true;
  for(const key of field){
   if(value===null||typeof value!=='object'||Array.isArray(value)&&!/^\\d+$/.test(key)||!Object.prototype.hasOwnProperty.call(value,key)){found=false;break;}
   value=value[key];
  }
  if(!found){round.failures.push(label+' 缺少字段');continue;}
  if(!['number','string','boolean'].includes(typeof value)){round.failures.push(label+(field.length?' 不是标量':' 内容不是标量'));continue;}
  round.values[alias]=value;
 }
};
const parse=frame=>{
 if(frame.length<4||(frame[0]>>6)!==1)return null;
 const tkl=frame[0]&15;
 if(tkl>8||frame.length<4+tkl)return null;
 const message={type:(frame[0]>>4)&3,code:frame[1],mid:frame.readUInt16BE(2),token:[...frame.subarray(4,4+tkl)],options:{},payload:Buffer.alloc(0)};
 let at=4+tkl,number=0;
 while(at<frame.length){
  if(frame[at]===0xff){message.payload=frame.subarray(at+1);break;}
  let delta=frame[at]>>4,length=frame[at]&15;at++;
  const ext=n=>{if(n===13){n=13+frame[at];at+=1;}else if(n===14){n=269+frame.readUInt16BE(at);at+=2;}return n;};
  if(delta===15||length===15)return null;
  delta=ext(delta);length=ext(length);
  if(at+length>frame.length)return null;
  number+=delta;
  let value=0;
  for(const byte of frame.subarray(at,at+Math.min(length,4)))value=value*256+byte;
  if(number===12||number===23)message.options[number]=value;
  at+=length;
 }
 return message;
};
const sameToken=(a,b)=>a&&b&&a.length===b.length&&a.every((byte,i)=>byte===b[i]);
const respond=message=>{
 const round=state.round,resource=coap.resources[round.index],klass=message.code>>5,detail=message.code&31;
 if(klass!==2){round.failures.push(resource.resource+' 返回 '+klass+'.'+String(detail).padStart(2,'0'));return finish();}
 const block=message.options[23];
 if(block!==undefined){
  const num=block>>4,more=(block&8)!==0,szx=block&7;
  if(num!==round.block)return null;
  round.size+=message.payload.length;
  if(round.size>MAX_BODY)return fail('COAP_RESPONSE',resource.resource+' 内容超过 '+MAX_BODY+' 字节');
  round.body.push(message.payload);
  if(more){round.block=num+1;round.szx=szx===7?6:szx;return send();}
 }else round.body.push(message.payload);
 stop();
 extract(resource,Buffer.concat(round.body),message.options[12]);
 return finish();
};
if(msg._tleCoapPoll===true){
 if(state.round){state.skipped++;return null;}
 state.round={index:0,values:{},failures:[]};
 return start(0);
}
if(msg.error){
 if(!state.round)return null;
 return fail('COAP_SEND_FAILED',String(msg.error.message||'发送失败').slice(0,200));
}
if(!Buffer.isBuffer(msg.payload)||msg.ip!==coap.host)return null;
const message=parse(msg.payload);
if(!message)return null;
const round=state.round;
if(message.type===0&&message.code>=0x40){
 // Separate responses are confirmable: acknowledge them, including retransmissions of one already handled.
 // One may overtake the empty ACK, so the token alone ties it to the request.
 if(round&&sameToken(message.token,round.token)||sameToken(message.token,state.lastToken))node.send([{payload:Buffer.from([0x60,0,message.mid>>8,message.mid&255])},null]);
 if(!round||!sameToken(message.token,round.token))return null;
 state.lastToken=round.token;
 return respond(message);
}
if(!round)return null;
if(message.type===3){
 if(message.mid!==round.mid)return null;
 round.failures.push(coap.resources[round.index].resource+' 设备复位了请求（RST）');
 return finish();
}
if(message.type===2&&message.mid===round.mid){
 if(message.code===0){round.separate=true;wait(null,coap.timeoutMs,0);return null;}
 if(!sameToken(message.token,round.token))return null;
 return respond(message);
}
if(message.type===1&&message.code>=0x40&&sameToken(message.token,round.token))return respond(message);
return null;`;

export function coapScript(config: CoapClientConfig): string {
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 500 || config.timeoutMs > 247000) throw new TemplateError('请求超时应为 500–247000 毫秒');
  if (!config.resources.length) throw new TemplateError('请至少配置一个资源');
  const coap = { host: config.host, timeoutMs: config.timeoutMs, resources: config.resources };
  return `const coap=${JSON.stringify(coap)};\n${PROGRAM}`;
}

export const COAP_INITIALIZE = `const previous=globalThis.__tleCoap;if(previous&&previous.timer!==undefined)clearTimeout(previous.timer);globalThis.__tleCoap={run:String(Date.now())+':'+Math.random().toString(16).slice(2),mid:Math.floor(Math.random()*65536),round:null,lastToken:null,skipped:0,timer:undefined};`;
export const COAP_FINALIZE = `const current=globalThis.__tleCoap;if(current&&current.timer!==undefined)clearTimeout(current.timer);delete globalThis.__tleCoap;`;
