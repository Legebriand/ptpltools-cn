import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHarness } from './helpers.mjs';
import { createPage } from '../server/src/page.js';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

async function startWeb(t) {
  const h = createHarness(t, {});
  const decoder = h.dec;
  const relay = {
    counters: {},
    fastTravelState: { points: [] },
    autoChopState: {},
    autoMiningState: {},
    starEventsState: {},
    shellGatherState: {},
    mushroomGatherState: {},
    lootPickupState: {},
    multiGuardState: decoder.multiGuardState || { enabled: true, tripped: false },
    autoGatherState: { enabled: false, learnedCategories: [], log: [] },
    setAutoCapture: (opts) => decoder.setAutoCapture(opts),
    setStarEvents: (opts) => decoder.setStarEvents(opts),
    setShellGather: (opts) => decoder.setShellGather(opts),
    setMushroomGather: (opts) => decoder.setMushroomGather(opts),
    setLootPickup: (opts) => decoder.setLootPickup(opts),
    setMultiGuard: (opts) => decoder.setMultiGuard(opts),
    setDebug: (opts) => decoder.setDebug(opts),
    clearDebugLogs: () => decoder.clearDebugLogs(),
  };
  const page = await createPage({ relay, decoder, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => {
    if (page.server.closeAllConnections) page.server.closeAllConnections();
    page.server.close(() => resolve());
  }));
  return { base: 'http://127.0.0.1:' + page.port, h, decoder };
}

test('page HTTP boundaries validate JSON, auto-capture priority and dev decode inputs', async (t) => {
  const { base } = await startWeb(t);
  const postRaw = (p, raw, headers) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(headers || {}) }, body: raw });
  const post = (p, obj) => postRaw(p, JSON.stringify(obj));

  let r = await post('/api/auto-capture', { enabled: 'yes' });
  assert.equal(r.status, 400);
  r = await post('/api/auto-capture', { priority: 'bogus' });
  assert.equal(r.status, 400);
  r = await post('/api/auto-capture', { governorMs: 'abc' });
  assert.equal(r.status, 400);
  r = await postRaw('/api/auto-capture', '[1,2,3]');
  assert.equal(r.status, 400);
  r = await postRaw('/api/auto-capture', '{bad json');
  assert.equal(r.status, 400);
  r = await postRaw('/api/auto-capture', '{"x":"' + 'a'.repeat(70000) + '"}');
  assert.equal(r.status, 413);

  r = await post('/api/auto-capture', { priority: 'fishking', skipOneStar: true });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.autoCapture.priority, 'fishking');
  assert.equal(j.autoCapture.skipCommon, true, 'legacy skipOneStar HTTP input maps to skipCommon (G.9)');
  assert.equal(j.autoCapture.skipOneStar, true);
  r = await post('/api/auto-capture', { skipCommon: false });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.autoCapture.skipCommon, false, 'explicit skipCommon false wins');
  r = await post('/api/auto-capture', { skipCommon: 'yes' });
  assert.equal(r.status, 400, 'non-boolean skipCommon rejected at HTTP boundary');

  r = await fetch(base + '/api/auto-capture', { method: 'POST' });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.autoCapture.priority, 'fishking', 'omitted priority preserves current value (G.9)');
  assert.equal(j.autoCapture.skipCommon, false, 'omitted skipCommon preserves current value (G.9)');

  r = await post('/api/star-events', { pickTeleport: 'yes' });
  assert.equal(r.status, 400);
  r = await post('/api/star-events', { pickTeleport: false });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.starEvents.pickTeleport, false);
  r = await post('/api/star-events', { rangeM: 90 });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.starEvents.pickTeleport, false, 'omitted pickTeleport preserved on star range update');
  r = await post('/api/shell-gather', { enabled: 'yes' });
  assert.equal(r.status, 400);
  r = await post('/api/shell-gather', { catchSea: 'yes' });
  assert.equal(r.status, 400);
  r = await post('/api/shell-gather', { rangeM: 999 });
  assert.equal(r.status, 400);
  r = await post('/api/shell-gather', { standoffM: 0.1 });
  assert.equal(r.status, 400);
  r = await post('/api/shell-gather', { enabled: true, includeCorals: false, catchSea: true, standoffM: 1.8 });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.shellGather.enabled, true);
  assert.equal(j.shellGather.includeCorals, false);
  assert.equal(j.shellGather.standoffM, 1.8);
  assert.equal(j.shellGather.catchSea, true);
  r = await post('/api/shell-gather', { enabled: false });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.shellGather.includeCorals, false, 'omitted includeCorals preserved');
  assert.equal(j.shellGather.catchSea, true, 'omitted catchSea preserved');
  assert.equal('batch990' in j.shellGather, false, 'shell batch990 removed: single pickup only');
  r = await post('/api/mushroom-gather', { enabled: 1 });
  assert.equal(r.status, 400);
  r = await post('/api/mushroom-gather', { standoffM: 9 });
  assert.equal(r.status, 400);
  r = await post('/api/mushroom-gather', { enabled: true });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.mushroomGather.enabled, true);
  assert.equal('use992Prefix' in j.mushroomGather, false, 'use992Prefix option removed');
  r = await post('/api/mushroom-gather', { enabled: false });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.mushroomGather.enabled, false);
  assert.equal('use992Prefix' in j.mushroomGather, false);
  r = await post('/api/mushroom-gather', { includeWeeds: 'yes' });
  assert.equal(r.status, 400);
  r = await post('/api/mushroom-gather', { includeWeeds: false, includeMushrooms: false });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.mushroomGather.includeWeeds, false);
  assert.equal(j.mushroomGather.includeMushrooms, false);
  r = await post('/api/loot-pickup', { enabled: 'yes' });
  assert.equal(r.status, 400);
  r = await post('/api/loot-pickup', { filterText: 123 });
  assert.equal(r.status, 400);
  r = await post('/api/loot-pickup', { filterText: 'x'.repeat(201) });
  assert.equal(r.status, 400);
  r = await post('/api/loot-pickup', { enabled: true, filterText: '碎木,原木' });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.lootPickup.enabled, true);
  assert.equal(j.lootPickup.filterText, '碎木,原木');
  r = await post('/api/loot-pickup', { enabled: false });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.lootPickup.filterText, '碎木,原木', 'omitted filterText preserved');
  r = await post('/api/multiplayer-guard', { resume: true });
  assert.equal(r.status, 400, 'resume without confirmRisk rejected at HTTP boundary');
  r = await post('/api/multiplayer-guard', { enabled: 'yes' });
  assert.equal(r.status, 400);
  r = await post('/api/multiplayer-guard', { stopNow: true });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.multiGuard.tripped, true);
  r = await post('/api/multiplayer-guard', { resume: true, confirmRisk: true });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.multiGuard.tripped, false);
  r = await post('/api/dev/decode', { cmdId: 0 });
  assert.equal(r.status, 400);
  r = await post('/api/dev/decode', { cmdId: 70000 });
  assert.equal(r.status, 400);
  r = await post('/api/dev/decode', { cmdId: 'abc' });
  assert.equal(r.status, 400);
  r = await post('/api/dev/decode', { cmdId: 125, body: { bad: 1 } });
  assert.equal(r.status, 400);

  const body125 = Buffer.concat([pbVarint(1, 10001), pbVarint(2, 236), pbVarint(3, 4242), pbMessage(14, [pbVarint(1, 889)])]);
  r = await post('/api/dev/decode', { cmdId: 125, body: body125.toString('hex') });
  assert.equal(r.status, 200);
  j = await r.json();
  assert.equal(j.cmdId, 125);
  assert.ok(Array.isArray(j.unknown));
  assert.equal(j.error, null);

  r = await fetch(base + '/api/dev/decode?cmdId=125&body=' + body125.toString('base64'));
  assert.equal(r.status, 200);

  r = await fetch(base + '/api/dev/protocol-drift');
  assert.equal(r.status, 200);
  j = await r.json();
  assert.ok(Array.isArray(j.protocolDrift));

  r = await fetch(base + '/ui/..%2f..%2fpackage.json');
  assert.equal(r.status, 404);

  r = await fetch(base + '/api/state');
  assert.equal(r.status, 200);
  j = await r.json();
  assert.ok(j.captureCollection && typeof j.captureCollection.speciesCount === 'number');
  assert.equal(j.autoCapture.priority, 'fishking');
  assert.equal(j.autoCapture.skipCommon, false);
  assert.ok('region' in j && 'autoChop' in j && 'dailyClaim' in j);
});

function ctHtmlHasRarityOptions(html) {
  return html.includes("<option value='1'>普通</option>")
    && html.includes("<option value='2'>紫</option>")
    && html.includes("<option value='3'>金</option>")
    && html.includes('id="autoSkipCommon"') === false
    && html.includes("id='autoSkipCommon'")
    && html.includes("id='creatureStarFilter'")
    && !html.includes('跳过 1★')
    && !html.includes("id='autoSkipOneStar'");
}

class FakeEl {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this._html = '';
    this.className = '';
    this.textContent = '';
    this.title = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.style = {};
    this.listeners = {};
    const self = this;
    this.classList = {
      add(...names) {
        const set = new Set(self.className.split(/\s+/).filter(Boolean));
        for (const n of names) set.add(n);
        self.className = [...set].join(' ');
      },
      remove(...names) {
        self.className = self.className.split(/\s+/).filter((n) => n && !names.includes(n)).join(' ');
      },
    };
  }
  set innerHTML(html) {
    this._html = String(html);
    this.children = [];
    if (this.tagName === 'tr') {
      for (const m of this._html.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)) {
        const child = new FakeEl('td');
        child.parent = this;
        this.children.push(child);
        for (const sm of m[1].matchAll(/<span\b([^>]*)>/g)) {
          const sp = new FakeEl('span');
          const cm = sm[1].match(/class="([^"]*)"/);
          if (cm) sp.className = cm[1];
          sp.parent = child;
          child.appendChild(sp);
        }
      }
    } else if (this.tagName === 'div') {
      for (const m of this._html.matchAll(/<div\b[^>]*>/g)) {
        const child = new FakeEl('div');
        const cm = m[0].match(/class="([^"]*)"/);
        if (cm) child.className = cm[1];
        child.parent = this;
        this.children.push(child);
      }
    }
  }
  get innerHTML() { return this._html; }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  appendChild(c) { this.children.push(c); c.parent = this; return c; }
  addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); }
}

test('inline page script renders upstream features in Chinese using real state shapes', async (t) => {
  const { base } = await startWeb(t);
  const html = await (await fetch(base + '/')).text();
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'page has inline script');

  const byId = new Map();
  const document = {
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, new FakeEl());
      return byId.get(id);
    },
    createElement(tag) { return new FakeEl(tag); },
    addEventListener() {},
  };
  const ctx = vm.createContext({
    document,
    window: { addEventListener() {}, AudioContext: undefined, webkitAudioContext: undefined },
    navigator: { language: 'zh-CN' },
    console: { log() {}, warn() {}, error() {} },
    fetch: (u) => (String(u).includes('/api/cmd-names')
      ? Promise.resolve({ ok: true, json: async () => ({}) })
      : new Promise(() => {})),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    localStorage: { getItem: () => null, setItem: () => {} },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  });
  const scriptText = m[1] + '\n;globalThis.__ui = { render, renderCreatures, renderAuto, renderCaptureLog };';
  vm.runInContext(scriptText, ctx);
  const ui = ctx.__ui;
  assert.ok(ui && typeof ui.render === 'function');

  byId.get('creatureRarityFilter').value = 'all';
  byId.get('creatureStarFilter').value = 'all';
  const now = Date.now();
  const state = {
    counters: { keySource: 'traffic', keyLength: 4096 },
    creatures: [{ guid: '11', configId: 41008, name: 'Redmoon', nameZh: '红月鳢', rarity: 3, kind: 'fish', x: 1, z: 2, distance: 3, isFishKing: true, colorId: 0, sizeStar: 1, sizeScale: 1 }],
    captureLog: [{ at: now, ok: true, status: 'success', name: 'Redmoon', nameZh: '红月鳢', configId: 41008, rarity: 3, newSpecies: true, isFishKing: true, detail: 'cfg' }],
    captureCollection: { totalCaught: 5, speciesCount: 2, shinyCount: 1, fishKingCount: 1, bestRarity: 3 },
    autoCapture: { enabled: true, priority: 'fishking', depth: 3, effectiveDepth: 1, configLimit: 1, governorMs: 45, governBackoffMs: 120, captured: 5, skipCommon: true, skipOneStar: true },
    autoEat: { enabled: true, staminaPoints: 10, staminaLimit: 40, food: { guid: '50001', configId: 2010027 }, foodInfo: { baseStrength: '40' }, nextFood: { guid: '50001', configId: 2010027 }, nextFoodInfo: { baseStrength: '40', nameZh: '清蒸鱼' }, nextFoodSource: 'bag-best-dish', knownFoods: 1, backoffMs: 300 },
    autoCook: { enabled: true, selectedRecipeId: 2110027, selectedRecipeName: '清蒸鱼', selectedDishConfigId: 2010027, selectedDishInfo: { baseStrength: '40', nameZh: '清蒸鱼' }, selectedDishBagCount: 2, selectedApplianceZh: '灶台', sceneStoveFound: true, directPending: false, directLast: { ok: true, resultFoodConfigId: 2010027, foodConfigId: 2010027, resultCount: 1 }, completed: 3, attempts: 4, backoffMs: 500 },
    autoSell: { running: true, soldUnits: 10, totalUnits: 20, estimatedGold: 150, earnedGold: 100, backoffMs: 200 },
    debug: { enabled: true, logs: [], diagnostics: { issues: [] }, rateGovernor: { stats: { '1619': { until: now + 5000, backoffMs: 1000 } } }, protocolDrift: [{ cmdId: 1631, unknown: [99], count: 2 }], shadow: { checks: 3, mismatches: 1 }, injectionSchemaWarnings: 2 },
  };
  state.multiGuard = { enabled: true, tripped: true, otherPlayersCount: 1, stoppedLabels: ['自动捕捉', '贝壳与珊瑚采集'], canRestorePrev: true };
  ui.render(state);
  assert.ok(byId.get('multiGuardBannerTitle').textContent.includes('多人同岛保护已触发'), 'top banner title shown on trip');
  assert.ok(byId.get('multiGuardBannerDesc').textContent.includes('自动捕捉'), 'top banner lists disabled features');
  state.multiGuard = { enabled: true, tripped: false, otherPlayersCount: 0, overrideActive: false };
  ui.render(state);

  const acText = byId.get('autoCaptureState').textContent;
  assert.ok(acText.includes('优先金边鱼影'), 'priority rendered in Chinese: ' + acText);
  assert.ok(acText.includes('限速退避'), 'govern backoff shown: ' + acText);
  assert.equal(acText.includes('fishking'), false, 'raw enum not shown in UI');

  const diagText = byId.get('debugDiagnostics').textContent;
  assert.ok(diagText.includes('共享限速退避'), 'rate backoff rendered from object stats: ' + diagText);
  assert.ok(diagText.includes('1619:'), 'cmd id key rendered: ' + diagText);
  assert.ok(diagText.includes('协议字段漂移'));

  const ccText = byId.get('captureLogCount').textContent;
  assert.ok(ccText.includes('累计 5') && ccText.includes('金边 1'), 'collection summary: ' + ccText);
  const capTb = byId.get('captureLog');
  assert.ok(capTb.children.length >= 1);
  const cell = capTb.children[0].children[2];
  const line = cell.children[0];
  const badgeTexts = line.children.map((c) => c.textContent);
  assert.ok(badgeTexts.includes('新物种') && badgeTexts.includes('金边'), 'badges rendered: ' + badgeTexts.join(','));

  const cookHtml = byId.get('autoCookState').innerHTML;
  assert.ok(cookHtml.includes('直连 3935') && cookHtml.includes('上次') && cookHtml.includes('已烹饪 3'), 'direct cook detail rendered: ' + cookHtml);
  assert.equal(cookHtml.includes('cmd null'), false, 'no legacy template cmd null label');

  // separation: rarity column text + size star column + separate filters
  assert.ok(acText.includes('跳过普通品质'), 'skipCommon rendered as 跳过普通品质: ' + acText);
  assert.equal(acText.includes('跳过 1★'), false, 'old 1-star label removed');
  assert.ok(byId.get('autoSkipCommon').checked === true);
  assert.ok(ctHtmlHasRarityOptions(html));
  const two = [
    { guid: '31', configId: 41002, name: 'Grass Carp', nameZh: '草鱼', rarity: 1, sizeStar: 3, sizeScale: 80, kind: 'fish', x: 1, z: 1, distance: 1 },
    { guid: '32', configId: 41008, name: 'Gold', nameZh: '红月雷龙', rarity: 3, sizeStar: 1, sizeScale: 1, kind: 'fish', x: 2, z: 2, distance: 2 },
  ];
  ui.renderCreatures(two);
  let rows = byId.get('creatures').children;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].children.length, 9, 'creature row has 9 cells');
  assert.equal(rows[0].children[2].textContent, '金', 'higher rarity sorted first (金 before 普通)');
  assert.equal(rows[0].children[3].textContent, '1★', 'sizeStar column shows own star');
  assert.equal(rows[0].children[8].children[0].textContent, '捕捉', 'capture button in 9th cell');
  assert.equal(rows[1].children[2].textContent, '普通');
  assert.equal(rows[1].children[3].textContent, '3★');

  byId.get('creatureRarityFilter').value = '1';
  ui.renderCreatures(two);
  rows = byId.get('creatures').children;
  assert.equal(rows.length, 1, 'rarity filter 普通 only matches rarity=1');
  assert.equal(rows[0].children[0].textContent, '草鱼');

  byId.get('creatureRarityFilter').value = 'all';
  byId.get('creatureStarFilter').value = '3';
  ui.renderCreatures(two);
  rows = byId.get('creatures').children;
  assert.equal(rows.length, 1, 'sizeStar filter 3★ matches only 3-star individual');
  assert.equal(rows[0].children[0].textContent, '草鱼');

  byId.get('creatureStarFilter').value = 'all';

  // domKey cache must invalidate when isFishKing flips on a same-length list
  const listA = [{ guid: '22', configId: 41003, name: 'A', nameZh: '甲', rarity: 2, kind: 'fish', x: 1, z: 1, distance: 1, isFishKing: false, colorId: 0 }];
  const listB = [{ ...listA[0], isFishKing: true }];
  ui.renderCreatures(listA);
  ui.renderCreatures(listB);
  const ctb = byId.get('creatures');
  const row = ctb.children[0];
  assert.ok(String(row.children[0].textContent).includes('♛'), 'fish king marker updates through domKey cache');
  // Verify realtime creature list sorting: rarity desc, then sizeStar desc
  ui.renderCreatures([
    { guid: 'r1a', configId: 1, name: 'R1', nameZh: '普通三星', rarity: 1, sizeStar: 3, kind: 'fish', x: 1, z: 1, distance: 1 },
    { guid: 'r3s1', configId: 2, name: 'R3s1', nameZh: '金一星', rarity: 3, sizeStar: 1, kind: 'fish', x: 1, z: 1, distance: 1 },
    { guid: 'unk', configId: 3, name: 'U', nameZh: '未知稀有', rarity: null, sizeStar: 3, kind: 'fish', x: 1, z: 1, distance: 1 },
    { guid: 'r3s3', configId: 4, name: 'R3s3', nameZh: '金三星', rarity: 3, sizeStar: 3, kind: 'fish', x: 1, z: 1, distance: 5 },
  ]);
  const sortedRows = byId.get('creatures').children;
  const sortedNames = Array.from(sortedRows).map((tr) => tr.children[0].textContent);
  assert.deepEqual(Array.from(sortedNames), ['金三星', '金一星', '普通三星', '未知稀有'], 'sorted rarity desc then sizeStar desc, unknown rarity last: ' + JSON.stringify(sortedNames));
});
