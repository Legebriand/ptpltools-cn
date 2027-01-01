import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTransportNotify904, buildMapPlayMoveRsp129, buildS2cWireFrame, swapOneS2cSegment } from '../server/src/s2c-teleport.js';
import { xorKeystream } from '../server/src/decoder.js';
import { parseSegments, CMD_PUSH, SEG_HEADER_SIZE } from '../server/src/kcp.js';
import { parseDeep, pfield, numOf } from '../server/src/deep.js';
import { createHarness } from './helpers.mjs';
import { pbVarint as pv, pbMessage as pm } from '../server/src/proto-build.js';

const key = Buffer.alloc(4096);
for (let i = 0; i < key.length; i++) key[i] = (i * 7 + 13) & 0xff;

function f32(buf, subField) {
  const e = pfield(buf, subField);
  return e && e.f32 !== undefined ? e.f32 : null;
}

test('904 and 129 body builders encode exact PosF floats and Enums, wire XOR roundtrip preserves frame', () => {
  const to = { x: 8.125, y: 0.68, z: 4.0625, angMilli: 53106 };
  const from = { x: 6.0655, y: 0.68, z: 4.0466, angMilli: 53000 };
  const body904 = buildTransportNotify904({ sceneId: 10000030, to, from, reason: 8 });
  const pd = parseDeep(body904);
  assert.equal(Number(numOf(pfield(pd, 1))), 10000030, 'scene_id f1');
  assert.equal(Number(numOf(pfield(pd, 4))), 8, 'reason f4 = TRANSPORT_POINT(8)');
  const toF = pfield(pd, 2).m;
  assert.ok(Math.abs(f32(toF, 1) - 8.125) < 1e-5, 'to_pos X exact');
  assert.ok(Math.abs(f32(toF, 3) - 4.0625) < 1e-5, 'to_pos Z exact');
  assert.equal(Number(numOf(pfield(toF, 4))), 53106, 'Ang milli-degree preserved');
  const fromF = pfield(pd, 3).m;
  assert.ok(Math.abs(f32(fromF, 1) - 6.0655) < 1e-4, 'from_pos X present');

  const wire = buildS2cWireFrame(904, body904, key);
  const plain = xorKeystream(wire, key);
  assert.equal(plain.readUInt16LE(0), 0x6745, 'frame magic after XOR');
  assert.equal(plain.readUInt16BE(2), 904, 'cmdId 904 in frame header');
  const headLen = plain.readUInt16BE(4), bodyLen = plain.readUInt32BE(6);
  assert.equal(plain.length, 12 + headLen + bodyLen, 'total frame length exact');
  assert.ok(plain.subarray(10 + headLen, 10 + headLen + bodyLen).equals(body904), 'body bytes roundtrip');

  const body129 = buildMapPlayMoveRsp129({ guid: 88001, gridFrom: { gx: 100, gz: 200, dir: 1 }, gridTo: { gx: 107, gz: 200, dir: 1 }, backReq: { playGuid: 88001, newPos: to, mapId: 2 } });
  const p129 = parseDeep(body129);
  assert.equal(Number(numOf(pfield(p129, 1))), 88001);
  assert.ok(pfield(p129, 2) && pfield(p129, 3) && pfield(p129, 4), '129 has MyPos, ToPos and BackReq');
});

function makeSeg(sn, frg, cmdByte, data) {
  const h = Buffer.alloc(SEG_HEADER_SIZE);
  h.writeUInt32LE(0x1234, 0); h.writeUInt32LE(0x5678, 4); h[8] = cmdByte; h[9] = frg;
  h.writeUInt16LE(512, 10); h.writeUInt32LE(1000, 12); h.writeUInt32LE(sn, 16); h.writeUInt32LE(40, 20);
  h.writeUInt32LE(data.length, 24);
  const seg = Buffer.alloc(SEG_HEADER_SIZE + data.length); h.copy(seg, 0); data.copy(seg, SEG_HEADER_SIZE);
  return seg;
}
function mkS2cPlainCmd(cmd) {
  const b = Buffer.alloc(14);
  b.writeUInt16LE(0x6745, 0); b.writeUInt16BE(cmd, 2); b.writeUInt16BE(2, 4); b.writeUInt32BE(0, 6);
  return b;
}

test('swapOneS2cSegment replaces only one safe single-fragment push, keeps sn and neighboring segments intact', () => {
  const sAck = makeSeg(50, 0, 0x52, Buffer.alloc(0));
  const sFrag = makeSeg(51, 2, CMD_PUSH, xorKeystream(mkS2cPlainCmd(6), key));
  const sSwap = makeSeg(52, 0, CMD_PUSH, xorKeystream(mkS2cPlainCmd(10328), key));
  const sKeep = makeSeg(53, 0, CMD_PUSH, xorKeystream(mkS2cPlainCmd(5004), key));
  const input = Buffer.concat([sAck, sFrag, sSwap, sKeep]);
  const wire = buildS2cWireFrame(904, Buffer.from([0x08, 0x02]), key);
  const peek = (d) => { const pl = xorKeystream(d, key); return pl.readUInt16BE(2); };
  const r = swapOneS2cSegment(input, wire, peek);
  assert.equal(r.swapped, true); assert.equal(r.origCmd, 10328); assert.equal(r.sn, 52);
  const segs = parseSegments(r.payload).segments;
  assert.equal(segs.length, 4, 'segment count unchanged');
  assert.deepEqual(segs.map((s) => s.sn), [50, 51, 52, 53], 'all sn values unchanged');
  assert.equal(segs[2].frg, 0); assert.equal(peek(segs[2].data), 904, 'segment sn=52 now carries s2c 904');
  assert.ok(r.payload.subarray(segs[0].pos, segs[0].pos + SEG_HEADER_SIZE + segs[0].len).equals(sAck), 'ACK segment untouched');
  assert.ok(r.payload.subarray(segs[1].pos, segs[1].pos + SEG_HEADER_SIZE + segs[1].len).equals(sFrag), 'fragmented segment skipped untouched');
  assert.ok(r.payload.subarray(segs[3].pos, segs[3].pos + SEG_HEADER_SIZE + segs[3].len).equals(sKeep), 'following push untouched');

  const noMatch = Buffer.concat([sAck, sKeep]);
  const r2 = swapOneS2cSegment(noMatch, wire, peek);
  assert.equal(r2.swapped, false); assert.equal(r2.payload, noMatch, 'returns exact original buffer when nothing safe to swap');
});

test('teleportToPosition with Route B s2c hook sends via hook (not c2s 150) and returnRadarOrigin uses hook too', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const h = createHarness(t, {});
  h.c2s(150, pm(6, [pv(1, 5), pv(3, 9), pv(4, 90000)]));
  const calls = [];
  h.dec.setS2cTeleportHook((pos) => { calls.push({ ...pos }); return { ok: true }; });
  const r1 = h.dec.teleportToPosition({ x: 20, y: 1, z: 30, standoffM: 0, snapGround: false });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(calls.length, 1);
  assert.ok(Math.abs(calls[0].x - 20) < 1e-6 && Math.abs(calls[0].z - 30) < 1e-6, 'hook target x/z exact');
  assert.ok(Math.abs(calls[0].y - 1.55) < 1e-6, 'hook target y = snap ground offset (1.3) + 0.25 lift');
  assert.equal(h.injected.filter((f) => f && f.cmdId === 150).length, 0, 'no legacy c2s 150 injected when hook active');
  assert.equal(h.dec.getRadar().teleport.canReturn, true, 'origin saved for return button');
  t.mock.timers.tick(1000);
  const rb = h.dec.returnRadarOrigin();
  assert.equal(rb.ok, true, JSON.stringify(rb));
  assert.equal(calls.length, 2);
  assert.ok(Math.abs(calls[1].x - 5) < 1e-6 && Math.abs(calls[1].z - 9) < 1e-6, 'return origin x/z matches pre-teleport player position');
});
