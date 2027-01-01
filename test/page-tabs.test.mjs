import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createPage } from '../server/src/page.js';

async function startPage(t) {
  const page = await createPage({ relay: { counters: {}, fastTravelState: { points: [] } }, decoder: null, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  return 'http://127.0.0.1:' + page.port;
}

test('dashboard navigation keeps Photon taxonomy, adds debug under system, and pins focus cards', async (t) => {
  const base = await startPage(t);
  const html = await (await fetch(base + '/')).text();
  // HTML structure sanity: every div/section opened in markup (outside script/style) must close in LIFO order.
  const markup = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  const tagStack = [];
  const tagErrors = [];
  for (const m of markup.matchAll(/<(\/?)(div|section)\b[^>]*>/g)) {
    if (m[1] !== '/') { tagStack.push(m[2]); continue; }
    const top = tagStack.pop();
    if (top !== m[2]) tagErrors.push('closed </' + m[2] + '> but opened <' + top + '>');
  }
  assert.deepEqual(tagErrors, [], 'div/section tags must be balanced');
  assert.equal(tagStack.length, 0, 'no unclosed div/section remains');
  const navMatch = html.match(/<nav class='page-nav'[\s\S]*?<\/nav>/);
  assert.ok(navMatch, 'page has Photon-style nav');
  const tokens = [];
  for (const m of navMatch[0].matchAll(/<div class='nav-group-title'>([^<]+)<\/div>|<button class='nav-item[^']*' id='nav-([a-z]+)'[^>]*>([^<]+)<\/button>/g)) {
    if (m[1]) tokens.push('G:' + m[1]);
    else tokens.push(m[2] + ':' + m[3]);
  }
  assert.deepEqual(tokens, [
    'G:自动化', 'collect:采集', 'routes:路线', 'cook:烹饪', 'bag:背包与礼物', 'daily:NPC与每日',
    'G:角色', 'move:移动与传送', 'outfit:换装', 'qol:便捷工具',
    'G:世界', 'esp:透视 ESP', 'camera:镜头与世界', 'building:建造',
    'G:系统', 'settings:系统设置', 'debug:调试模式',
  ]);
  const pagesHtml = html.slice(html.indexOf("<div class='col page-panels'"), html.indexOf("<div class='col focus-col'"));
  const nonCollectPages = pagesHtml.split("<div class='page-panel").slice(2); // skip collect panel
  for (const panel of nonCollectPages) {
    for (const t of ['无需瞬移 · 不消耗体力', '无需瞬移 · 消耗体力', '需要瞬移 · 消耗体力', '需要瞬移 · 不消耗体力', '季节活动采集']) {
      assert.equal(panel.includes('<h2>' + t + '</h2>'), false, 'collect card title must not leak into another panel: ' + t);
    }
  }
  const pageIds = ['collect', 'routes', 'cook', 'bag', 'daily', 'move', 'outfit', 'qol', 'esp', 'camera', 'building', 'settings', 'debug'];
  for (const id of pageIds) assert.ok(html.includes("id='page-" + id + "'"), 'page panel exists: ' + id);
  assert.ok(html.includes("<div class='page-panel active' id='page-collect'"), 'collect is active by default');
  assert.equal((html.match(/class='page-panel active'/g) || []).length, 1, 'exactly one active page panel');
  const sliceBetween = (a, b) => {
    const i = html.indexOf(a);
    const j = html.indexOf(b, i + 1);
    assert.ok(i >= 0 && j > i, 'markers found: ' + a);
    return html.slice(i, j);
  };
  // Collect page: 4 quadrant cards (teleport x stamina) + seasonal activity card (snowdrift sweep)
  const collect = sliceBetween("id='page-collect'", "id='page-routes'");
  const collectCards = collect.split("      <section class='card'>").slice(1);
  assert.equal(collectCards.length, 5, 'collect page has exactly 5 cards');
  const expectedTitles = ['无需瞬移 · 不消耗体力', '无需瞬移 · 消耗体力', '需要瞬移 · 消耗体力', '需要瞬移 · 不消耗体力', '季节活动采集'];
  collectCards.forEach((card, i) => assert.ok(card.includes('<h2>' + expectedTitles[i] + '</h2>'), 'card ' + i + ' title: ' + expectedTitles[i]));
  assert.ok(collectCards[0].includes("id='autoEat'") && collectCards[0].includes("id='autoEatLive'"), 'card 1 owns autoEat switch and live badge');
  assert.equal(collectCards[0].includes("id='autoCapture'"), false, 'autoEat card does not include autoCapture');
  assert.ok(collectCards[1].includes("id='autoCapture'") && collectCards[1].includes("id='autoCaptureLive'"), 'card 2 owns autoCapture switch and live badge');
  assert.equal(collectCards[1].includes("id='autoEat'"), false, 'autoCapture card does not include autoEat');
  assert.ok(collectCards[1].includes("id='starCatchFlying'") && collectCards[1].includes("id='starFlyingLive'") && collectCards[1].includes("id='starFlyingStateText'") && collectCards[1].includes("id='starCatchRangeM'"), 'flying-star card owns its switch, live badge, status and range');
  assert.equal(collectCards[1].includes("id='starPickDrifting'"), false, 'flying-star card must not include drifting-star pickup');
  assert.ok(collectCards[2].includes("id='chopEnabled'") && collectCards[2].includes("id='mineEnabled'"), 'teleport + stamina card owns chop & mining switches');
  assert.ok(collectCards[2].includes("id='chopLive'") && collectCards[2].includes("id='mineLive'"), 'chop & mining have live badges next to their names');
  assert.equal(collectCards[2].includes("id='chopStartBtn'") || collectCards[2].includes("id='mineStartBtn'"), false, 'job controls are switches, not start buttons');
  assert.equal(collectCards[2].includes("id='meteoriteEnabled'"), false, 'meteorite dig is independent from the stamina card');
  assert.ok(collectCards[3].includes("id='meteoriteEnabled'") && collectCards[3].includes("id='meteoriteLive'") && collectCards[3].includes("id='meteoriteState'") && collectCards[3].includes("id='meteoriteMaxOres'") && collectCards[3].includes("id='meteoriteRangeM'"), 'no-stamina teleport card owns independent meteorite dig');
  assert.ok(collectCards[3].includes("id='shellGatherEnabled'") && collectCards[3].includes("id='mushroomEnabled'") && collectCards[3].includes("id='lootEnabled'"), 'teleport + no-stamina card owns shell/mushroom/loot pickup');
  assert.ok(collectCards[3].includes("id='shellLive'") && collectCards[3].includes("id='mushroomLive'") && collectCards[3].includes("id='lootLive'"), 'shell/mushroom/loot have live badges next to their names');
  assert.ok(collectCards[3].includes("id='starPickDrifting'") && collectCards[3].includes("id='starDriftingLive'") && collectCards[3].includes("id='starDriftingStateText'") && collectCards[3].includes("id='starPickRangeM'"), 'drifting-star card owns its switch, live badge, status and range');
  assert.equal(collectCards[3].includes("id='starCatchFlying'"), false, 'drifting-star card must not include flying-star catch');
  assert.ok(collectCards[4].includes("id='snowdriftEnabled'") && collectCards[4].includes("id='snowdriftLive'") && collectCards[4].includes("id='snowdriftRangeM'") && collectCards[4].includes("id='snowdriftGatherRangeM'"), 'seasonal card owns snowdrift controls and live badge');
  assert.equal(collectCards[4].includes("id='autoCapture'"), false, 'seasonal card does not include autoCapture');
  assert.ok(collectCards[4].includes('扫除雪堆') && collectCards[4].includes('雪晶'), 'seasonal card is for snowdrift -> snow crystal');
  const mainSwitchIds = ['autoEat', 'autoCapture', 'starCatchFlying', 'chopEnabled', 'mineEnabled', 'meteoriteEnabled', 'shellGatherEnabled', 'mushroomEnabled', 'lootEnabled', 'starPickDrifting', 'snowdriftEnabled'];
  for (const id of mainSwitchIds) assert.ok(collect.includes("<label class='switch'><input type='checkbox' id='" + id + "'>"), 'main toggle is switch style: ' + id);
  const removedIds = ['chopTeleport', 'mineTeleport', 'mineOnlyMeteorite', 'shellGatherTeleport', 'mushroomTeleport', 'lootTeleport', 'starPickTeleport', 'snowdriftTeleport'];
  for (const id of removedIds) assert.equal(collect.includes("id='" + id + "'"), false, 'removed control: ' + id);
  const liveIds = ['autoEatLive', 'autoCaptureLive', 'starFlyingLive', 'chopLive', 'mineLive', 'meteoriteLive', 'shellLive', 'mushroomLive', 'lootLive', 'starDriftingLive', 'snowdriftLive'];
  for (const id of liveIds) assert.ok(collect.includes("class='tool-live' id='" + id + "'"), 'live count badge sits next to feature name: ' + id);
  assert.ok(collect.indexOf("id='autoEat'") < collect.indexOf("id='autoCapture'"), 'autoEat appears above autoCapture for live monitoring');
  assert.equal(collect.includes("id='autoRefresh'"), false, 'hidden refresh tool moved out of collect');
  const cook = sliceBetween("id='page-cook'", "id='page-bag'");
  assert.ok(cook.includes("id='autoCook'") && cook.includes("id='cookOfficialRecipe'"), 'cooking page owns autoCook & recipe planner');
  assert.equal(cook.includes("id='autoEat'"), false, 'autoEat is on collect page');
  const bag = sliceBetween("id='page-bag'", "id='page-daily'");
  assert.ok(bag.includes("id='autoSellAllBtn'") && bag.includes("id='lockByCfgBtn'"), 'bag page owns sell & lock');
  const daily = sliceBetween("id='page-daily'", "id='page-move'");
  assert.ok(daily.includes("id='dailyStartBtn'"), 'daily page owns daily claim');
  const move = sliceBetween("id='page-move'", "id='page-outfit'");
  assert.ok(move.includes("id='fastTravel'"), 'move page owns fast travel');
  const qol = sliceBetween("id='page-qol'", "id='page-esp'");
  assert.ok(qol.includes("id='dailyStatToday'"), 'qol page owns daily stats');
  const settings = sliceBetween("id='page-settings'", "id='page-debug'");
  assert.ok(settings.includes("id='keyReloadBtn'"), 'settings page owns session/key card');
  assert.ok(settings.includes("id='rapidSync'") && !settings.includes("id='autoRefresh'"), 'autoRefresh moved to focus column; rapidSync stays hidden in settings');
  const debug = sliceBetween("id='page-debug'", "id='focusCol'");
  assert.ok(debug.includes("id='debugMode'") && debug.includes("id='debugTrace'") && debug.includes("id='debugLogs'"), 'debug mode card is its own system page');
  // Focus cards: realtime creatures + capture log stay outside tabs and always visible
  const focus = html.slice(html.indexOf("<div class='col focus-col' id='focusCol'"));
  assert.ok(focus.includes("id='creatures'") && focus.includes("id='captureLog'"), 'focus column owns creatures & capture log');
  assert.equal(focus.includes("id='debugMode'"), false, 'debug mode moved out of the focus column');
  assert.equal((html.match(/<section class='card focus-card'>/g) || []).length, 3, 'exactly three focus cards');
  assert.ok(focus.indexOf('<h2>自动刷新场景</h2>') >= 0 && focus.indexOf('<h2>自动刷新场景</h2>') < focus.indexOf('<h2>实时生物</h2>'), 'autoRefresh card sits directly above realtime creatures card');
  const refreshFocusCard = focus.split("<section class='card focus-card'>")[1];
  assert.ok(refreshFocusCard.includes("id='autoRefresh'") && refreshFocusCard.includes("id='refreshMode'") && !refreshFocusCard.includes('display:none'), 'focus refresh card is visible with its controls');
  assert.equal((html.match(/class='page-panel[^']*'/g) || []).length, 13, '13 tab panels total');
});

class FakeEl {
  constructor() {
    this.children = [];
    this._html = '';
    this.className = '';
    this.textContent = '';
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
  set innerHTML(v) { this._html = String(v); }
  get innerHTML() { return this._html; }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  appendChild(c) { this.children.push(c); return c; }
  addEventListener(type, fn) { (this.listeners[type] || (this.listeners[type] = [])).push(fn); }
}

function runPageScript(scriptText, savedTab) {
  const byId = new Map();
  const store = { pp_tab_page: savedTab || null };
  const document = {
    getElementById(id) { if (!byId.has(id)) byId.set(id, new FakeEl()); return byId.get(id); },
    createElement() { return new FakeEl(); },
    addEventListener() {},
  };
  const ctx = vm.createContext({
    document,
    window: { addEventListener() {}, AudioContext: undefined, webkitAudioContext: undefined },
    navigator: { language: 'zh-CN' },
    console: { log() {}, warn() {}, error() {} },
    fetch: () => new Promise(() => {}),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  });
  vm.runInContext(scriptText + '\n;globalThis.__tabs = { switchTabPage, TAB_PAGE_IDS };', ctx);
  return { byId, store, tabs: ctx.__tabs };
}

test('tab switching toggles photon pages without a reload and persists the choice', async (t) => {
  const base = await startPage(t);
  const html = await (await fetch(base + '/')).text();
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'page inline script exists');
  const run = runPageScript(m[1], null);
  assert.ok(run.tabs.TAB_PAGE_IDS.includes('collect') && run.tabs.TAB_PAGE_IDS.length === 13, '13 page ids including debug');
  assert.ok(run.byId.get('page-collect').className.includes('active'), 'collect active on fresh load');
  assert.ok(run.byId.get('nav-collect').className.includes('active'), 'collect nav active on fresh load');
  assert.equal(run.byId.get('page-cook').className.includes('active'), false);
  run.byId.get('nav-cook').listeners.click[0]();
  assert.ok(run.byId.get('page-cook').className.includes('active'), 'clicking cook shows cook page');
  assert.ok(run.byId.get('nav-cook').className.includes('active'), 'clicking cook activates its nav item');
  assert.equal(run.byId.get('page-collect').className.includes('active'), false, 'collect panel hidden after switch');
  assert.equal(run.byId.get('nav-collect').className.includes('active'), false, 'collect nav deselected');
  assert.equal(run.store.pp_tab_page, 'cook', 'selected page persisted in localStorage');
  run.byId.get('nav-debug').listeners.click[0]();
  assert.ok(run.byId.get('page-debug').className.includes('active'), 'debug page active after click');
  assert.ok(run.byId.get('nav-debug').className.includes('active'), 'debug nav active after click');
  const restored = runPageScript(m[1], 'qol');
  assert.ok(restored.byId.get('page-qol').className.includes('active'), 'saved page restored on reload');
  assert.equal(restored.byId.get('page-collect').className.includes('active'), false, 'fresh default replaced by saved page');
});
