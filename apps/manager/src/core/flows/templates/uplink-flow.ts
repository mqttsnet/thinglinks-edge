import type { FlowNode } from '../types.ts';

/**
 * 上报与断线补传：模板流程的上行出口。
 *
 * `tl-uplink` 提交失败后不重试也不留存，而且成功失败都照样把消息往下传，流程里分不清哪一条没送到。
 * 于是管理台停止或升级的那段时间，现场照常采集，数据却全部丢失。这里改用标准节点直接提交到同一个入口，
 * 逐条等回执；没送到的采样连同采集时刻留在本节点内存里，管理台恢复后分批补传。
 *
 * - 实时数据一次只有一条在途，观察序号不会互相超车。
 * - 缓存按条数和字符数封顶，写满丢最旧的并告警；实例重启即清空 —— 流程里没有可写的磁盘。
 * - 离线观察不补传（观察节点自己会带新序号重发），「未变化」的采样也不补传。
 * - 补传走单独的接口：只补历史和云端数据，不作为设备在线的依据。
 */
export const UPLINK_BACKLOG = {
  maxSamples: 5000,
  /** 每条流程的缓存上限。一台实例常有几十条流程，这个数要乘上流程数才是最坏占用。 */
  maxChars: 2 * 1024 * 1024,
  /** 单次补传请求的上限，要低于 Manager 的请求体与点数上限（中文按 3 字节算仍在 1MB 内）。 */
  maxRequestSamples: 100,
  maxRequestPoints: 1000,
  maxRequestChars: 256 * 1024,
  /** 实时队列积压到这个数就转入补传，不让慢响应把内存撑大。 */
  maxLive: 200,
  retryMs: 2000,
  /** 云端上行队列满时的等待，与接口返回的 retry-after 一致。 */
  saturatedMs: 5000,
  requestTimeoutMs: 4000,
  /** 超过这个时间没有任何回音就按没送到处理。 */
  answerTimeoutMs: 6000,
} as const;

const INITIALIZE = `globalThis.__tleUplinkRuntime={closed:false,run:Date.now().toString(36)+Math.random().toString(36).slice(2),next:0,live:[],liveJob:null,backlog:[],chars:0,replayJob:null,down:false,retryAt:0,holdUntil:0,dropped:0,warned:false,shown:''};`;
const FINALIZE = `const s=globalThis.__tleUplinkRuntime;if(s){s.closed=true;s.live=[];s.backlog=[];s.chars=0;s.liveJob=null;s.replayJob=null;globalThis.__tleUplinkRuntime=s;}`;

const BODY = `
const s=globalThis.__tleUplinkRuntime;
if(!s||s.closed)return null;
const now=Date.now();
const show=(fill,shape,text)=>{if(text!==s.shown){s.shown=text;node.status({fill,shape,text});}};
const report=()=>{
 const lost=s.dropped?'，已丢弃 '+s.dropped+' 条':'';
 const waiting=s.backlog.length+(s.replayJob?s.replayJob.items.length:0);
 if(s.down)show('yellow','ring','管理台暂不可达，已缓存 '+waiting+' 条'+lost);
 else if(waiting)show('blue','dot','补传中，剩余 '+waiting+' 条'+lost);
 else show('green','dot','已提交 '+new Date().toLocaleTimeString()+lost);
};
const trim=()=>{
 let removed=0;
 while(s.backlog.length>config.maxSamples||s.chars>config.maxChars){s.chars-=s.backlog.shift().text.length;removed++;}
 if(!removed)return;
 s.dropped+=removed;
 if(!s.warned){s.warned=true;node.warn('补传缓存已满，开始丢弃最早的采样');}
};
const keep=sample=>{
 if(!sample)return;
 const text=JSON.stringify(sample);
 if(text.length>config.maxRequestChars){s.dropped++;return;}
 let points=0;for(const group of sample.services)points+=Object.keys(group.values).length;
 s.backlog.push({text,points});s.chars+=text.length;trim();
};
const request=(path,payload)=>{
 const base=env.get('TLE_MANAGER_URL'),token=env.get('TLE_INGEST_TOKEN');
 if(!base||!token)return null;
 return {method:'POST',url:String(base).replace(/\\/$/,'')+path,headers:{'content-type':'application/json',authorization:'Bearer '+token},requestTimeout:config.requestTimeoutMs,payload};
};
const unreachable=()=>{
 s.down=true;s.retryAt=now+config.retryMs;
 const waiting=s.live;s.live=[];
 for(const item of waiting)keep(item.sample);
};
const nextLive=()=>{
 if(s.liveJob||!s.live.length)return null;
 const item=s.live[0],out=request('/api/edge/uplink',item.body);
 if(!out){show('yellow','ring','等待实例接入配置');return null;}
 s.live.shift();out._tleUplink=s.run+':'+(++s.next);
 s.liveJob={id:out._tleUplink,started:now,sample:item.sample};
 return out;
};
const nextReplay=()=>{
 if(s.replayJob||!s.backlog.length||now<s.holdUntil||(s.down&&now<s.retryAt))return null;
 let count=0,points=0,chars=0;
 for(const item of s.backlog){
  if(count&&(count>=config.maxRequestSamples||points+item.points>config.maxRequestPoints||chars+item.text.length>config.maxRequestChars))break;
  count++;points+=item.points;chars+=item.text.length;
 }
 const out=request('/api/edge/uplink/buffered','{"nodeId":'+JSON.stringify(config.nodeId)+',"samples":['+s.backlog.slice(0,count).map(item=>item.text).join(',')+']}');
 if(!out)return null;
 const items=s.backlog.splice(0,count);for(const item of items)s.chars-=item.text.length;
 out._tleUplink=s.run+':'+(++s.next);
 s.replayJob={id:out._tleUplink,started:now,items};
 return out;
};
const restore=job=>{
 for(const item of job.items)s.chars+=item.text.length;
 s.backlog=job.items.concat(s.backlog);trim();
};
const answered=(job,live)=>{
 const code=msg.statusCode,body=msg.payload&&typeof msg.payload==='object'?msg.payload:{};
 if(code===202){s.down=false;if(!s.backlog.length)s.warned=false;return;}
 const saturated=code===503&&body.cloud==='saturated';
 const again=saturated||!Number.isInteger(code)||code>=500||code===408||code===429;
 if(live){if(again||(code===409&&body.code==='OBSERVER_STALE'))keep(job.sample);}
 else if(again)restore(job);
 else s.dropped+=job.items.length;
 if(saturated)s.holdUntil=now+config.saturatedMs;
 else if(again)unreachable();
 else if(code!==409)node.warn('平台拒绝了采集数据（HTTP '+code+'）');
};
if(msg._tleUplink){
 // The HTTP node reports a failure on its output and to the catch node; only the first answer counts.
 const live=s.liveJob&&s.liveJob.id===msg._tleUplink,replay=s.replayJob&&s.replayJob.id===msg._tleUplink;
 if(!live&&!replay)return null;
 const job=live?s.liveJob:s.replayJob;
 if(live)s.liveJob=null;else s.replayJob=null;
 answered(job,live);report();
 return s.down?null:nextLive();
}
if(msg._tleUplinkTick===true){
 const silent=job=>job&&now-job.started>=config.answerTimeoutMs;
 if(silent(s.liveJob)){const job=s.liveJob;s.liveJob=null;keep(job.sample);unreachable();report();}
 if(silent(s.replayJob)){const job=s.replayJob;s.replayJob=null;restore(job);unreachable();report();}
 // Nothing to replay: let the next live reading find out whether the Manager is back.
 if(s.down&&now>=s.retryAt&&!s.backlog.length&&!s.replayJob)s.down=false;
 return nextReplay();
}
const payload=msg.payload;
if(!payload||typeof payload!=='object')return null;
const services=payload.services||[{serviceCode:msg.serviceId,values:payload.values}];
if(msg._tleBacklog){
 keep({observerId:msg._tleBacklog.observerId,runNonce:msg._tleBacklog.runNonce,at:now,services});report();
 return null;
}
const meta=payload.__tlePresence;
if(!meta)return null;
const sample=meta.kind==='sample'&&meta.report!==false?{observerId:meta.observerId,runNonce:meta.runNonce,at:now,services}:null;
if(s.down||s.live.length>=config.maxLive){keep(sample);report();return null;}
s.live.push({sample,body:{nodeId:msg.nodeId,serviceId:msg.serviceId,collectedAt:now,data:payload}});
return nextLive();`;

export function uplinkFlow(nodeId: string): FlowNode[] {
  return [
    { id: 'uplink', type: 'function', z: 'tab', name: '上报 ThingLinks（断线补传）', func: `const config=${JSON.stringify({ nodeId, ...UPLINK_BACKLOG })};\n${BODY}`, initialize: INITIALIZE, finalize: FINALIZE, outputs: 1, timeout: 1, noerr: 0, libs: [], x: 990, y: 160, wires: [['uplink-http']] },
    { id: 'uplink-http', type: 'http request', z: 'tab', name: '提交到边缘管理台', method: 'use', ret: 'obj', paytoqs: 'ignore', url: '', tls: '', persist: false, proxy: '', insecureHTTPParser: false, authType: '', senderr: false, headers: [], x: 1240, y: 160, wires: [['uplink']] },
    { id: 'uplink-http-errors', type: 'catch', z: 'tab', name: '管理台暂不可达', scope: ['uplink-http'], uncaught: false, x: 750, y: 80, wires: [['uplink']] },
    { id: 'uplink-tick', type: 'inject', z: 'tab', name: '检查待补传数据', props: [{ p: '_tleUplinkTick', v: 'true', vt: 'bool' }], repeat: '1', crontab: '', once: true, onceDelay: 1, x: 750, y: 40, wires: [['uplink']] },
  ];
}
