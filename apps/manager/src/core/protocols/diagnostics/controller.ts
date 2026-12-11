/** Protocol adapters supply only fixed program text; untrusted parameters enter via JSON. */
export function diagnosticControllerProgram(options: {
  config: Record<string, unknown>; readDurationMs: number; readyInitially: boolean;
  prelude: string; onStatus: string; start: string; read: string; tick?: string;
  /** 读取中收到读取端/连接端的错误时先执行；能落到具体点位的错误在这里报告，否则按整次读取失败处理 */
  onError?: string;
  /** 读取开始前收到的普通消息（不是租约回报、错误、状态或心跳）先交给这里，可留待读取开始时使用 */
  early?: string;
}): string {
  return `const config=${JSON.stringify(options.config)},readDurationMs=${options.readDurationMs};
${options.prelude}
const now=Date.now(),state=globalThis.__tleDiagnosticState;
if(!state||state.phase==='done'||state.phase==='expired')return null;
if(now>=config.expiresAt){state.phase='expired';return null;}
const marker=msg._tleDiagnostic,matched=marker&&marker.taskId===config.taskId&&marker.readerId===config.readerId;
const request=(kind,payload,attempt)=>{
 const base=env.get('TLE_MANAGER_URL'),token=env.get('TLE_INGEST_TOKEN');
 if(typeof base!=='string'||!base||typeof token!=='string'||!token){state.phase='done';return null;}
 return {method:'POST',url:base.replace(/\\/$/,'')+'/api/edge/protocol-diagnostics/'+encodeURIComponent(config.taskId)+'/'+(kind==='result'?'sample-result':kind),
 headers:{'content-type':'application/json',authorization:'Bearer '+token},payload,requestTimeout:2000,
 _tleDiagnostic:{taskId:config.taskId,readerId:config.readerId,kind,attempt}};
};
const readMarker=()=>({taskId:config.taskId,readerId:config.readerId,kind:'read',leaseToken:state.leaseToken});
const report=body=>{
 state.phase='reporting';state.result={readerId:config.readerId,leaseToken:state.leaseToken,durationMs:Math.max(1,now-state.startedAt),...body};
 state.resultAttempts=1;state.resultAt=now;return [null,null,request('result',state.result,1)];
};
if(msg.status){${options.onStatus}}
if(matched&&marker.kind==='result'){
 if(state.phase!=='reporting'||marker.attempt!==state.resultAttempts)return null;
 if(!msg.error&&((msg.statusCode>=200&&msg.statusCode<300)||[401,403,404,409].includes(msg.statusCode)))state.phase='done';return null;
}
if(matched&&marker.kind==='claim'){
 if(state.phase!=='claiming'||marker.attempt!==state.claimAttempts)return null;
 if(msg.error||msg.statusCode<200||msg.statusCode>=300){
  if([401,403,404,409].includes(msg.statusCode))state.phase='done';
  else {state.phase='waiting';if(msg.statusCode!==503||msg.error)state.claimFailures++;state.nextClaimAt=now+1000;}return null;
 }
 const lease=msg.payload;
 if(!lease||typeof lease.leaseToken!=='string'||!/^[-_a-zA-Z0-9]{32,128}$/.test(lease.leaseToken)||!Number.isSafeInteger(lease.deadline)||lease.deadline>config.expiresAt||lease.deadline<=now){state.phase='done';return null;}
 state.leaseToken=lease.leaseToken;state.leaseDeadline=lease.deadline;state.startedAt=now;
 if(!state.ready)return report({errorCode:'CONNECT_FAILED'});
 if(now+readDurationMs>lease.deadline)return report({errorCode:'READ_TIMEOUT'});
 state.phase='reading';state.readDeadline=now+readDurationMs;
 ${options.start}
}
if(state.phase==='reading'){
 if(now>=state.leaseDeadline){state.phase='done';return null;}
 if(now>=state.readDeadline)return report({errorCode:'READ_TIMEOUT'});
 if(msg.error&&msg.error.source&&[config.readerId,config.connectionId,config.triggerId].includes(msg.error.source.id)){${options.onError ?? ''}return report({errorCode:'READ_FAILED'});}
 if(msg._tleDiagnosticTick===true){${options.tick ?? 'return null;'}}
 if(msg.status)return null;
 ${options.read}
 return null;
}
if(msg._tleDiagnosticTick!==true&&!msg.status){${options.early ? `if(!marker&&!msg.error&&(state.phase==='waiting'||state.phase==='claiming')){${options.early}}` : ''}return null;}
if(state.phase==='reporting'){
 if(state.resultAttempts>=5||now>=state.leaseDeadline){state.phase='done';return null;}
 if(now-state.resultAt<2500)return null;
 state.resultAt=now;state.resultAttempts++;return [null,null,request('result',state.result,state.resultAttempts)];
}
if(state.phase==='claiming'){
 if(now-state.claimAt<2500)return null;state.phase='waiting';state.claimFailures++;
}
if(state.phase!=='waiting'||!state.ready||now<(state.nextClaimAt||0))return null;
if(state.claimFailures>=5||now+readDurationMs>=config.expiresAt){state.phase='done';return null;}
state.phase='claiming';state.claimAt=now;state.claimAttempts++;
return [request('claim',{readerId:config.readerId},state.claimAttempts),null,null];`;
}
export function diagnosticControllerInitial(ready: boolean): string {
  return `globalThis.__tleDiagnosticState={phase:'waiting',ready:${ready},claimAttempts:0,claimFailures:0,resultAttempts:0,round:null,index:0,values:[]};`;
}
