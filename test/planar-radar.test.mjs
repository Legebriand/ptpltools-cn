import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHarness, spawnEntities } from './helpers.mjs';
import { createPage } from '../server/src/page.js';
import { parseDeep, pfield } from '../server/src/deep.js';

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
    get lastChild() { return this.children[this.children.length - 1] || null; }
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
    const api = vm.runInContext('globalThis.__radarMapTest', ctx);
    return { api, byId, posts, html, ctx };
  });
}

test('planar projection uses fixed axes (view rotation feature deleted) and no range rings', async (t) => {
  const { api, html } = await makeVmPage(t);
  assert.deepEqual({ ...api.radarAxes() }, { ex: 1, ez: 0, ux: 0, uz: -1 });
  for (const yaw of [0, 90, 180, 270, 280.4]) {
    const ax = api.radarAxes(true, yaw);
    assert.deepEqual({ ...ax }, { ex: 1, ez: 0, ux: 0, uz: -1 }, 'radarAxes ignores rotation args; fixed world axes');
    const fw = api.radarOffsetToScreen(0, 10, 1, ax);
    assert.ok(fw.oy < -9.9 && fw.ox === 0, '+z world (yaw 0 forward) projects UP on screen');
  }
  const o = api.radarOffsetToScreen(10, 5, 2);
  assert.deepEqual({ x: o.ox, y: o.oy }, { x: 20, y: -10 });
  const inv = api.radarScreenToOffset(o.ox, o.oy, 2);
  assert.ok(Math.abs(inv.dx - 10) < 1e-9 && Math.abs(inv.dz - 5) < 1e-9, 'screen<->world offset inverse exact with +z-up fixed axes');
  const i0 = html.indexOf("id='page-esp'"), i1 = html.indexOf("id='page-camera'");
  const espHtml = html.slice(i0, i1);
  assert.ok(!espHtml.includes('球面') && espHtml.includes('平面'), 'radar panel copy uses planar terms and no sphere labels');
  assert.ok(!espHtml.includes('radarRotate') && !espHtml.includes('随视角旋转'), 'rotate checkbox removed from HTML');
  assert.ok(!html.includes("bindCheck('radarRotate'") && !html.includes('radarUi.rotate'), 'rotate state & binding removed from JS');
  assert.ok(!html.includes('radarFollowPlayer') && !espHtml.includes('跟随玩家居中'), 'follow-player checkbox and label removed');
  assert.ok(!html.includes('[16, 32, 64, 128]'), 'concentric distance ring array removed');
});
function harnessWithPlayer(t, withPlayer = true) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptpl-sph-'));
  const sf = path.join(dir, 's.json');
  const state = withPlayer ? { sceneId: 10000030, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 1, z: 0 } } : {};
  fs.writeFileSync(sf, JSON.stringify(state));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return createHarness(t, { stateFile: sf });
}
const read150Pos = (body) => {
  const f6 = pfield(parseDeep(body), 6);
  const raw = f6.raw;
  return { x: raw.readFloatLE(1), y: raw.readFloatLE(6), z: raw.readFloatLE(11) };
};

test('decoder getRadar enrichment and direct 150 teleportToPosition / standoff / rate-limit / return origin', (t) => {
  const h = harnessWithPlayer(t, true);
  spawnEntities(h, [{ guid: 6101, configId: 41003, type: 7, x: 10, z: 8 }]);
  const r = h.dec.getRadar();
  assert.ok(r.player && r.player.x === 0 && r.player.z === 0);
  const cpt = r.points.find((p) => p.creature === true && Number(p.configId) === 41003);
  assert.ok(cpt && Object.prototype.hasOwnProperty.call(cpt, 'icon') && Object.prototype.hasOwnProperty.call(cpt, 'sizeStar') && Object.prototype.hasOwnProperty.call(cpt, 'rarity'), 'creature points enriched with icon/star/rarity');
  assert.equal(r.teleport.canReturn, false);
  const r1 = h.dec.teleportToPosition({ x: 100, y: 5, z: 120, standoffM: 0, snapGround: false });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(h.injected.filter((f) => f && f.cmdId === 902).length, 0, 'never uses 902 for radar position teleport');
  const sent150 = h.injected.filter((f) => f && f.cmdId === 150);
  assert.equal(sent150.length, 1);
  const p1 = read150Pos(sent150[0].body);
  assert.ok(Math.abs(p1.x - 100) < 0.01 && Math.abs(p1.y - 5.3) < 0.01 && Math.abs(p1.z - 120) < 0.01, '150 body floats match exact target + 0.3 lift: ' + JSON.stringify(p1));
  // rate limit within 800ms
  const rFast = h.dec.teleportToPosition({ x: 200, y: 5, z: 220, standoffM: 0 });
  assert.equal(rFast.ok, false); assert.ok(String(rFast.error).includes('太快'));
  t.mock.timers.tick(1000);
  const r2 = h.dec.teleportToPosition({ x: 100, y: 5, z: 120, standoffM: 1.6, snapGround: false });
  assert.equal(r2.ok, true);
  const p2 = read150Pos(h.injected.filter((f) => f && f.cmdId === 150).slice(-1)[0].body);
  const dLand = Math.hypot(p2.x, p2.z), dTar = Math.hypot(100, 120);
  assert.ok(Math.abs(dLand - (dTar - 1.6)) < 0.05, 'standoff 1.6m from target toward player: dLand=' + dLand.toFixed(2));
  assert.ok(Math.abs(p2.y - 5.35) < 0.02, 'standoff y lift +0.35 like Photon');
  t.mock.timers.tick(1000);
  const rb = h.dec.returnRadarOrigin();
  assert.equal(rb.ok, true);
  const pb = read150Pos(h.injected.filter((f) => f && f.cmdId === 150).slice(-1)[0].body);
  assert.ok(Math.abs(pb.x) < 0.01 && Math.abs(pb.z) < 0.01 && Math.abs(pb.y - 1) < 0.01, 'return origin restores original player coords');
});

test('teleportToPosition rejects cleanly when player position unknown and sends nothing', (t) => {
  const h = harnessWithPlayer(t, false);
  const res = h.dec.teleportToPosition({ x: 10, y: 2, z: 10, standoffM: 0 });
  assert.equal(res.ok, false);
  assert.equal(h.injected.filter((f) => f && f.cmdId === 150).length, 0);
});

test('HTTP /api/radar-teleport and /api/radar-return boundaries and forwarding', async (t) => {
  const calls = [];
  const mockRelay = {
    counters: {}, fastTravelState: { points: [] },
    teleportToPosition(opts) { calls.push(opts); return opts && opts.badBiz ? { ok: false, error: '业务拒绝测试' } : { ok: true, target: { x: opts.x, y: opts.y, z: opts.z } }; },
    returnRadarOrigin() { return { ok: true, target: { x: 0, y: 1, z: 0 } }; },
  };
  const page = await createPage({ relay: mockRelay, decoder: null, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const base = 'http://127.0.0.1:' + page.port;
  const post = (u, obj) => fetch(base + u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj) });
  let res = await post('/api/radar-teleport', { x: 'bad', z: 3 });
  assert.equal(res.status, 400); assert.equal(calls.length, 0);
  res = await post('/api/radar-teleport', { x: 1, z: 3, standoffM: -2 }); assert.equal(res.status, 400); assert.equal(calls.length, 0);
  res = await post('/api/radar-teleport', { x: 1, z: 3, standoffM: 12 }); assert.equal(res.status, 400); assert.equal(calls.length, 0);
  res = await post('/api/radar-teleport', { x: 1, z: 3, snapGround: 'yes' }); assert.equal(res.status, 400); assert.equal(calls.length, 0);
  res = await post('/api/radar-teleport', { guid: 'abc' }); assert.equal(res.status, 400); assert.equal(calls.length, 0);
  res = await post('/api/radar-teleport', { guid: '12345', standoffM: 1.6 });
  assert.equal(res.status, 200); assert.equal(calls.length, 1); assert.equal(calls[0].guid, '12345');
  res = await post('/api/radar-return', {});
  assert.equal(res.status, 200);
});

test('planar radar UI: filters, canvas projection list, selection shows planar coords and NEVER teleports until explicit send', async (t) => {
  const { api, byId, posts, ctx } = await makeVmPage(t);
  const mk = (guid, rarity, x, z, extra = {}) => Object.assign({ guid: String(guid), id: String(guid), configId: 41000 + Number(guid) % 10, creature: true, kind: 'insect', nameZh: '生物' + guid, rarity, sizeStar: 2, colorId: 0, x, y: 0, z }, extra);
  const r = { player: { x: 0, y: 0, z: 0, yaw: 0 }, points: [mk(101, 1, 3, 4, { kind: 'fish' }), mk(102, 3, 5, 5), mk(103, 2, -4, 2, { colorId: 7 }), { guid: '900', creature: false, x: 1, z: 1 }], teleport: { canReturn: false } };
  const state = { radar: r };
  api.renderRadarPanel(state);
  assert.equal(byId.get('radarStatTotal').textContent, '3');
  assert.ok(api.radarUi.projected.length >= 2, 'planar canvas projects non-selected markers for hit-testing');
  api.radarUi.showFish = false; api.renderRadarPanel(state);
  assert.equal(byId.get('radarStatShown').textContent, '2');
  api.radarUi.showFish = true; api.radarUi.rank = 'shiny'; api.renderRadarPanel(state);
  assert.equal(byId.get('radarStatShown').textContent, '1');
  api.radarUi.rank = 'all'; api.renderRadarPanel(state);
  // Switch to count-merge sort mode (add duplicate species name)
  api.radarUi.sortMode = 1; api.renderRadarPanel(state);
  api.radarUi.sortMode = 0;
  api.selectRadarTarget('101', true);
  assert.equal(byId.get('radarDetailBody').style.display, '');
  assert.ok(byId.get('radarDW').textContent.includes('3.00') && byId.get('radarDBearing').textContent.includes('°') && byId.get('radarDOff').textContent.includes('m'));
  assert.equal(api.radarUi.viewMode, 'focus', 'selecting list point focuses map center on target');
  assert.equal(posts.length, 0, 'selecting creature never triggers teleport POST');
  await api.send(false);
  const tpPosts = posts.filter((p) => p.url === '/api/radar-teleport');
  assert.equal(tpPosts.length, 1); assert.equal(tpPosts[0].body.guid, '101');
});

test('生物雷达 tab hides focus column and widens main; other tabs restore; capture buttons POST /api/capture only', async (t) => {
  const { api, byId, posts, ctx } = await makeVmPage(t);
  assert.notEqual(byId.get('focusCol').style.display, 'none', 'focus visible on default non-radar tab');
  vm.runInContext("switchTabPage('esp')", ctx);
  assert.equal(byId.get('focusCol').style.display, 'none', 'focus hidden in 生物雷达 tab');
  assert.ok(byId.get('mainLayout').className.split(/\s+/).includes('radar-wide'), 'main switches to 2-col radar-wide layout');
  vm.runInContext("switchTabPage('collect')", ctx);
  assert.equal(byId.get('focusCol').style.display, '', 'focus restored after leaving 生物雷达');
  assert.ok(!byId.get('mainLayout').className.split(/\s+/).includes('radar-wide'));

  const mk = (guid, name) => ({ guid: String(guid), id: String(guid), configId: 41001, creature: true, kind: 'insect', nameZh: name, rarity: 2, sizeStar: 2, colorId: 0, x: 1, y: 0, z: 2 });
  api.renderRadarPanel({ radar: { player: { x: 0, y: 0, z: 0 }, points: [mk(201, '甲'), mk(202, '乙')], teleport: { canReturn: false } } });
  const rows = byId.get('radarListBody').children.filter((el) => el.tagName === 'TR' && el.children.length >= 7);
  assert.ok(rows.length >= 1);
  const firstRow = rows[0];
  const actTd = firstRow.children[firstRow.children.length - 1];
  const capRowBtn = actTd.children.find((b) => b.textContent === '捕捉');
  assert.ok(capRowBtn, 'action cell on radar table row contains 捕捉 button');
  (capRowBtn.listeners.click || [])[0]({ stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 30));
  // Detail manual capture too
  api.selectRadarTarget('202', false);
  await api.cap('202', '乙');
  const capPosts = posts.filter((p) => p.url === '/api/capture');
  assert.equal(capPosts.length, 2, 'row 捕捉 and detail capture each issue one /api/capture');
  assert.equal(posts.filter((p) => p.url === '/api/radar-teleport').length, 0, 'capture buttons never trigger teleport');
  assert.ok(String(byId.get('radarCapStatus').textContent).includes('已发送捕捉请求'));
});

test('terrain & navmesh basemap draws polygons/rects without distance ring labels and /api/radar-basemap serves payload', async (t) => {
  const { api, byId } = await makeVmPage(t);
  const calls = { arc: 0, texts: [], fills: 0, strokes: 0 };
  const noop = () => {};
  const cv = byId.get('radarMapCanvas');
  cv.getContext = () => ({
    clearRect: noop, beginPath: noop, moveTo: noop, lineTo: noop, closePath: noop,
    fillRect: noop, setTransform: noop, setLineDash: noop,
    arc: () => { calls.arc += 1; },
    fill: () => { calls.fills += 1; },
    stroke: () => { calls.strokes += 1; },
    fillText: (txt) => { calls.texts.push(String(txt)); },
  });
  api.baseMap.data = {
    key: '2_10000030', scene: 2, mapId: 10000030,
    bounds: { minX: -5, minZ: -5, maxX: 5, maxZ: 5 },
    layers: [{ name: 'OpenArea', rects: [[-4, -4, 8, 8], [50, 50, 1, 1]] }],
    nav: [[-4, -4, -2, -2, -4, -4, -2, -4, -2, -2]],
  };
  api.baseMap.off = null;
  api.radarUi.viewMode = 'free';
  api.renderRadarPanel({ radar: { player: { x: 0, y: 0, z: 0, yaw: 45 }, points: [{ guid: 'c1', creature: true, x: 1, z: 2, rarity: 3, nameZh: '蝴蝶' }] } });
  api.drawRadarCanvas();
  assert.ok(calls.fills >= 3, 'layer rect fill + navmesh fill + creature/player fills executed');
  assert.ok(calls.strokes >= 2, 'navmesh stroke + markers stroke executed');
  assert.ok(!calls.texts.includes('16m') && !calls.texts.includes('32m') && !calls.texts.includes('64m') && !calls.texts.includes('128m'), 'no distance ring labels drawn');

  const sample = { key: '2_10000030', scene: 2, mapId: 10000030, bounds: { minX: 0, minZ: 0, maxX: 1, maxZ: 1 }, nav: [], layers: [{ name: 'Beach', rects: [[0, 0, 0.6, 0.6]] }] };
  const relay = { counters: {}, fastTravelState: { points: [] }, fastTravelInfo: () => ({}) };
  const decoder = { getRadarBasemap: () => sample, getRadar: () => ({ player: null, points: [] }), getCreatures: () => [], recentFrames: [], snapshot: () => ({}) };
  const page = await createPage({ relay, decoder, host: '127.0.0.1', port: 0 });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const res = await fetch('http://127.0.0.1:' + page.port + '/api/radar-basemap');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.key, '2_10000030');
  assert.equal(body.layers[0].name, 'Beach');
});

test('radar camera stays put when player walks (no follow), and 回到玩家 jumps once to current player position', async (t) => {
  const { api, byId } = await makeVmPage(t);
  api.baseMap.data = { key: 'test', nav: [], layers: [] };
  api.radarUi.viewMode = 'free';
  api.radarUi.viewInited = false;
  const st1 = { radar: { player: { x: 10, y: 1, z: 20, yaw: 0 }, points: [] } };
  api.renderRadarPanel(st1);
  api.drawRadarCanvas();
  assert.equal(api.radarUi.viewX, 10);
  assert.equal(api.radarUi.viewZ, 20);
  // Player walks to (50, -30): free-pan camera must NOT follow
  api.renderRadarPanel({ radar: { player: { x: 50, y: 1, z: -30, yaw: 0 }, points: [] } });
  api.drawRadarCanvas();
  assert.equal(api.radarUi.viewX, 10, 'camera viewX stays fixed while player walks');
  assert.equal(api.radarUi.viewZ, 20, 'camera viewZ stays fixed while player walks');
  // Click 回到玩家 -> one-shot jump to (50, -30), and still does not follow afterwards
  const homeBtn = byId.get('radarHomeBtn');
  assert.ok(homeBtn.listeners.click && homeBtn.listeners.click.length >= 1, 'home button click handler bound');
  homeBtn.listeners.click[0]();
  assert.equal(api.radarUi.viewX, 50);
  assert.equal(api.radarUi.viewZ, -30);
  assert.equal(api.radarUi.viewMode, 'free');
  api.renderRadarPanel({ radar: { player: { x: 80, y: 1, z: 0, yaw: 0 }, points: [] } });
  api.drawRadarCanvas();
  assert.equal(api.radarUi.viewX, 50, 'after jumping once, camera does not keep following player');
});
