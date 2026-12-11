import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewProtocolConnection } from './connection-review.ts';
import type { Instance } from '../../../../api/types.ts';
import { setLocale } from '../../../../i18n/index.ts';
const instance={id:'line',adminRoot:'/edge/red/line/',ports:[]} as unknown as Instance;
test('inbound TCP and UDP match protocol and container port, never guess an exposed host address',()=>{
  const target={...instance,ports:[{containerPort:15001,hostPort:30001,protocol:'tcp' as const,hostIp:'127.0.0.1',purpose:''}]};
  const tcp=reviewProtocolConnection('builtin:tcp',{mode:'server',port:15001},target);
  assert.match(tcp.details.join(''),/30001/);assert.match(tcp.warnings.join(''),/本机/);
  const udp=reviewProtocolConnection('builtin:udp',{port:15001},target);assert.match(udp.warnings.join(''),/未找到/);
  assert.ok(!tcp.details.some(x=>x.includes('192.168')));
});
test('HTTP push preserves actual base path and does not advertise management origin as public ingress',()=>{
  const result=reviewProtocolConnection('builtin:http-receive',{path:'/devices/report'},instance);
  assert.match(result.details.join(''),/POST \/edge\/red\/line\/api\/devices\/report/);
  assert.match(result.warnings.join(''),/鉴权/);
});
test('expanded IPv6 loopback mappings and wildcard interfaces have the same guidance as short forms',()=>{
  for(const hostIp of ['0:0:0:0:0:0:0:1','::1','::ffff:127.0.0.1']) {
    const target={...instance,ports:[{hostIp,hostPort:30001,containerPort:15001,protocol:'tcp' as const,purpose:''}]};
    assert.match(reviewProtocolConnection('builtin:tcp',{mode:'server',port:15001},target).warnings.join(''),/本机/);
  }
  const target={...instance,ports:[{hostIp:'0:0:0:0:0:0:0:0',hostPort:30001,containerPort:15001,protocol:'tcp' as const,purpose:''}]};
  assert.match(reviewProtocolConnection('builtin:tcp',{mode:'server',port:15001},target).details.join(''),/现场网卡/);
});
test('outbound guidance flags loopback, masks query values and preserves protocol distinctions',()=>{
  const http=reviewProtocolConnection('builtin:http-poll',{url:'http://127.0.0.1:8080/data?token=private',requestTimeout:10000});
  assert.match(http.warnings.join(''),/实例自身/);assert.ok(!JSON.stringify(http).includes('private'));
  assert.match(reviewProtocolConnection('builtin:opcua',{}).details.join(''),/NodeId/);
  assert.match(reviewProtocolConnection('builtin:s7',{}).details.join(''),/DB1,REAL0/);
});
test('English guidance follows the selected locale',()=>{
  setLocale('en-US');
  try {
    const target={...instance,ports:[{containerPort:15001,hostPort:30001,protocol:'tcp' as const,hostIp:'127.0.0.1',purpose:''}]};
    const tcp=reviewProtocolConnection('builtin:tcp',{mode:'server',port:15001},target);
    assert.equal(tcp.title,'Where the device sends data');assert.match(tcp.warnings.join(''),/Edge host itself/);
    assert.match(reviewProtocolConnection('builtin:http-poll',{url:'http://x/data?token=private'}).details[0]!,/query parameters omitted/);
  } finally { setLocale('zh-CN'); }
});

test('MQTT review names the subscription, retained handling and where broker credentials belong', () => {
  const review = reviewProtocolConnection('builtin:mqtt', { host: '192.0.2.20', port: 1883, topic: 'factory/+/meter' });
  const details = review.details.join(' ');
  assert.match(details, /192\.0\.2\.20:1883/);
  assert.match(details, /factory\/\+\/meter/);
  assert.match(details, /保留消息会被丢弃/);
  assert.match(details, /Node-RED/);
  assert.match(review.warnings.join(' '), /通配符/);
  assert.match(reviewProtocolConnection('builtin:mqtt', { host: 'b', topic: 'a/b', acceptRetained: true }).details.join(' '), /会接收/);
  assert.equal(reviewProtocolConnection('builtin:mqtt', { host: 'b', topic: 'a/b' }).warnings.length, 0);
});

test('SNMP review shows the fixed agent port, GET behaviour and the plain-text community caveat', () => {
  const review = reviewProtocolConnection('builtin:snmp', { host: '192.0.2.30', version: '2c', timeout: 3 });
  assert.match(review.details.join(' '), /192\.0\.2\.30:161/);
  assert.match(review.details.join(' '), /v2c.*GET.*3 秒/);
  assert.match(review.warnings.join(' '), /只读团体名/);
});

test('MC and FINS reviews show the configured port, read-only commands and the PLC-side settings they depend on', () => {
  const mc = reviewProtocolConnection('builtin:mc', { host: '192.0.2.40', port: 5002, timeoutMs: 1500 });
  assert.match(mc.details.join(' '), /192\.0\.2\.40:5002/);
  assert.match(mc.details.join(' '), /0401.*1500 毫秒/);
  assert.match(mc.warnings.join(' '), /二进制代码/);
  const fins = reviewProtocolConnection('builtin:fins', { host: '192.0.2.50', port: 9600, localPort: 9700 });
  assert.match(fins.details.join(' '), /192\.0\.2\.50:9600/);
  assert.match(fins.details.join(' '), /0101.*UDP 9700/);
  assert.match(fins.warnings.join(' '), /UDP 9700/);
  assert.match(reviewProtocolConnection('builtin:snmp', { host: 'h', version: '2c' }).details.join(' '), /只跳过对应点位/);
});

test('EtherNet/IP review shows the routed slot or the direct Micro800 path, read-only requests and external access', () => {
  const review = reviewProtocolConnection('builtin:enip', { host: '192.0.2.110', port: 44818, slot: 2, timeoutMs: 1500 });
  assert.match(review.details.join(' '), /192\.0\.2\.110:44818/);
  assert.match(review.details.join(' '), /0x4C.*槽号 2.*1500 毫秒/);
  assert.match(review.warnings.join(' '), /外部访问/);
  const micro = reviewProtocolConnection('builtin:enip', { host: 'plc', port: 44818, controller: 'micro800', slot: 3 }).details.join(' ');
  assert.match(micro, /Micro800.*2000 毫秒/);
  assert.doesNotMatch(micro, /槽号 3/);
});

test('DL/T 645 review shows the serial server port, meter address, read-only command and serial settings', () => {
  const review = reviewProtocolConnection('builtin:dlt645', { host: '192.0.2.70', port: 4001, meterAddress: '201912000123', timeoutMs: 1500 });
  assert.match(review.details.join(' '), /192\.0\.2\.70:4001/);
  assert.match(review.details.join(' '), /11H.*201912000123.*1500 毫秒/);
  assert.match(review.warnings.join(' '), /透明传输.*2400/);
  assert.match(reviewProtocolConnection('builtin:dlt645', { host: 'gw', port: 4001 }).details.join(' '), /表地址 待填写.*2000 毫秒/);
  assert.match(review.details.join(' '), /DL\/T 645-2007/, 'the default version is 2007');
  const old = reviewProtocolConnection('builtin:dlt645', { host: 'gw', port: 4001, meterAddress: 'AAAA12345678', version: '1997' }).details.join(' ');
  assert.match(old, /DL\/T 645-1997.*01H.*AAAA12345678/);
  assert.doesNotMatch(old, /11H/);
});

test('IEC 104 review shows the station port, common address, interrogation period and master registration', () => {
  const review = reviewProtocolConnection('builtin:iec104', { host: '192.0.2.80', port: 2404, commonAddress: 7, giInterval: 300 });
  assert.match(review.details.join(' '), /192\.0\.2\.80:2404/);
  assert.match(review.details.join(' '), /不发送遥控.*公共地址 7.*每 300 秒/);
  assert.match(review.warnings.join(' '), /允许的主站地址/);
  assert.match(reviewProtocolConnection('builtin:iec104', { host: 'rtu', port: 2404 }).details.join(' '), /公共地址 1.*每 600 秒/);
});

test('CoAP review shows the device port, confirmable GET reads, the reply port and the plain-text warning', () => {
  const review = reviewProtocolConnection('builtin:coap', { host: '192.0.2.70', port: 5683, localPort: 56900, timeoutMs: 3000 });
  assert.match(review.details.join(' '), /192\.0\.2\.70:5683/);
  assert.match(review.details.join(' '), /GET.*3000 毫秒.*UDP 56900/);
  assert.match(review.warnings.join(' '), /DTLS/);
  assert.match(reviewProtocolConnection('builtin:coap', { host: 'x', port: 5683 }).details.join(' '), /5000 毫秒.*UDP 56830/);
});

test('BACnet/IP review shows the device port, read-only services, batch size and where replies must arrive', () => {
  const review = reviewProtocolConnection('builtin:bacnet', { host: '192.0.2.60', port: 47808, localPort: 47810, batchSize: 8, timeoutMs: 2000 });
  assert.match(review.details.join(' '), /192\.0\.2\.60:47808/);
  assert.match(review.details.join(' '), /ReadPropertyMultiple，每次最多 8 个属性.*2000 毫秒.*UDP 47810/);
  assert.match(review.warnings.join(' '), /UDP 47810.*47808/);
  assert.match(reviewProtocolConnection('builtin:bacnet', { host: '192.0.2.60', port: 47808 }).details.join(' '), /最多 16 个属性.*3000 毫秒.*UDP 47808/);
});

test('HJ 212 is an inbound TCP path that answers uploads and names the MN filter',()=>{
  const target={...instance,ports:[{containerPort:9012,hostPort:39012,protocol:'tcp' as const,hostIp:'0.0.0.0',purpose:''}]};
  const review=reviewProtocolConnection('builtin:hj212',{port:9012,mn:'010000A8900016F000169DC0'},target);
  assert.match(review.details.join(' '),/39012.*9012/);
  assert.match(review.details.join(' '),/CRC.*9014/);
  assert.match(review.warnings.join(' '),/只接收 MN=010000A8900016F000169DC0/);
  const open=reviewProtocolConnection('builtin:hj212',{port:9012},instance);
  assert.match(open.warnings.join(' '),/未找到/);assert.match(open.warnings.join(' '),/未填写 MN/);
  assert.ok(!open.details.some(x=>/换行或固定字节数/.test(x)));
});
