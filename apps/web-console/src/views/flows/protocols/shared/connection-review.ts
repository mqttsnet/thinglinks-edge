import type { Instance } from '../../../../api/types.ts';
import { t } from '../../../../i18n/index.ts';
export interface ConnectionReview { title: string; details: string[]; warnings: string[] }
const text=(value:unknown)=>typeof value==='string'?value.trim():'';
function normalizedHost(host: string): string {
  try { return new URL(`http://${host.includes(':')&&!host.startsWith('[')?`[${host}]`:host}/`).hostname.replace(/^\[|\]$/g,'').toLowerCase(); }
  catch { return host.toLowerCase(); }
}
const loopback=(host:string)=>{
  const normalized=normalizedHost(host);
  return normalized==='localhost'||normalized==='::1'||/^127\./.test(normalized)||/^::ffff:7f[0-9a-f]{2}:/.test(normalized);
};
function endpoint(value:unknown): {display:string;host:string} {
  try { const url=new URL(text(value));return {display:`${url.protocol}//${url.host}${url.pathname}${url.search?t('protocols.review.queryOmitted'):''}`,host:url.hostname}; }
  catch{return {display:t('protocols.review.fullUrlRequired'),host:''};}
}
export function reviewProtocolConnection(id: string, values: Record<string,unknown>, instance?: Instance): ConnectionReview {
  const result:ConnectionReview={title:t('protocols.review.title'),details:[],warnings:[]};
  const {details,warnings}=result;
  if(id==='builtin:udp'||id==='builtin:hj212'||id==='builtin:tcp'&&values.mode==='server') {
    const protocol=id==='builtin:udp'?'udp':'tcp';result.title=t('protocols.review.inboundTitle');
    details.push(t('protocols.review.inboundPath',{protocol:protocol.toUpperCase(),port:String(values.port ?? t('protocols.review.notSet'))}));
    if(!instance)warnings.push(t('protocols.review.selectInstance'));
    else {
      const mappings=instance.ports.filter(p=>p.protocol===protocol&&p.containerPort===values.port);
      if(!mappings.length)warnings.push(t('protocols.review.noMapping',{protocol:protocol.toUpperCase()}));
      for(const p of mappings) {
        details.push(t('protocols.review.existingMapping',{hostIp:p.hostIp||t('protocols.review.allInterfaces'),hostPort:p.hostPort,containerPort:p.containerPort,protocol}));
        if(loopback(p.hostIp))warnings.push(t('protocols.review.loopbackMapping'));
        else if(['0.0.0.0','::',''].includes(normalizedHost(p.hostIp)))details.push(t('protocols.review.wildcardAddress'));
      }
    }
    if(id==='builtin:hj212') {
      details.push(t('protocols.review.hj212Framing'));
      warnings.push(t(text(values.mn)?'protocols.review.hj212Mn':'protocols.review.hj212NoMn',{mn:text(values.mn)}));
    } else {
      details.push(protocol==='tcp'?t('protocols.review.tcpFraming'):t('protocols.review.udpFraming'));
      warnings.push(t('protocols.review.oneDevice'));
    }
  } else if(id==='builtin:http-receive') {
    result.title=t('protocols.review.httpTitle');
    const path=text(values.path);
    if(instance&&/^\/[a-zA-Z0-9/_-]+$/.test(path)&&!path.includes('//'))details.push(t('protocols.review.httpPath',{path:`${instance.adminRoot.replace(/\/?$/,'/')}api${path}`}));
    else details.push(t('protocols.review.httpPathPending'));
    details.push(t('protocols.review.httpContentType'));
    warnings.push(t('protocols.review.httpIngress'));
    details.push(t('protocols.review.httpStatus'));
  } else {
    result.title=t('protocols.review.outboundTitle');
    const remote=id==='builtin:http-poll'||id.startsWith('builtin:opcua')?endpoint(values.url??values.endpoint):{display:`${text(values.host)||t('protocols.review.hostPending')}:${id==='builtin:snmp'?161:values.port??''}`,host:text(values.host)};
    details.push(remote.display,t('protocols.review.outboundNoMapping'));
    if(loopback(remote.host))warnings.push(t('protocols.review.loopbackRemote'));
    if(id==='builtin:tcp')details.push(t('protocols.review.tcpClient'));
    if(id==='builtin:snmp') {
      details.push(t('protocols.review.snmpGet',{version:values.version==='1'?'v1':'v2c',timeout:String(values.timeout??5)}));
      warnings.push(t('protocols.review.snmpCommunity'));
    }
    if(id==='builtin:mc') {
      details.push(t('protocols.review.mcRead',{timeout:String(values.timeoutMs??2000)}));
      warnings.push(t('protocols.review.mcPlcSetting'));
    }
    if(id==='builtin:enip') {
      const micro=values.controller==='micro800';
      details.push(t(micro?'protocols.review.enipReadMicro':'protocols.review.enipRead',{slot:String(values.slot??0),timeout:String(values.timeoutMs??2000)}));
      warnings.push(t('protocols.review.enipExternalAccess'));
    }
    if(id==='builtin:fins') {
      details.push(t('protocols.review.finsRead',{localPort:String(values.localPort??9600),timeout:String(values.timeoutMs??2000)}));
      warnings.push(t('protocols.review.finsReply',{localPort:String(values.localPort??9600)}));
    }
    if(id==='builtin:bacnet') {
      details.push(t('protocols.review.bacnetRead',{batch:String(values.batchSize??16),localPort:String(values.localPort??47808),timeout:String(values.timeoutMs??3000)}));
      warnings.push(t('protocols.review.bacnetReply',{localPort:String(values.localPort??47808)}));
    }
    if(id==='builtin:dlt645') {
      const v1997=values.version==='1997';
      details.push(t('protocols.review.dlt645Read',{version:v1997?'1997':'2007',code:v1997?'01H':'11H',address:text(values.meterAddress)||t('protocols.review.notSet'),timeout:String(values.timeoutMs??2000)}));
      warnings.push(t('protocols.review.dlt645SerialServer'));
    }
    if(id==='builtin:iec104') {
      details.push(t('protocols.review.iec104Read',{address:String(values.commonAddress??1),gi:String(values.giInterval??600)}));
      warnings.push(t('protocols.review.iec104Master'));
    }
    if(id==='builtin:coap') {
      details.push(t('protocols.review.coapRead',{timeout:String(values.timeoutMs??5000),localPort:String(values.localPort??56830)}));
      warnings.push(t('protocols.review.coapSecurity'));
    }
    if(id==='builtin:mqtt') {
      details.push(t('protocols.review.mqttTopic',{topic:text(values.topic)||t('protocols.review.notSet')}));
      details.push(values.acceptRetained===true?t('protocols.review.mqttRetainedKept'):t('protocols.review.mqttRetainedDropped'));
      details.push(t('protocols.review.mqttCredentials'));
      if(/[+#]/.test(text(values.topic)))warnings.push(t('protocols.review.mqttWildcard'));
    }
    if(id==='builtin:http-poll')details.push(t('protocols.review.httpPoll',{timeout:String(values.requestTimeout??10000)}));
    if(id.startsWith('builtin:opcua')) {
      details.push(t('protocols.review.opcuaNodeId'));
      details.push(id==='builtin:opcua'?t('protocols.review.opcuaCompat'):t('protocols.review.opcuaSecure'));
    }
    if(id==='builtin:s7') {
      details.push(t('protocols.review.s7Rack',{rack:String(values.rack??0),slot:String(values.slot??1)}));
      details.push(t('protocols.review.s7Address'));
    }
  }
  return result;
}
