import { TemplateError } from '../types.ts';
import { MODBUS_RESPONSE_GRACE_MS } from './modbus-read-plan.ts';
import type { ModbusPointGroup, ModbusPointPlan } from './modbus-point-plan.ts';

export function modbusPointReadDurationMs(group: ModbusPointGroup, clientTimeout: number): number {
  if (!Number.isSafeInteger(clientTimeout) || clientTimeout < 100 || clientTimeout > 60000) throw new TemplateError('Modbus 读取超时无效');
  if (!group.blocks.length || group.blocks.length > 300) throw new TemplateError('Modbus 采集分组读取块数量无效');
  return group.blocks.length * (clientTimeout + MODBUS_RESPONSE_GRACE_MS);
}

/** Shared bounded native-driver coordinator; diagnostics can supply a stricter absolute lease deadline. */
export function modbusPointRoundProgram(input: ModbusPointGroup | ModbusPointGroup[], clientTimeout: number): string {
  const groups = Array.isArray(input) ? input : [input];
  if (!groups.length || groups.length > 300) throw new TemplateError('Modbus 采集分组数量无效');
  groups.forEach(group => modbusPointReadDurationMs(group, clientTimeout));
  return `const pointGroups=${JSON.stringify(groups)},pointResponseBudget=${clientTimeout + MODBUS_RESPONSE_GRACE_MS};
const validModbusPointReply=(group,block,msg)=>{
 const request=msg.modbusRequest,bits=group.fc<=2;
 return !!request&&request.fc===group.fc&&request.unitid===group.unitId&&request.address===block.address&&request.quantity===block.quantity
  &&Array.isArray(msg.payload)&&msg.payload.length>=block.quantity&&msg.payload.length<=(bits?Math.ceil(block.quantity/8)*8:block.quantity)
  &&!msg.payload.some(value=>bits?![true,false,0,1].includes(value):!Number.isInteger(value)||value<0||value>65535);
};
const advanceModbusPointRound=(state,event,now)=>{
 const unchanged=()=>({state});
 const failed=failure=>({state:null,failure,groupIndex:state&&state.groupIndex});
 const next=()=>{
  const group=pointGroups.find(item=>item.index===state.groupIndex),block=group.blocks[state.index];
  state.deadline=Math.min(state.totalDeadline,now+pointResponseBudget);
  if(state.deadline<=now)return failed('READ_TIMEOUT');
  return {state,request:{payload:{fc:group.fc,unitid:group.unitId,address:block.address,quantity:block.quantity},
   _tleModbusPointCycle:{nonce:state.nonce,groupIndex:state.groupIndex,index:state.index}}};
 };
 if(event.kind==='start'){
  if(state)return unchanged();
  const group=pointGroups.find(item=>item.index===(event.groupIndex===undefined?pointGroups[0].index:event.groupIndex));
  if(!group||typeof event.nonce!=='string'||!event.nonce)return failed('INVALID_RESPONSE');
  const budget=group.blocks.length*pointResponseBudget,totalDeadline=event.deadline===undefined?now+budget:Math.min(event.deadline,now+budget);
  if(!Number.isSafeInteger(totalDeadline)||totalDeadline<=now)return failed('READ_TIMEOUT');
  state={groupIndex:group.index,nonce:event.nonce,index:0,blocks:[],totalDeadline,deadline:totalDeadline};return next();
 }
 if(!state)return unchanged();
 if(event.kind==='tick')return now>=state.deadline?failed('READ_TIMEOUT'):unchanged();
 if(event.kind!=='reply')return unchanged();
 const msg=event.message,marker=msg&&msg._tleModbusPointCycle;
 if(!marker||marker.nonce!==state.nonce||marker.groupIndex!==state.groupIndex||marker.index!==state.index)return unchanged();
 if(now>=state.deadline)return failed('READ_TIMEOUT');
 if(msg.error)return failed(/timeout|timed out/i.test(String(msg.error.message||''))?'READ_TIMEOUT':'READ_FAILED');
 const group=pointGroups.find(item=>item.index===state.groupIndex),block=group.blocks[state.index];
 if(!validModbusPointReply(group,block,msg))return failed('INVALID_RESPONSE');
 state.blocks.push(msg.payload.slice(0,block.quantity));state.index++;
 if(state.index===group.blocks.length)return {state:null,complete:{groupIndex:group.index,blocks:state.blocks}};
 return next();
};`;
}

/** One bounded scheduler across all stations and periods; missed polls are skipped, never queued. */
export function modbusPointAcquisitionScript(plan: ModbusPointPlan, clientTimeout: number): string {
  return `${modbusPointRoundProgram(plan.groups, clientTimeout)}
const holder=globalThis.__tleModbusPoints;
if(!holder)return null;
if(msg._tleModbusPointStatus===true&&msg.status){
 const status=msg.status,text=String(status.text||'');
 if(text==='active'&&status.fill==='green'&&status.shape==='dot')holder.ready=true;
 else if(/^(initialize|connecting|connected|broken|closed|failure|timeout|retrying|disconnected|stopped|terminated)/i.test(text))holder.ready=false;
 return null;
}
const startNext=now=>{
 if(!holder.ready)return null;
 for(let step=0;step<pointGroups.length;step++){
  const index=(holder.cursor+step)%pointGroups.length,group=pointGroups[index];
  if((holder.nextAt[group.index]||0)>now)continue;
  holder.cursor=(index+1)%pointGroups.length;holder.nextAt[group.index]=now+group.intervalMs;holder.sequence++;
  return advanceModbusPointRound(null,{kind:'start',groupIndex:group.index,nonce:holder.run+':'+holder.sequence},now);
 }
 return null;
};
const cause=msg&&msg.error&&msg.error.message?'（'+String(msg.error.message).slice(0,200)+'）':'';
const finish=(result,nativeFinished=false)=>{
 if(!result)return null;
 holder.round=result.state;
 if(!result.request&&!result.complete&&!result.failure)return null;
 if(holder.timer!==undefined)clearTimeout(holder.timer);holder.timer=undefined;
 if(result.failure){
  // Native timeouts start a connection recovery cycle. Do not burn the next group's turn before its active event.
  if(result.failure==='READ_TIMEOUT'&&!nativeFinished)holder.ready=false;
  node.status({fill:'yellow',shape:'ring',text:'分组 '+(result.groupIndex+1)+' 采集失败'});
  node.error('Modbus 分组 '+(result.groupIndex+1)+' 本轮未上报：'+result.failure+cause,{error:{code:result.failure}});
 }
 const sample=result.complete?{payload:result.complete}:null;
 if(sample)node.status({fill:'green',shape:'dot',text:'分组 '+(result.complete.groupIndex+1)+' 采集成功'});
 let request=result.request;
 if(!request){const next=startNext(Date.now());if(next){holder.round=next.state;request=next.request;}}
 if(request){
  const run=holder.run,marker=request._tleModbusPointCycle;
  holder.pending=marker;
  holder.timer=setTimeout(()=>{
   const current=globalThis.__tleModbusPoints;
   if(!current||current.run!==run||!current.round||current.round.nonce!==marker.nonce||current.round.groupIndex!==marker.groupIndex||current.round.index!==marker.index)return;
   const output=finish(advanceModbusPointRound(current.round,{kind:'tick'},Date.now()));if(output)node.send(output);
  },Math.max(1,holder.round.deadline-Date.now()));
 }
 return request||sample?[request||null,sample]:null;
};
if(msg._tleModbusPointPoll===true){
 if(holder.round)return finish(advanceModbusPointRound(holder.round,{kind:'tick'},Date.now()));
 return finish(startNext(Date.now()));
}
const marker=msg._tleModbusPointCycle,pending=holder.pending,error=String(msg.error&&msg.error.message||'');
const transportFailure=!!msg.error&&/not ready|inactive client|timeout|timed out|ECONN|EHOST|port not open|reconnect/i.test(error);
let nativeFinished=false;
if(marker&&pending&&marker.nonce===pending.nonce&&marker.groupIndex===pending.groupIndex&&marker.index===pending.index){
 const group=pointGroups.find(item=>item.index===pending.groupIndex),block=group.blocks[pending.index];
 nativeFinished=!transportFailure&&(msg.error||validModbusPointReply(group,block,msg));
 if(nativeFinished){holder.pending=null;holder.ready=true;}
 else if(msg.error){holder.pending=null;if(transportFailure)holder.ready=false;}
}
// A watchdog can expire before an already queued native callback runs. Its completion frees the driver,
// but cannot resurrect the expired group's data or an old generation's scheduling turn.
if(!holder.round)return null;
const result=advanceModbusPointRound(holder.round,{kind:'reply',message:msg},Date.now());
if(result.failure&&msg.error){
 if(transportFailure)holder.ready=false;
 if(/not ready|inactive client/i.test(error)){
  // This request never reached the device. Retry the same group once the native client is ready.
  holder.cursor=pointGroups.findIndex(group=>group.index===result.groupIndex);holder.nextAt[result.groupIndex]=0;
 }
}
return finish(result,!!nativeFinished);`;
}

export const MODBUS_POINT_INITIALIZE = `const previous=globalThis.__tleModbusPoints;if(previous&&previous.timer!==undefined)clearTimeout(previous.timer);globalThis.__tleModbusPoints={run:String(Date.now())+':'+Math.random().toString(16).slice(2),sequence:0,cursor:0,nextAt:[],round:null,ready:false};`;
export const MODBUS_POINT_FINALIZE = `const current=globalThis.__tleModbusPoints;if(current&&current.timer!==undefined)clearTimeout(current.timer);delete globalThis.__tleModbusPoints;`;
