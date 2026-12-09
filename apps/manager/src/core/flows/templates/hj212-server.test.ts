import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { buildHj212Plan, hj212Crc, hj212Frame } from './hj212-address.ts';
import { HJ212_SERVER_FINALIZE, HJ212_SERVER_INITIALIZE, HJ212_TRIAL_INITIALIZE, hj212ServerScript } from './hj212-server.ts';

const point = (source: string, property: string, dataType = 'number') => ({ source, property, dataType, scale: 1, offset: 0 });
const MN = '010000A8900016F000169DC0';
const upload = (cn: string, cp: string, flag = 4, mn = MN, qn = '20260801085857223') => hj212Frame(`QN=${qn};ST=22;CN=${cn};PW=123456;MN=${mn};Flag=${flag};CP=&&${cp}&&`);
type Out = [{ payload: Buffer; _session: unknown }[], { payload: Record<string, unknown> }[]];

function harness(points: Record<string, unknown>[], mn = '', initialize = HJ212_SERVER_INITIALIZE) {
  const plan = buildHj212Plan(points, 'telemetry');
  const func = hj212ServerScript({ mn, reads: plan.reads });
  const errors: string[] = [], warnings: string[] = [];
  let now = 1_000_000;
  const context = createContext({ Buffer, Date: { now: () => now },
    node: { error: (s: string) => errors.push(s), warn: (s: string) => warnings.push(s), status() {} } });
  runInContext(`(function(){${initialize}})()`, context);
  const run = (payload: Buffer | string, session = 'a') => {
    context.msg = { payload: Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'latin1'), _session: { type: 'tcp', id: session } };
    return runInContext(`(function(msg){${func}})(msg)`, context) as Out | null;
  };
  const values = (out: Out | null) => out ? JSON.parse(JSON.stringify(out[1].map(sample => sample.payload))) as unknown[] : [];
  return { run, values, errors, warnings, context, advance: (ms: number) => { now += ms; } };
}

test('a real-time upload becomes one sample; values convert to the row type', () => {
  const h = harness([point('a34004-Rtd', 'pm25'), point('a34004-Flag', 'pm25Flag', 'string'), point('a01001-Rtd', 'temp'), point('SB1-RS', 'running', 'boolean'),
    point('a01002-Rtd', 'humidity'), point('2061:a34004-Avg', 'pm25Hour')]);
  const out = h.run(upload('2011', 'DataTime=20260801085800;a34004-Rtd=35.2,a34004-Flag=N;a01001-Rtd=-1.5E1,a01001-Flag=N;SB1-RS=1;a01002-Rtd=abc'));
  assert.deepEqual(h.values(out), [{ raw_0: 35.2, raw_1: 'N', raw_2: -15, raw_3: true }]);
  assert.equal(out![0].length, 0, 'Flag=4 asks for no answer');
  assert.deepEqual(h.errors, []);
  assert.match(h.warnings.join(), /^HJ 212 字段值无效：a01002-Rtd 的值“abc”不是数值/);
});

test('an upload that asks for an answer gets 9014 on the same connection, and command prefixes select frames', () => {
  const h = harness([point('a34004-Rtd', 'pm25'), point('2061:a34004-Avg', 'pm25Hour'), point('2051:a34004-Avg', 'pm25Minute')]);
  const out = h.run(upload('2061', 'DataTime=20260801080000;a34004-Avg=28.6,a34004-Min=20.1,a34004-Max=40.0,a34004-Flag=N', 5));
  assert.deepEqual(h.values(out), [{ raw_1: 28.6 }]);
  assert.equal(out![0].length, 1);
  const answer = out![0][0]!;
  const segment = `QN=20260801085857223;ST=91;CN=9014;PW=123456;MN=${MN};Flag=4;CP=&&&&`;
  assert.equal(answer.payload.toString('latin1'), hj212Frame(segment));
  assert.deepEqual(JSON.parse(JSON.stringify(answer._session)), { type: 'tcp', id: 'a' });
  // HJ/T 212-2005 (version bits 0) and a split packet: the answer keeps the version, drops D and A
  const old = h.run(hj212Frame(`ST=22;CN=2011;PW=123456;MN=88888880000001;Flag=3;PNUM=2;PNO=1;CP=&&a34004-Rtd=12&&`));
  assert.equal(old![0][0]!.payload.toString('latin1'), hj212Frame('ST=91;CN=9014;PW=123456;MN=88888880000001;Flag=0;CP=&&&&'));
  assert.deepEqual(h.values(old), [{ raw_0: 12 }]);
  // system interaction frames are never answered
  assert.deepEqual(h.run(hj212Frame(`QN=1;ST=91;CN=9011;PW=1;MN=${MN};Flag=5;CP=&&QnRtn=1&&`)), null);
});

test('frames are reassembled per connection: split, joined, preceded by noise', () => {
  const h = harness([point('a34004-Rtd', 'pm25')]);
  const a = upload('2011', 'a34004-Rtd=1'), b = upload('2011', 'a34004-Rtd=2'), c = upload('2011', 'a34004-Rtd=3');
  assert.equal(h.run(a.slice(0, 3), 'a'), null);
  assert.equal(h.run(b.slice(0, 20), 'b'), null);
  assert.deepEqual(h.values(h.run(a.slice(3, 40), 'a')), []);
  assert.deepEqual(h.values(h.run(a.slice(40) + 'xx\r\n' + c, 'a')), [{ raw_0: 1 }, { raw_0: 3 }]);
  assert.deepEqual(h.values(h.run(b.slice(20), 'b')), [{ raw_0: 2 }]);
  assert.deepEqual(h.errors, []);
});

test('bad CRC, a wrong length and an oversized frame are reported and the stream recovers', () => {
  const h = harness([point('a34004-Rtd', 'pm25')]);
  const good = upload('2011', 'a34004-Rtd=7');
  const corrupt = good.replace('a34004-Rtd=7', 'a34004-Rtd=8');
  assert.deepEqual(h.values(h.run(corrupt + good)), [{ raw_0: 7 }]);
  assert.match(h.errors[0]!, /^HJ 212 数据包无效：CRC 校验失败（包内 [0-9A-F]{4}，计算 [0-9A-F]{4}）/);
  const shortLength = good.replace(/^##\d{4}/, '##0010');
  assert.deepEqual(h.values(h.run(shortLength + good)), [{ raw_0: 7 }]);
  assert.match(h.errors[1]!, /^HJ 212 数据包无效：包尾不是回车换行/);
  assert.equal(h.run('##12ab' + good)!.length, 2);
  assert.match(h.errors[2]!, /数据段长度“12ab”不是 4 位数字/);
  assert.equal(h.run(`##9999${'x'.repeat(500)}`), null, 'a long frame waits');
  assert.deepEqual(h.values(h.run(good)), [], 'the next frame is still inside the declared length');
  h.run('y'.repeat(10000));
  assert.deepEqual(h.values(h.run(good)), [{ raw_0: 7 }], 'after the declared length the stream resynchronises');
});

test('MN filter ignores other units, reporting each one once per ten minutes', () => {
  const h = harness([point('a34004-Rtd', 'pm25')], MN);
  assert.deepEqual(h.values(h.run(upload('2011', 'a34004-Rtd=5'))), [{ raw_0: 5 }]);
  const other = h.run(upload('2011', 'a34004-Rtd=6', 5, 'OTHER0000000000000000001'));
  assert.deepEqual(h.values(other), []);
  assert.equal(other![0].length, 1, 'a valid upload is still answered');
  assert.match(h.errors[0]!, /^HJ 212 数据包无效：收到 MN=OTHER0000000000000000001 的数据，与模板填写的 010000A8900016F000169DC0 不一致/);
  h.run(upload('2011', 'a34004-Rtd=6', 4, 'OTHER0000000000000000001'));
  assert.equal(h.errors.length, 1);
  h.advance(600_001);
  h.run(upload('2011', 'a34004-Rtd=6', 4, 'OTHER0000000000000000001'));
  assert.equal(h.errors.length, 2);
});

test('idle connections are forgotten and the number of buffered connections is bounded', () => {
  const h = harness([point('a34004-Rtd', 'pm25')]);
  h.run('##00', 'idle');
  assert.equal(runInContext('globalThis.__tleHj212.sessions.size', h.context), 1);
  h.advance(60_001);
  h.run(upload('2011', 'a34004-Rtd=1'), 'b');
  assert.equal(runInContext('globalThis.__tleHj212.sessions.has("idle")', h.context), false);
  for (let i = 0; i < 130; i++) h.run('##00', `s${i}`);
  assert.equal(runInContext('globalThis.__tleHj212.sessions.size', h.context), 128);
  assert.match(h.errors.at(-1)!, /^HJ 212 数据包无效：同时上传的连接超过 128 个/);
  runInContext(`(function(){${HJ212_SERVER_FINALIZE}})()`, h.context);
  assert.equal(runInContext('globalThis.__tleHj212', h.context), undefined);
});

test('the trial copy keeps unconvertible values as text and reports data uploads without the fields', () => {
  const h = harness([point('a01002-Rtd', 'humidity'), point('SB1-RS', 'running', 'boolean'), point('2061:a34004-Avg', 'pm25Hour')], '', HJ212_TRIAL_INITIALIZE);
  assert.deepEqual(h.values(h.run(upload('2011', 'a01002-Rtd=abc;SB1-RS=2'))), [{ raw_0: 'abc', raw_1: '2' }]);
  assert.equal(h.warnings.length, 0);
  assert.deepEqual(h.values(h.run(upload('2011', 'a01001-Rtd=1'))), [{}], 'a data upload without the fields still ends the trial');
  assert.equal(h.run(upload('9014', '', 4)), null, 'system interaction is not a data upload');
  const hourly = harness([point('2061:a34004-Avg', 'pm25Hour')], '', HJ212_TRIAL_INITIALIZE);
  assert.equal(hourly.run(upload('2011', 'a34004-Rtd=1')), null, 'only the configured command counts');
  assert.deepEqual(hourly.values(hourly.run(upload('2061', 'a34004-Avg=2'))), [{ raw_0: 2 }]);
});

test('the CRC used by the answer is the appendix algorithm', () => {
  assert.equal(hj212Crc('QN=20160801085857223;ST=32;CN=1062;PW=100000;MN=010000A8900016F000169DC0;Flag=5;CP=&&RtdInterval=30&&'), '1C80');
});
