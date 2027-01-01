// Route B: server->client (s2c) packet builders and KCP sequence-preserving single-segment substitution.
// Photon-style real movement requires the game client itself to move its local character and report it via native PlayMoveReq (150).
// These helpers craft authentic s2c notify frames (e.g. PlayerTransportNotify 904) and swap them into existing single-fragment
// s2c KCP segments (keeping the same KCP sn so both endpoints' sequence numbers stay contiguous).
import { pbVarint, pbBytes, buildFrame, buildHead } from './proto-build.js';
import { xorKeystream } from './decoder.js';
import { parseSegments, CMD_PUSH, SEG_HEADER_SIZE } from './kcp.js';

// Non-critical, high-frequency s2c push commands that are safe to sacrifice once without gameplay impact
// (NpcMoveRsp 10328, scene tick 2705, heartbeat rsp 6).
export const SAFE_SWAP_S2C_CMDS = new Set([10328, 2705, 6]);

export function float32Field(fieldNo, value) {
  const b = Buffer.alloc(5);
  b[0] = (fieldNo << 3) | 5;
  b.writeFloatLE(Number(value) || 0, 1);
  return b;
}

// PosF { float X = 1; float Y = 2; float Z = 3; int32 Ang = 4 (milli-degrees) }
export function buildPosF(x, y, z, angMilli = null) {
  const parts = [float32Field(1, x), float32Field(2, y), float32Field(3, z)];
  if (angMilli !== null && angMilli !== undefined) parts.push(pbVarint(4, Math.round(Number(angMilli) || 0)));
  return Buffer.concat(parts);
}

// PlayerTransportNotify (904): { uint32 scene_id = 1; PosF to_pos = 2; PosF from_pos = 3; EnterReason reason = 4 }
// EnterReason: 8 = ENTER_REASON_TRANSPORT_POINT (standard point teleport), 5 = ENTER_REASON_GM.
export function buildTransportNotify904({ sceneId, to, from = null, reason = 8 }) {
  if (!to || !Number.isFinite(Number(to.x)) || !Number.isFinite(Number(to.z))) throw new Error('904 to_pos coordinates invalid');
  const sceneNum = Number(sceneId) || 0;
  const parts = [pbVarint(1, sceneNum)];
  const toAng = to.angMilli !== undefined ? to.angMilli : (from && from.angMilli !== undefined ? from.angMilli : null);
  parts.push(pbBytes(2, buildPosF(Number(to.x), Number(to.y) || 0, Number(to.z), toAng)));
  if (from && Number.isFinite(Number(from.x)) && Number.isFinite(Number(from.z))) {
    parts.push(pbBytes(3, buildPosF(Number(from.x), Number(from.y) || 0, Number(from.z), from.angMilli)));
  }
  parts.push(pbVarint(4, Number(reason) || 8));
  return Buffer.concat(parts);
}

// MapPlayMoveRsp (129) candidate: { GUID = 1; Pos MyPos = 2 { x=1,y=2,dir=3 }; Pos ToPos = 3; PlayMoveReq BackReq = 4 }
export function buildMapPlayMoveRsp129({ guid, gridFrom = null, gridTo = null, backReq = null }) {
  const parts = [];
  if (guid !== null && guid !== undefined) parts.push(pbVarint(1, guid));
  if (gridFrom) parts.push(pbBytes(2, Buffer.concat([pbVarint(1, gridFrom.gx), pbVarint(2, gridFrom.gz), pbVarint(3, gridFrom.dir || 1)])));
  if (gridTo) parts.push(pbBytes(3, Buffer.concat([pbVarint(1, gridTo.gx), pbVarint(2, gridTo.gz), pbVarint(3, gridTo.dir || 1)])));
  if (backReq) {
    const br = [];
    if (backReq.playGuid) br.push(pbVarint(3, backReq.playGuid));
    if (backReq.newPos) br.push(pbBytes(6, buildPosF(backReq.newPos.x, backReq.newPos.y, backReq.newPos.z, backReq.newPos.angMilli)));
    if (backReq.mapId) br.push(pbVarint(10, backReq.mapId));
    parts.push(pbBytes(4, Buffer.concat(br)));
  }
  return Buffer.concat(parts);
}

export function buildS2cWireFrame(cmdId, bodyBuf, key) {
  const head = buildHead({ rpcId: 0, clientSequenceId: 0, sentMs: Date.now() });
  const frame = buildFrame(Number(cmdId), head, Buffer.isBuffer(bodyBuf) ? bodyBuf : Buffer.alloc(0));
  return key && key.length ? xorKeystream(frame, key) : frame;
}

const makeReplacementSeg = (seg, data) => {
  const out = Buffer.alloc(SEG_HEADER_SIZE + data.length);
  out.writeUInt32LE(seg.conv >>> 0, 0);
  out.writeUInt32LE(seg.token >>> 0, 4);
  out[8] = CMD_PUSH;
  out[9] = 0;
  out.writeUInt16LE(seg.wnd & 0xffff, 10);
  out.writeUInt32LE(seg.ts >>> 0, 12);
  out.writeUInt32LE(seg.sn >>> 0, 16);
  out.writeUInt32LE(seg.una >>> 0, 20);
  out.writeUInt32LE(data.length, 24);
  out.writeUInt32LE(0, 28);
  data.copy(out, SEG_HEADER_SIZE);
  return out;
};

// Replace at most ONE eligible CMD_PUSH segment (frg===0, non-critical cmd) with wireFrame, preserving KCP sn.
// Returns unchanged original payload buffer and swapped:false when no safe candidate exists.
export function swapOneS2cSegment(payload, wireFrame, peekServerCmd) {
  if (!Buffer.isBuffer(wireFrame) || !wireFrame.length || wireFrame.length > 1200 || typeof peekServerCmd !== 'function') {
    return { payload, swapped: false, origCmd: null, sn: null };
  }
  let parsed = null;
  try { parsed = parseSegments(payload); } catch { return { payload, swapped: false, origCmd: null, sn: null }; }
  if (!parsed || !parsed.segments || !parsed.segments.length) return { payload, swapped: false, origCmd: null, sn: null };
  let target = null;
  let targetCmd = null;
  for (const seg of parsed.segments) {
    if (seg.cmd !== CMD_PUSH || seg.frg !== 0) continue;
    const c = peekServerCmd(seg.data);
    if (c !== null && SAFE_SWAP_S2C_CMDS.has(c)) { target = seg; targetCmd = c; break; }
  }
  if (!target) return { payload, swapped: false, origCmd: null, sn: null };
  const parts = [];
  for (const seg of parsed.segments) {
    if (seg === target) parts.push(makeReplacementSeg(seg, wireFrame));
    else parts.push(payload.subarray(seg.pos, seg.pos + SEG_HEADER_SIZE + seg.len));
  }
  return { payload: Buffer.concat(parts), swapped: true, origCmd: targetCmd, sn: target.sn };
}
