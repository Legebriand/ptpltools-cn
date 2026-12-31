import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createHarness } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';
import { parseDeep, pfields, pfield, numOf } from '../server/src/deep.js';
import { createPage } from '../server/src/page.js';

const itemMsg = ({ cfg, guid, count = 5, colorVariant = 0 }) => Buffer.concat([
  pbVarint(1, cfg), pbVarint(2, guid), pbVarint(4, count), pbVarint(5, guid), pbVarint(20, colorVariant),
]);
const bagSnap = (items) => {
  const im = Buffer.concat(items.map((it) => pbMessage(1, [it])));
  const bag = Buffer.concat([pbVarint(1, 1), pbMessage(2, [im])]);
  return Buffer.concat([pbMessage(1, [bag]), pbVarint(2, 1)]);
};
const flowerGroups = (body) => {
  const root = parseDeep(body);
  return pfields(root, 2).map((g) => pfields(g.m, 1).map((p) => String(numOf(pfield(p.m, 1)))));
};

test('local stack guid lock & configId lock are honored by MCMF cook selection and reversible', (t) => {
  const h = createHarness(t, {});
  h.s2c(1634, bagSnap([
    itemMsg({ cfg: 50195, guid: 900001 }), // flower stack A
    itemMsg({ cfg: 50195, guid: 900002 }), // flower stack B (same config)
    itemMsg({ cfg: 30161, guid: 900003 }), // fruit
  ]));
  // Lock flower stack A by exact guid: flower slot must use stack B (900002), never A
  assert.equal(h.dec.setBagItemLock({ lock: true, guid: '900001' }).ok, true);
  const r1 = h.dec.cookAnywhere({ recipeId: 2110024, quantity: 1, stoveGuid: '77001' });
  assert.equal(r1.ok, true);
  const sent1 = h.injected.filter((f) => f.cmdId === 3935).slice(-1)[0];
  const g1 = flowerGroups(sent1.body);
  const flatGuids = g1.flat();
  assert.ok(!flatGuids.includes('900001'), 'locked stack guid 900001 never sent in 3935: ' + JSON.stringify(g1));
  assert.ok(flatGuids.includes('900002'), 'unlocked stack of same config used instead');
  // Complete or clear pending before next cook by feeding ok 3936 response
  h.s2c(3936, Buffer.concat([pbMessage(2, [sent1.body]), pbMessage(3, [pbMessage(1, [pbVarint(1, 2010024), pbVarint(2, 1)])])]));
  // Lock whole flower configId 50195 -> recipe cannot fill flower-only slot (fruit has no flower tag)
  assert.equal(h.dec.setBagItemLock({ lock: true, configId: 50195 }).ok, true);
  const r2 = h.dec.cookAnywhere({ recipeId: 2110024, quantity: 1, stoveGuid: '77001' });
  assert.equal(r2.ok, false, 'locking entire flower configId leaves flower slot unfillable');
  // Unlock configId -> available again (guid lock on 900001 still honored, planner uses 900002)
  assert.equal(h.dec.setBagItemLock({ lock: false, configId: 50195 }).ok, true);
  const r3 = h.dec.cookAnywhere({ recipeId: 2110024, quantity: 1, stoveGuid: '77001' });
  assert.equal(r3.ok, true, 'unlocking configId restores cookable state');
});

test('locked food is never auto-eaten (both quickbar slot and bag fallback skip it)', async (t) => {
  // Use a real food item config from food-catalog via known 2010027 (时鱼汤)
  const h = createHarness(t, {});
  h.s2c(1634, bagSnap([itemMsg({ cfg: 2010027, guid: 800001, count: 3 })]));
  // Put food into quickbar slot 0 via 3931 FoodQuickBarNotify (f1 list entries)
  h.s2c(3931, pbMessage(1, [pbVarint(1, 0), pbVarint(2, 800001)]));
  h.s2c(3403, Buffer.concat([pbVarint(2, 1), pbVarint(4, 40)]));
  h.dec.setBagItemLock({ lock: true, configId: 2010027 });
  h.dec.setAutoEat({ enabled: true, threshold: 5 });
  // Trigger ticks via timer or small packet loop over real short delay
  await new Promise((r) => setTimeout(r, 150));
  const eats = h.injected.filter((f) => f.cmdId === 1619);
  assert.equal(eats.length, 0, 'locked food stack never sent 1619 UseItemReq');
  // Unlock -> auto eat can eat it now
  h.dec.setBagItemLock({ lock: false, configId: 2010027 });
  await new Promise((r) => setTimeout(r, 2200));
  // Re-trigger if cooldown / governor needs packet: check either it ate or at least candidate not blacklisted
  const eats2 = h.injected.filter((f) => f.cmdId === 1619);
  // Auto eat has 2s cooldown after failed attempts? Unlock resets nextAt? Trigger via setAutoEat re-enable to force nextAt=0
  h.dec.setAutoEat({ enabled: false });
  h.dec.setAutoEat({ enabled: true, threshold: 5 });
  await new Promise((r) => setTimeout(r, 200));
  const eats3 = h.injected.filter((f) => f.cmdId === 1619);
  assert.ok(eats3.length >= 1 && fieldNumOf(eats3[0].body, 1) === 800001, 'unlocked food becomes edible again');
});
function fieldNumOf(buf, fno) { const n = numOf(pfield(parseDeep(buf), fno)); return n === null ? null : Number(n); }

test('locked and shiny creature items are excluded from autoSell queue (totalUnits reflects only sellable)', (t) => {
  const h = createHarness(t, {});
  // Fish items: 41002 (white fish) locked one, unlocked one, and a shiny variant colorVariant=1
  h.s2c(1634, bagSnap([
    itemMsg({ cfg: 41002, guid: 710001, count: 5 }), // to be locked by configId
    itemMsg({ cfg: 41019, guid: 710002, count: 4 }), // unlocked sellable
    itemMsg({ cfg: 41006, guid: 710003, count: 7, colorVariant: 1 }), // shiny -> never sold
  ]));
  h.dec.setBagItemLock({ lock: true, configId: 41002 });
  // Learn shop NPC: 366 f1 npcConfigId=99, f2 map {f1 itemConfig, f2 price}; c2s 178 f2 npcConfigId
  h.s2c(366, Buffer.concat([pbVarint(1, 99), pbMessage(2, [pbVarint(1, 41019), pbVarint(2, 30)]), pbMessage(2, [pbVarint(1, 41002), pbVarint(2, 30)]), pbMessage(2, [pbVarint(1, 41006), pbVarint(2, 30)])]));
  h.c2s(178, pbVarint(2, 99));
  const res = h.dec.autoSellAll();
  assert.equal(res.ok, true, 'autoSellAll started: ' + JSON.stringify(res));
  const total = h.dec.autoSellState.totalUnits;
  assert.equal(total, 4, 'queue only contains unlocked non-shiny fish count=4 (locked 5 and shiny 7 excluded), got ' + total);
  // Unlock 41002 -> totalUnits now 5+4 = 9 (shiny 7 still excluded)
  h.dec.setBagItemLock({ lock: false, configId: 41002 });
  h.s2c(366, pbVarint(1, 99)); // no-op packet
  // autoSell already running -> reset via periodic? create fresh harness to test unlocked total cleanly
  const h2 = createHarness(t, {});
  h2.s2c(1634, bagSnap([itemMsg({ cfg: 41002, guid: 710001, count: 5 }), itemMsg({ cfg: 41019, guid: 710002, count: 4 })]));
  h2.s2c(366, Buffer.concat([pbVarint(1, 99), pbMessage(2, [pbVarint(1, 41019), pbVarint(2, 30)]), pbMessage(2, [pbVarint(1, 41002), pbVarint(2, 30)])]));
  h2.c2s(178, pbVarint(2, 99));
  assert.equal(h2.dec.autoSellAll().ok, true);
  assert.equal(h2.dec.autoSellState.totalUnits, 9, 'without lock both fish stacks are sellable (5+4)');
});

test('local bag locks persist to state-cache across decoder restart and HTTP routes validate boundaries', async (t) => {
  const h1 = createHarness(t, {});
  h1.dec.setBagItemLock({ lock: true, configId: 41008 });
  h1.dec.setBagItemLock({ lock: true, guid: '99887766' });
  h1.dec.flush();
  const h2 = createHarness(t, { stateFile: path.join(h1.dir, 'state-cache.json') });
  const prot = h2.dec.getBagProtection();
  assert.ok(prot.configIds.includes(41008), 'locked configId restored from state-cache.json');
  assert.ok(prot.guids.includes('99887766'), 'locked stack guid restored from state-cache.json');

  const decoder = h2.dec;
  const relay = { counters: {}, fastTravelState: { points: [] } };
  const page = await createPage({ relay, decoder, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const base = 'http://127.0.0.1:' + page.port;
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  let r = await post('/api/bag-lock', { lock: 'yes', configId: 41009 });
  assert.equal(r.status, 400);
  r = await post('/api/bag-lock', { lock: true });
  assert.equal(r.status, 400);
  r = await post('/api/bag-lock', { lock: true, configId: -5 });
  assert.equal(r.status, 400);
  r = await post('/api/bag-lock', { lock: true, guid: '123456' });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.ok(j.guids.includes('123456'));
  r = await fetch(base + '/api/bag-protection');
  assert.equal(r.status, 200);
  j = await r.json();
  assert.ok(j.guids.includes('123456') && j.configIds.includes(41008));
});
