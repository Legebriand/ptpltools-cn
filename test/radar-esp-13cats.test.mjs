import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHarness, spawnEntities } from './helpers.mjs';
import { createPage } from '../server/src/page.js';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';

function npcSync(guid, configId, x, z, hidden = false) {
  const parts = [
    pbVarint(1, guid),
    pbVarint(2, configId),
    pbMessage(5, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]),
  ];
  if (hidden) parts.push(pbVarint(12, 1));
  return pbMessage(1, parts);
}

function buildScene5001WithNpcs() {
  const base = pbMessage(1, [pbVarint(1, 10000030), pbVarint(3, 10000030)]);
  const selfPlayer = pbMessage(2, [pbMessage(1, [pbVarint(1, 10001), pbVarint(2, 88001), pbBytes(3, Buffer.from('我', 'utf8'))])]);
  const npcData = pbMessage(3, [npcSync(9101, 60101, 12, 34, false), npcSync(9102, 60102, 99, 99, true)]);
  return pbMessage(1, [base, selfPlayer, npcData]);
}

test('backend getRadar covers Photon 13 ESP categories and dedupes/cleans them', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-esp13-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 10000030, playerUid: 10001, playerGuid: '88001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  h.s2c(5001, buildScene5001WithNpcs());

  // NPC from SceneAllData.f3 NpcSyncData: visible one present, is_hidden=1 excluded, self not treated as other player
  let r = h.dec.getRadar();
  const npcPts = r.points.filter((p) => p.espCat === 'npc');
  assert.equal(npcPts.length, 1, 'only visible NPC from NpcSyncData is on radar');
  assert.equal(Number(npcPts[0].x), 12); assert.equal(Number(npcPts[0].z), 34);
  assert.deepEqual(r.categories.map((c) => c.key), ['fish', 'insect', 'sea', 'ore', 'tree', 'mushroom', 'flower', 'crop', 'npc', 'player', 'drop', 'dew', 'star']);

  // Other player: 8967 links entity 88002 to uid 10002 in otherPlayers; 10327 gives entity snapshot position
  h.s2c(8967, pbMessage(2, [pbVarint(1, 88002), pbVarint(2, 10002)]));
  h.s2c(10327, Buffer.concat([pbVarint(1, 88002), pbMessage(11, [pbMessage(100, [pbMessage(1, [pbVarint(1, 15), pbVarint(2, 1), pbVarint(3, 25)])])])]));
  r = h.dec.getRadar();
  const playerPts = r.points.filter((p) => p.espCat === 'player');
  assert.equal(playerPts.length, 1, 'exactly the other player is listed');
  assert.equal(Number(playerPts[0].x), 15); assert.equal(Number(playerPts[0].z), 25);
  assert.ok(String(playerPts[0].nameZh).length >= 1);

  spawnEntities(h, [
    { guid: 101, configId: 41003, type: 7, x: 2, z: 2 },     // fish
    { guid: 102, configId: 44113, type: 66, x: 3, z: 2 },     // insect
    { guid: 103, configId: 43001, type: 26, x: 4, z: 2 },     // shore creature -> sea (海产)
    { guid: 104, configId: 39008, type: 15, x: 5, z: 2 },     // stone deposit -> ore
    { guid: 105, configId: 50171, type: 1, x: 6, z: 2 },      // maple tree -> tree
    { guid: 106, configId: 50130, type: 69, x: 7, z: 2 },     // mushroom -> mushroom
    { guid: 107, configId: 50195, type: 8, x: 8, z: 2 },      // white lily type 8 -> flower (not tree)
    { guid: 108, configId: 30214, type: 75, x: 9, z: 2 },     // crop Stunted Wheat type 75 -> crop
    { guid: 109, configId: 10032, type: 44, x: 10, z: 2 },    // chest type 44 -> drop
    { guid: 110, configId: 30031, type: 101, x: 11, z: 2, dropItem: { configId: 30031, count: 1 } }, // floor drop -> drop
    { guid: 111, configId: 25036, type: 44, x: 12, z: 2 },    // shooting star type 44 -> star (not chest/drop)
    { guid: 112, configId: 10507, type: 68, x: 13, z: 2 },    // dew lucadrop -> dew
    { guid: 77, configId: 10508, type: 700, x: 14, z: 2 },    // dew container -> dew (removable via 5017)
    { guid: 113, configId: 42014, type: 22, x: 15, z: 2 },    // beach shell node (Tag48 in Photon, not Tag21 sea)
  ]);

  r = h.dec.getRadar();
  const byCfgEsp = (cfg, cat) => r.points.find((p) => Number(p.configId) === cfg && p.espCat === cat);
  assert.ok(byCfgEsp(41003, 'fish'), 'fish mapped');
  assert.ok(byCfgEsp(44113, 'insect'), 'insect mapped');
  assert.ok(byCfgEsp(43001, 'sea'), 'shore crab mapped to sea');
  assert.ok(byCfgEsp(39008, 'ore'), 'mineral mapped to ore');
  assert.ok(byCfgEsp(50171, 'tree'), 'type 1 tree mapped to tree');
  assert.ok(byCfgEsp(50130, 'mushroom'), 'mushroom mapped to mushroom');
  assert.ok(byCfgEsp(50195, 'flower'), 'type 8 lily mapped to flower');
  assert.ok(!r.points.some((p) => Number(p.configId) === 50195 && p.espCat === 'tree'), 'lily never misclassified as tree');
  assert.ok(byCfgEsp(30214, 'crop'), 'crop mapped to crop');
  assert.ok(byCfgEsp(10032, 'drop'), 'chest mapped to drop');
  assert.ok(byCfgEsp(30031, 'drop'), 'ground drop mapped to drop');
  assert.ok(byCfgEsp(25036, 'star'), 'shooting star mapped to star');
  assert.ok(!r.points.some((p) => Number(p.configId) === 25036 && p.espCat === 'drop'), 'shooting star not duplicated into chest/drop');
  assert.ok(byCfgEsp(10507, 'dew') && byCfgEsp(10508, 'dew'), 'both dew configIds mapped');
  assert.ok(!r.points.some((p) => p.espCat && Number(p.configId) === 42014), 'beach shell gather node is not miscategorized into 13 ESP classes');

  // Dew removal via 5017 packed guid list (guid 77 fits single-byte varint)
  h.s2c(5017, pbBytes(1, Buffer.from([77])));
  r = h.dec.getRadar();
  assert.ok(!byCfgEsp(10508, 'dew'), 'removed dew entity disappears from radar');
  assert.ok(byCfgEsp(10507, 'dew'), 'other dew entity stays');
});

function makeVmPage(t) {
  class FakeEl {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase(); this.style = {}; this.children = [];
      this.value = ''; this.checked = false; this.disabled = false; this.textContent = ''; this.className = '';
      this.width = 640; this.height = 440; this.clientWidth = 640; this.clientHeight = 440;
      this.listeners = {}; this._html = ''; this.complete = false; this.naturalWidth = 0;
      const self = this;
      this.classList = { add(c) { const s = new Set(self.className.split(/\s+/).filter(Boolean)); s.add(c); self.className = [...s].join(' '); }, remove(c) { self.className = self.className.split(/\s+/).filter((x) => x !== c).join(' '); } };
      const noop = () => {}; const grad = { addColorStop: noop };
      this._ctx = { clearRect: noop, beginPath: noop, arc: noop, fill: noop, stroke: noop, moveTo: noop, lineTo: noop, closePath: noop, save: noop, restore: noop, fillRect: noop, fillText: noop, drawImage: noop, setLineDash: noop, setTransform: noop, createRadialGradient: () => grad };
    }
    set innerHTML(v) { this._html = String(v); if (!v) this.children = []; }
    get innerHTML() { return this._html; }
    get firstChild() { return this.children[0] || null; }
    appendChild(c) { this.children.push(c); c.parent = this; return c; }
    addEventListener(t, fn) { (this.listeners[t] || (this.listeners[t] = [])).push(fn); }
    getContext() { return this._ctx; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 440 }; }
  }
  const byId = new Map(); const posts = [];
  const document = { activeElement: null, getElementById(id) { if (!byId.has(id)) byId.set(id, new FakeEl()); return byId.get(id); }, createElement(tag) { return new FakeEl(tag); }, addEventListener() {} };
  const fetchMock = (url, opts) => {
    const u = String(url);
    if (opts && opts.method === 'POST') { const body = JSON.parse(opts.body || '{}'); posts.push({ url: u, body }); return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, target: { x: 5, y: 1, z: 6 } }) }); }
    return new Promise(() => {});
  };
  const ctx = vm.createContext({ document, window: { devicePixelRatio: 1, addEventListener() {} }, navigator: { language: 'zh-CN' }, localStorage: { getItem: () => null, setItem: () => {} }, fetch: fetchMock, setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {}, btoa: (s) => Buffer.from(s, 'binary').toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString('binary'), console: { log() {}, warn() {}, error() {} } });
  return createPage({ relay: { counters: {}, fastTravelState: { points: [] } }, decoder: null, host: '127.0.0.1', port: 0 }).then(async (page) => {
    t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
    const html = await (await fetch('http://127.0.0.1:' + page.port + '/')).text();
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    vm.runInContext(m[1], ctx);
    return { api: vm.runInContext('globalThis.__radarMapTest', ctx), byId, posts, html, ctx };
  });
}

test('planar radar 13 category chips toggle layers and non-creatures have no capture button and teleport by coords', async (t) => {
  const { api, byId, posts, html } = await makeVmPage(t);
  assert.ok(html.includes("id='radarCatChips'"), '13-class chip container rendered in HTML');
  assert.ok(!html.includes("id='radarShowFish'"), 'single 显示鱼类 checkbox replaced by full category chip bar');
  const cats = api.RADAR_ESP_CATS;
  assert.equal(cats.length, 13);
  const pts = cats.map((c, i) => ({
    guid: String(500 + i), id: String(500 + i), configId: 60000 + i, espCat: c.key,
    creature: c.key === 'fish' || c.key === 'insect' || c.key === 'sea', kind: c.key === 'fish' ? 'fish' : 'insect',
    nameZh: c.label + '样例', x: i + 2, y: 0, z: i + 3, rarity: null, colorId: 0,
  }));
  pts.push({ guid: '9999', id: '9999', creature: false, kind: 101, x: 1, z: 1, name: null });
  const state = { radar: { player: { x: 0, y: 0, z: 0, yaw: 0 }, points: pts, teleport: { canReturn: false } } };
  api.renderRadarPanel(state);
  assert.equal(byId.get('radarStatTotal').textContent, '13', 'categorized non-creature targets counted, raw uncategorized entity ignored');
  assert.equal(byId.get('radarCatChips').children.length, 13, '13 category chip buttons rendered');
  assert.equal(api.radarFilteredList(state.radar).length, 3, 'initial filtered list only fish/insect/sea');

  // Default: only fish, insect, sea enabled (3 points visible out of 13); ore starts OFF and toggles ON on click
  assert.equal(api.radarUi.cats.ore, false, 'ore default off');
  assert.equal(api.radarFilteredList(state.radar).length, 3, 'by default only fish/insect/sea shown (3 of 13 points)');
  assert.equal(byId.get('radarStatShown').textContent, '3');
  const oreChip = byId.get('radarCatChips').children[3];
  for (const fn of (oreChip.listeners.click || [])) fn();
  assert.equal(api.radarUi.cats.ore, true, 'ore enabled after chip click');
  assert.equal(api.radarFilteredList(state.radar).length, 4, 'turning ore on adds its point (4 shown)');
  assert.equal(byId.get('radarCatChips').children[3].className.includes('on'), true, 'ore chip on class updated');
  assert.equal(byId.get('radarCatChips').children[0].style.background, '#0284c7', 'on chip body filled with category color');
  assert.equal(byId.get('radarCatChips').children[0].style.borderColor, '#c86a2a', 'on chip border uses original box color');

  // Fish chip also syncs legacy showFish alias
  for (const fn of (byId.get('radarCatChips').children[0].listeners.click || [])) fn();
  assert.equal(api.radarUi.showFish, false, 'fish chip off syncs showFish=false');
  assert.equal(api.radarFilteredList(state.radar).some((c) => c.espCat === 'fish'), false);
  for (const fn of (byId.get('radarCatChips').children[0].listeners.click || [])) fn();
  assert.equal(api.radarUi.showFish, true);

  // Non-creature selection hides 手动捕捉 and teleports by coordinates only
  const treePt = pts[4];
  api.selectRadarTarget(treePt.guid, true);
  assert.equal(byId.get('radarCapBtn').style.display, 'none', 'capture button hidden for tree target');
  assert.equal(byId.get('radarCapBtn').disabled, true);
  await api.send(false);
  const tpPosts = posts.filter((p) => p.url === '/api/radar-teleport');
  assert.equal(tpPosts.length, 1);
  assert.equal(tpPosts[0].body.x, treePt.x); assert.equal(tpPosts[0].body.z, treePt.z);
  assert.equal(tpPosts[0].body.guid, undefined, 'non-creature teleport sends explicit x/y/z rather than creature guid');
  assert.equal(posts.filter((p) => p.url === '/api/capture').length, 0, 'never POSTs capture for non-creature selection');

  // Creature selection restores capture button
  api.selectRadarTarget(pts[0].guid, true);
  assert.notEqual(byId.get('radarCapBtn').style.display, 'none', 'capture button visible again for fish target');
});
