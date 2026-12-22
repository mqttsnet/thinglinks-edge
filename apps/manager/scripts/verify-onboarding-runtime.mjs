/* global process, console, fetch, setTimeout */
/** Isolated image entrypoint; build and run instructions: verify-onboarding.md. */
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { buildServer } from '../dist/http/app.js';
import { loadConfig } from '../dist/core/config.js';
import { openDb } from '../dist/core/db.js';
import { AuthService } from '../dist/core/auth/service.js';
import { InstanceRepo } from '../dist/core/instance/repo.js';
import { ProxySessionRegistry } from '../dist/core/instance/proxy-session-registry.js';
import { InstanceOperationGate } from '../dist/core/instance/operation-gate.js';
import { getFlowSnapshot } from '../dist/core/flows/admin-client.js';
import { ProtocolDiagnosticService } from '../dist/core/protocols/diagnostics/service.js';
import { ProtocolDiagnosticStore } from '../dist/core/protocols/diagnostics/store.js';
import { diagnosticAdmin, diagnosticGeneration } from '../dist/core/protocols/diagnostics/adapters.js';
import { NodeStore } from '../dist/core/nodes/store.js';
import { NodeCatalog } from '../dist/core/nodes/catalog.js';
import { PlatformPackageService } from '../dist/core/nodes/platform-package.js';
import { PROTOCOL_PACKAGE_PINS } from '../dist/core/protocols/catalog.js';
import { startOnboardingDevices } from './onboarding-devices.mjs';

const require = createRequire('/app/package.json'), bcrypt = require('bcryptjs');
const root = '/tmp/onboarding-acceptance', nrRoot = `${root}/node-red`, moduleRoot = '/opt/protocols/node_modules';
await mkdir(nrRoot, { recursive: true });
await symlink(moduleRoot, `${nrRoot}/node_modules`);
await writeFile(`${nrRoot}/package.json`, JSON.stringify({ name: 'onboarding-acceptance', version: '1.0.0', dependencies: {
  'node-red-contrib-modbus': '5.60.2', 'node-red-contrib-s7': '3.1.3', 'node-red-contrib-opcua': '0.2.355', '@mqttsnet/thinglinks-edge-nodes': '0.0.1',
} }));
const key = randomBytes(32), ingestToken = randomBytes(32).toString('hex');
// This synthetic password belongs solely to the disposable fixture, never a user account.
const adminPassword = 'onboarding-acceptance-only';
const config = loadConfig({ EXTERNAL_URL: 'http://127.0.0.1:19130', LISTEN_PORT: '19130', EDGE_DATA_ROOT: root });
const db = openDb(`${root}/manager.sqlite`), auth = new AuthService(db, key);
auth.createFirstAdmin('admin', adminPassword);
const repo = new InstanceRepo(db, key), id = 'onboarding-acceptance';
const instance = { id, name: '接入向导隔离验收', imageTag: '5.0.7-24-minimal', memLimit: 1024, cpuLimit: 1, adminRoot: '/',
  credSecret: randomBytes(24).toString('hex'), notes: 'Synthetic protocol servers; no business instance', running: true, state: 'running', ports: [], openUrl: '' };
repo.create(instance, [], [{ username: 'fixture', password: adminPassword, permissions: '*' }]); repo.setIngestToken(id, ingestToken);
const target = { upstream: 'http://127.0.0.1:1880', adminRoot: '/', username: 'fixture', password: adminPassword };
const adminRuntime = { target: () => target }, operationGate = new InstanceOperationGate({ assertAllowed() {} });
const store = new NodeStore(`${root}/packages`), catalog = new NodeCatalog(db);
for (const file of await readdir('/app/npm-seed')) if (file.endsWith('.tgz')) store.add(await readFile(`/app/npm-seed/${file}`));
for (const pin of PROTOCOL_PACKAGE_PINS) catalog.approve({ module: pin.module, version: pin.version, actor: 'isolated-verifier' });
const platformPackages = new PlatformPackageService({ store, catalog }); platformPackages.bootstrap();
const diagnosticStore = new ProtocolDiagnosticStore(db);
const nativeAdmin = diagnosticAdmin(adminRuntime);
const diagnostics = new ProtocolDiagnosticService({ store: diagnosticStore, gate: operationGate,
  admin: { ...nativeAdmin, async deleteFlow(instanceId, flowId) {
    // Explicit fault injection for browser recovery acceptance, not a product endpoint.
    if (existsSync(`${root}/block-cleanup`)) throw Error('Acceptance fixture: injected cleanup failure');
    return nativeAdmin.deleteFlow(instanceId, flowId);
  } },
  generationFor: instanceId => diagnosticGeneration(repo, instanceId),
  // The real Node-RED lives in this isolated container. Identity does not access the Docker daemon.
  runtime: { inspect: async () => ({ runtimeId: id, generation: diagnosticGeneration(repo, id), running: true, callbackReady: true }), exists: async value => value === id } });
const batches = [];
const app = buildServer({ config, db, auth, repo, adminRuntime, operationGate, protocolDiagnostics: diagnostics,
  service: { list: async () => [instance], imageOptions: async () => [] }, migrationService: {}, proxySessions: new ProxySessionRegistry(),
  nodeStore: store, nodeCatalog: catalog, platformPackages, cloudSink: async payload => { batches.push(payload); if (batches.length > 2000) batches.shift(); }, webRoot: '/app/web' });
await app.listen({ host: '0.0.0.0', port: 19130 });
const settings = { uiHost: '127.0.0.1', uiPort: 1880, flowFile: 'flows.json', credentialSecret: 'onboarding-isolated-only',
  functionExternalModules: false, adminAuth: { type: 'credentials', users: [{ username: 'fixture', password: bcrypt.hashSync(adminPassword, 8), permissions: '*' }] },
  externalModules: { palette: { allowInstall: false, allowUpload: false, allowList: ['node-red-contrib-modbus', 'node-red-contrib-s7', 'node-red-contrib-opcua', '@mqttsnet/thinglinks-edge-nodes'], denyList: ['*'] } },
  logging: { console: { level: 'warn', metrics: false, audit: false } } };
await writeFile(`${nrRoot}/settings.cjs`, `module.exports=${JSON.stringify(settings)}`);
const devices = await startOnboardingDevices(moduleRoot);
const child = spawn(process.execPath, ['/opt/node-red/node_modules/node-red/red.js', '--userDir', nrRoot, '--settings', `${nrRoot}/settings.cjs`],
  { env: { ...process.env, TLE_MANAGER_URL: 'http://127.0.0.1:19130', TLE_INGEST_TOKEN: ingestToken, TLE_INSTANCE_ID: id }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; child.stdout.on('data', b => { log = (log + b).slice(-16000); }); child.stderr.on('data', b => { log = (log + b).slice(-16000); });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(probe, label, timeout = 30000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { const value = await probe().catch(() => false); if (value) return value; await sleep(100); }
  throw Error(`${label} timed out`);
}
let headers = {};
async function request(path, body, expected = 200, method = body ? 'POST' : 'GET') {
  const response = await fetch(`http://127.0.0.1:19130${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text(); assert.equal(response.status, expected, `${path}: ${text.slice(0, 2000)}`); return text ? JSON.parse(text) : null;
}
const base = `/api/instances/${id}`, checks = [], results = {};
async function trial(protocol, connection, state = 'succeeded') {
  const before = await getFlowSnapshot(target), task = (await request(`${base}/protocol-diagnostics/${protocol}`, connection, 202)).task;
  const result = await waitFor(async () => { const t = (await request(`${base}/protocol-diagnostics/${task.id}`)).task; return t.cleanup === 'done' && t; }, `${protocol} trial cleanup`, 60000);
  assert.equal(result.state, state, JSON.stringify(result));
  const after = await getFlowSnapshot(target); assert.deepEqual(after.flows, before.flows, 'temporary trial flow leaked or changed existing flows');
  results[protocol] = result.result; checks.push(`${protocol}: real Node-RED driver read + leased callback + exact temporary flow cleanup`); return result;
}
async function deploy(templateId, parameters) {
  const input = { templateId, parameters, mode: 'append', trackAcquisition: true };
  const preview = await request(`${base}/flows`, { ...input, dryRun: true }); assert.equal(preview.deployable, true, JSON.stringify(preview));
  await request(`${base}/flows`, { ...input, expectedRevision: preview.revision });
}
async function field(nodeId, count) { return waitFor(async () => { const response = await request(`/api/field/tags?instanceId=${id}&nodeId=${nodeId}`); return response.tags.length === count && response.tags; }, `${nodeId} field values`); }
try {
  await waitFor(() => getFlowSnapshot(target), 'authenticated Node-RED Admin API');
  const login = await fetch('http://127.0.0.1:19130/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: adminPassword }) }); assert.equal(login.status, 200);
  const cookies = login.headers.getSetCookie().map(value => value.split(';')[0]); headers = { cookie: cookies.join('; '), 'x-csrf-token': cookies.find(c => c.startsWith('tle_csrf=')).slice(9) };
  const connection = { host: '127.0.0.1', port: 15020, unitId: 1, interval: 1, clientTimeout: 500, reconnectTimeout: 500 };
  const point = (source, property, extra = {}) => ({ source: String(source), property, dataType: 'uint16be', functionCode: '3', scale: 1, offset: 0, ...extra });
  const points = [point(0, 'temperature', { scale: 0.1, serviceCode: 'boiler' }), point(10, 'pressure', { serviceCode: 'boiler' }),
    point(0, 'temperature', { unitId: 2, pollInterval: 2, serviceCode: 'cooling' }),
    point(5, 'running', { functionCode: '1', dataType: 'boolean', serviceCode: 'boiler' }),
    point(5, 'alarm', { functionCode: '2', dataType: 'boolean', serviceCode: 'boiler' }),
    point(20, 'current', { functionCode: '4', serviceCode: 'boiler' })];
  const legacy = await trial('modbus-tcp', { ...connection, interval: undefined, registerType: 'HoldingRegister', address: 0, quantity: 3 }); assert.deepEqual(legacy.result.registers, [1000, 1001, 1002]);
  const sparse = await trial('modbus-points', { ...connection, points }); assert.equal(sparse.result.points.length, 6); assert.equal(sparse.result.points[0].value, 100); assert.equal(sparse.result.points[2].value, 2000);
  await trial('s7', { host: '127.0.0.1', port: 15030, rack: 0, slot: 1, timeoutMs: 2000, points: [{ source: 'DB1,REAL0', dataType: 'number' }, { source: 'DB1,INT4', dataType: 'number' }, { source: 'DB1,STRING8.20', dataType: 'number' }] });
  assert.deepEqual(results.s7.points.map(p => p.raw), [25, 65, '12']);
  await trial('opcua', { endpoint: 'opc.tcp://127.0.0.1:15040/UA/Fixture', driver: 'compat', securityPolicy: 'None', securityMode: 'None', timeoutMs: 8000, points: [{ source: 'ns=1;s=Temperature', dataType: 'Double' }, { source: 'ns=01;i=00123', dataType: 'Double' }] });
  assert.equal(results.opcua.points[0].raw, 25);
  const start = devices.requests.length;
  await deploy('builtin:modbus-points', { ...connection, nodeId: 'sparse-device', serviceCode: 'boiler', points });
  const sparseTags = await field('sparse-device', 6); assert.equal(sparseTags.find(t => t.serviceCode === 'boiler' && t.tagId === 'temperature').lastValue, 100);
  await sleep(2500);
  const actual = devices.requests.slice(start).filter(r => r.protocol === 'modbus');
  assert.ok(actual.length >= 6); assert.ok(actual.every(r => r.quantity === 1), 'sparse gaps were read');
  assert.deepEqual([...new Set(actual.map(r => r.fc))].sort(), [1, 2, 3, 4]);
  checks.push('Sparse FC1/2/3/4 and multiple units/periods: actual wire requests never span address gaps; scale and service mapping reach field table');
  devices.blocked.add('1:3:10');
  await sleep(1800);
  const failedBefore = await field('sparse-device', 6);
  await sleep(6000);
  const failedAfter = await field('sparse-device', 6);
  const at = (list, serviceCode, tagId) => list.find(tag => tag.serviceCode === serviceCode && tag.tagId === tagId).lastAt;
  assert.equal(at(failedAfter, 'boiler', 'temperature'), at(failedBefore, 'boiler', 'temperature'), 'partial group was uploaded');
  assert.equal(at(failedAfter, 'boiler', 'pressure'), at(failedBefore, 'boiler', 'pressure'), 'failed group timestamp advanced');
  assert.ok(at(failedAfter, 'cooling', 'temperature') > at(failedBefore, 'cooling', 'temperature'), 'healthy group stopped');
  devices.blocked.delete('1:3:10');
  await waitFor(async () => at(await field('sparse-device', 6), 'boiler', 'temperature') > at(failedAfter, 'boiler', 'temperature'), 'failed group recovery');
  checks.push('Actual dropped Modbus response: failed two-block group kept both old timestamps, healthy unit continued, recovered group resumed');
  const many = Array.from({ length: 300 }, (_, index) => point(index, `point_${index}`, { serviceCode: index < 150 ? 'boiler' : 'cooling' }));
  const manyStart = devices.requests.length;
  await deploy('builtin:modbus-points', { ...connection, port: 15020, nodeId: 'points300-device', serviceCode: 'boiler', interval: 3, points: many });
  const tags = await field('points300-device', 300); assert.equal(tags.find(t => t.tagId === 'point_299').lastValue, 1299);
  // Other active fixture collectors read single values. Only this collector sends multi-register blocks.
  const manyRequests = devices.requests.slice(manyStart)
    .filter(r => r.protocol === 'modbus' && r.unitId === 1 && r.fc === 3 && r.quantity > 1)
    .slice(0, 3).map(({ address, quantity }) => ({ address, quantity }));
  assert.deepEqual(manyRequests, [{ address: 0, quantity: 125 }, { address: 125, quantity: 125 }, { address: 250, quantity: 50 }]);
  checks.push('300 real Modbus points split into 125/125/50 register requests and appear under two services');
  await deploy('builtin:s7', { nodeId: 's7-device', serviceCode: 'boiler', host: '127.0.0.1', port: 15030, rack: 0, slot: 1, interval: 1,
    points: [{ source: 'DB1,REAL0', property: 'temperature', dataType: 'number', scale: 2, offset: 1 },
      { source: 'DB1,STRING8.20', property: 'text_number', dataType: 'number', scale: 2, offset: 3 },
      { source: 'DB1,REAL0', property: 'temperature', serviceCode: 'cooling', dataType: 'number', scale: 4, offset: 1 }] });
  const s7Tags = await field('s7-device', 3);
  assert.equal(s7Tags.find(tag => tag.serviceCode === 'boiler' && tag.tagId === 'temperature').lastValue, 51);
  assert.equal(s7Tags.find(tag => tag.tagId === 'text_number').lastValue, 27);
  assert.equal(s7Tags.find(tag => tag.serviceCode === 'cooling').lastValue, 101);
  checks.push('S7 native REAL and STRING reads -> numeric conversion + two-service mapping (51/27/101) -> uplink flow -> Manager field table');
  await deploy('builtin:opcua', { nodeId: 'opcua-device', serviceCode: 'boiler', endpoint: 'opc.tcp://127.0.0.1:15040/UA/Fixture', interval: 1,
    points: [{ source: 'ns=1;s=Temperature', property: 'temperature', dataType: 'Double', scale: 2, offset: 1 }] });
  assert.equal((await field('opcua-device', 1))[0].lastValue, 51);
  checks.push('OPC UA real server Good scalar 25 -> conversion 51 -> uplink flow -> Manager field table');
  devices.blocked.add('1:3:40');
  const beforeCancel = await getFlowSnapshot(target);
  const cancelled = (await request(`${base}/protocol-diagnostics/modbus-points`, { ...connection, clientTimeout: 5000,
    points: [point(40, 'cancel_probe')] }, 202)).task;
  await waitFor(async () => (await request(`${base}/protocol-diagnostics/${cancelled.id}`)).task.state === 'reading', 'active diagnostic lease');
  await request(`${base}/protocol-diagnostics/${cancelled.id}`, undefined, 200, 'DELETE');
  const done = await waitFor(async () => { const task = (await request(`${base}/protocol-diagnostics/${cancelled.id}`)).task; return task.cleanup === 'done' && task; }, 'cancelled task cleanup');
  assert.equal(done.state, 'cancelled'); assert.deepEqual((await getFlowSnapshot(target)).flows, beforeCancel.flows);
  devices.blocked.delete('1:3:40'); checks.push('Cancelled an actually leased/read-in-progress Modbus task; temporary tab removed and all acquisition flows unchanged');
  await waitFor(async () => batches.length > 0, 'Manager microbatch');
  assert.equal(diagnosticStore.unfinished().length, 0);
  const report = { passed: true, checks, results, batchesObserved: batches.length, actualWireRequests: devices.requests.slice(0, 80),
    businessInstancesTouched: false, cloudPersistenceVerified: false, hardwareVerified: false };
  await writeFile(`${root}/result.json`, JSON.stringify(report, null, 2)); console.log(JSON.stringify({ passed: true, checks, report: `${root}/result.json` }));
  console.log('PREVIEW_READY http://127.0.0.1:19130/templates');
  if (process.env.KEEP_PREVIEW === '1') await new Promise(resolve => { process.once('SIGTERM', resolve); process.once('SIGINT', resolve); });
} catch (error) {
  console.error(error); console.error(log);
  console.error(JSON.stringify({ requests: devices.requests.slice(-100), sparseTags: await request(`/api/field/tags?instanceId=${id}&nodeId=sparse-device`).catch(() => null) }));
  process.exitCode = 1;
}
finally { child.kill('SIGTERM'); await diagnostics.close(); await app.close(); await devices.close(); db.close(); }
