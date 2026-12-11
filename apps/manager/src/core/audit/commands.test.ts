import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.ts';
import { CommandBridge } from '../cloud/commands/bridge.ts';
import { AuditStore } from './store.ts';
import type { DownlinkCommand } from '../cloud/gateway.ts';

test('Cloud command audit follows accepted, leased and unknown outcomes without parameter values',async()=>{
 const db=openDb(':memory:');let now=1000;
 db.prepare("INSERT INTO instance(id,name,image_tag,mem_limit,cpu_limit,admin_root,cred_secret) VALUES('line-a','line-a','test',512,0.5,'/red/line-a/','test')").run();
 const bridge=new CommandBridge({db,now:()=>now,cloud:{status:()=>({deviceIdentification:'gateway'}),onCommand:()=>()=>{},onStateChange:()=>()=>{},publishCommandResponse:async()=>{}}});
 const command:DownlinkCommand={topic:'/v1/devices/gateway/command',gatewayId:'gateway',mid:123,body:{deviceIdentification:'device',productIdentification:'product',versionNo:'v1',msgType:'cloudReq',serviceCode:'control',cmd:'set',params:{value:'private-field-value'}}};
 try {
  bridge.registerBindings('line-a',{consumerId:'consumer',nodeId:'device',serviceCode:'control',commands:[{cmd:'set',param:'value'}]});
  await bridge.receive(command);await bridge.receive(command);
  const lease=bridge.next('line-a',{consumerId:'consumer',nodeId:'device',serviceCode:'control'});assert.ok(lease);
  now+=31000;await bridge.tick();
  const rows=new AuditStore(db,'test').list({module:'commands'}).items;
  assert.equal(rows.length,3);assert.equal(new Set(rows.map(v=>v.operationId)).size,1);
  assert.ok(rows.some(v=>v.state==='unknown'));assert.ok(rows.every(v=>v.source==='cloud'&&v.instanceId==='line-a'));
  assert.ok(!JSON.stringify(rows).includes('private-field-value'));
 }finally{await bridge.close();db.close();}
});
test('command changes roll back if their audit cannot be persisted',async()=>{
 const db=openDb(':memory:');const bridge=new CommandBridge({db,cloud:{status:()=>({deviceIdentification:'gateway'}),onCommand:()=>()=>{},onStateChange:()=>()=>{},publishCommandResponse:async()=>{}}});
 try{db.exec("CREATE TRIGGER audit_unavailable BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
 await assert.rejects(bridge.receive({topic:'/v1/devices/gateway/command',gatewayId:'gateway',mid:123,body:{deviceIdentification:'device',productIdentification:'product',versionNo:'v1',msgType:'cloudReq',serviceCode:'control',cmd:'set',params:{value:1}}}),/audit unavailable/);
 assert.equal(bridge.list().length,0);
 }finally{await bridge.close();db.close();}
});
