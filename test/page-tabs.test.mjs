import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createPage } from '../server/src/page.js';

async function startPage(t) {
  const page = await createPage({ relay: { counters: {}, fastTravelState: { points: [] } }, decoder: null, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  return 'http://127.0.0.1:' + page.port;
}

test('dashboard left column follows Photon 4 groups / 12 pages exactly', async (t) => {
  const base = await startPage(t);
  const html = await (await fetch(base + '/')).text();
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
    'G:系统', 'settings:系统设置',
  ]);
  const pageIds = ['collect', 'routes', 'cook', 'bag', 'daily', 'move', 'outfit', 'qol', 'esp', 'camera', 'building', 'settings'];
  for (const id of pageIds) assert.ok(html.includes("id='page-" + id + "'"), 'page panel exists: ' + id);
  assert.ok(html.includes("<div class='page-panel active' id='page-collect'"), 'collect is active by default');
  assert.equal((html.match(/class='page-panel active'/g) || []).length, 1, 'exactly one active page panel');
  const sliceBetween = (a, b) => {
    const i = html.indexOf(a);
    const j = html.indexOf(b, i + 1);
    assert.ok(i >= 0 && j > i, 'markers found: ' + a);
    return html.slice(i, j);
  };
  const collect = sliceBetween("id='page-collect'", "id='page-routes'");
  for (const id of ['autoCapture', 'chopStartBtn', 'mineStartBtn', 'starCatchFlying', 'shellGatherEnabled', 'mushroomEnabled', 'lootEnabled', 'autoEat']) {
    assert.ok(collect.includes("id='" + id + "'"), 'collect page contains ' + id);
  }
  assert.equal(collect.includes("id='autoCook'"), false, 'cook switch moved out of collect page');
  const cook = sliceBetween("id='page-cook'", "id='page-bag'");
  assert.ok(cook.includes("id='autoCook'") && cook.includes("id='cookOfficialRecipe'"), 'cooking page owns autoCook & recipe planner');
  assert.equal(cook.includes("id='autoEat'"), false, 'autoEat moved to collect page like Photon');
  const bag = sliceBetween("id='page-bag'", "id='page-daily'");
  assert.ok(bag.includes("id='autoSellAllBtn'") && bag.includes("id='lockByCfgBtn'"), 'bag page owns sell & lock');
  const daily = sliceBetween("id='page-daily'", "id='page-move'");
  assert.ok(daily.includes("id='dailyStartBtn'"), 'daily page owns daily claim');
  const move = sliceBetween("id='page-move'", "id='page-outfit'");
  assert.ok(move.includes("id='fastTravel'"), 'move page owns fast travel');
  const qol = sliceBetween("id='page-qol'", "id='page-esp'");
  assert.ok(qol.includes("id='dailyStatToday'"), 'qol page owns daily stats');
  const settings = sliceBetween("id='page-settings'", "<div class='col radar-col'>");
  assert.ok(settings.includes("id='keyReloadBtn'"), 'settings page owns session/key card');
  const radar = html.slice(html.indexOf("<div class='col radar-col'>"));
  assert.ok(radar.includes("id='creatures'") && radar.includes("id='captureLog'") && radar.includes("id='debugMode'"), 'right radar column stays outside tabs');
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
  assert.ok(run.tabs.TAB_PAGE_IDS.includes('collect') && run.tabs.TAB_PAGE_IDS.length === 12);
  assert.ok(run.byId.get('page-collect').className.includes('active'), 'collect active on fresh load');
  assert.ok(run.byId.get('nav-collect').className.includes('active'), 'collect nav active on fresh load');
  assert.equal(run.byId.get('page-cook').className.includes('active'), false);
  run.byId.get('nav-cook').listeners.click[0]();
  assert.ok(run.byId.get('page-cook').className.includes('active'), 'clicking cook shows cook page');
  assert.ok(run.byId.get('nav-cook').className.includes('active'), 'clicking cook activates its nav item');
  assert.equal(run.byId.get('page-collect').className.includes('active'), false, 'collect panel hidden after switch');
  assert.equal(run.byId.get('nav-collect').className.includes('active'), false, 'collect nav deselected');
  assert.equal(run.store.pp_tab_page, 'cook', 'selected page persisted in localStorage');
  run.byId.get('nav-daily').listeners.click[0]();
  assert.ok(run.byId.get('page-daily').className.includes('active'), 'daily page active after click');
  const restored = runPageScript(m[1], 'qol');
  assert.ok(restored.byId.get('page-qol').className.includes('active'), 'saved page restored on reload');
  assert.equal(restored.byId.get('page-collect').className.includes('active'), false, 'fresh default replaced by saved page');
});
