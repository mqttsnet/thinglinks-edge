import { TemplateError } from '../types.ts';
import type { Hj212Read } from './hj212-address.ts';

/**
 * Receives HJ 212 uploads from `tcp in` (server, stream). Frames are reassembled per connection,
 * checked by length, CR LF and CRC, and parsed into the header and the CP fields. Uploads with the
 * answer flag get a 9014 data answer on the same connection (first output, to `tcp out` in reply
 * mode); mapped fields become one sample per frame (second output). Malformed frames and other units'
 * MN are reported as errors; a field whose value does not fit its row is a warning, so the rest of the
 * frame still reports. The trial copy (HJ212_TRIAL_INITIALIZE) keeps such a value as text, so the trial
 * names it per row, and also reports a data upload that carries none of the fields.
 */
const PROGRAM = `const state=globalThis.__tleHj212;
if(!state||!Buffer.isBuffer(msg.payload))return null;
const now=Date.now();
for(const [key,entry] of state.sessions)if(now-entry.at>60000)state.sessions.delete(key);
const key=msg._session&&msg._session.id!==undefined?String(msg._session.id):'-';
const problems=[],warnings=[],answers=[],samples=[];
const report=()=>{
 if(problems.length)node.error('HJ 212 数据包无效：'+problems.join('；').slice(0,900),msg);
 if(warnings.length)node.warn('HJ 212 字段值无效：'+warnings.join('；').slice(0,900));
 return answers.length||samples.length?[answers,samples]:null;
};
let entry=state.sessions.get(key);
if(!entry){
 if(state.sessions.size>=128){problems.push('同时上传的连接超过 128 个，已丢弃新连接的数据');return report();}
 entry={rx:Buffer.alloc(0),at:now};state.sessions.set(key,entry);
}
entry.at=now;
entry.rx=entry.rx.length?Buffer.concat([entry.rx,msg.payload]):msg.payload;
const crc=text=>{
 let value=0xffff;
 for(const byte of Buffer.from(text,'latin1')){value=(value>>8)^byte;for(let bit=0;bit<8;bit++)value=value&1?(value>>1)^0xa001:value>>1;}
 return value.toString(16).toUpperCase().padStart(4,'0');
};
const frame=segment=>'##'+String(Buffer.byteLength(segment,'latin1')).padStart(4,'0')+segment+crc(segment)+'\\r\\n';
const parse=segment=>{
 const at=segment.indexOf('CP=&&'),end=segment.lastIndexOf('&&');
 if(at<0||end<at+5)return null;
 const head={},fields={};
 for(const part of segment.slice(0,at).split(';')){const eq=part.indexOf('=');if(eq>0)head[part.slice(0,eq).trim()]=part.slice(eq+1).trim();}
 for(const group of segment.slice(at+5,end).split(';'))for(const item of group.split(',')){const eq=item.indexOf('=');if(eq>0)fields[item.slice(0,eq).trim()]=item.slice(eq+1).trim();}
 return {head,fields};
};
const convert=(field,text,as)=>{
 if(as==='string')return text;
 if(as==='number'){
  const value=Number(text);
  if(/^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?$/.test(text)&&Number.isFinite(value))return value;
  if(state.trial)return text;
  warnings.push(field+' 的值“'+text.slice(0,40)+'”不是数值');return undefined;
 }
 const lower=text.toLowerCase();
 if(lower==='1'||lower==='true')return true;
 if(lower==='0'||lower==='false')return false;
 if(state.trial)return text;
 warnings.push(field+' 的值“'+text.slice(0,40)+'”不是布尔值（应为 0 或 1）');return undefined;
};
const handle=segment=>{
 const parsed=parse(segment);
 if(!parsed){problems.push('数据段缺少 CP=&&…&&');return;}
 const {head,fields}=parsed,cn=head.CN||'',mn=head.MN||'';
 const flag=/^\\d{1,3}$/.test(head.Flag||'')?Number(head.Flag):0;
 if((flag&1)&&cn&&cn[0]!=='9'){
  // 9014 data answer: same QN, PW and MN; keep the version bits, clear D (split) and A (answer).
  const parts=[];
  if(head.QN!==undefined)parts.push('QN='+head.QN);
  parts.push('ST=91','CN=9014');
  if(head.PW!==undefined)parts.push('PW='+head.PW);
  if(head.MN!==undefined)parts.push('MN='+head.MN);
  parts.push('Flag='+(flag&~3),'CP=&&&&');
  answers.push({payload:Buffer.from(frame(parts.join(';')),'latin1'),_session:msg._session});
 }
 if(config.mn&&mn!==config.mn){
  const last=state.foreign.get(mn);
  if(last===undefined||now-last>600000){
   if(state.foreign.size>=64)state.foreign.clear();
   state.foreign.set(mn,now);
   problems.push('收到 MN='+mn.slice(0,40)+' 的数据，与模板填写的 '+config.mn+' 不一致，已忽略');
  }
  return;
 }
 const values={};
 let relevant=false;
 for(const read of config.reads){
  if(read.cn===null?cn[0]!=='9':read.cn===cn)relevant=true;
  if(read.cn!==null&&read.cn!==cn)continue;
  if(!Object.prototype.hasOwnProperty.call(fields,read.field))continue;
  for(const output of read.outputs){
   const value=convert(read.field,fields[read.field],output.as);
   if(value!==undefined)values[output.alias]=value;
  }
 }
 if(Object.keys(values).length||state.trial&&relevant)samples.push({payload:values,_tleHj212:{cn,mn}});
};
for(;;){
 const rx=entry.rx,start=rx.indexOf('##');
 if(start<0){entry.rx=rx.length&&rx[rx.length-1]===0x23?rx.subarray(rx.length-1):Buffer.alloc(0);break;}
 if(start>0)entry.rx=rx.subarray(start);
 if(entry.rx.length<6)break;
 const lengthText=entry.rx.subarray(2,6).toString('latin1');
 if(!/^\\d{4}$/.test(lengthText)){problems.push('数据段长度“'+lengthText.replace(/[^\\x20-\\x7e]/g,'?')+'”不是 4 位数字');entry.rx=entry.rx.subarray(2);continue;}
 const length=Number(lengthText),total=length+12;
 if(entry.rx.length<total)break;
 const whole=entry.rx.subarray(0,total);
 if(whole[total-2]!==13||whole[total-1]!==10){
  problems.push('包尾不是回车换行，数据段长度 '+length+' 与实际不符');
  entry.rx=entry.rx.subarray(2);continue;
 }
 entry.rx=entry.rx.subarray(total);
 const segment=whole.subarray(6,6+length).toString('latin1'),given=whole.subarray(6+length,10+length).toString('latin1').toUpperCase(),expected=crc(segment);
 if(given!==expected){problems.push('CRC 校验失败（包内 '+given.replace(/[^\\x20-\\x7e]/g,'?')+'，计算 '+expected+'）');continue;}
 handle(segment);
}
if(entry.rx.length)entry.rx=Buffer.from(entry.rx);else state.sessions.delete(key);
return report();`;

export function hj212ServerScript(config: { mn: string; reads: Hj212Read[] }): string {
  if (!config.reads.length) throw new TemplateError('请至少配置一个数据字段');
  return `const config=${JSON.stringify({ mn: config.mn, reads: config.reads })};\n${PROGRAM}`;
}

export const HJ212_SERVER_INITIALIZE = 'globalThis.__tleHj212={sessions:new Map(),foreign:new Map()};';
/** The trial copy's state: values that do not convert stay as text, and data uploads without the fields still report. */
export const HJ212_TRIAL_INITIALIZE = 'globalThis.__tleHj212={sessions:new Map(),foreign:new Map(),trial:true};';
export const HJ212_SERVER_FINALIZE = 'delete globalThis.__tleHj212;';
