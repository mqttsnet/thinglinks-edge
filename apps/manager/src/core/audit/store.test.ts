import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../db.ts';
import { writeAudit as recordAudit } from './write.ts';
import { AUDIT_SCHEMA } from './schema.ts';
import { AuditStore } from './store.ts';
import { auditContext } from './context.ts';

function fixture() {
 const db=openDb(':memory:');if (!db.prepare("SELECT name FROM sqlite_master WHERE name='audit_policy'").get()) db.exec(AUDIT_SCHEMA);
 const store=new AuditStore(db,'boot-a');
 return {db,store};
}
test('operation query groups domain evidence, redacts secrets, and preserves legacy events',()=>{
 const {db,store}=fixture();
 try {
  recordAudit(db,{actor:'alice',action:'settings',detail:JSON.stringify({before:{port:1,password:'test-secret-before'},after:{port:2,password:'test-secret-after'}}),result:'ok'});
  const id=store.begin({actor:'alice',module:'instances',action:'instance-start',target:'line-a',instanceId:'line-a',source:'console',ip:'127.0.0.1',method:'POST',path:'/api/instances/:id/start'});
  auditContext.run({operationId:id,source:'console',ip:'127.0.0.1',instanceId:'line-a'},()=>recordAudit(db,{actor:'alice',action:'start-instance',target:'line-a',result:'ok'}));
  store.finish(id,'ok',204);
  const list=store.list({limit:20});assert.equal(list.items.length,2);
  const detail=store.detail('operation-'+id)!;assert.equal(detail.events.length,1);assert.equal(detail.state,'ok');
  assert.equal(JSON.stringify(list).includes('test-secret'),false);
  assert.equal(store.list({actor:'alice',module:'instances'}).items.length,1);
  assert.equal(store.list({actor:'nobody'}).items.length,0);
 } finally{db.close();}
});
test('cursor pagination is stable and interrupted process operations are unknown',()=>{
 const {db,store}=fixture();
 try {
  for(let i=0;i<4;i++) store.begin({actor:'admin',module:'editor',action:'editor-write',target:'line-a',instanceId:'line-a',source:'editor',ip:'127.0.0.1',method:'POST',path:'/red/line-a/flows'});
  const first=store.list({limit:2});assert.equal(first.items.length,2);assert.ok(first.nextCursor);
  const second=store.list({limit:2,cursor:first.nextCursor!});assert.equal(second.items.length,2);
  assert.equal(new Set([...first.items,...second.items].map(v=>v.id)).size,4);
  assert.ok(new AuditStore(db,'boot-b').list({}).items.every(v=>v.state==='unknown'));
  assert.throws(()=>store.list({cursor:'bad'}),/游标/);
 } finally{db.close();}
});
test('retention starts disabled, requires revision and pruning consent, never removes current running operation',()=>{
 const {db,store}=fixture();
 try {
  const policy=store.policy();assert.equal(policy.enabled,false);
  const id=store.begin({actor:'admin',module:'instances',action:'start',target:'line-a',instanceId:'line-a',source:'console',ip:'',method:'POST',path:'/api/instances/:id/start'});
  recordAudit(db,{actor:'old',action:'settings',result:'ok'});db.prepare("UPDATE audit SET ts='2000-01-01 00:00:00'").run();
  assert.equal(store.prune(),0);
  assert.throws(()=>store.savePolicy({...policy,enabled:true},'admin'),/确认/);
  store.savePolicy({...policy,enabled:true,confirmPrune:true},'admin');assert.equal(store.prune(),1);
  assert.ok(store.detail('operation-'+id));assert.throws(()=>store.savePolicy({...policy,enabled:true,confirmPrune:true},'admin'),/修改/);
 } finally{db.close();}
});

test('result write failure is visible as unknown in the same process',()=>{
 const {db,store}=fixture();try{
 const id=store.begin({actor:'admin',module:'instances',action:'start',target:'line-a',instanceId:'line-a',source:'console',ip:'',method:'POST',path:'/api/instances/:id/start'});
 db.exec("CREATE TRIGGER fail_result BEFORE UPDATE ON audit_operation BEGIN SELECT RAISE(ABORT,'write failed'); END");
 assert.throws(()=>store.finish(id,'ok',204),/write failed/);
 assert.equal(store.detail('operation-'+id)?.state,'unknown');assert.equal(store.list({state:'unknown'}).items.length,1);
 }finally{db.close();}
});

test('capacity maintenance remains bounded and stable after reaching the limit',()=>{
 const {db,store}=fixture();try{
 db.transaction(()=>{for(let i=0;i<1002;i++)recordAudit(db,{actor:'admin',action:'settings',result:'ok',detail:'bounded'});})();
 const policy=store.policy();store.savePolicy({...policy,enabled:true,maxRows:1000,confirmPrune:true},'admin');
 assert.ok(store.prune()>0);
 assert.equal(store.prune(),0,'maintenance must not replace one old row with a cleanup row on every timer');
 assert.equal((db.prepare('SELECT count(*) n FROM audit').get() as {n:number}).n,1000);
 }finally{db.close();}
});

test('long operations page all linked business events without silent truncation',()=>{
 const {db,store}=fixture();try{
 const id=store.begin({actor:'admin',module:'nodes',action:'install',target:'bundle',instanceId:'',source:'console',ip:'',method:'POST',path:'/api/nodes/store'});
 db.transaction(()=>{for(let i=0;i<205;i++)recordAudit(db,{actor:'admin',action:'install-node',target:'package-'+i,operationId:id,result:'ok'});})();
 const first=store.detail('operation-'+id)!;assert.equal(first.events.length,200);assert.ok(first.nextEventId);
 const second=store.detail('operation-'+id,first.nextEventId!)!;assert.equal(second.events.length,5);assert.equal(second.nextEventId,null);
 assert.equal(new Set([...first.events,...second.events].map(event=>event.id)).size,205);
 }finally{db.close();}
});
test('agent calls are their own source and module, so an AI-only view can filter them',()=>{
 const {db,store}=fixture();
 try {
  recordAudit(db,{actor:'agent:line-bot',action:'mcp.tools/call',target:'query_history',source:'agent',instanceId:'line-a',
   detail:JSON.stringify({agent:{id:'0123456789abcdef',name:'line-bot'},tool:'query_history',input:{instanceId:'line-a'},output:{points:3}}),result:'ok'});
  recordAudit(db,{actor:'admin',action:'agent-token-create',target:'line-bot',result:'ok'});
  recordAudit(db,{actor:'alice',action:'settings',result:'ok'});
  const agentOnly=store.list({source:'agent'});
  assert.equal(agentOnly.items.length,1);
  assert.equal(agentOnly.items[0]!.module,'agents');
  assert.equal(store.list({module:'agents'}).items.length,2);
  assert.match(agentOnly.items[0]!.detail,/query_history/);
 } finally{db.close();}
});
