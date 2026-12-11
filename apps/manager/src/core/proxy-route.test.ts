import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';
import { internalRouteDispatcher, isInternalHost } from './proxy-route.ts';

const targets = { managerContainer: 'thinglinks-edge-manager', instancePrefix: 'tle-nr-', dockerHost: 'thinglinks-edge-docker-proxy' };

test('instances (by prefix), the Manager, the docker endpoint and loopback are internal; everything else is not', () => {
  for (const host of ['tle-nr-v11-check', 'TLE-NR-line-1', 'thinglinks-edge-manager', 'thinglinks-edge-docker-proxy', 'localhost', '127.0.0.1', '[::1]']) {
    assert.equal(isInternalHost(host, targets), true, host);
  }
  for (const host of ['registry.npmjs.org', 'thinglinks-edge', 'x-tle-nr-1', 'thinglinks-edge-manager.evil.example', '10.0.0.5']) {
    assert.equal(isInternalHost(host, targets), false, host);
  }
  assert.equal(isInternalHost('tle-nr-a', { ...targets, instancePrefix: '' }), false, '空前缀不能把所有主机都当内部');
});

const listen = (server: Server) => new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)));

test('fetch through the router: internal origins go direct, others go to the proxy', async (t) => {
  const direct: string[] = [];
  const proxied: string[] = [];
  const target = createServer((req, res) => { direct.push(req.url ?? ''); res.end('direct'); });
  // undici 的代理一律走 CONNECT 隧道：记下目标，再把隧道接到目标服务上
  const proxy = createServer();
  const tunnels: Socket[] = [];
  proxy.on('connect', (req, client: Socket) => {
    proxied.push(req.url ?? '');
    const [, targetPort] = (req.url ?? '').split(':');
    const upstream = connect(Number(targetPort), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(client); client.pipe(upstream);
    });
    tunnels.push(client, upstream);
  });
  const port = await listen(target);
  const proxyPort = await listen(proxy);

  const outbound = new ProxyAgent(`http://127.0.0.1:${proxyPort}`);
  const directAgent = new Agent();
  const dispatcher = internalRouteDispatcher((host) => host === '127.0.0.1', outbound, directAgent);
  t.after(async () => {
    await Promise.all([dispatcher.close(), directAgent.close()]);
    for (const socket of tunnels) socket.destroy();
    for (const server of [target, proxy]) { server.closeAllConnections(); server.close(); }
  });
  const inside = await undiciFetch(`http://127.0.0.1:${port}/probe`, { dispatcher });
  assert.equal(await inside.text(), 'direct');
  const outside = await undiciFetch(`http://localhost:${port}/upstream`, { dispatcher });
  assert.equal(await outside.text(), 'direct', '经隧道到达同一个服务');
  assert.deepEqual(direct, ['/probe', '/upstream']);
  assert.deepEqual(proxied, [`localhost:${port}`], '只有外部目标经过代理');
});
