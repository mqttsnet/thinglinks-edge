import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { defaultAddressPolicy, deliver, redactUrl, sign, validateWebhookUrl } from './webhook.ts';

async function receiver(handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
const allowAll = () => null;

test('deliveries are signed over the timestamp and the exact body', async () => {
  const seen: Array<{ headers: http.IncomingHttpHeaders; body: string }> = [];
  const target = await receiver((req, body, res) => { seen.push({ headers: req.headers, body }); res.writeHead(204).end(); });
  try {
    const secret = 'whsec-0123456789abcdef0123456789';
    const result = await deliver(`${target.url}/hook`, secret, { phase: 'triggered', value: 1.7 }, { policy: allowAll, eventId: 'evt-1', now: () => 1_800_000_000_123, userAgent: 'ThingLinks-Edge/test' });
    assert.deepEqual(result, { ok: true, status: 204 });
    const [{ headers, body }] = seen as [{ headers: http.IncomingHttpHeaders; body: string }];
    assert.equal(headers['content-type'], 'application/json');
    assert.equal(headers['user-agent'], 'ThingLinks-Edge/test');
    assert.equal(headers['x-thinglinks-event'], 'evt-1');
    assert.equal(headers['x-thinglinks-timestamp'], '1800000000');
    assert.equal(headers['x-thinglinks-signature'], `sha256=${createHmac('sha256', secret).update(`1800000000.${body}`).digest('hex')}`);
    assert.deepEqual(JSON.parse(body), { phase: 'triggered', value: 1.7 });
    assert.equal(sign(secret, 1800000000, body), headers['x-thinglinks-signature']);
  } finally { await target.close(); }
});

test('non-2xx, redirects and silent receivers are failures without leaking response details', async () => {
  const target = await receiver((req, _body, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { location: 'http://169.254.169.254/' }).end();
    if (req.url === '/slow') return; // never answers
    res.writeHead(500).end('stack trace with secrets');
    return undefined;
  });
  try {
    const options = { policy: allowAll, eventId: 'e' };
    const failed = await deliver(`${target.url}/fail`, 's', {}, options);
    assert.deepEqual(failed, { ok: false, status: 500, error: '接收方返回 HTTP 500' });
    const redirected = await deliver(`${target.url}/redirect`, 's', {}, options);
    assert.deepEqual(redirected, { ok: false, status: 302, error: '接收方返回 HTTP 302' });
    const slow = await deliver(`${target.url}/slow`, 's', {}, { ...options, timeoutMs: 100 });
    assert.deepEqual(slow, { ok: false, error: '接收方未在限定时间内响应' });
  } finally { await target.close(); }
});

test('the address policy blocks literal and resolved addresses before connecting', async () => {
  let hits = 0;
  const target = await receiver((_req, _body, res) => { hits += 1; res.writeHead(200).end(); });
  try {
    const policy = defaultAddressPolicy({ inContainer: false, interfaces: {} });
    const literal = await deliver(`${target.url}/hook`, 's', {}, { policy, eventId: 'e' });
    assert.equal(literal.ok, false);
    assert.match(literal.error!, /目标地址不允许/);
    const port = new URL(target.url).port;
    const resolved = await deliver(`http://localhost:${port}/hook`, 's', {}, { policy, eventId: 'e' });
    assert.equal(resolved.ok, false);
    assert.match(resolved.error!, /目标地址不允许/);
    assert.equal(hits, 0, 'nothing reached the receiver');
    const refused = await deliver('http://127.0.0.1:9/hook', 's', {}, { policy: allowAll, eventId: 'e' });
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /无法连接接收方/);
  } finally { await target.close(); }
});

test('the default policy blocks loopback, link-local, multicast, own addresses and container networks only', () => {
  const interfaces = {
    eth0: [{ address: '172.18.0.5', netmask: '255.255.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: false, cidr: '172.18.0.5/16' }],
    lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
  };
  const container = defaultAddressPolicy({ inContainer: true, interfaces });
  for (const address of ['127.0.0.1', '127.9.9.9', '0.0.0.0', '169.254.169.254', '224.0.0.1', '::1', 'fe80::1', '::ffff:127.0.0.1', '172.18.0.5', '172.18.200.1']) {
    assert.ok(container(address), address);
  }
  for (const address of ['192.168.1.20', '10.0.0.8', '172.19.0.1', '8.8.8.8', '2001:db8::1']) assert.equal(container(address), null, address);
  const host = defaultAddressPolicy({ inContainer: false, interfaces });
  assert.ok(host('172.18.0.5'), 'own address is always blocked');
  assert.equal(host('172.18.0.6'), null, 'outside a container the interface subnet is the site LAN');
});

test('container networks the Manager joins after the policy was built are blocked too', () => {
  const nic = (address: string) => [{ address, netmask: '255.255.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: false, cidr: `${address}/16` }];
  let interfaces: Record<string, ReturnType<typeof nic>> = { eth0: nic('172.18.0.2') };
  const policy = defaultAddressPolicy({ inContainer: true, interfaces: () => interfaces });
  assert.equal(policy('172.20.0.3'), null, 'instance network not attached yet');
  interfaces = { ...interfaces, eth1: nic('172.20.0.2') };
  assert.ok(policy('172.20.0.3'), 'instance network attached later');
});

test('webhook URLs are http(s) without credentials and are redacted for audit', () => {
  assert.equal(validateWebhookUrl('https://hooks.example/a').hostname, 'hooks.example');
  for (const [value, error] of [['', /不能为空/], ['not a url', /格式无效/], ['file:///etc/passwd', /http 或 https/], ['https://a:b@h.example/', /账号或口令/], ['https://h.example/#x', /片段/], [`https://h.example/${'a'.repeat(600)}`, /512/]] as const) {
    assert.throws(() => validateWebhookUrl(value), error, value);
  }
  assert.equal(redactUrl('https://oapi.example/robot/send?access_token=abc'), 'https://oapi.example/robot/send?…');
  assert.equal(redactUrl('https://hooks.example/a'), 'https://hooks.example/a');
  assert.equal(redactUrl('nope'), '');
});
