import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cloudCertificates, createAlertSampler } from './alert-sample.ts';
import type { CloudConfigRepo } from '../cloud/config-repo.ts';
import type { CloudRuntime } from '../cloud/runtime.ts';
import type { DockerClient } from '../instance/docker-client.ts';
import type { Spool } from '../spool/spool.ts';

test('monitoring never changes instance state and propagates append failure even when flush is healthy',async()=>{
 let inspections=0;
 const sample=createAlertSampler({
  cloud:{status:()=>({configured:true,state:'offline',deviceIdentification:'gateway'})} as unknown as CloudRuntime,
  cloudConfig:{get:()=>undefined} as unknown as CloudConfigRepo,
  spool:{metrics:async()=>({usagePercent:83,writeHealth:'failed',lastFlushError:'',lastAppendError:'存储不可写'})} as unknown as Spool,
  dataDir:'/__nonexistent_tle_test_dir__',
  docker:{list:async()=>[{id:'line-a'}],raw:{getContainer:()=>({inspect:async()=>{inspections++;return{Id:'immutable',Config:{Labels:{'com.mqttsnet.thinglinks-edge.managed':'true','com.mqttsnet.thinglinks-edge.instance':'line-a'}},State:{Running:true},RestartCount:4};}})}} as unknown as DockerClient,
 });
 const result=await sample();assert.equal(inspections,1);assert.equal(result.spool?.writeError,true);assert.equal(result.cloud?.online,false);assert.equal(result.diskPercent,null);assert.deepEqual(result.instances,[{id:'line-a',containerId:'immutable',restartCount:4,running:true}]);
});

test('failed runtime readings are unknown and cannot resolve active incidents',async()=>{
 const sample=createAlertSampler({cloud:{status:()=>({configured:false,state:'unconfigured',deviceIdentification:''})} as unknown as CloudRuntime,cloudConfig:{get:()=>undefined} as unknown as CloudConfigRepo,spool:{metrics:async()=>{throw Error('private failure');}} as unknown as Spool,docker:{list:async()=>{throw Error('unreachable');}} as unknown as DockerClient,dataDir:'/__nonexistent_tle_test_dir__'});
 const result=await sample();assert.deepEqual(result.spool,{usagePercent:null,writeError:null});assert.equal(result.instances,null);assert.deepEqual(cloudCertificates(undefined),[]);
});

test('known storage failure remains observable when capacity scanning also fails',async()=>{
 const sample=createAlertSampler({cloud:{status:()=>({configured:false,state:'unconfigured',deviceIdentification:''})} as unknown as CloudRuntime,cloudConfig:{get:()=>undefined} as unknown as CloudConfigRepo,spool:{writeHealth:'failed',metrics:async()=>{throw Object.assign(Error('storage'),{code:'EACCES'});}} as unknown as Spool,docker:{list:async()=>[]} as unknown as DockerClient,dataDir:'/__nonexistent_tle_test_dir__'});
 assert.deepEqual((await sample()).spool,{usagePercent:null,writeError:true});
});

test('reopened spool with no successful write evidence stays unknown',async()=>{
 const sample=createAlertSampler({cloud:{status:()=>({configured:false,state:'unconfigured',deviceIdentification:''})} as unknown as CloudRuntime,cloudConfig:{get:()=>undefined} as unknown as CloudConfigRepo,spool:{metrics:async()=>({usagePercent:0,writeHealth:'unknown',lastFlushError:'',lastAppendError:''})} as unknown as Spool,docker:{list:async()=>[]} as unknown as DockerClient,dataDir:'/__nonexistent_tle_test_dir__'});
 assert.equal((await sample()).spool?.writeError,null);
});
