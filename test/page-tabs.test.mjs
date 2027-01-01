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
    'G:世界', 'esp:生物雷达', 'camera:镜头与世界', 'building:建造',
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
  // Collect page: 3 quadrant cards remaining after autoEat moved to focus + seasonal card
  const espPanel = sliceBetween("id='page-esp'", "id='page-camera'");
  assert.ok(espPanel.includes('<h2>生物雷达</h2>') && espPanel.includes("id='radarMapCanvas'") && espPanel.includes("id='radarTpBtn'") && espPanel.includes("id='radarBackBtn'"), 'ESP panel renamed to 生物雷达 with planar map UI');
  assert.equal(espPanel.includes('本工具不提供游戏内 ESP'), false, 'old ESP placeholder removed');
  const collect = sliceBetween("id='page-collect'", "id='page-routes'");
  const collectCards = collect.split("      <section class='card'>").slice(1);
  assert.equal(collectCards.length, 4, 'collect page has 4 cards after autoEat moved to focus');
  const expectedTitles = ['无需瞬移 · 消耗体力', '需要瞬移 · 消耗体力', '需要瞬移 · 不消耗体力', '季节活动采集'];
  collectCards.forEach((card, i) => assert.ok(card.includes('<h2>' + expectedTitles[i] + '</h2>'), 'card ' + i + ' title: ' + expectedTitles[i]));
  assert.equal(collect.includes("id='autoEat'"), false, 'autoEat moved out of collect page into focus');
  assert.ok(collectCards[0].includes("id='autoCapture'") && collectCards[0].includes("id='autoCaptureLive'"), 'card 1 owns autoCapture switch and live badge');
  assert.ok(collectCards[0].includes("id='starCatchFlying'") && collectCards[0].includes("id='starFlyingLive'") && collectCards[0].includes("id='starFlyingStateText'") && collectCards[0].includes("id='starCatchRangeM'"), 'flying-star card controls');
  assert.equal(collectCards[0].includes("id='starPickDrifting'"), false);
  assert.ok(collectCards[1].includes("id='chopEnabled'") && collectCards[1].includes("id='mineEnabled'"), 'teleport+stamina card owns chop & mine');
  assert.ok(collectCards[1].includes("id='chopLive'") && collectCards[1].includes("id='mineLive'") && collectCards[1].includes("id='autoWater'"), 'chop/mine badges and autoWater in card 2');
  assert.equal(collectCards[1].includes("id='meteoriteEnabled'"), false);
  assert.ok(collectCards[2].includes("id='meteoriteEnabled'") && collectCards[2].includes("id='shellGatherEnabled'") && collectCards[2].includes("id='mushroomEnabled'") && collectCards[2].includes("id='lootEnabled'"), 'no-stamina teleport card controls');
  assert.ok(collectCards[2].includes("id='starPickDrifting'") && !collectCards[2].includes("id='starCatchFlying'"), 'drifting star in card 3');
  assert.ok(collectCards[3].includes("id='snowdriftEnabled'") && collectCards[3].includes('扫除雪堆') && collectCards[3].includes('雪晶'), 'seasonal card owns snowdrift');
  const mainSwitchIds = ['autoCapture', 'starCatchFlying', 'chopEnabled', 'mineEnabled', 'meteoriteEnabled', 'shellGatherEnabled', 'mushroomEnabled', 'lootEnabled', 'starPickDrifting', 'snowdriftEnabled'];
  for (const id of mainSwitchIds) assert.ok(collect.includes("<label class='switch'><input type='checkbox' id='" + id + "'>"), 'main toggle is switch style: ' + id);
  const removedIds = ['chopTeleport', 'mineTeleport', 'mineOnlyMeteorite', 'shellGatherTeleport', 'mushroomTeleport', 'lootTeleport', 'starPickTeleport', 'snowdriftTeleport'];
  for (const id of removedIds) assert.equal(collect.includes("id='" + id + "'"), false, 'removed control: ' + id);
  const liveIds = ['autoCaptureLive', 'starFlyingLive', 'chopLive', 'mineLive', 'meteoriteLive', 'shellLive', 'mushroomLive', 'lootLive', 'starDriftingLive', 'snowdriftLive'];
  for (const id of liveIds) assert.ok(collect.includes("class='tool-live' id='" + id + "'"), 'live badge in collect: ' + id);
  assert.equal(collect.includes("id='autoRefresh'"), false);
  const cook = sliceBetween("id='page-cook'", "id='page-bag'");
  assert.ok(cook.includes("id='autoCook'") && cook.includes("id='cookOfficialRecipe'"), 'cooking page owns autoCook & recipe planner');
  assert.equal(cook.includes("id='autoEat'"), false, 'autoEat not on cook page');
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
  // Focus cards: 3 cards (autoEat, realtime creatures, capture log); autoRefresh moved into topbar
  const focus = html.slice(html.indexOf("<div class='col focus-col' id='focusCol'"));
  assert.ok(focus.includes("id='creatures'") && focus.includes("id='captureLog'"), 'focus column owns creatures & capture log');
  assert.equal(focus.includes("id='debugMode'"), false);
  assert.equal((html.match(/<section class='card focus-card'>/g) || []).length, 3, 'exactly three focus cards after autoRefresh moved to topbar');
  assert.ok(focus.indexOf('<h2>自动进食</h2>') < focus.indexOf('<h2>实时生物</h2>'), 'autoEat sits above realtime creatures in focus');
  assert.ok(focus.includes("id='autoEat'") && focus.includes("id='autoEatLive'") && focus.includes("id='autoEatFixedDish'"), 'focus autoEat card owns its controls');
  const topbarHtml = sliceBetween("<header class='topbar'>", "</header>");
  assert.ok(topbarHtml.includes('自动刷新场景</h2>') && topbarHtml.includes("id='autoRefresh'") && topbarHtml.includes("id='refreshMode'") && topbarHtml.includes("id='refreshNow'"), 'autoRefresh card placed inside topbar at right end');
  assert.equal(focus.includes("id='autoRefresh'"), false, 'autoRefresh removed from focus column');
  assert.equal((html.match(/id='autoRefresh'/g) || []).length, 1, 'autoRefresh switch appears exactly once on page');
  assert.ok(html.includes("<main id='mainLayout'>"), 'main element has id for radar wide layout toggle');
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
    this.disabled = false;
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
    activeElement: null,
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
  vm.runInContext(scriptText + '\n;globalThis.__tabs = { switchTabPage, TAB_PAGE_IDS, HIDDEN_TAB_PAGE_IDS };', ctx);
  return { byId, store, tabs: ctx.__tabs, document, dish: ctx.__autoEatDishTest, ctx };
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
  for (const hp of ['routes', 'outfit', 'camera', 'building']) {
    assert.ok(html.includes("id='nav-" + hp + "' type='button' style='display:none'"), 'placeholder nav button hidden in HTML: ' + hp);
    assert.equal(run.byId.get('nav-' + hp).style.display, 'none', 'placeholder nav button display none in DOM: ' + hp);
    assert.ok(html.includes("id='page-" + hp + "'"), 'hidden tab panel DOM kept: ' + hp);
  }
  run.tabs.switchTabPage('building');
  assert.ok(run.byId.get('page-debug').className.includes('active') && !run.byId.get('page-building').className.includes('active'), 'switchTabPage ignores hidden placeholder tabs');
  run.byId.get('nav-camera').listeners.click[0]();
  assert.ok(run.byId.get('page-debug').className.includes('active') && !run.byId.get('page-camera').className.includes('active'), 'hidden nav click cannot switch to camera');
  const hiddenSaved = runPageScript(m[1], 'outfit');
  assert.ok(hiddenSaved.byId.get('page-collect').className.includes('active') && !hiddenSaved.byId.get('page-outfit').className.includes('active'), 'saved hidden tab falls back to default collect');
});

test('autoEat dish select stays enabled and never clobbers selection or rebuilds options while focused/busy', async (t) => {
  const base = await startPage(t);
  const html = await (await fetch(base + '/')).text();
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  const run = runPageScript(m[1], null);
  const sel = run.byId.get('autoEatFixedDish');
  assert.ok(html.includes("id='autoEatFixedDish' style='max-width:none;width:100%"), 'dish select uses full width without 170px cap');
  const ae1 = { fixedMode: false, fixedConfigId: 11, bagFoodOptions: [{ configId: 11, name: '汤A', strength: 10, count: 2 }, { configId: 12, name: '饭B', strength: 20, count: 1 }] };
  run.dish.syncAutoEatFixedDish(ae1);
  assert.equal(sel.disabled, false, 'dropdown enabled even when fixedMode is unchecked (can preselect)');
  assert.equal(sel.children.length, 2);
  assert.equal(sel.value, '11');

  // Count-only change while not focused updates nothing via destructive innerHTML wipe? Value stays intact, and with unchanged optionIds sig no rebuild.
  let htmlWipes = 0;
  Object.defineProperty(sel, 'innerHTML', { configurable: true, get() { return this._html; }, set(v) { if (!v) htmlWipes += 1; this._html = String(v); if (!v) this.children = []; } });
  run.dish.syncAutoEatFixedDish({ ...ae1, bagFoodOptions: [{ configId: 11, name: '汤A', strength: 10, count: 1 }, { configId: 12, name: '饭B', strength: 20, count: 1 }] });
  assert.equal(htmlWipes, 0, 'bag count-only fluctuation does not rebuild option DOM');

  // User focuses dropdown and picks option 12 locally before POST response arrives; stale server tick must not revert it or rebuild.
  run.document.activeElement = sel;
  sel.value = '12';
  run.dish.syncAutoEatFixedDish(ae1);
  assert.equal(sel.value, '12', 'stale server fixedConfigId does not clobber focused user choice');
  assert.equal(htmlWipes, 0, 'no option rebuild while dropdown focused');

  // Blur and server now confirms 12 -> stays 12; when server later moves to 11 while unfocused -> follows server.
  run.document.activeElement = null;
  run.dish.syncAutoEatFixedDish({ ...ae1, fixedConfigId: 12 });
  assert.equal(sel.value, '12');
  run.dish.syncAutoEatFixedDish({ ...ae1, fixedConfigId: 11 });
  assert.equal(sel.value, '11');
});
