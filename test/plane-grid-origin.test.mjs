import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness } from './helpers.mjs';
import { parseDeep, pfield, pfields, numOf } from '../server/src/deep.js';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';

const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };
const movePos = (x, y, z, ox, oz, mapId) => {
  const toX = Math.floor(x / 0.3 + ox), toY = Math.floor(z / 0.3 + oz);
  const f6 = Buffer.concat([Buffer.from([0x0d]), f32(x), Buffer.from([0x15]), f32(y), Buffer.from([0x1d]), f32(z), pbVarint(4, 90000)]);
  return Buffer.concat([pbMessage(2, [pbVarint(1, toX), pbVarint(2, toY)]), pbVarint(3, 1152921505033740001n), pbBytes(6, f6), pbVarint(10, mapId), pbVarint(12, 1)]);
};
const planeEntity = (guid, cfg, type, gx, gz) => Buffer.concat([
  pbVarint(1, guid), pbVarint(2, type), pbVarint(3, cfg),
  pbMessage(4, [pbMessage(101, [pbVarint(1, gx), pbVarint(2, gz), pbVarint(3, 1)])]),
]);
const spawnPlane = (h, guid, cfg, type, gx, gz) => h.s2c(5018, pbMessage(1, [planeEntity(guid, cfg, type, gx, gz)]));
const stepUntil = (t, pred, maxMs = 20000, stepMs = 10) => {
  const start = Date.now();
  while (!pred() && Date.now() - start < maxMs) t.mock.timers.tick(stepMs);
  return pred();
};

test('star islet plane101 grid origin learned from client 150, remaps nodes, fixes chop/mine TP MapID and ToPos/f14 cells', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp-plane-origin-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const stateFile = path.join(tmp, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 5.0, y: -1.8, z: -3.5 } }), 'utf8');
  const h = createHarness(t, { stateFile, terrainCacheRoot: null });
  const sceneAll = pbMessage(1, [pbVarint(1, 710000068), pbVarint(3, 710000068)]);
  h.s2c(5001, pbMessage(1, [sceneAll]));
  h.s2c(5015, Buffer.alloc(0));
  spawnPlane(h, 82001, 50134, 1, 120, 54); // tree cell (120,54) -> true world ~(16.95, -2.85), >6.5m away so it teleports
  spawnPlane(h, 82002, 39001, 15, 78, 56);  // ore cell (78,56) -> true world ~(4.35, -2.25)
  const beforeChop = h.dec.startChopJob({ rangeM: 120 });
  assert.equal(beforeChop.ok, false, 'precondition: with main-island origin applied to islet cells, nodes appear 200+m away so chop finds nothing in 120m');

  h.c2s(150, movePos(5.0, -1.8, -3.5, 64, 64, 710000068));
  const rChop = h.dec.startChopJob({ rangeM: 120, teleport: true, maxHits: 1 });
  assert.equal(rChop.ok, true, 'after origin calibration from first 150, chop job finds nearby islet trees: ' + JSON.stringify(rChop));
  assert.ok(stepUntil(t, () => h.injected.some((f) => f && f.cmdId === 150), 4000), 'chop job emits teleport 150');
  const tp = h.injected.filter((f) => f && f.cmdId === 150).slice(-1)[0];
  const tRoot = parseDeep(tp.body);
  assert.equal(numOf(pfield(tRoot, 10)), 710000068, 'teleport PlayMoveReq MapID uses current star-islet sceneConfigId, not hardcoded 2');
  const f2 = pfield(tRoot, 2).m, f6 = pfield(tRoot, 6).m;
  const toX = numOf(pfield(f2, 1));
  const posX = pfield(f6, 1).f32, posZ = pfield(f6, 3).f32;
  assert.ok(posX > 12 && posX < 21 && posZ > -6 && posZ < 1, 'teleport world target is near real tree ~(16.95,-2.85), got ' + posX.toFixed(2) + ',' + posZ.toFixed(2));
  assert.ok(toX > 105 && toX < 128, 'teleport ToPos grid x stays in islet cell space around 120, got ' + toX);

  assert.ok(stepUntil(t, () => h.injected.some((f) => f && f.cmdId === 125), 6000), 'chop swing 125 emitted after teleport settle');
  const sw = h.injected.filter((f) => f && f.cmdId === 125).slice(-1)[0];
  const c14 = pfields(parseDeep(sw.body), 14).map((e) => numOf(pfield(e.m, 1)));
  assert.ok(c14.every((v) => v >= 105 && v <= 122), 'swing f14 cell indices stay in islet cell space near stand (~105-122, never main-island ~900), got ' + c14.join(','));
  h.dec.stopChopJob();

  const rMine = h.dec.startMiningJob({ rangeM: 120, teleport: true, maxHits: 1 });
  assert.equal(rMine.ok, true, 'mine job finds remapped islet iron ore within 120m: ' + JSON.stringify(rMine));
  h.dec.stopMiningJob();
});

