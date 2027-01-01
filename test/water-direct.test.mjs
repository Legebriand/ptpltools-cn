import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers.mjs';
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

test('page categorizes autoWater under no-teleport stamina card and does not claim stamina-free', async (t) => {
  const { createPage } = await import('../server/src/page.js');
  const page = await createPage({ relay: { counters: {}, fastTravelState: { points: [] } }, decoder: null, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const html = await (await fetch('http://127.0.0.1:' + page.port + '/')).text();
  const i1 = html.indexOf("<h2>无需瞬移 · 不消耗体力</h2>");
  const i2 = html.indexOf("<h2>无需瞬移 · 消耗体力</h2>");
  const i3 = html.indexOf("<h2>需要瞬移 · 消耗体力</h2>");
  const card1 = html.slice(i1, i2);
  const card2 = html.slice(i2, i3);
  assert.equal(card1.includes("id='autoWater'"), false, 'autoWater removed from stamina-free card');
  assert.ok(card2.includes("id='autoWater'"), 'autoWater in no-teleport stamina-consuming card');
  assert.equal(card2.includes('未浇花浇水，不耗体力'), false, 'old stamina-free claim removed');
});
