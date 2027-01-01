import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, fieldNum, waitFor } from './helpers.mjs';
import { parseDeep, pfield, numOf, varintBigOf } from '../server/src/deep.js';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

const flowerEnt = (guid, cfg, x, z, harvested = false) => Buffer.concat([
  pbVarint(1, guid), pbVarint(2, 27), pbVarint(3, cfg),
  pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]),
  pbMessage(64, [pbVarint(1, harvested ? 1 : 0), pbVarint(2, 1)]), // watered today (not a water candidate), harvest flag
]);
const mkHarness = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptpl-fpick-'));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, sceneEntities: 20, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return createHarness(t, { stateFile });
};
const packedList = (guids) => {
  const b = [];
  for (const n of guids) { let v = BigInt(n); while (v > 127n) { b.push(Number((v & 127n) | 128n)); v >>= 7n; } b.push(Number(v)); }
  const raw = Buffer.from(b);
  const lb = []; let l = raw.length; while (l > 127) { lb.push((l & 127) | 128); l >>= 7; } lb.push(l);
  return Buffer.concat([Buffer.from([10]), Buffer.from(lb), raw]);
};
const decodePacked = (body) => {
  const root = parseDeep(body);
  const f1 = pfield(root, 1);
  const out = [];
  if (f1 && f1.raw) { let pos = 0; while (pos < f1.raw.length) { const v = (() => { let r = 0, s = 0, b; do { b = f1.raw[pos++]; r |= (b & 127) << s; s += 7; } while (b & 128); return r; })(); out.push(v); } }
  return out;
};

test('autoPick single uses 2614+992(855605903)->125(f11=12,f12=1), skips hybrid rank>=1 by default, 987 credits once', async (t) => {
  const h = mkHarness(t);
  // 50289 = rank0 base flower; 56000 = rank1 hybrid flower (blue quality)
  h.s2c(5018, pbMessage(1, [flowerEnt(9101, 50289, 1, 1)]));
  h.s2c(5018, pbMessage(1, [flowerEnt(9102, 56000, 1.5, 1)]));
  assert.equal(h.dec.flowerPickState.skipHybrid, true, 'skip hybrid default true');
  assert.equal(h.dec.flowerPickState.enabled, false, 'auto pick itself default off until enabled');
  h.dec.setFlowerPick({ enabled: true, teleport: false, gatherRangeM: 4.5 });
  assert.equal(h.dec.autoWaterState.enabled, false, 'auto pick runs independently while autoWater stays OFF');
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 992), 3000);
  const f2614 = h.injected.filter((f) => f && f.cmdId === 2614)[0];
  assert.ok(f2614, '2614 ReportFurnitureInteractActionReq sent');
  assert.equal(fieldNum(f2614.body, 1), 9101, '2614 target_guid is non-hybrid flower');
  assert.equal(fieldNum(f2614.body, 2), 855605903, '2614 interact_tag_id 855605903');
  const f992 = h.injected.filter((f) => f && f.cmdId === 992)[0];
  assert.equal(fieldNum(f992.body, 1), 9101);
  assert.equal(fieldNum(f992.body, 2), 31, 'slot 31');
  assert.equal(fieldNum(f992.body, 3), 855605903, 'interact_tag 855605903');
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 125), 3000);
  const f125 = h.injected.filter((f) => f && f.cmdId === 125)[0];
  assert.equal(fieldNum(f125.body, 3), 9101, '125 ObjGUID target flower');
  assert.equal(fieldNum(f125.body, 11), 12, '125 AttackType 12');
  assert.equal(fieldNum(f125.body, 12), 1, '125 f12=1');
  // Simulate 987 PickUpFlowerNotify with is_harvested=1
  h.s2c(987, Buffer.concat([pbVarint(1, 9101), pbMessage(2, [flowerEnt(9101, 50289, 1, 1, true)])]));
  assert.equal(h.dec.flowerPickState.picked, 1, '987 credits 1 picked flower');
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(h.injected.filter((f) => f && f.cmdId === 2614).length, 1, 'no repeat pick of harvested flower and hybrid flower never touched');
  h.dec.setFlowerPick({ enabled: false });
});

test('autoPick batch caps 990 at 9 guids from terrain-tight cluster and credits via 987 without 125', async (t) => {
  const h = mkHarness(t);
  const parts = [];
  for (let i = 0; i < 12; i++) parts.push(pbMessage(1, [flowerEnt(9200 + i, 50289, 1 + (i % 4) * 0.4, 1 + Math.floor(i / 4) * 0.4)]));
  h.s2c(5018, Buffer.concat(parts));
  h.dec.setFlowerPick({ enabled: true, teleport: false, gatherRangeM: 4.5 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 990), 4000);
  const f990 = h.injected.filter((f) => f && f.cmdId === 990)[0];
  const guids = decodePacked(f990.body);
  assert.equal(guids.length, 9, 'batch 990 packs exactly 9 targets (cap 9, 12 nearby)');
  assert.equal(h.injected.filter((f) => f && f.cmdId === 125).length, 0, 'batch mode sends no single 125 attack');
  for (const g of guids) h.s2c(987, Buffer.concat([pbVarint(1, g), pbMessage(2, [flowerEnt(g, 50289, 1, 1, true)])]));
  assert.equal(h.dec.flowerPickState.picked, 9, '9 picked flowers confirmed via 987');
  h.dec.setFlowerPick({ enabled: false });
});
