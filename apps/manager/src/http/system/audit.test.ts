import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import { openDb } from '../../core/db.ts';
import { AUDIT_SCHEMA } from '../../core/audit/schema.ts';
import { AuditStore } from '../../core/audit/store.ts';
import { writeAudit } from '../../core/audit/write.ts';
import { AuthService } from '../../core/auth/service.ts';
import { UserRepo } from '../../core/auth/user-repo.ts';
import { ProxySessionRegistry } from '../../core/instance/proxy-session-registry.ts';
import { createContext, type ServerDeps } from '../context.ts';
import { registerAudit } from './audit.ts';
import { registerAuditHooks } from './audit-hooks.ts';

async function fixture(){
 const db=openDb(':memory:');if (!db.prepare("SELECT name FROM sqlite_master WHERE name='audit_policy'").get()) db.exec(AUDIT_SCHEMA);const auth=new AuthService(db);auth.createFirstAdmin('admin','audit-fixture-password');
 const users=new UserRepo(db),temporary=users.create('viewer','viewer','admin');auth.changePassword('viewer',temporary,'audit-fixture-password');
 const headers=async (username:string)=>{const session=await auth.login(username,'audit-fixture-password');assert.ok('sid'in session);return{cookie:`tle_sid=${session.sid}; tle_csrf=proof`,'x-csrf-token':'proof'};};
 const app=Fastify();await app.register(cookie);const store=new AuditStore(db,'boot-test');
 const ctx=createContext({config:{basePath:'',cookieSecure:false,externalUrl:'http://localhost:19100',allowedOrigins:['http://localhost:19100']},db,auth,repo:{},proxySessions:new ProxySessionRegistry()} as unknown as ServerDeps);
 registerAuditHooks(app,ctx,store);registerAudit(app,ctx,store);
 app.post('/api/settings-proof',async(req,reply)=>{if(!ctx.guard(req,reply,{csrf:true,need:'system:manage'}))return;writeAudit(db,{actor:'admin',action:'settings',result:'ok',detail:JSON.stringify({before:{count:1,password:'audit-hidden-value'},after:{count:2,password:'audit-hidden-value'}})});return{ok:true};});
 app.post('/red/line-a/flows',async(req,reply)=>{if(!ctx.guard(req,reply,{csrf:true,need:'system:manage'}))return;return reply.code(204).send();});
 app.post('/api/edge/values',async()=>({ok:true}));
 return{db,app,store,ctx,headers,close:async()=>{await app.close();ctx.disposeEditorSessions();db.close();}};
}
test('audit read/export require administrator; CSRF, filtering and readonly routes are enforced',async t=>{
 const f=await fixture();t.after(f.close);const admin=await f.headers('admin'),viewer=await f.headers('viewer');
 assert.equal((await f.app.inject({url:'/api/audit',headers:viewer})).statusCode,403);
 await f.app.inject({method:'POST',url:'/api/settings-proof',headers:admin,payload:{password:'audit-hidden-value'}});
 const r=await f.app.inject({url:'/api/audit',headers:admin});assert.equal(r.statusCode,200);assert.equal(r.headers['cache-control'],'no-store');
 assert.equal(r.json().items.filter((v:any)=>v.action==='POST /api/settings-proof').length,1);
 const id=r.json().items.find((v:any)=>v.action==='POST /api/settings-proof').id;
 const detail=await f.app.inject({url:'/api/audit/'+id,headers:admin});assert.equal(detail.json().events.length,1);assert.ok(!detail.body.includes('audit-hidden-value'));
 for(const query of ['limit=0','module=invalid','extra=1','from=wrong'])assert.equal((await f.app.inject({url:'/api/audit?'+query,headers:admin})).statusCode,400);
 assert.equal((await f.app.inject({method:'POST',url:'/api/audit/export',headers:{cookie:admin.cookie},payload:{}})).statusCode,403);
 const exported=await f.app.inject({method:'POST',url:'/api/audit/export',headers:admin,payload:{}});assert.equal(exported.statusCode,200);assert.match(exported.headers['content-type']!,/text\/csv/);assert.ok(!exported.body.includes('audit-hidden-value'));assert.ok(exported.body.includes('count'),'export includes linked before/after evidence');
 assert.equal((await f.app.inject({method:'DELETE',url:'/api/audit/'+id,headers:admin})).statusCode,404);
});
test('editor mutation gets attributed; forbidden writes fail; data plane and reads do not create operation noise',async t=>{
 const f=await fixture();t.after(f.close);const admin=await f.headers('admin'),viewer=await f.headers('viewer');
 await f.app.inject({method:'POST',url:'/red/line-a/flows',headers:admin,payload:{flows:[{password:'never-copy-flow-body'}]}});
 await f.app.inject({method:'POST',url:'/api/settings-proof',headers:viewer,payload:{}});
 const rows=f.store.list({}).items;const editor=rows.find(v=>v.source==='editor')!;assert.equal(editor.instanceId,'line-a');assert.equal(editor.state,'ok');assert.equal(editor.actor,'admin');
 assert.ok(rows.some(v=>v.actor==='viewer'&&v.state==='fail'));
 const before=rows.length;await f.app.inject({url:'/api/audit',headers:admin});await f.app.inject({method:'POST',url:'/api/edge/values',headers:admin,payload:{}});
 assert.equal(f.store.list({}).items.length,before);assert.ok(!JSON.stringify(f.store.detail(editor.id)).includes('never-copy-flow-body'));
});

test('actual proxy responses record success/failure and disconnect keeps unknown instead of success',async t=>{
 const {createServer}=await import('node:http');
 const {registerProxy}=await import('../instance/proxy.ts');
 const {InstanceOperationGate}=await import('../../core/instance/operation-gate.ts');
 const db=openDb(':memory:');if (!db.prepare("SELECT name FROM sqlite_master WHERE name='audit_policy'").get()) db.exec(AUDIT_SCHEMA);const store=new AuditStore(db,'proxy-boot');
 const app=Fastify();await app.register(cookie);const auth=new AuthService(db);auth.createFirstAdmin('admin','proxy-audit-test-password');
 const login=await auth.login('admin','proxy-audit-test-password');assert.ok('sid'in login);
 let status=204;
 const upstream=createServer((req,res)=>{req.resume();if(status===0)return;res.writeHead(status);res.end();});
 await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve));const address=upstream.address();assert.ok(address&&typeof address==='object');
 const ctx=createContext({config:{basePath:'',externalUrl:'http://localhost:19100',allowedOrigins:['http://localhost:19100'],cookieSecure:false},db,auth,repo:{get:()=>({id:'line-a'})},proxySessions:new ProxySessionRegistry(),operationGate:new InstanceOperationGate({assertAllowed(){}}),upstreamFor:()=>`http://127.0.0.1:${address.port}`} as unknown as ServerDeps);
 ctx.editorAccess={check:()=>true} as unknown as typeof ctx.editorAccess;
 registerAuditHooks(app,ctx,store);registerProxy(app,ctx);
 t.after(async()=>{upstream.closeAllConnections();await app.close();ctx.disposeEditorSessions();await new Promise<void>(resolve=>upstream.close(()=>resolve()));db.close();});
 const base=await app.listen({host:'127.0.0.1',port:0});const headers={cookie:`tle_sid=${login.sid}`,origin:'http://localhost:19100','content-type':'application/json'};
 assert.equal((await fetch(base+'/red/line-a/flows',{method:'POST',headers,body:'{"flows":[]}'})).status,204);
 status=500;assert.equal((await fetch(base+'/red/line-a/flows',{method:'POST',headers,body:'{}'})).status,500);
 status=0;const controller=new AbortController();const pending=fetch(base+'/red/line-a/flows',{method:'POST',headers,body:'{}',signal:controller.signal}).catch(()=>undefined);
 for(let i=0;i<100&&!store.list({}).items.some(v=>v.state==='running');i++)await new Promise(r=>setTimeout(r,5));
 controller.abort();await pending;
 for(let i=0;i<100&&!store.list({}).items.some(v=>v.state==='unknown');i++)await new Promise(r=>setTimeout(r,5));
 const states=store.list({}).items.map(v=>v.state);assert.ok(states.includes('ok'));assert.ok(states.includes('fail'));assert.ok(states.includes('unknown'));
});

test('flow dry-run is explicitly a preview and model reads are not mutations',async t=>{
 const f=await fixture();t.after(f.close);
 f.app.post('/api/instances/:id/flows',async()=>({dryRun:true}));f.app.post('/api/cloud/model/query',async()=>({model:{}}));
 const headers=await f.headers('admin');
 await f.app.inject({method:'POST',url:'/api/instances/line-a/flows',headers,payload:{dryRun:true}});
 assert.equal(f.store.list({}).items[0]!.action,'flow-preview');
 const before=f.store.list({}).items.length;await f.app.inject({method:'POST',url:'/api/cloud/model/query',headers,payload:{}});
 assert.equal(f.store.list({}).items.length,before);
});

test('user and template operations retain their concrete route target',async t=>{
 const f=await fixture();t.after(f.close);
 f.app.put('/api/users/:username/role',async()=>({ok:true}));
 await f.app.inject({method:'PUT',url:'/api/users/operator-a/role',headers:await f.headers('admin'),payload:{role:'viewer'}});
 assert.equal(f.store.list({}).items[0]?.target,'operator-a');
});

test('early security rejection is audited even before cookie hook with encoded session cookie',async t=>{
 const db=openDb(':memory:');const auth=new AuthService(db);auth.createFirstAdmin('admin','early-audit-fixture-password');
 const session=await auth.login('admin','early-audit-fixture-password');assert.ok('sid'in session);
 const app=Fastify();app.register(cookie);const store=new AuditStore(db,'early-boot');
 const ctx=createContext({config:{basePath:'',cookieSecure:false,externalUrl:'http://localhost:19100',allowedOrigins:['http://localhost:19100']},db,auth,repo:{},proxySessions:new ProxySessionRegistry()} as unknown as ServerDeps);
 registerAuditHooks(app,ctx,store);
 app.addHook('onRequest',async(_req,reply)=>reply.code(403).send({error:'Origin rejected'}));
 app.post('/api/blocked',async()=>({unexpected:true}));
 t.after(async()=>{await app.close();ctx.disposeEditorSessions();db.close();});
 const sid='%'+session.sid.charCodeAt(0).toString(16)+session.sid.slice(1);
 assert.equal((await app.inject({method:'POST',url:'/api/blocked',headers:{cookie:`tle_sid=${sid}`}})).statusCode,403);
 assert.equal(store.list({}).items.length,1);assert.equal(store.list({}).items[0]?.actor,'admin');assert.equal(store.list({}).items[0]?.state,'fail');
});
test('device-code grants are cloud operations naming the code and the instance',async t=>{
 const f=await fixture();t.after(f.close);
 f.app.put('/api/device-identities/:nodeId/instances/:instanceId',async(_req,reply)=>reply.code(204).send());
 await f.app.inject({method:'PUT',url:'/api/device-identities/pump-1/instances/line-b',headers:await f.headers('admin')});
 const row=f.store.list({}).items[0];
 assert.deepEqual([row?.module,row?.target,row?.instanceId],['cloud','pump-1','line-b'],'不能因路径里有 nodeId 被归到「节点」');
});
