import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { createRelay } from '../server/src/relay.js';

function makeUdpEcho(family, bindAddr) {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket(family);
    const seen = [];
    s.on('message', (msg, rinfo) => {
      seen.push(msg.toString('utf8'));
      s.send(Buffer.concat([Buffer.from('echo:'), msg]), rinfo.port, rinfo.address);
    });
    s.once('error', reject);
    s.bind(0, bindAddr, () => resolve({ s, seen, port: s.address().port }));
  });
}

test('createRelay forwards c2s UDP and returns s2c replies for BOTH IPv4 and IPv6 destinations (no udp4->IPv6 EINVAL)', async (t) => {
  const v4 = await makeUdpEcho('udp4', '127.0.0.1');
  const v6 = await makeUdpEcho('udp6', '::1');
  const relay = createRelay({ host: '127.0.0.1', port: 0, httpPort: 0, flowIdleMs: 60000, udpBindPort: 0, decoder: false, token: null });
  const info = await relay.start();
  const tcpPort = info.server.address().port;
  const client = net.connect({ host: '127.0.0.1', port: tcpPort });
  const inbox = [];
  let buf = '';
  client.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx = buf.indexOf('\n');
    while (idx >= 0) {
      try { inbox.push(JSON.parse(buf.slice(0, idx))); } catch {}
      buf = buf.slice(idx + 1);
      idx = buf.indexOf('\n');
    }
  });
  t.after(async () => {
    client.destroy();
    relay.stop();
    v4.s.close(); v6.s.close();
  });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('error', reject); });
  const waitForMsg = (pred, label) => new Promise((resolve, reject) => {
    const started = Date.now();
    const iv = setInterval(() => {
      const hit = inbox.find(pred);
      if (hit) { clearInterval(iv); resolve(hit); return; }
      if (Date.now() - started > 3000) { clearInterval(iv); reject(new Error('timeout waiting for ' + label)); }
    }, 25);
  });
  client.write(JSON.stringify({ type: 'hello' }) + '\n');
  await waitForMsg((m) => m.type === 'welcome', 'welcome');

  // IPv4 packet with valid 32-byte KCP PUSH header (cmd 0x51, frg 0, len 0) so parseSegments succeeds
  const makeKcpSeg = (sn) => { const b = Buffer.alloc(32); b.writeUInt32LE(0x11223344, 0); b.writeUInt32LE(0x55667788, 4); b[8] = 0x51; b.writeUInt32LE(sn >>> 0, 16); b.writeUInt32LE(0, 24); return b; };
  client.write(JSON.stringify({ type: 'c2s', src: '127.0.0.1', sport: 54123, dst: '127.0.0.1', dport: v4.port, data: makeKcpSeg(100).toString('base64') }) + '\n');
  await waitForMsg((m) => m.type === 's2c' && m.sport === v4.port, 'IPv4 s2c echo reply');
  assert.equal(v4.seen.length, 1, 'IPv4 echo server received forwarded c2s packet');

  // IPv6 packet: previously udp4 socket.send(..., '::1') failed with send EINVAL and v6 server never saw it
  client.write(JSON.stringify({ type: 'c2s', src: '::1', sport: 54124, dst: '::1', dport: v6.port, data: makeKcpSeg(101).toString('base64') }) + '\n');
  const s2cV6 = await waitForMsg((m) => m.type === 's2c' && m.sport === v6.port, 'IPv6 s2c echo reply');
  assert.equal(v6.seen.length, 1, 'IPv6 echo server received forwarded c2s packet via udp6 socket');
  assert.ok(s2cV6.data, 's2c reply payload returned over tunnel for IPv6 flow');
});
