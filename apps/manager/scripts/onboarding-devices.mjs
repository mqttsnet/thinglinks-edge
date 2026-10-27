/* global Buffer */
/** Wire-level test devices. These are acceptance fixtures, never loaded by Manager. */
import net from 'node:net';
import { createRequire } from 'node:module';

export async function startOnboardingDevices(moduleRoot) {
  const requests = [], servers = [], blocked = new Set();
  function framed(port, frameLength, respond) {
    const server = net.createServer(socket => {
      let pending = Buffer.alloc(0);
      socket.on('error', () => {});
      socket.on('data', chunk => {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length > 65536) return socket.destroy();
        while (pending.length >= 7) {
          const length = frameLength(pending);
          if (length < 7 || length > 65536) return socket.destroy();
          if (pending.length < length) break;
          const frame = pending.subarray(0, length);
          pending = pending.subarray(length);
          try { const response = respond(frame); if (response) socket.write(response); }
          catch { socket.destroy(); }
        }
      });
    });
    servers.push(server);
    return new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  }
  await framed(15020, b => b.readUInt16BE(4) + 6, request => {
    const unitId = request[6], fc = request[7], address = request.readUInt16BE(8), quantity = request.readUInt16BE(10);
    requests.push({ protocol: 'modbus', unitId, fc, address, quantity, at: Date.now() });
    if (requests.length > 10000) requests.splice(0, 1000);
    if (blocked.has('modbus') || blocked.has(`${unitId}:${fc}:${address}`)) return null;
    const exception = code => { const out = Buffer.from(request.subarray(0, 9)); out.writeUInt16BE(3, 4); out[7] |= 0x80; out[8] = code; return out; };
    if (![1, 2, 3, 4].includes(fc)) return exception(1);
    if (quantity < 1 || quantity > (fc <= 2 ? 2000 : 125) || address + quantity > 65536) return exception(3);
    const count = fc <= 2 ? Math.ceil(quantity / 8) : quantity * 2;
    const response = Buffer.alloc(9 + count);
    request.copy(response, 0, 0, 8); response.writeUInt16BE(count + 3, 4); response[8] = count;
    for (let i = 0; i < quantity; i++) {
      if (fc <= 2) { if ((address + i + unitId) % 2 === 1) response[9 + Math.floor(i / 8)] |= 1 << (i % 8); }
      else response.writeUInt16BE((unitId * 1000 + address + i) % 65536, 9 + 2 * i);
    }
    return response;
  });
  const memory = Buffer.alloc(1024); memory.writeFloatBE(25, 0); memory.writeInt16BE(65, 4); memory[6] = 1;
  memory[8] = 20; memory[9] = 2; memory.write('12', 10, 'ascii');
  await framed(15030, b => b.readUInt16BE(2), request => {
    if (request[5] === 0xe0) { const reply = Buffer.from(request); reply[5] = 0xd0; request.copy(reply, 6, 8, 10); reply.writeUInt16BE(1, 8); return reply; }
    const parameters = request.subarray(17, 17 + request.readUInt16BE(13));
    let param, data = Buffer.alloc(0);
    if (parameters[0] === 0xf0) param = Buffer.from(parameters);
    else if (parameters[0] === 4) {
      if (blocked.has('s7')) return null;
      param = Buffer.from([4, parameters[1]]);
      const values = [];
      for (let i = 0; i < parameters[1]; i++) {
        const item = 2 + i * 12, count = parameters.readUInt16BE(item + 4), address = parameters.readUIntBE(item + 9, 3) / 8;
        requests.push({ protocol: 's7', address, quantity: count, at: Date.now() });
        const value = Buffer.alloc(4 + count + (count % 2 && i < parameters[1] - 1 ? 1 : 0));
        value[0] = 0xff; value[1] = 4; value.writeUInt16BE(count * 8, 2); memory.copy(value, 4, address, address + count); values.push(value);
      }
      data = Buffer.concat(values);
    } else return null;
    const reply = Buffer.alloc(19 + param.length + data.length);
    Buffer.from([3, 0, 0, 0, 2, 0xf0, 0x80, 0x32, 3, 0, 0]).copy(reply);
    reply.writeUInt16BE(reply.length, 2); request.copy(reply, 11, 11, 13);
    reply.writeUInt16BE(param.length, 13); reply.writeUInt16BE(data.length, 15); param.copy(reply, 19); data.copy(reply, 19 + param.length); return reply;
  });
  const require = createRequire(`${moduleRoot}/node-red-contrib-opcua/package.json`);
  const { OPCUAServer, Variant, DataType } = require('node-opcua');
  const opcua = new OPCUAServer({ port: 15040, hostname: '127.0.0.1', resourcePath: '/UA/Fixture',
    buildInfo: { productName: 'Onboarding acceptance device', buildNumber: '1', buildDate: new Date() } });
  await opcua.initialize();
  const namespace = opcua.engine.addressSpace.getOwnNamespace();
  namespace.addVariable({ organizedBy: opcua.engine.addressSpace.rootFolder.objects,
    nodeId: 'ns=1;s=Temperature', browseName: 'Temperature', dataType: 'Double',
    minimumSamplingInterval: 100, value: { get: () => new Variant({ dataType: DataType.Double, value: 25 }) } });
  namespace.addVariable({ organizedBy: opcua.engine.addressSpace.rootFolder.objects,
    nodeId: 'ns=1;i=123', browseName: 'NumericTemperature', dataType: 'Double',
    minimumSamplingInterval: 100, value: { get: () => new Variant({ dataType: DataType.Double, value: 25 }) } });
  await opcua.start();
  return { requests, blocked, async close() { for (const server of servers) server.close(); await opcua.shutdown(0); } };
}
