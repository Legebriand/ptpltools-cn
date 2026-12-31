import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDecoder, parseFrame, xorKeystream } from '../server/src/decoder.js';
import { buildFrame, buildHead, pbVarint, pbMessage, pbBytes, writeVarint } from '../server/src/proto-build.js';
import { parseDeep, pfield, numOf } from '../server/src/deep.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTITY_CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'server', 'data', 'entity-cfg.json'), 'utf8'));

export function typeForConfig(configId) {
  const rows = ENTITY_CFG[String(configId)] || [];
  return rows.length ? Number(rows[0][1]) : 7;
}

export function makePush(data, sn, conv = 0x11223344) {
  const buf = Buffer.alloc(32 + data.length);
  buf.writeUInt32LE(conv >>> 0, 0);
  buf.writeUInt32LE(0x99, 4);
  buf.writeUInt8(0x51, 8);
  buf.writeUInt8(0, 9);
  buf.writeUInt16LE(128, 10);
  buf.writeUInt32LE(1000, 12);
  buf.writeUInt32LE(sn >>> 0, 16);
  buf.writeUInt32LE(sn >>> 0, 20);
  buf.writeUInt32LE(data.length, 24);
  data.copy(buf, 32);
  return buf;
}

export function createHarness(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptpl-merge-test-'));
  const injected = [];
  const key = Object.prototype.hasOwnProperty.call(opts, 'key') ? opts.key : Buffer.alloc(4096, 7);
  const onKeyDerived = opts.onKeyDerived || (() => {});
  const onInjectHook = opts.onInject || null;
  const dec = createDecoder({
    log: () => {},
    key,
    keyFile: null,
    bootstrapKey: opts.bootstrapKey || null,
    bootstrapKeyFile: null,
    stateFile: Object.prototype.hasOwnProperty.call(opts, 'stateFile') ? opts.stateFile : path.join(dir, 'state-cache.json'),
    debugLogFile: null,
    onKeyDerived,
    manualKeyLock: opts.manualKeyLock === true,
    evidenceFile: Object.prototype.hasOwnProperty.call(opts, 'evidenceFile') ? opts.evidenceFile : null,
    dailyStatsFile: Object.prototype.hasOwnProperty.call(opts, 'dailyStatsFile') ? opts.dailyStatsFile : null,
    terrainCacheRoot: Object.prototype.hasOwnProperty.call(opts, 'terrainCacheRoot') ? opts.terrainCacheRoot : null,
    onInject: (frameBuf) => {
      const f = parseFrame(frameBuf);
      injected.push(f);
      if (onInjectHook) onInjectHook(f, injected);
    },
    ...(opts.extra || {}),
  });
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  let s2cSn = 100, c2sSn = 100, rpc = 10, seq = 1;
  const driver = {
    wireKey: opts.wireKey || (key || opts.bootstrapKey),
    injected,
    dir,
    dec,
    s2c(cmdId, body, extraHead) {
      rpc += 1; seq += 1;
      const head = extraHead || buildHead({ rpcId: rpc, clientSequenceId: seq });
      const frame = buildFrame(cmdId, head, body || Buffer.alloc(0));
      const seg = makePush(xorKeystream(frame, driver.wireKey), s2cSn++);
      dec.onServerPacket({ payload: seg, src: '47.117.117.173', sport: 5341, dst: '192.168.1.2', dport: 51000 });
      return frame;
    },
    c2s(cmdId, body, extraHead) {
      rpc += 1; seq += 1;
      const head = extraHead || buildHead({ rpcId: rpc, clientSequenceId: seq });
      const frame = buildFrame(cmdId, head, body || Buffer.alloc(0));
      const seg = makePush(xorKeystream(frame, driver.wireKey), c2sSn++);
      dec.onClientPacket({ payload: seg, src: '192.168.1.2', sport: 51000, dst: '47.117.117.173', dport: 5341 });
      return frame;
    },
  };
  return driver;
}

function pbDouble(field, value) {
  const out = [];
  writeVarint(out, (field << 3) | 1);
  const b = Buffer.alloc(8);
  b.writeDoubleLE(value, 0);
  return Buffer.concat([Buffer.from(out), b]);
}

export function entityParts(spec) {
  const cfg = spec.configId;
  const x = spec.x === undefined ? 10 : spec.x;
  const z = spec.z === undefined ? 20 : spec.z;
  const parts = [
    pbVarint(1, spec.guid),
    pbVarint(2, spec.type || typeForConfig(cfg)),
    pbVarint(3, cfg),
    pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]),
  ];
  if (spec.sizeScale !== undefined && spec.sizeScale !== null) parts.push(pbDouble(20, spec.sizeScale));
  if (spec.f61Raw !== undefined && spec.f61Raw !== null) parts.push(pbVarint(61, spec.f61Raw));
  else if (spec.fishKing) parts.push(pbVarint(61, 1));
  if (spec.colorId) parts.push(pbVarint(46, spec.colorId));
  if (spec.outConfigId !== undefined && spec.outConfigId !== null) parts.push(pbVarint(14, spec.outConfigId));
  if (spec.dropItem) parts.push(pbMessage(44, [pbVarint(1, spec.dropItem.configId), pbVarint(2, spec.dropItem.count || 1)]));
  if (spec.outDataMap) {
    for (const [k, v] of Object.entries(spec.outDataMap)) parts.push(pbMessage(11, [pbVarint(1, Number(k)), pbVarint(2, v)]));
  }
  return parts;
}

export function spawnEntities(driver, specs) {
  const body = Buffer.concat(specs.map((s) => pbMessage(1, entityParts(s))));
  driver.s2c(5018, body);
}

export function learnCaptureTemplate(driver, playerGuid = 10001, toolCfg = 236) {
  const body = Buffer.concat([
    pbVarint(1, playerGuid), pbVarint(2, toolCfg), pbVarint(3, 999001), pbVarint(11, 1),
    pbMessage(14, [pbVarint(1, 889), pbVarint(2, 441), pbVarint(3, 1)]),
  ]);
  driver.c2s(125, body);
}

export function fieldNum(buf, no) {
  const root = parseDeep(buf);
  const n = numOf(pfield(root, no));
  return n === null || n === undefined ? null : Number(n);
}

export function bodyOfCmd(injected, cmdId) {
  const list = injected.filter((f) => f && f.cmdId === cmdId);
  return list.length ? list[list.length - 1].body : null;
}

export function waitFor(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const timer = setInterval(() => {
      let ok = false;
      try { ok = predicate(); } catch { ok = false; }
      if (ok) { clearInterval(timer); resolve(); return; }
      if (Date.now() - start > timeoutMs) { clearInterval(timer); reject(new Error('condition timeout')); }
    }, 10);
  });
}

export function cookBatchReqBody(guid = 50001) {
  return Buffer.concat([pbVarint(1, 777), pbMessage(2, [pbVarint(1, guid), pbVarint(2, 1)]), pbVarint(3, 2110027)]);
}
