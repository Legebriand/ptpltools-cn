
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { parseDeep, pfield, varintBigOf, bigOf, numOf, readVarintBig } from '../server/src/deep.js';
import { KcpStream, SEG_HEADER_SIZE } from '../server/src/kcp.js';
import { FIELD_TABLES, decodeSchema, retcodeName } from '../server/src/schema.js';
import { pbVarint, pbBytes, writeVarint } from '../server/src/proto-build.js';

function encodeVarintBig(v) {
  const out = [];
  writeVarint(out, v);
  return Buffer.from(out);
}

function pushSeg(sn, frg, data, conv = 0x11223344, token = 0x99) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const b = Buffer.alloc(SEG_HEADER_SIZE + body.length);
  b.writeUInt32LE(conv, 0);
  b.writeUInt32LE(token, 4);
  b[8] = 0x51; // CMD_PUSH
  b[9] = frg;
  b.writeUInt16LE(128, 10);
  b.writeUInt32LE(1000, 12);
  b.writeUInt32LE(sn, 16);
  b.writeUInt32LE(0, 20);
  b.writeUInt32LE(body.length, 24);
  body.copy(b, 32);
  return b;
}

test('deep.js exact BigInt varint: >2^53 IDs no longer rounded, negative two-complement normalized, entry.big populated', () => {
  for (const target of [9007199254740993n, 6148914691236517205n, 2320167296510722105n]) {
    const e = parseDeep(pbVarint(1, target))[0];
    assert.equal(varintBigOf(e), target);
    assert.equal(bigOf(e), target);
    assert.equal(String(numOf(e)), target.toString(), 'numOf returns exact decimal string rather than rounded float');
  }
  // Negative int64 -1 encoded as 10-byte uint64 varint (proto3 sign extension)
  const negBody = Buffer.concat([Buffer.from([0x08]), encodeVarintBig((1n << 64n) - 1n)]);
  const ne = parseDeep(negBody)[0];
  assert.equal(numOf(ne), -1, 'numOf normalizes negative two-complement to exact Number -1');
  assert.equal(varintBigOf(ne), (1n << 64n) - 1n, 'varintBigOf keeps raw unsigned varint exact');
  // Negative varint value 6148914691236517205 (>2^53 but positive <2^63) stays positive
  const posBig = parseDeep(pbVarint(1, 6148914691236517205n))[0];
  assert.equal(String(numOf(posBig)), '6148914691236517205');
});

test('deep.js enforces protobuf max field number 536870911 (2^29-1)', () => {
  const maxField = 536870911n;
  const okBuf = Buffer.concat([encodeVarintBig((maxField << 3n) | 0n), Buffer.from([7])]);
  const okParsed = parseDeep(okBuf);
  assert.equal(okParsed.length, 1);
  assert.equal(okParsed[0].f, 536870911);
  // Field number 536870912 (> max) must be rejected (prevents bogus field_290020912063840260-style entries)
  const badField = 536870912n;
  const badBuf = Buffer.concat([encodeVarintBig((badField << 3n) | 0n), Buffer.from([7])]);
  assert.deepEqual(parseDeep(badBuf), []);
});

test('all real packet-capture bodies parse with zero imprecise varints and valid field numbers', (t) => {
  if (!fs.existsSync('server/packet-capture.jsonl')) { t.skip('local packet-capture.jsonl absent'); return; }
  const lines = fs.readFileSync('server/packet-capture.jsonl', 'utf8').split('\n').filter(Boolean);
  let varintCount = 0;
  function walk(entries) {
    for (const e of entries) {
      assert.ok(e.f >= 1 && e.f <= 536870911, 'field number within protobuf range: ' + e.f);
      if (e.w === 0) {
        varintCount += 1;
        const exact = varintBigOf(e);
        assert.ok(exact !== null);
        const direct = readVarintBig(e.raw, 0).value;
        assert.equal(exact, direct, 'entry.big matches exact BigInt re-parse');
      }
      if (e.m) walk(e.m);
    }
  }
  for (const l of lines) {
    const r = JSON.parse(l);
    let body = Buffer.from(r.bodyHex, 'hex');
    if (body.subarray(0, 4).toString('latin1') === 'ZSTD') {
      try { body = zlib.zstdDecompressSync(body.subarray(4)); } catch { continue; }
    }
    walk(parseDeep(body));
  }
  assert.ok(varintCount > 20000, 'exercised thousands of real varints: ' + varintCount);
});

test('KcpStream reassembles valid frg chains and drops broken partial chains instead of merging into next message', () => {
  // 1. Normal 3-fragment message (frg = 2, 1, 0)
  const ks = new KcpStream('s2c');
  assert.deepEqual(ks.feed(pushSeg(100, 2, 'AAA')), []);
  assert.deepEqual(ks.feed(pushSeg(101, 1, 'BBB')), []);
  const done = ks.feed(pushSeg(102, 0, 'CCC'));
  assert.equal(done.length, 1);
  assert.equal(done[0].toString(), 'AAABBBCCC');

  // 2. Broken chain: frg=2 (expected next frg=1) followed directly by a standalone frg=0 message
  const ks2 = new KcpStream('s2c');
  ks2.feed(pushSeg(200, 2, 'BAD_PART_'));
  const out = ks2.feed(pushSeg(201, 0, 'NEW_COMPLETE'));
  assert.equal(out.length, 1);
  assert.equal(out[0].toString(), 'NEW_COMPLETE', 'partial BAD_PART_ never merged into NEW_COMPLETE');
  assert.ok(ks2.stats.fragmentDrops >= 1, 'fragmentDrops counter incremented on broken chain');

  // 3. Invalid frg >= 128 ignored per kcp_transport.py MAX_FRAGMENTS
  const ks3 = new KcpStream('s2c');
  ks3.feed(pushSeg(300, 200, 'INVALID'));
  assert.equal(ks3.stats.fragmentDrops, 1);
});

test('schema decodeSchema decodes packed double (rd) as 8-byte floats and packed float (rf) as 4-byte floats, rv as varints', () => {
  const key = 'Proto.TestPackedAuditTemp';
  FIELD_TABLES[key] = { 1: ['valsD', 'rd'], 2: ['valsF', 'rf'], 3: ['valsV', 'rv'] };
  try {
    const dBuf = Buffer.alloc(16); dBuf.writeDoubleLE(1.25, 0); dBuf.writeDoubleLE(-3.5, 8);
    const fBuf = Buffer.alloc(8); fBuf.writeFloatLE(0.5, 0); fBuf.writeFloatLE(2.25, 4);
    const vBuf = Buffer.concat([pbVarint(1, 300).subarray(1), pbVarint(1, 5).subarray(1)]); // values 300, 5
    const body = Buffer.concat([pbBytes(1, dBuf), pbBytes(2, fBuf), pbBytes(3, vBuf)]);
    const dec = decodeSchema(key, body);
    assert.ok(dec, 'decoded non-null');
    assert.deepEqual(dec.value.valsD, [1.25, -3.5]);
    assert.deepEqual(dec.value.valsF, [0.5, 2.25]);
    assert.deepEqual(dec.value.valsV, [300, 5]);
    assert.deepEqual(dec.unknown, []);
  } finally {
    delete FIELD_TABLES[key];
  }
});

test('retcodeName matches official retcode.proto enum names', () => {
  assert.equal(retcodeName(0), 'RET_SUCC');
  assert.equal(retcodeName(43), 'RET_PROTO_FREQ_LIMIT');
  assert.equal(retcodeName(145), 'RET_PLAYER_STAMINA_NOT_ENOUGH');
  assert.equal(retcodeName(146), 'RET_NO_PERMISSION');
  assert.equal(retcodeName(601), 'RET_ITEM_NOT_EXIST');
  assert.equal(retcodeName(999999), null);
});


import { udpBindCandidates } from '../server/src/relay.js';
import { buildIpPacket, parseIpPacket, internetChecksum } from '../shared/ip-udp.js';

test('udpBindCandidates never leaves WinDivert-excluded 40000..40099 range even when preferred occupied/invalid', () => {
  for (const pref of [40000, 40007, 12345, undefined, 99999]) {
    const list = udpBindCandidates(pref);
    assert.equal(list.length, 100);
    assert.equal(new Set(list).size, 100, 'no duplicate candidate ports');
    for (const p of list) assert.ok(p >= 40000 && p <= 40099, 'candidate stays inside excluded port window');
  }
  assert.equal(udpBindCandidates(40007)[0], 40007);
  assert.equal(udpBindCandidates(12345)[0], 40000, 'out-of-range preferred ignored in favor of reserved range');
});

test('shared/ip-udp.js buildIpPacket produces valid IPv4/IPv6 UDP checksums (sum==0) and clean oversize rejection', () => {
  const payload = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) % 256));
  for (const [src, dst] of [['192.168.1.20', '47.100.1.5'], ['fd00::1234', '2001:db8::99']]) {
    const pkt = buildIpPacket({ src, dst, sport: 51321, dport: 5341, payload });
    const parsed = parseIpPacket(pkt);
    assert.ok(parsed, 'packet parses as UDP');
    assert.equal(parsed.src, src);
    assert.equal(parsed.dst, dst);
    assert.equal(parsed.sport, 51321);
    assert.equal(parsed.dport, 5341);
    assert.deepEqual(parsed.payload, payload);
    const isV4 = (pkt[0] >> 4) === 4;
    const ipHdrLen = isV4 ? (pkt[0] & 0x0f) * 4 : 40;
    const udpStart = ipHdrLen;
    const udpLen = pkt.readUInt16BE(udpStart + 4);
    const pseudo = Buffer.alloc(isV4 ? 12 : 40);
    if (isV4) { pkt.copy(pseudo, 0, 12, 16); pkt.copy(pseudo, 4, 16, 20); }
    else { pkt.copy(pseudo, 0, 8, 24); pkt.copy(pseudo, 16, 24, 40); }
    if (isV4) { pseudo[9] = 17; pseudo.writeUInt16BE(udpLen, 10); }
    else { pseudo.writeUInt32BE(udpLen, 32); pseudo[39] = 17; }
    const sumBuf = Buffer.concat([pseudo, pkt.subarray(udpStart, udpStart + udpLen)]);
    assert.equal(internetChecksum(sumBuf), 0, 'UDP checksum validates to 0 over pseudo header + datagram');
    if (isV4) assert.equal(internetChecksum(pkt.subarray(0, 20)), 0, 'IPv4 header checksum validates to 0');
  }
  assert.throws(() => buildIpPacket({ src: '1.2.3.4', dst: '5.6.7.8', sport: 1234, dport: 5678, payload: Buffer.alloc(65527) }), /65535-byte/);
});
