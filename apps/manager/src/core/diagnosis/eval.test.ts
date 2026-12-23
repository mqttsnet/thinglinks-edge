/**
 * 诊断评测集（C3 出口指标：第一条建议即命中根因 ≥ 70%）。
 *
 * 每个场景是一份带标注的事实快照：根因之外，刻意叠加它会引起的症状和无关的噪声，
 * 检验的是排序和「根因吸收症状」，不只是单条规则能不能命中。另有健康对照：不应出现 warning / critical。
 * 场景里的日志与错误文本取自 Node-RED 5.0.7、mqtt.js 与本仓库代码的真实输出格式。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnose } from './engine.ts';
import { RULES } from './rules.ts';
import type { DiagnosisFacts, OfflineDevice } from './facts.ts';
import { MIN, ago, bootLog, cloudDown, facts, health, instance, nr } from './diagnosis.fixtures.ts';

interface Scenario { name: string; facts: DiagnosisFacts; expect: string | string[]; cause?: RegExp }

const chatter = (n: number) => Array.from({ length: n }, (_, i) => nr('info', `[modbus-read:PLC-1] poll ${i}`));
/** 默认是自己搭的流程：没有采集状态节点，也没有能探测的地址 */
const offline = (ids: string[], over: Partial<OfflineDevice> = {}) => ({
  total: ids.length + 2, unknown: 0,
  offline: ids.map((nodeId): OfflineDevice => ({ nodeId, protocol: '', address: '', collector: 'unknown', probe: null, failure: null, ...over })),
});
const modbus = (over: Partial<OfflineDevice> = {}): Partial<OfflineDevice> => ({ protocol: 'modbus-tcp', address: '192.0.2.10:502', collector: 'running', ...over });
const probe = (outcome: NonNullable<OfflineDevice['probe']>['outcome'], error: string | null, target = '192.0.2.10:502') => ({ probe: { target, outcome, error } });
/** 真实实例日志：读取失败每轮只写这一行，超时、拒绝连接等原因都不在日志里 */
const modbusFailing = (n = 6) => Array.from({ length: n }, () => nr('warn', '[modbus-flex-getter:读取寄存器] Modbus Failure On State activated Get More About It By Logging'));
const killedInstall = (module: string) => [
  ...bootLog(), nr('info', `Installing module: ${module}, version: 0.2.355`),
  nr('warn', `Installation of module ${module} failed:`), nr('warn', '------------------------------------------'),
  nr('warn', 'Error: Command failed: /usr/local/bin/node /usr/local/lib/node_modules/npm/bin/npm-cli.js install --no-audit --no-update-notifier --no-fund --save --save-prefix=~ --omit=dev --engine-strict node-red-contrib-opcua@0.2.355'),
  nr('warn', 'Killed'), nr('warn', '------------------------------------------'),
];
const npmBlock = (module: string, lines: string[]) => [
  ...bootLog(), nr('warn', `Installation of module ${module} failed:`), nr('warn', '------------------------------------------'),
  ...lines.map((l) => nr('warn', l)), nr('warn', '------------------------------------------'),
];

const SCENARIOS: Scenario[] = [
  {
    name: 'NO_PROXY 漏写：两台实例探针都不通',
    expect: 'proxy-no-proxy-internal',
    facts: facts({
      proxy: { configured: true, missingNoProxy: ['thinglinks-edge-manager', 'tle-nr-'] },
      instances: [instance('line-a', { health: health({ app: { ok: false, status: null, error: 'fetch failed' } }) }),
        instance('line-b', { health: health({ app: { ok: false, status: 502 } }) })],
    }),
  },
  {
    name: '代理填了宿主回环地址：容器里连的是自己',
    expect: 'proxy-unreachable',
    facts: facts({
      proxy: { configured: true, missingNoProxy: [], probe: { endpoint: '127.0.0.1:7890', error: 'ECONNREFUSED' } },
      instances: [instance('line-a')],
    }),
  },
  {
    name: '企业代理地址写错：连接超时',
    expect: 'proxy-unreachable',
    facts: facts({ proxy: { configured: true, missingNoProxy: [], probe: { endpoint: '10.20.0.8:3128', error: 'ETIMEDOUT' } } }),
  },
  {
    name: '磁盘写满：缓存写不进、流程报 ENOSPC',
    expect: 'disk-full',
    facts: facts({
      host: { memPercent: 40, diskPercent: 99, diskFreeGb: 0.3 },
      spool: { usagePercent: 40, full: false, policy: 'drop-oldest', dropped: 0, rejected: 0, writeError: '缓存写入失败（ENOSPC）', corrupt: null },
      instances: [instance('line-a', { log: [...bootLog(), nr('error', '[file:save] Error: ENOSPC: no space left on device, write')] }), instance('line-b')],
    }),
  },
  { name: '磁盘 92%', expect: 'disk-full', facts: facts({ host: { memPercent: 40, diskPercent: 92, diskFreeGb: 14 } }) },
  {
    name: '时钟偏差导致云端拒绝',
    expect: 'clock-skew',
    facts: facts({ clock: { offsetMs: 95_000, server: 'ntp.local' }, cloud: cloudDown('Connection refused: Not authorized') }),
  },
  {
    name: '云端口令错误，缓存在丢数据',
    expect: 'cloud-auth-rejected',
    facts: facts({
      cloud: cloudDown('Connection refused: Bad username or password'),
      spool: { usagePercent: 100, full: true, policy: 'drop-oldest', dropped: 3812, rejected: 0, writeError: '', corrupt: null },
    }),
  },
  { name: '自签证书不受信', expect: 'cloud-tls-failed', facts: facts({ cloud: cloudDown('self-signed certificate in certificate chain') }) },
  {
    name: 'TLS 打到明文端口',
    expect: 'cloud-tls-failed', cause: /明文端口/,
    facts: facts({ cloud: cloudDown('C0D7E7B6FB7F0000:error:0A00010B:SSL routines:ssl3_get_record:wrong version number:../deps/openssl/openssl/ssl/record/ssl3_record.c:355:') }),
  },
  {
    name: '域名解析失败，缓存满',
    expect: 'cloud-dns-failed',
    facts: facts({
      cloud: cloudDown('getaddrinfo ENOTFOUND iot.example.com'),
      spool: { usagePercent: 100, full: true, policy: 'drop-newest', dropped: 120, rejected: 0, writeError: '', corrupt: null },
    }),
  },
  {
    name: '有 HTTP 代理时 MQTT 超时',
    expect: 'cloud-unreachable', cause: /不走配置的 HTTP 代理/,
    facts: facts({ proxy: { configured: true, missingNoProxy: [] }, cloud: cloudDown('connect ETIMEDOUT 10.20.1.5:8883') }),
  },
  { name: 'broker 端口拒绝', expect: 'cloud-unreachable', facts: facts({ cloud: cloudDown('connect ECONNREFUSED 10.20.1.5:1883') }) },
  {
    name: '断网缓存损坏',
    expect: 'spool-corrupt',
    facts: facts({ spool: { usagePercent: 12, full: false, policy: 'drop-oldest', dropped: 0, rejected: 44, writeError: '', corrupt: '{"segment":"00000012.seg","offset":4096,"reason":"crc"}' } }),
  },
  {
    name: '文件系统只读',
    expect: 'spool-write-failed', cause: /只读/,
    facts: facts({ spool: { usagePercent: 3, full: false, policy: 'drop-oldest', dropped: 0, rejected: 0, writeError: '缓存写入失败（EROFS: read-only file system）', corrupt: null } }),
  },
  {
    name: '设备编码越权上报',
    expect: 'device-id-not-granted',
    facts: facts({ identityConflicts: [{ nodeId: 'ahu-01', instanceId: 'line-b', owners: ['line-a'], count: 37, lastAt: ago(MIN) }] }),
  },
  { name: '宿主内存 95%', expect: 'host-memory-high', facts: facts({ host: { memPercent: 95, diskPercent: 40, diskFreeGb: 80 } }) },
  {
    name: '实例被 OOM 杀掉后反复重启',
    expect: 'instance-oom',
    facts: facts({
      activeAlerts: ['instance:line-a'],
      instances: [instance('line-a', {
        running: false, state: 'exited', devices: offline(['pump-1', 'pump-2']),
        health: health({ container: { state: 'exited', running: false, restartCount: 5, exitCode: 137, oomKilled: true, startedAt: ago(3 * MIN) }, app: { ok: false, status: null, error: '容器未运行' } }),
      }), instance('line-b')],
    }),
  },
  {
    name: 'Node 堆内存耗尽',
    expect: 'instance-oom',
    facts: facts({
      instances: [instance('line-a', {
        log: [...bootLog(), nr('info', 'poll'), '<--- Last few GCs --->', 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory', ...bootLog()],
        health: health({ container: { restartCount: 4, startedAt: ago(4 * MIN) } }),
      })],
    }),
  },
  { name: '256 MiB 装 opcua，npm 被杀', expect: 'npm-install-killed', facts: facts({ instances: [instance('opc', { memLimitMb: 256, log: killedInstall('node-red-contrib-opcua') })] }) },
  {
    name: '装 opcua 时整个容器被 OOM 杀掉',
    expect: 'npm-install-killed',
    facts: facts({
      instances: [instance('opc', {
        memLimitMb: 256, running: false, state: 'exited', log: npmBlock('node-red-contrib-opcua', ['Error: Command failed: npm install node-red-contrib-opcua@0.2.355']),
        health: health({ container: { state: 'exited', running: false, restartCount: 0, exitCode: 137, oomKilled: true }, app: { ok: false, status: null } }),
      })],
    }),
  },
  {
    // 2026-12-10 真容器复现：npm 被杀，容器还在跑，只留下 OOMKilled 标记和一段空输出
    name: '装 opcua 时 npm 被内核杀掉，容器仍在运行',
    expect: 'npm-install-killed',
    facts: facts({
      instances: [instance('opc', {
        memLimitMb: 256, log: [...npmBlock('node-red-contrib-opcua', ['']), nr('error', 'Error: Install failed')],
        health: health({ container: { exitCode: 0, oomKilled: true } }),
      })],
    }),
  },
  {
    // 2026-12-10 真容器复现：上面那次安装被杀之后，又部署了用到 OPC UA 节点的流程
    name: '装 opcua 被杀后部署 OPC UA 流程：根因是安装被杀，缺节点是它的后果',
    expect: 'npm-install-killed',
    facts: facts({
      instances: [instance('opc', {
        memLimitMb: 256,
        log: [
          ...npmBlock('node-red-contrib-opcua', ['']), nr('error', 'Error: Install failed'),
          nr('info', 'Stopping flows'), nr('info', 'Stopped flows'), nr('info', 'Updated flows'),
          nr('info', 'Waiting for missing types to be registered:'), nr('info', ' - OpcUa-Endpoint'), nr('info', ' - OpcUa-Client'),
        ],
        health: health({ container: { exitCode: 0, oomKilled: true } }),
      })],
    }),
  },
  {
    // 真容器上出过的误报：启动时的网络保护等待行 + 部署后卡在缺节点，曾被当成网络保护故障
    name: '部署后缺节点，没有安装失败',
    expect: 'missing-node-types',
    facts: facts({
      instances: [instance('line-a', {
        log: [...bootLog(), nr('info', 'Stopping flows'), nr('info', 'Stopped flows'), nr('info', 'Updated flows'),
          nr('info', 'Waiting for missing types to be registered:'), nr('info', ' - bacnet-read')],
      })],
    }),
  },
  // 2026-12-10 用真实 CloudRuntime 连真实失败目标得到的 lastError 原文
  { name: '链路被中间设备截断，等不到 CONNACK', expect: 'cloud-unreachable', facts: facts({ cloud: cloudDown('connection closed before CONNACK (192.0.2.1:1883)') }) },
  { name: 'mqtts 填成了明文端口', expect: 'cloud-tls-failed', facts: facts({ cloud: cloudDown('write EPROTO 0012440902000000:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number:../deps/openssl/openssl/ssl/record/methods/tlsany_meth.c:77:') }) },
  { name: 'broker 用自签证书', expect: 'cloud-tls-failed', facts: facts({ cloud: cloudDown('self-signed certificate; if the root CA is installed locally, try running Node.js with --use-system-ca') }) },
  {
    name: '离线源没有这个包',
    expect: 'npm-package-missing',
    facts: facts({ instances: [instance('line-a', { log: npmBlock('node-red-contrib-bacnet', ['npm error code E404', 'npm error 404 Not Found - GET http://thinglinks-edge-manager:19100/npm/node-red-contrib-bacnet - Not found']) })] }),
  },
  {
    name: '代理吞掉了私有源请求',
    expect: 'proxy-no-proxy-internal',
    facts: facts({
      proxy: { configured: true, missingNoProxy: ['thinglinks-edge-manager'] },
      instances: [instance('line-a', { log: npmBlock('node-red-contrib-s7', ['npm error code ECONNREFUSED', 'npm error syscall connect', 'npm error errno ECONNREFUSED', 'npm error FetchError: request to http://thinglinks-edge-manager:19100/npm/node-red-contrib-s7 failed, reason: connect ECONNREFUSED 10.0.0.1:3128']) })],
    }),
  },
  {
    name: '实例解析不出私有源',
    expect: 'npm-registry-unreachable',
    facts: facts({ instances: [instance('line-a', { log: npmBlock('node-red-contrib-s7', ['npm error code EAI_AGAIN', 'npm error request to http://manager.local:19100/npm/node-red-contrib-s7 failed, reason: getaddrinfo EAI_AGAIN manager.local']) })] }),
  },
  {
    name: '缺 Modbus 节点，流程没启动，设备全离线',
    expect: 'missing-node-types',
    facts: facts({
      instances: [instance('line-a', {
        devices: offline(['m1', 'm2', 'm3']),
        log: [...bootLog().slice(0, 5), nr('info', 'Waiting for missing types to be registered:'), nr('info', ' - modbus-read (provided by npm module node-red-contrib-modbus)'), nr('info', ' - modbus-client (provided by npm module node-red-contrib-modbus)')],
        health: health({ flow: { started: false } }),
      })],
    }),
  },
  {
    name: '凭据解不开',
    expect: 'credentials-decrypt-failed',
    facts: facts({
      instances: [instance('line-a', {
        devices: offline(['opc-1']),
        log: [...bootLog().slice(0, 5), nr('warn', 'Error loading credentials: Error: Unsupported state or unable to authenticate data'), nr('warn', 'Error loading flows: Error: Failed to decrypt credentials')],
      })],
    }),
  },
  {
    name: '网络保护没就绪',
    expect: 'network-guard-blocked',
    facts: facts({
      instances: [instance('line-a', {
        running: false, state: 'exited',
        log: ['[network-guard] waiting for verified network isolation', '[network-guard] network isolation unavailable; Node-RED was not started'],
        health: health({ container: { state: 'exited', running: false, exitCode: 78, restartCount: 3, startedAt: ago(5 * MIN) }, app: { ok: false, status: null } }),
      })],
    }),
  },
  {
    name: '镜像架构不对',
    expect: 'image-arch-mismatch',
    facts: facts({
      activeAlerts: ['instance:line-a'],
      instances: [instance('line-a', {
        running: false, state: 'restarting', log: ['exec /usr/local/bin/docker-entrypoint.sh: exec format error', 'exec /usr/local/bin/docker-entrypoint.sh: exec format error'],
        health: health({ container: { state: 'restarting', running: false, exitCode: 255, restartCount: 9, startedAt: ago(MIN) }, app: { ok: false, status: null } }),
      })],
    }),
  },
  {
    name: '节点迁移卡住',
    expect: 'node-migration-manual',
    facts: facts({ instances: [instance('line-a', { migration: { phase: 'manual_required', error: 'verification' }, running: false, state: 'exited', health: health({ container: { state: 'exited', running: false, exitCode: 0 }, app: { ok: false, status: null } }) })] }),
  },
  {
    // 真容器复现（2026-12-10，c3-a）：拷进另一台实例的 flows_cred.json 后重启；流程照常启动但凭据全丢，
    // 上一次运行留下的端口冲突还在日志尾巴里，不能再算
    name: '拷来的数据目录凭据解不开，日志里还留着上一次的端口冲突',
    expect: 'credentials-decrypt-failed',
    facts: facts({
      instances: [instance('line-a', {
        log: [
          ...bootLog(), nr('info', 'Stopping flows'), nr('info', 'Updated flows'), nr('info', 'Starting flows'), nr('info', 'Started flows'),
          nr('error', '[tcp in:listen on 1880] unable to listen on port 1880, error: Error: listen EADDRINUSE: address already in use :::1880'),
          nr('info', 'Stopping flows'), nr('info', 'Stopped flows'),
          ...bootLog().slice(0, 6), nr('info', 'Server now running at http://127.0.0.1:1880/red/line-a/'),
          nr('warn', 'Error loading credentials: SyntaxError: Unexpected token \'\', "\u0019I9"... is not valid JSON'),
          nr('warn', 'Error loading flows: Error: Failed to decrypt credentials'), nr('info', 'Starting flows'), nr('info', 'Started flows'),
        ],
      })],
    }),
  },
  {
    // 真容器复现（2026-12-10）：部署了一个监听 1880 的 tcp in，Node-RED 先报 Started flows 再报冲突
    name: 'TCP 输入节点占了 Node-RED 自己的 1880',
    expect: 'port-in-use',
    facts: facts({
      instances: [instance('line-a', {
        log: [...bootLog(), nr('info', 'Stopping flows'), nr('info', 'Updated flows'), nr('info', 'Starting flows'), nr('info', 'Started flows'),
          nr('error', '[tcp in:listen on 1880] unable to listen on port 1880, error: Error: listen EADDRINUSE: address already in use :::1880')],
      })],
    }),
  },
  {
    name: 'Modbus 服务端口冲突',
    expect: 'port-in-use',
    facts: facts({ instances: [instance('line-a', { log: [...bootLog(), nr('error', '[modbus-server:slave] Error: listen EADDRINUSE: address already in use 0.0.0.0:502')] })] }),
  },
  { name: '实例被人停了', expect: 'instance-down', facts: facts({ instances: [instance('line-a', { running: false, state: 'exited', devices: offline(['a']), health: health({ container: { state: 'exited', running: false, exitCode: 0 }, app: { ok: false, status: null } }) })] }) },
  {
    name: '实例异常退出，原因未知',
    expect: 'instance-down',
    facts: facts({ instances: [instance('line-a', { running: false, state: 'exited', log: [...bootLog(), 'Error: something odd'], health: health({ container: { state: 'exited', running: false, exitCode: 1 }, app: { ok: false, status: null } }) })] }),
  },
  {
    name: '反复重启，原因未知',
    expect: 'instance-restart-loop',
    facts: facts({ activeAlerts: ['instance:line-a'], instances: [instance('line-a', { health: health({ container: { restartCount: 6, startedAt: ago(2 * MIN) } }), log: [...bootLog(), nr('error', 'Uncaught exception: TypeError: x is undefined')] })] }),
  },
  { name: '编辑器不应答', expect: 'instance-app-unreachable', facts: facts({ instances: [instance('line-a', { health: health({ container: { startedAt: ago(30 * MIN) }, app: { ok: false, status: null, error: '探测超时' } }) })] }) },
  {
    name: 'Modbus 设备超时，夹着无关错误',
    expect: 'field-devices-unreachable', cause: /不应答/,
    facts: facts({
      instances: [instance('line-a', {
        devices: offline(['meter-1', 'meter-2']),
        log: [...bootLog(), ...Array.from({ length: 6 }, () => nr('error', '[modbus-read:meter-1] Error: Timed out')), nr('error', '[function:calc] TypeError: Cannot read properties of undefined')],
      })],
    }),
  },
  {
    name: 'S7 没开 PUT/GET',
    expect: 'field-devices-unreachable', cause: /PUT\/GET/,
    facts: facts({ instances: [instance('line-a', { devices: offline(['plc-1']), log: [...bootLog(), nr('error', '[s7 endpoint:plc] Area [132] DB [1] Addr [0] Len [4]: "Accessing the object not allowed"')] })] }),
  },
  {
    name: 'Modbus 设备断电，日志里只有笼统的读取失败',
    expect: 'field-devices-unreachable', cause: /断电或断网/,
    facts: facts({ instances: [instance('line-a', { devices: offline(['meter-1'], modbus(probe('unreachable', 'ETIMEDOUT'))), log: [...bootLog(), ...modbusFailing()] })] }),
  },
  {
    name: 'Modbus 设备拒绝连接，日志里没有任何错误',
    expect: 'field-devices-unreachable', cause: /端口拒绝连接/,
    facts: facts({ instances: [instance('line-a', { devices: offline(['meter-1'], modbus(probe('refused', 'ECONNREFUSED'))) })] }),
  },
  {
    name: 'Modbus 地址连得上但站号不对',
    expect: 'field-devices-unreachable', cause: /站号、协议或帧格式不对/,
    facts: facts({ instances: [instance('line-a', { devices: offline(['meter-1'], modbus(probe('reachable', null))), log: [...bootLog(), ...modbusFailing()] })] }),
  },
  {
    name: '采集流程被停用，设备本身正常',
    expect: 'field-devices-unreachable', cause: /停用、删除，或者改完后没有部署/,
    facts: facts({ instances: [instance('line-a', { devices: offline(['meter-1'], modbus({ collector: 'stopped' })) })] }),
  },
  {
    name: 'SNMP（UDP）设备断电，不能用 TCP 探测',
    expect: 'field-devices-unreachable', cause: /流程在采集，但读不到/,
    facts: facts({ instances: [instance('line-a', { devices: offline(['ups-1'], { protocol: 'snmp', address: '192.0.2.20:161', collector: 'running' }) })] }),
  },
  {
    name: '主动上报的设备没有数据',
    expect: 'field-devices-unreachable', cause: /主动上报/,
    facts: facts({ instances: [instance('line-a', { devices: offline(['rtu-1'], { protocol: 'hj212', address: ':9003', collector: 'running' }) })] }),
  },
  {
    name: '两个独立问题：云域名错 + 实例 OOM',
    expect: ['cloud-dns-failed', 'instance-oom'],
    facts: facts({
      cloud: cloudDown('getaddrinfo ENOTFOUND iot.example.com'),
      instances: [instance('line-a', { running: false, state: 'exited', health: health({ container: { state: 'exited', running: false, exitCode: 137, oomKilled: true }, app: { ok: false, status: null } }) })],
    }),
  },
];

/** 健康对照：允许有提示，但不能有警告或严重 */
const HEALTHY: Array<{ name: string; facts: DiagnosisFacts }> = [
  { name: '一切正常', facts: facts() },
  { name: '没接云', facts: facts({ cloud: { configured: false, state: 'unconfigured', lastError: '', lastErrorAt: null, connectedAt: null, secure: false, rejectUnauthorized: true } }) },
  { name: '长时间运行，日志里早已看不到 Started flows', facts: facts({ instances: [instance('line-a', { log: chatter(500), logComplete: false })] }) },
  { name: '实例刚启动 20 秒，探针还没通', facts: facts({ instances: [instance('line-a', { log: bootLog().slice(0, 5), health: health({ container: { startedAt: ago(20_000) }, app: { ok: false, status: null, error: '探测超时' } }) })] }) },
  { name: '有零星无关错误', facts: facts({ instances: [instance('line-a', { log: [...bootLog(), nr('error', '[function:calc] TypeError: Cannot read properties of undefined')] })] }) },
  { name: '重启过几次但早就稳定了', facts: facts({ instances: [instance('line-a', { health: health({ container: { restartCount: 4, startedAt: ago(9 * 24 * 60 * MIN) } }) })] }) },
  { name: '缓存有积压但没丢', facts: facts({ spool: { usagePercent: 35, full: false, policy: 'drop-oldest', dropped: 0, rejected: 0, writeError: '', corrupt: null } }) },
];

test('first suggestion hits the labelled root cause in at least 70% of scenarios', () => {
  assert.ok(SCENARIOS.length >= 30, `评测集至少 30 个场景，现在 ${SCENARIOS.length}`);
  const misses: string[] = [];
  for (const s of SCENARIOS) {
    const report = diagnose(RULES, s.facts, { locale: 'zh-CN', now: s.facts.now });
    const first = report.findings[0];
    const expected = Array.isArray(s.expect) ? s.expect : [s.expect];
    const hit = first !== undefined && expected.includes(first.ruleId) && (s.cause === undefined || s.cause.test(first.cause));
    if (!hit) misses.push(`${s.name}：期望 ${expected.join('/')}，得到 ${report.findings.map((f) => f.ruleId).join(' > ') || '（无）'}`);
  }
  const rate = (SCENARIOS.length - misses.length) / SCENARIOS.length;
  console.log(`[diagnosis-eval] top-1 ${SCENARIOS.length - misses.length}/${SCENARIOS.length} = ${(rate * 100).toFixed(1)}%`);
  for (const m of misses) console.log(`[diagnosis-eval] miss ${m}`);
  assert.ok(rate >= 0.7, misses.join('\n'));
  assert.deepEqual(misses, [], '目标是全部命中；低于 100% 时先看是规则还是标注的问题');
});

test('healthy gateways produce no warning or critical finding', () => {
  for (const h of HEALTHY) {
    const report = diagnose(RULES, h.facts, { locale: 'zh-CN', now: h.facts.now });
    const loud = report.findings.filter((f) => f.severity !== 'info');
    assert.deepEqual(loud.map((f) => f.ruleId), [], h.name);
  }
});

test('every scenario renders in English too, with no Chinese left in the text', () => {
  for (const s of SCENARIOS) {
    const report = diagnose(RULES, s.facts, { locale: 'en-US', now: s.facts.now });
    for (const f of report.findings) {
      for (const value of [f.title, f.cause, ...f.steps, ...f.evidence.map((e) => e.text)]) {
        assert.doesNotMatch(value, /[一-鿿]/, `${s.name} / ${f.ruleId}: ${value}`);
      }
    }
  }
});

test('the explains graph only names real rules and has no cycles', () => {
  const ids = new Set(RULES.map((r) => r.id));
  assert.equal(ids.size, RULES.length, '规则 id 不能重复');
  const edges = new Map(RULES.map((r) => [r.id, (r.explains ?? []).map((e) => e.split('#')[0]!)]));
  for (const [id, targets] of edges) for (const t of targets) assert.ok(ids.has(t), `${id} 解释了不存在的规则 ${t}`);
  const visiting = new Set<string>(); const done = new Set<string>();
  const visit = (id: string) => {
    assert.ok(!visiting.has(id), `解释关系有环：${id}`);
    if (done.has(id)) return;
    visiting.add(id);
    for (const t of edges.get(id) ?? []) visit(t);
    visiting.delete(id); done.add(id);
  };
  for (const id of ids) visit(id);
});
