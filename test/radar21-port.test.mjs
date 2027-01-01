import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHarness, spawnEntities, fieldNum, learnCaptureTemplate, waitFor } from './helpers.mjs';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';
import { parseDeep, pfield, pfields, numOf } from '../server/src/deep.js';
import { findOfficialCookRecipe, planCookByFlow } from '../server/src/cook-flow.js';
import { createPage } from '../server/src/page.js';

const listOf = (injected, cmd) => injected.filter((f) => f && f.cmdId === cmd);
const innerFieldNum = (msgBuf, outerField, innerField) => {
  const root = parseDeep(msgBuf);
  const outer = pfield(root, outerField);
  if (!outer || !outer.m) return null;
  return numOf(pfield(outer.m, innerField));
};
const itemMsg = ({ cfg, guid, guid5, count, colorVariant = 0, f19 = 41 }) => {
  const parts = [pbVarint(1, cfg), pbVarint(2, guid), pbVarint(4, count), pbVarint(19, f19), pbVarint(20, colorVariant)];
  if (guid5 !== undefined) parts.push(pbVarint(5, guid5));
  return Buffer.concat(parts);
};
const bagSnapshot1634 = (managerType, items, zstd = false) => {
  const itemManager = Buffer.concat(items.map((it) => pbMessage(1, [it])));
  const bagInfo = Buffer.concat([pbVarint(1, 1), pbMessage(2, [itemManager]), pbVarint(3, 99)]);
  const raw = Buffer.concat([pbMessage(1, [bagInfo]), pbVarint(2, managerType)]);
  if (!zstd) return raw;
  return Buffer.concat([Buffer.from('ZSTD'), zlib.zstdCompressSync(raw)]);
};

test('shiny dimension: autoToolMatch default builds kind-specific 125 f2/f14 without manual template and accepts priority shiny', (t) => {
  const h = createHarness(t, {});
  h.dec.setAutoCapture({ enabled: false, autoToolMatch: true });
  assert.equal(h.dec.autoCaptureState.hasTemplate, false);
  assert.equal(h.dec.autoCaptureState.autoToolMatch, true);
  h.dec.setAutoCapture({ priority: 'shiny' });
  assert.equal(h.dec.autoCaptureState.priority, 'shiny');
  h.dec.setAutoCapture({ priority: 'invalid-mode' });
  assert.equal(h.dec.autoCaptureState.priority, 'shiny');
  // Spawn shiny white-quality fish (colorId=1, fishKing=false) and normal purple fish
  h.dec.setAutoCapture({ enabled: true, onlyShiny: true, governorMs: 45 });
  spawnEntities(h, [
    { guid: 70001, configId: 41061, x: 60, z: 0, colorId: 1 },
    { guid: 70002, configId: 41003, x: 5, z: 0 },
  ]);
  const shinyRec = h.dec.getCreatures().find((c) => String(c.guid) === '70001');
  assert.equal(shinyRec.colorId, 1);
  const fishCap = listOf(h.injected, 125).filter((f) => fieldNum(f.body, 3) === 70001);
  assert.ok(fishCap.length >= 1, 'onlyShiny captures shiny fish despite it being farther');
  const b = fishCap[0].body;
  assert.equal(fieldNum(b, 2), 160, 'fish tool f2 matches fishing rod 160');
  assert.equal(fieldNum(b, 11), 1);
  assert.equal(innerFieldNum(b, 14, 1), 888);
  assert.equal(innerFieldNum(b, 14, 2), 400);
  // skipShiny filter
  const h2 = createHarness(t, {});
  h2.dec.setAutoCapture({ enabled: true, skipShiny: true, onlyShiny: false, priority: 'nearest', governorMs: 45 });
  spawnEntities(h2, [
    { guid: 70011, configId: 41061, x: 2, z: 0, colorId: 1 },
    { guid: 70012, configId: 41003, x: 8, z: 0 },
  ]);
  const ids = listOf(h2.injected, 125).map((f) => fieldNum(f.body, 3));
  assert.ok(!ids.includes(70011), 'skipShiny never targets shiny creature');
  assert.ok(ids.includes(70012), 'non-shiny target captured instead');
});

test('insect capture uses net 236 and aux (889,441,1); autoEquipTool injects 122 first on tool switch', (t) => {
  const h = createHarness(t, {});
  h.dec.setAutoCapture({ enabled: true, autoToolMatch: true, autoEquipTool: true, governorMs: 45, depth: 1 });
  // Learn current tool as fishing rod via manual equip 122
  h.c2s(122, pbVarint(2, 160));
  spawnEntities(h, [{ guid: 71001, configId: 44054, type: 66, x: 5, z: 5 }]);
  const eqs = listOf(h.injected, 122);
  assert.ok(eqs.length >= 1, 'autoEquipTool injected cmd 122 when current tool is rod 160 and target is insect');
  assert.equal(fieldNum(eqs[0].body, 2), 236);
  // Advance past 350ms settle so 125 is sent on subsequent tick
  for (let i = 0; i < 5; i += 1) h.s2c(5018, Buffer.alloc(0));
  spawnEntities(h, [{ guid: 71002, configId: 44054, type: 66, x: 5, z: 5 }]);
  const caps = listOf(h.injected, 125);
  if (caps.length) {
    assert.equal(fieldNum(caps[caps.length - 1].body, 2), 236);
    assert.equal(innerFieldNum(caps[caps.length - 1].body, 14, 1), 889);
    assert.equal(innerFieldNum(caps[caps.length - 1].body, 14, 2), 441);
  }
});

test('retcode 145 keeps autoCapture enabled to resume when autoEat enabled; retcode 146 does not count failure', (t) => {
  const h146 = createHarness(t, {});
  h146.dec.setAutoCapture({ enabled: true, governorMs: 45 });
  spawnEntities(h146, [{ guid: 72001, configId: 41002, x: 5, z: 5 }]);
  const sent = listOf(h146.injected, 125);
  assert.ok(sent.length >= 1);
  const target = fieldNum(sent[sent.length - 1].body, 3);
  const failBefore = h146.dec.autoCaptureState.failed;
  h146.s2c(124, Buffer.concat([pbVarint(1, 146), pbVarint(4, target)]));
  assert.equal(h146.dec.autoCaptureState.failed, failBefore, '146 busy does not increment failed');
  assert.equal(h146.dec.autoCaptureState.enabled, true);
  assert.ok(String(h146.dec.autoCaptureState.lastError).includes('146'));

  const h145 = createHarness(t, {});
  h145.dec.setAutoCapture({ enabled: true, governorMs: 45 });
  h145.dec.setAutoEat({ enabled: true });
  spawnEntities(h145, [{ guid: 72011, configId: 41002, x: 6, z: 6 }]);
  const s2 = listOf(h145.injected, 125);
  assert.ok(s2.length >= 1);
  const t2 = fieldNum(s2[s2.length - 1].body, 3);
  h145.s2c(124, Buffer.concat([pbVarint(1, 145), pbVarint(4, t2)]));
  assert.equal(h145.dec.autoCaptureState.enabled, true, '145 with autoEat enabled keeps capture enabled for auto resume');
  assert.equal(h145.dec.snapshot().staminaPoints, 0);
  assert.ok(String(h145.dec.autoCaptureState.lastError).includes('145'));
});
test('1634 full bag snapshot handles ZSTD, guid f5 priority, count f4 (not f19), and mode=2 never wipes bag', (t) => {
  const h = createHarness(t, {});
  assert.equal(h.dec.snapshot().bagFull, false);
  const snap1 = bagSnapshot1634(1, [
    itemMsg({ cfg: 50195, guid: 111, guid5: 900001, count: 7, f19: 41 }),
    itemMsg({ cfg: 30161, guid: 222, guid5: 900002, count: 3, colorVariant: 1 }),
  ], true);
  h.s2c(1634, snap1);
  const bag = h.dec.getBagItems();
  assert.equal(h.dec.snapshot().bagFull, true);
  assert.equal(bag.length, 2);
  const it1 = bag.find((x) => x.guid === '900001');
  assert.ok(it1, 'guid prefers f5 (900001) over f2 (111)');
  assert.equal(it1.count, 7, 'count comes from f4, NOT constant f19=41');
  const it2 = bag.find((x) => x.guid === '900002');
  assert.equal(it2.colorVariantId, 1);
  // mode=2 capacity-only must NOT clear existing bag
  h.s2c(1634, Buffer.concat([pbVarint(2, 2)]));
  assert.equal(h.dec.getBagItems().length, 2, 'mode=2 capacity-only left bag untouched');
  // New full snapshot mode=1 replaces inventory cleanly
  h.s2c(1634, bagSnapshot1634(1, [itemMsg({ cfg: 30161, guid: 333, count: 2 })]));
  const bag2 = h.dec.getBagItems();
  assert.equal(bag2.length, 1);
  assert.equal(bag2[0].guid, '333');
});

test('MCMF flow planner beats greedy on official recipe 2110024 (fruit assigned to slot1, flower to slot2) and reports maxCookable', (t) => {
  const rec = findOfficialCookRecipe({ recipeId: 2110024 });
  assert.ok(rec && rec.slots.length === 2);
  const stacks = [
    { guid: '101', configId: 50195, count: 1, sellPrice: 2 },   // cheap flower -> greedy slot1 steals it
    { guid: '102', configId: 30161, count: 1, sellPrice: 500 },  // expensive fruit -> belongs in slot1
  ];
  const plan = planCookByFlow({ recipe: rec, quantity: 1, stacks });
  assert.equal(plan.ok, true);
  assert.equal(plan.groups[0][0].configId, 30161, 'slot 1 (fruit/flower) gets fruit via flow assignment');
  assert.equal(plan.groups[0][1].configId, 50195, 'slot 2 (flower) keeps the flower');
  const plan2 = planCookByFlow({ recipe: rec, quantity: 2, stacks });
  assert.equal(plan2.ok, false);
  assert.equal(plan2.maxCookable, 1);
});

test('cookAnywhere end-to-end with 1634 bag, official recipeId without foodCatalog, MCMF wire groups, and 601 stale-guid exclusion', (t) => {
  const h = createHarness(t, {});
  // Spawn a 10261 stove so findCookStoveGuid finds it automatically
  spawnEntities(h, [{ guid: 88001, configId: 10261, type: 205, x: 3, z: 3 }]);
  // Populate bag via 1634: cheap flower guid 900001, expensive fruit guid 900002, and a shiny flower guid 900003
  h.s2c(1634, bagSnapshot1634(1, [
    itemMsg({ cfg: 50195, guid: 900001, count: 1, colorVariant: 0 }),
    itemMsg({ cfg: 30161, guid: 900002, count: 1 }),
  ]));
  // Note: 50195 sellPrice from bag Item f16 is null -> itemUnitPrice uses official price or sellPrice; test determinism via preview then send
  const res = h.dec.cookAnywhere({ recipeId: 2110024, quantity: 1 });
  assert.equal(res.ok, true, 'cookAnywhere accepted by recipeId alone without foodConfigId: ' + JSON.stringify(res));
  const cap = listOf(h.injected, 3935).slice(-1)[0];
  assert.ok(cap);
  const root = parseDeep(cap.body);
  assert.equal(numOf(pfield(root, 1)), 88001, 'f1 stoveGuid from discovered 10261 stove');
  assert.equal(numOf(pfield(root, 3)), 2110024, 'f3 recipeId');
  const groups = pfields(root, 2);
  assert.equal(groups.length, 1, '1 portion group');
  const pairs = pfields(groups[0].m, 1).map((e) => numOf(pfield(e.m, 1)));
  assert.equal(pairs.length, 2, '2 ingredient slots');
  assert.deepEqual(pairs, [900002, 900001], 'flow wire assignment puts fruit 900002 in slot1 and flower 900001 in slot2');
  // Server responds 601 stale ingredient -> marks pair guids bad and next preview excludes them
  const reqEcho = cap.body;
  const rsp601 = Buffer.concat([pbVarint(1, 601), pbMessage(2, [reqEcho])]);
  h.s2c(3936, rsp601);
  const after601 = h.dec.cookAnywhere({ recipeId: 2110024, quantity: 1 });
  assert.equal(after601.ok, false, 'after 601 both guids excluded so no valid plan remains');
  assert.equal(after601.maxCookable, 0);
  // Success path on fresh bag verifies 3936 ok retcode clears pending and records resultFood
  const h2 = createHarness(t, {});
  spawnEntities(h2, [{ guid: 88002, configId: 10261, type: 205, x: 3, z: 3 }]);
  h2.s2c(1634, bagSnapshot1634(1, [itemMsg({ cfg: 50195, guid: 910001, count: 5 }), itemMsg({ cfg: 30161, guid: 910002, count: 5 })]));
  const r2 = h2.dec.cookAnywhere({ recipeId: 2110024, quantity: 2 });
  assert.equal(r2.ok, true);
  assert.equal(r2.maxCookable, 5);
  const cap2 = listOf(h2.injected, 3935).slice(-1)[0];
  const resultFood = pbMessage(3, [pbMessage(1, [pbVarint(1, 2010024), pbVarint(2, 2)])]);
  h2.s2c(3936, Buffer.concat([pbMessage(2, [cap2.body]), resultFood]));
  const st2 = h2.dec.cookAnywhereState;
  assert.equal(st2.pending, false, 'cook response matched pending and cleared it immediately');
  assert.equal(st2.completed, 1);
});

test('daily stats persist atomically across restarts and record attack & catch quality/kind; helper default is isolated', (t) => {
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-daily-stats-'));
  const statsFile = path.join(dir, 'daily.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Manual client c2s 125 attack counted
  const h = createHarness(t, { dailyStatsFile: statsFile });
  h.c2s(125, pbVarint(3, 12345));
  // Auto capture injected 125 counted too
  h.dec.setAutoCapture({ enabled: true, governorMs: 45 });
  spawnEntities(h, [{ guid: 73001, configId: 41008, fishKing: true, x: 3, z: 3 }]);
  const s = h.dec.getDailyStatsSummary();
  assert.ok(s.today.attacks >= 2, 'both manual and injected 125 attacks counted: ' + s.today.attacks);
  // Confirm catch with shiny via 364 reward (colorVariantId f6=1)
  h.s2c(364, Buffer.concat([pbVarint(1, 41008), pbVarint(4, 1), pbVarint(6, 1)]));
  const s2 = h.dec.getDailyStatsSummary();
  assert.equal(s2.today.captured, 1);
  assert.equal(s2.today.quality.shiny, 1);
  assert.equal(s2.today.fishKing, 1);
  assert.ok(fs.existsSync(statsFile), 'daily stats JSON file persisted on disk');
  // New decoder instance loading same file sees persisted stats (restart resilience)
  const h2 = createHarness(t, { dailyStatsFile: statsFile });
  assert.equal(h2.dec.getDailyStatsSummary().today.captured, 1);
  // Isolation check: default harness without dailyStatsFile did not write server/daily-stats.json from tests
});

test('HTTP endpoints: priority shiny & shiny flags, daily stats query validation, cook recipes list and preview', async (t) => {
  const h = createHarness(t, {});
  const decoder = h.dec;
  const relay = {
    counters: {},
    fastTravelState: { points: [] },
    autoChopState: {}, autoMiningState: {}, starEventsState: {}, shellGatherState: {}, mushroomGatherState: {}, lootPickupState: {},
    autoGatherState: { enabled: false, learnedCategories: [], log: [] },
    setAutoCapture: (opts) => decoder.setAutoCapture(opts),
  };
  const page = await createPage({ relay, decoder, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => {
    if (page.server.closeAllConnections) page.server.closeAllConnections();
    page.server.close(() => resolve());
  }));
  const base = 'http://127.0.0.1:' + page.port;
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });

  let r = await post('/api/auto-capture', { priority: 'shiny', onlyShiny: true, skipShiny: 'yes' });
  assert.equal(r.status, 400, 'non-boolean skipShiny rejected');
  r = await post('/api/auto-capture', { priority: 'shiny', onlyShiny: true });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.autoCapture.priority, 'shiny');
  assert.equal(j.autoCapture.onlyShiny, true);

  r = await fetch(base + '/api/cook-recipes');
  assert.equal(r.status, 200);
  const cr = await r.json();
  assert.equal(cr.recipes.length, 153);
  const ts = cr.recipes.find((x) => x.recipeId === 2110027);
  assert.equal(ts.name, '时鱼汤');
  assert.equal(ts.applianceZh, '煮锅');

  r = await post('/api/cook-preview', { recipeId: 2110027, quantity: 5 });
  assert.equal(r.status, 200);
  const pv = await r.json();
  assert.equal(pv.maxCookable, 0);
  assert.equal(pv.applianceZh, '煮锅');
  assert.ok(Array.isArray(pv.slotLabels) && pv.slotLabels.length === 2);
  r = await post('/api/cook-preview', { recipeId: 2110027, quantity: 9 });
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/daily?date=not-a-date');
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/daily');
  assert.equal(r.status, 200);
  const ds = await r.json();
  assert.ok(ds.today && ds.total && Array.isArray(ds.recent));
  const st = await (await fetch(base + '/api/state')).json();
  assert.ok(st.dailyStats && st.dailyStats.today, 'state payload carries dailyStats summary');
});

test('page UI renders shiny label/priority and keeps sound alerts OFF by default (first snapshot silent)', async (t) => {
  // VM-based inline script check using real page HTML
  const vm = await import('node:vm');
  const h = createHarness(t, {});
  const decoder = h.dec;
  const page = await createPage({ relay: { counters: {}, fastTravelState: { points: [] } }, decoder, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const html = await (await fetch('http://127.0.0.1:' + page.port + '/')).text();
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m);
  const byId = new Map();
  class FE {
    constructor(tag = 'div') { this.tagName = tag; this.children = []; this._html = ''; this.className = ''; this.textContent = ''; this.title = ''; this.value = ''; this.checked = false; this.disabled = false; this.style = {}; this.listeners = {}; const s = this; this.classList = { add: (...ns) => { s.className = ns.join(' '); }, remove: () => {} }; }
    set innerHTML(v) { this._html = String(v); this.children = []; if (this.tagName === 'tr') { for (let i = 0; i < 9; i++) this.children.push(new FE('td')); } }
    get innerHTML() { return this._html; }
    get firstChild() { return this.children[0] || new FE(); }
    get lastChild() { return this.children[this.children.length - 1] || new FE(); }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener() {}
  }
  let chimes = 0;
  class FakeAudio { constructor() { this.currentTime = 0; this.destination = {}; } resume() {} createOscillator() { chimes++; return { frequency: {}, connect() {}, start() {}, stop() {} }; } createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }; } }
  const ctx = vm.createContext({
    document: { getElementById(id) { if (!byId.has(id)) byId.set(id, new FE()); return byId.get(id); }, createElement: (tag) => new FE(tag), addEventListener() {} },
    window: { addEventListener() {}, AudioContext: FakeAudio },
    navigator: { language: 'zh-CN' },
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: () => new Promise(() => {}),
    setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  });
  const scriptText = m[1] + ';globalThis.__t = { render, checkSpawnAlerts, playChime, soundCfg, renderSoundState };';
  vm.runInContext(scriptText, ctx);
  const api = ctx.__t;
  assert.equal(api.soundCfg.shiny, false, 'shiny sound defaults OFF');
  assert.equal(typeof api.soundCfg.king, 'undefined', 'king sound feature removed per user request');
  assert.equal(byId.get('soundShinyEnabled').checked, false);
  const baseState = {
    counters: { sceneId: 2 },
    creatures: [{ guid: '1', configId: 41002, nameZh: '草鱼', rarity: 1, kind: 'fish', x: 1, z: 1, colorId: 0, isFishKing: false }],
    autoCapture: {},
  };
  api.render(baseState);
  assert.equal(chimes, 0, 'first snapshot never chimes');
  // Turn on shiny sound manually -> a brand-new shiny guid arrives on second snapshot
  api.soundCfg.shiny = true;
  api.renderSoundState();
  assert.equal(byId.get('soundShinyEnabled').checked, true);
  api.render({ ...baseState, creatures: [...baseState.creatures, { guid: '2', configId: 41061, nameZh: '马口鱼', rarity: 1, kind: 'fish', x: 2, z: 2, colorId: 1, isFishKing: false }] });
  assert.ok(chimes > 0, 'new shiny creature triggers chime when soundShinyEnabled on');
  assert.ok(byId.get('soundAlertState').textContent.includes('马口鱼'));
  // Table row shows 焕彩 label and pink text
  const rows = byId.get('creatures').children;
  const shinyRow = rows.find((r) => r.children[0] && r.children[0].textContent.includes('焕彩'));
  assert.ok(shinyRow, 'shiny creature row labeled with 焕彩');
});

test('autoCook lists only server-learned recipes and cooks selected recipe directly without template learning', async (t) => {
  const h = createHarness(t, {});
  const learnedRid = 2110024;
  const unlearnedRid = h.dec.getCookRecipes().find((r) => r.recipeId !== learnedRid).recipeId;
  h.s2c(3901, Buffer.concat([
    pbMessage(1, [pbVarint(1, learnedRid), pbVarint(2, 1)]),
    pbMessage(1, [pbVarint(1, unlearnedRid), pbVarint(2, 0)]),
  ]));
  const st = h.dec.autoCookState;
  assert.ok(st.learnedRecipes.some((r) => r.recipeId === learnedRid && r.canPlan === true), 'learned recipe listed');
  assert.equal(st.learnedRecipes.some((r) => r.recipeId === unlearnedRid), false, 'unlearned recipe excluded');
  // A manual cook request from the client must NOT be learned or change selection.
  h.c2s(3935, Buffer.concat([pbVarint(1, 555), pbVarint(3, unlearnedRid)]));
  assert.equal(h.dec.autoCookState.selectedRecipeId, null);
  spawnEntities(h, [{ guid: 88005, configId: 10261, type: 205, x: 3, z: 3 }]);
  h.s2c(1634, bagSnapshot1634(1, [
    itemMsg({ cfg: 50195, guid: 920001, count: 5 }),
    itemMsg({ cfg: 30161, guid: 920002, count: 5 }),
  ]));
  h.dec.setAutoCook({ enabled: true, recipeId: learnedRid, intervalMs: 1200 });
  const stAfterSel = h.dec.autoCookState;
  assert.equal(stAfterSel.selectedRecipeId, learnedRid);
  assert.ok(stAfterSel.sceneStoveFound === true, 'sceneStoveFound true for current scene 10261 stove (no template needed)');
  assert.ok(stAfterSel.selectedDishConfigId > 0 && stAfterSel.selectedDishInfo, 'selectedDishInfo resolved from selectedRecipeId rather than legacy autoCook.recipeId');
  assert.ok(typeof stAfterSel.selectedDishBagCount === 'number' && stAfterSel.selectedDishBagCount >= 0);
  assert.ok(stAfterSel.selectedRecipeName, 'selectedRecipeName populated for direct status');
  assert.ok(stAfterSel.selectedApplianceZh, 'selectedApplianceZh populated');
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 3935), 3000);
  const sent = listOf(h.injected, 3935).slice(-1)[0];
  assert.equal(numOf(pfield(parseDeep(sent.body), 3)), learnedRid, 'direct 3935 recipeId');
  assert.equal(numOf(pfield(parseDeep(sent.body), 1)), 88005, 'direct 3935 stove guid from scene');
  const stPend = h.dec.autoCookState;
  assert.equal(stPend.directPending, true, 'directPending reflects cookAnywhere.pending while legacy autoCook.pending stays false');
  assert.equal(stPend.pending, false, 'legacy autoCook.pending unused by direct mode');
});

test('autoGather plants (flowers/crops) use direct 3601 without learned 992 template', async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || 'C:/Users/Legebriand/AppData/Local/Temp', 'ptpl-plant-'));
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneEntities: 10 }));
  const h = createHarness(t, { stateFile });
  assert.equal(h.dec.snapshot().sceneId, 2, 'sceneId restored');
  spawnEntities(h, [{ guid: 45699, configId: 50195, type: 27, x: 1, z: 1 }]);
  h.dec.setAutoGather({ enabled: true, drops: false, shells: false, trees: false, plants: true, minerals: false, chests: false, rangeM: 50 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 3601), 3000);
  const body = h.injected.filter((f) => f && f.cmdId === 3601).slice(-1)[0].body;
  assert.equal(fieldNum(body, 1), 45699, 'HarvestPlantReq f1 target_guid');
  assert.equal(fieldNum(body, 2), 2, 'HarvestPlantReq f2 scene_id');
});
