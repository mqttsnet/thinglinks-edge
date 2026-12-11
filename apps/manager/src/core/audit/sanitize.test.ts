import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditDetail, auditText, requestSecrets } from './sanitize.ts';
import { auditCsv } from './export.ts';
import type { AuditItem } from './types.ts';
test('audit masks nested credentials, PEM and known request secrets without preserving bodies',()=>{
 const secret='audit-private-test';const out=auditDetail(JSON.stringify({before:{pwd:secret},after:{nested:{signKey:secret},func:'hardcoded-token',host:'localhost'}}));
 assert.ok(!out.includes(secret));assert.ok(!out.includes('hardcoded-token'));assert.ok(out.includes('localhost'));
 assert.ok(!auditText('failed audit-private-test',requestSecrets({password:secret})).includes(secret));
 assert.ok(!auditText('-----BEGIN PRIVATE KEY-----\nmaterial\n-----END PRIVATE KEY-----').includes('material'));
});
test('export quotes cells, neutralizes formulas and preserves readable Unicode',()=>{
 const csv=auditCsv([{at:'2026-10-10',actor:'=HYPERLINK("bad")',action:'设置',target:'\t@bad',module:'settings',instanceId:'',source:'console',ip:'',state:'ok',operationId:'',detail:'safe'} as AuditItem]);
 assert.ok(csv.startsWith('\uFEFF'));assert.ok(csv.includes("'=HYPERLINK"));assert.ok(csv.includes("'\t@bad"));assert.ok(csv.includes('设置'));
});

test('sensitive field changes remain explainable without recording either value',()=>{
 const detail=auditDetail(JSON.stringify({before:{password:'old-private-value'},after:{password:'new-private-value'}}));
 assert.deepEqual(JSON.parse(detail).sensitiveChanges,['password']);assert.ok(!detail.includes('private-value'));
 assert.deepEqual(JSON.parse(auditDetail(detail)).sensitiveChanges,['password']);
});

test('passthrough binary bodies are never enumerated or copied into audit context',()=>{
 const buffer=Buffer.alloc(8*1024*1024,1);
 assert.deepEqual(requestSecrets(buffer),[]);assert.deepEqual(requestSecrets(new Uint8Array(4096)),[]);
});
