import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, waitFor } from './helpers.mjs';
import { fieldNum } from './helpers.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';

const packVarints = (nums) => {
  const parts = [];
  for (const n of nums) {
    let v = BigInt(n);
    const b = [];
    while (v > 127n) { b.push(Number((v & 127n) | 128n)); v >>= 7n; }
    b.push(Number(v));
    parts.push(Buffer.from(b));
  }
  return Buffer.concat(parts);
};

const flowerEntity = (guid, watered, full = true) => {
  const f = [pbMessage(64, [pbVarint(1, 0), pbVarint(2, watered ? 1 : 0)])];
  if (full) {
    f.unshift(pbVarint(1, guid), pbVarint(2, 27), pbVarint(3, 50195), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 1), pbVarint(3, 2)])])]));
  } else {
    f.unshift(pbVarint(1, guid)); // partial 5016 delta: only guid + flower_info
  }
  return Buffer.concat(f);
};

const waterReq = (itemGuid, guids) => Buffer.concat([
  pbVarint(1, itemGuid), pbVarint(2, 1), pbVarint(3, 2),
  pbMessage(101, [pbBytes(1, packVarints(guids)), pbBytes(2, packVarints(guids.map(() => 0)))]),
]);

test('watering counts manual 1620 acks from echoed target list and updates flowers on 5016', (t) => {
  const h = createHarness(t, {});
  // Two unwatered flowers with flower_info (EntityData f64) tracked via 5018.
  h.s2c(5018, Buffer.concat([pbMessage(1, [flowerEntity(7001, false)]), pbMessage(1, [flowerEntity(7002, false)])]));
  assert.equal(h.dec.autoWaterState.candidates, 2, 'two unwatered flower candidates before watering');
  // Manual batch watering of both guids: retcode omitted (0) with echoed request.
  h.s2c(1620, pbMessage(2, [waterReq(2308, [7001, 7002])]));
  assert.equal(h.dec.autoWaterState.watered, 2, 'manual watering credits watered count from 1620 echo');
  assert.equal(h.dec.autoWaterState.candidates, 0, 'manually watered flowers no longer candidates');
  // A rejected watering (retcode 601) must not add to watered count.
  h.s2c(5018, pbMessage(1, [flowerEntity(7003, false)]));
  assert.equal(h.dec.autoWaterState.candidates, 1);
  h.s2c(1620, Buffer.concat([pbVarint(1, 601), pbMessage(2, [waterReq(2308, [7003])])]));
  assert.equal(h.dec.autoWaterState.watered, 2, 'rejected water not counted');
  assert.equal(h.dec.autoWaterState.candidates, 0, 'recently rejected flower excluded during short cooldown');
  // retcode 628 (already watered) marks flower watered without counting a failure.
  const fBefore = h.dec.autoWaterState.failed;
  h.s2c(1620, Buffer.concat([pbVarint(1, 628), pbMessage(2, [waterReq(2308, [7003])])]));
  assert.equal(h.dec.autoWaterState.failed, fBefore, 'already-watered 628 does not increment failed');
  // 5016 UpdateEntitiesNotify with partial EntityData (only guid + f64) marks a fresh flower watered.
  h.s2c(5018, pbMessage(1, [flowerEntity(7004, false)]));
  assert.equal(h.dec.autoWaterState.candidates, 1);
  h.s2c(5016, pbMessage(1, [flowerEntity(7004, true, false)]));
  assert.equal(h.dec.autoWaterState.candidates, 0, '5016 flower_info update marks partial entity watered');
});

test('page categorizes autoWater under teleport stamina card with 120m search and batch<=6 defaults', async (t) => {
  const { createPage } = await import('../server/src/page.js');
  const page = await createPage({ relay: { counters: {}, fastTravelState: { points: [] } }, decoder: null, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const html = await (await fetch('http://127.0.0.1:' + page.port + '/')).text();
  const cardSlice = (from, to) => html.slice(html.indexOf('<h2>' + from + '</h2>'), html.indexOf('<h2>' + to + '</h2>'));
  const card2 = cardSlice('无需瞬移 · 消耗体力', '需要瞬移 · 消耗体力');
  const card3 = cardSlice('需要瞬移 · 消耗体力', '需要瞬移 · 不消耗体力');
  assert.ok(html.includes('<h2>需要瞬移 · 不消耗体力</h2>') && html.includes('季节活动采集'), 'other collect cards intact');
  assert.equal(html.includes('<h2>无需瞬移 · 不消耗体力</h2>'), false, 'emptied card 1 removed from collect');
  assert.equal(card2.includes("id='autoWater'"), false, 'autoWater not in card2');
  assert.ok(card3.includes("id='autoWater'") && card3.includes("id='grpStaminaTeleport'") && !card3.includes("id='autoWaterTeleport'"), 'autoWater in card with group-level teleport switch');
  assert.ok(card3.includes("value='120'") && card3.includes("min='1' max='6' step='1' value='6'"), 'UI defaults 120m search and batch 6 max');
});
const canBag1634 = () => {
  const itemRaw = Buffer.concat([pbVarint(1, 20014), pbVarint(2, 2308), pbVarint(4, 1)]);
  const itemManager = pbMessage(1, [itemRaw]);
  const bagInfo = Buffer.concat([pbVarint(1, 1), pbMessage(2, [itemManager]), pbVarint(3, 99)]);
  return Buffer.concat([pbMessage(1, [bagInfo]), pbVarint(2, 1)]);
};

const farFlowerEntity = (guid, x, z) => Buffer.concat([
  pbVarint(1, guid), pbVarint(2, 27), pbVarint(3, 50195),
  pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]),
  pbMessage(64, [pbVarint(1, 0), pbVarint(2, 0)]),
]);

test('autoWater teleport seek TPs to stand, sends 1619 with official scene_id, and restores origin on disable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptpl-wtp-'));
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 10000030, sceneConfigId: 2, sceneEntities: 10, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  h.s2c(1634, canBag1634());
  h.s2c(5018, pbMessage(1, [farFlowerEntity(7101, 30, 0)]));
  h.dec.setAutoWater({ enabled: true, teleport: true, rangeM: 80, gatherRangeM: 4.5 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 150), 3000);
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 1619), 4000);
  const sent150 = h.injected.filter((f) => f && f.cmdId === 150);
  const sent1619 = h.injected.filter((f) => f && f.cmdId === 1619).slice(-1)[0];
  assert.ok(sent150.length >= 1, 'teleport position report sent before watering');
  assert.ok(h.injected.findIndex((f) => f && f.cmdId === 150) < h.injected.findIndex((f) => f && f.cmdId === 1619), '150 precedes 1619');
  assert.equal(fieldNum(sent1619.body, 1), 2308, '1619 item_guid from bag watering bucket');
  assert.equal(fieldNum(sent1619.body, 3), 2, '1619 scene_id uses official sceneConfigId (2), not resourceId 10000030');
  assert.ok(['settle', 'anchored'].includes(h.dec.autoWaterState.seekPhase), 'seek is in post-teleport phase');
  const wBefore = h.dec.autoWaterState.watered;
  h.s2c(1620, pbMessage(2, [sent1619.body]));
  assert.equal(h.dec.autoWaterState.watered, wBefore + 1, '1620 success ack increments watered');
  assert.equal(h.dec.autoWaterState.candidates, 0, 'watered flower leaves candidates');
  const tpBefore = h.injected.filter((f) => f && f.cmdId === 150).length;
  h.dec.setAutoWater({ enabled: false });
  assert.equal(h.injected.filter((f) => f && f.cmdId === 150).length, tpBefore + 1, 'disable restores origin via one 150 report');
  assert.equal(h.dec.autoWaterState.seekPhase, 'idle');
});

test('CropPlantInfo (EntityData f42 water_status=1) tracked as unwatered plant candidates', (t) => {
  const h = createHarness(t, {});
  // type 99 is not in GATHER_CATEGORY_BY_TYPE; f42 plant_info must still make it tracked as plant.
  const crop = (guid, status) => Buffer.concat([
    pbVarint(1, guid), pbVarint(2, 99), pbVarint(3, 30001),
    pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 2), pbVarint(3, 3)])])]),
    pbMessage(42, [pbVarint(1, status)]),
  ]);
  const wateredCrop = Buffer.concat([ // omit water_status (proto3 default 0 = PLANT_WATERED)
    pbVarint(1, 7202), pbVarint(2, 99), pbVarint(3, 30001),
    pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 2), pbVarint(3, 3)])])]),
    pbMessage(42, []),
  ]);
  h.s2c(5018, Buffer.concat([pbMessage(1, [crop(7201, 1)]), pbMessage(1, [wateredCrop])]));
  assert.equal(h.dec.autoWaterState.candidates, 1, 'only PLANT_UNWATERED(1) crop counts as candidate');
  assert.equal(h.dec.autoWaterState.breakdown.cropEntities, 2, 'both f42 crops tracked in breakdown');
  // 5016 updates crop water_status to 0 (PLANT_WATERED) -> candidate drops to 0
  h.s2c(5016, pbMessage(1, [Buffer.concat([pbVarint(1, 7201), pbMessage(42, [pbVarint(1, 0)])])]));
  assert.equal(h.dec.autoWaterState.candidates, 0, 'crop marked watered via 5016 leaves candidates');
});
