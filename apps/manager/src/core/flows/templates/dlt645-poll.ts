import { TemplateError } from '../types.ts';
import { dlt645Version, type Dlt645Plan, type Dlt645Request, type Dlt645Version } from './dlt645-address.ts';

const pairs = (hex: string) => (hex.match(/../g) ?? []).map(pair => parseInt(pair, 16));

/** Read-data control code: 2007 11H with a 4-byte DI, 1997 01H with a 2-byte DI. */
const READ_CODE: Record<Dlt645Version, number> = { '2007': 0x11, '1997': 0x01 };

/** Read request: address and DI low byte first, data +33H, checksum over 68H..data. */
export function dlt645ReadFrame(address: string, di: string, preamble: number, version: Dlt645Version = '2007'): string {
  const id = pairs(di).reverse().map(byte => (byte + 0x33) & 0xff);
  const body = [0x68, ...pairs(address).reverse(), 0x68, READ_CODE[dlt645Version(version)], id.length, ...id];
  const checksum = body.reduce((sum, byte) => sum + byte, 0) & 0xff;
  return Buffer.from([...Array<number>(preamble).fill(0xfe), ...body, checksum, 0x16]).toString('hex');
}

export interface Dlt645PollRequest extends Dlt645Request { frame: string; diHex: string }

export function dlt645Requests(plan: Dlt645Plan, address: string, preamble: number, version: Dlt645Version = '2007'): Dlt645PollRequest[] {
  if (!Number.isSafeInteger(preamble) || preamble < 0 || preamble > 4) throw new TemplateError('前导字节 FE 的个数应为 0–4');
  return plan.requests.map(request => ({ ...request, frame: dlt645ReadFrame(address, request.di, preamble, version),
    diHex: Buffer.from(pairs(request.di).reverse()).toString('hex') }));
}

/**
 * One request in flight over a persistent TCP connection to a transparent serial server. Frames are
 * reassembled from the stream; echoes of our own request, other meters' answers and stale identifiers
 * are skipped. A meter error answer fails only its item. Failures carry stable DLT645_* prefixes for presence.
 */
const PROGRAM = `const state=globalThis.__tleDlt645Poll;
if(!state)return null;
const stop=()=>{if(state.timer!==undefined){clearTimeout(state.timer);state.timer=undefined;}};
const fail=(code,text,reset)=>{
 stop();state.round=null;state.rx=null;
 node.status({fill:'red',shape:'ring',text:text.slice(0,60)});
 node.error(code+': '+text,{_tleDlt645Failure:code});
 // After the serial server closes the connection the native node holds no socket until the next request.
 return reset&&!state.closed?[{reset:true},null]:null;
};
const request=()=>{
 const round=state.round,item=meter.requests[round.index];
 state.closed=false;
 round.seq=++state.sequence;
 const run=state.run,seq=round.seq;
 stop();
 state.timer=setTimeout(()=>{
  const current=globalThis.__tleDlt645Poll;
  if(current!==state||state.run!==run||!state.round||state.round.seq!==seq)return;
  const out=fail('DLT645_TIMEOUT',item.label+' 在 '+meter.timeoutMs+' 毫秒内无应答',true);
  if(out)node.send(out);
 },meter.timeoutMs);
 return {payload:Buffer.from(item.frame,'hex'),_tleDlt645Request:{run,seq}};
};
const next=()=>{
 const round=state.round;
 round.index++;
 if(round.index<meter.requests.length)return [request(),null];
 stop();state.round=null;
 if(round.failures.length)node.error('DLT645_ERROR: '+round.failures.length+' 个数据项读取失败：'+round.failures.join('；'),{_tleDlt645Failure:'DLT645_ERROR'});
 node.status(round.failures.length?{fill:'yellow',shape:'dot',text:round.failures.length+' 个数据项失败'}:{fill:'green',shape:'dot',text:'采集成功'});
 return Object.keys(round.values).length?[null,{payload:round.values}]:null;
};
const decode=(item,bytes)=>{
 if(bytes.length!==item.format.bytes)return '数据长度 '+bytes.length+' 字节，应为 '+item.format.bytes;
 const last=bytes.length-1,negative=item.format.signed&&(bytes[last]&0x80)!==0;
 let digits='';
 for(let i=last;i>=0;i--){
  const byte=i===last&&item.format.signed?bytes[i]&0x7f:bytes[i];
  if((byte>>4)>9||(byte&15)>9)return '不是有效的 BCD 数据';
  digits+=String(byte>>4)+String(byte&15);
 }
 const value=Number(digits)/Math.pow(10,item.format.decimals);
 return {value:negative&&value?-value:value};
};
// Error byte bits differ: 2007 D1 no requested data, D2 password/unauthorised; 1997 D0 illegal data, D1 wrong identifier, D2 password.
const reason=code=>meter.v1997?((code&2)?'数据标识错（电表不支持该数据项）':(code&4)?'密码错':(code&1)?'非法数据':''):((code&2)?'无请求数据':(code&4)?'密码错或未授权':'');
const answer=frame=>{
 const round=state.round,item=meter.requests[round.index],control=frame[8];
 if((control&0x80)===0)return null;
 if(!meter.wildcard&&frame.subarray(1,7).toString('hex')!==meter.addressHex)return null;
 if((control&0x1f)!==meter.code)return null;
 const data=Buffer.from(frame.subarray(10,10+frame[9]).map(byte=>(byte-0x33)&0xff));
 if(control&0x40){
  const code=data.length?data[0]:0;
  round.failures.push(item.label+' '+(reason(code)||'电表返回异常应答（错误字 0x'+code.toString(16).toUpperCase().padStart(2,'0')+'）'));
  return next();
 }
 if(data.length<meter.diBytes||data.subarray(0,meter.diBytes).toString('hex')!==item.diHex)return null;
 if(control&0x20){round.failures.push(item.label+' 电表要求分帧应答，暂不支持');return next();}
 const result=decode(item,data.subarray(meter.diBytes));
 if(typeof result==='string')round.failures.push(item.label+' '+result);
 else for(const alias of item.aliases)round.values[alias]=result.value;
 return next();
};
if(msg.status&&typeof msg.status==='object'){
 // tcp request shows a grey ring when the serial server ends the connection: fail now instead of waiting for the timeout.
 const status=msg.status,source=status.source;
 if(!source||source.type!=='tcp request'||status.fill!=='grey'||status.shape!=='ring')return null;
 state.closed=true;
 return state.round?fail('DLT645_CONNECT_FAILED','串口服务器关闭了连接',true):null;
}
if(msg._tleDlt645Poll===true){
 if(state.round){state.skipped++;return null;}
 state.round={index:0,values:{},failures:[]};state.rx=null;
 return [request(),null];
}
if(msg.error){
 if(!state.round)return null;
 return fail('DLT645_CONNECT_FAILED',String(msg.error.message||'连接失败').slice(0,200),true);
}
if(!Buffer.isBuffer(msg.payload))return null;
if(!state.round){state.rx=null;return null;}
state.rx=state.rx?Buffer.concat([state.rx,msg.payload]):msg.payload;
if(state.rx.length>1024)return fail('DLT645_RESPONSE','应答超长，请确认端口连接的是 DL/T 645 电表',true);
for(;;){
 let at=0;
 while(at<state.rx.length&&state.rx[at]===0xfe)at++;
 if(at===state.rx.length)return null;
 if(state.rx[at]!==0x68)return fail('DLT645_RESPONSE','应答不是 DL/T 645 帧，请核对串口服务器的波特率、数据位、校验位与电表一致',true);
 const rx=state.rx.subarray(at);
 if(rx.length<10)return null;
 if(rx[7]!==0x68)return fail('DLT645_RESPONSE','应答帧头无效',true);
 const total=12+rx[9];
 if(rx.length<total)return null;
 const frame=rx.subarray(0,total);
 state.rx=rx.length>total?rx.subarray(total):null;
 let sum=0;
 for(let i=0;i<total-2;i++)sum=(sum+frame[i])&0xff;
 if(frame[total-2]!==sum)return fail('DLT645_RESPONSE','应答校验和错误，请检查线路干扰与波特率',true);
 if(frame[total-1]!==0x16)return fail('DLT645_RESPONSE','应答结束符无效',true);
 const result=answer(frame);
 if(result||!state.round||!state.rx)return result;
}`;

export function dlt645PollScript(config: { timeoutMs: number; address: string; requests: Dlt645PollRequest[]; version?: Dlt645Version }): string {
  if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 100 || config.timeoutMs > 60000) throw new TemplateError('读取超时应为 100–60000 毫秒');
  if (!config.requests.length) throw new TemplateError('请至少配置一个数据项');
  const version = dlt645Version(config.version);
  const meter = { timeoutMs: config.timeoutMs, wildcard: /^A{12}$/.test(config.address),
    addressHex: Buffer.from(pairs(config.address).reverse()).toString('hex'),
    code: READ_CODE[version], diBytes: version === '1997' ? 2 : 4, v1997: version === '1997', requests: config.requests };
  return `const meter=${JSON.stringify(meter)};\n${PROGRAM}`;
}

export const DLT645_POLL_INITIALIZE = `const previous=globalThis.__tleDlt645Poll;if(previous&&previous.timer!==undefined)clearTimeout(previous.timer);globalThis.__tleDlt645Poll={run:String(Date.now())+':'+Math.random().toString(16).slice(2),sequence:0,round:null,rx:null,skipped:0,closed:false,timer:undefined};`;
export const DLT645_POLL_FINALIZE = `const current=globalThis.__tleDlt645Poll;if(current&&current.timer!==undefined)clearTimeout(current.timer);delete globalThis.__tleDlt645Poll;`;
