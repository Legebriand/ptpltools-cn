import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createHarness } from './helpers.mjs';
import { createPage } from '../server/src/page.js';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';
import { float32Field } from '../server/src/s2c-teleport.js';

const f32vec = (x, y, z) => Buffer.concat([float32Field(1, x), float32Field(2, y), float32Field(3, z)]);
function npcSync(guid, configId, x, z) {
  return pbMessage(1, [pbVarint(1, guid), pbVarint(2, configId), pbMessage(5, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])])]);
}
function scene5001(sceneId, npcGuids) {
  const base = pbMessage(1, [pbVarint(1, 2), pbVarint(3, sceneId)]);
  const parts = [base];
  if (npcGuids) parts.push(pbMessage(3, npcGuids));
  return pbMessage(1, parts);
}
function condTree(extraCondParts) {
  const leaf = Buffer.concat(extraCondParts);
  return pbBytes(2, leaf);
}

test('backend tracking + task target resolution (npc order, position fallback) and saved point persistence / scene guard', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-card-be-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state-cache.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerUid: 10001, playerGuid: '88001', playerPos: { x: 0, y: 0, z: 0 }, sceneId: 10000030, sceneConfigId: 2 }));
  const h = createHarness(t, { stateFile });
  h.c2s(150, pbMessage(6, [pbVarint(1, 0), pbVarint(3, 0)]));
  h.s2c(5001, scene5001(10000030, [npcSync(7001, 1007, 5, 8), npcSync(7002, 5, 30, 30)]));
  h.s2c(5015, Buffer.alloc(0));
  // Track task 1000090 via real 9401 frame shape
  h.s2c(9401, Buffer.concat([pbMessage(1, [pbVarint(1, 1000090), pbVarint(2, 1), pbVarint(5, 1), pbVarint(6, 1000090)]), pbVarint(2, 1)]));
  // Build 2017 AllTaskInfoNotify with Task 1000090 current_step: lock map key 1007, condition 1007 to_npc 5, plus 1005 pos (40,0,50)
  const mapLock = pbMessage(4, [pbVarint(1, 1007), pbVarint(2, 1)]);
  const condNpc1007 = pbBytes(1007, Buffer.concat([pbVarint(1, 10000030), pbVarint(2, 5)]));
  const condPos1005 = pbBytes(1005, Buffer.concat([pbVarint(1, 10000030), pbBytes(2, f32vec(40, 0, 50))]));
  const stepParts = [mapLock, pbBytes(6, Buffer.concat([condTree([condNpc1007]), condTree([condPos1005])]))];
  const taskBuf = Buffer.concat([pbVarint(1, 1000090), pbMessage(3, stepParts)]);
  const body2017 = pbMessage(5, [pbMessage(2, [pbMessage(4, [taskBuf])])]);
  h.s2c(2017, body2017);
  const tst = h.dec.getTeleportToolState();
  assert.equal(tst.tracking.activeTaskId, 1000090, 'active tracked taskId read from 9401');
  assert.equal(tst.tracking.hasTargetInfo, true, 'task step targets parsed from 2017');

  const hookCalls = [];
  h.dec.setS2cTeleportHook((pos) => { hookCalls.push({ ...pos }); return { ok: true }; });
  const rq1 = h.dec.teleportToQuestTarget();
  assert.equal(rq1.ok, true, JSON.stringify(rq1));
  assert.equal(rq1.quest.via, 'npc');
  assert.equal(rq1.quest.npcConfigId, 1007, 'map key candidate 1007 precedes condition npc 5 per Photon ordered npcCfgIds');
  const dStand = Math.hypot(hookCalls[0].x - 5, hookCalls[0].z - 8);
  assert.ok(Math.abs(dStand - 1.6) < 0.05, 'lands at Photon 1.6m standoff from target NPC, got ' + dStand);

  // Switch tracking to a position-only task via c2s 9402 SetTrackingInfoReq (track_id 2000002) and 2044 task update
  h.c2s(9402, Buffer.concat([pbVarint(1, 1), pbVarint(2, 1), pbVarint(3, 2000002), pbVarint(4, 1)]));
  const posTask = Buffer.concat([pbVarint(1, 2000002), pbMessage(3, [pbBytes(6, condTree([condPos1005]))])]);
  h.s2c(2044, pbBytes(5, posTask));
  t.mock.timers.tick(1000);
  const rq2 = h.dec.teleportToQuestTarget();
  assert.equal(rq2.ok, true, JSON.stringify(rq2));
  assert.equal(rq2.quest.via, 'position', 'falls back to explicit task target_position when no scene NPC candidate matches');
  assert.ok(Math.hypot(hookCalls[1].x - 40, hookCalls[1].z - 50) > 0.5 && Math.hypot(hookCalls[1].x - 40, hookCalls[1].z - 50) <= 1.7, 'standoff from task position');

  // NPC list teleport & saved point persistence + cross-scene guard
  const stList = h.dec.getTeleportToolState();
  assert.ok(stList.npcs.length >= 2, 'NPC targets listed from scene');
  const sv = h.dec.saveCurrentTeleportPoint('温泉旁');
  assert.equal(sv.ok, true);
  const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(onDisk.savedTpPoints.length, 1, 'save writes state-cache.json immediately');
  assert.equal(onDisk.savedTpPoints[0].label, '温泉旁');
  // Create a second harness sharing the same stateFile to verify loadState restores bookmarks
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-card-be2-'));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const stateFile2 = path.join(dir2, 'state-cache.json');
  fs.copyFileSync(stateFile, stateFile2);
  const h2 = createHarness(t, { stateFile: stateFile2 });
  assert.equal(h2.dec.getTeleportToolState().saved.length, 1, 'restored saved points across decoder instances');
  assert.equal(h2.dec.getTeleportToolState().tracking.activeTaskId, 2000002, 'persisted tracking and task targets restored on relay restart without relogin');
  assert.equal(h2.dec.getTeleportToolState().tracking.hasTargetInfo, true, 'restored task target NPCs/positions present');

  // Cross-scene block
  h.s2c(5001, scene5001(710000028, null));
  h.s2c(5015, Buffer.alloc(0));
  t.mock.timers.tick(1000);
  const cross = h.dec.teleportToSavedPoint(sv.point.id);
  assert.equal(cross.ok, false, 'cross-scene saved point teleport refused');
  assert.ok(String(cross.error).includes('场景'), 'error explains scene mismatch: ' + cross.error);
  const del = h.dec.deleteTeleportPoint(sv.point.id);
  assert.equal(del.ok && del.saved.length === 0, true);
});

function makeVmPage(t) {
  class FakeEl {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase(); this.style = {}; this.children = [];
      this.value = ''; this.checked = false; this.disabled = false; this.textContent = ''; this.className = '';
      this.listeners = {}; this._html = ''; this.colSpan = 0;
      this.classList = { add() {}, remove() {} };
    }
    set innerHTML(v) { this._html = String(v); if (!v) this.children = []; }
    get innerHTML() { return this._html; }
    appendChild(c) { this.children.push(c); c.parent = this; return c; }
    addEventListener(t, fn) { (this.listeners[t] || (this.listeners[t] = [])).push(fn); }
  }
  const byId = new Map(); const posts = [];
  const document = { activeElement: null, getElementById(id) { if (!byId.has(id)) byId.set(id, new FakeEl()); return byId.get(id); }, createElement(tag) { return new FakeEl(tag); }, addEventListener() {} };
  const fetchMock = (url, opts) => {
    const u = String(url);
    if (opts && opts.method === 'POST') {
      const body = JSON.parse(opts.body || '{}'); posts.push({ url: u, body });
      if (u.endsWith('/tp-tool/save')) return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, point: { label: body.label || '新点位' }, saved: [{ id: 's-new', label: body.label || '新点位', x: 1, y: 0, z: 2, sceneId: 10000030 }] }) });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, target: { x: 1, y: 0, z: 2 }, quest: { name: '任务NPC甲', via: 'npc' } }) });
    }
    return new Promise(() => {});
  };
  const ctx = vm.createContext({ document, window: { devicePixelRatio: 1, addEventListener() {} }, navigator: { language: 'zh-CN' }, localStorage: { getItem: () => null, setItem: () => {} }, fetch: fetchMock, setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {}, btoa: (s) => Buffer.from(s, 'binary').toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString('binary'), console: { log() {}, warn() {}, error() {} } });
  return createPage({ relay: { counters: {}, fastTravelState: { points: [] } }, decoder: null, host: '127.0.0.1', port: 0 }).then(async (page) => {
    t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
    const html = await (await fetch('http://127.0.0.1:' + page.port + '/')).text();
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    vm.runInContext(m[1], ctx);
    return { api: vm.runInContext('globalThis.__radarMapTest', ctx), byId, posts, html, document };
  });
}

test('move page renames 快速传送 to 官方传送石旅行 and real teleport card renders 3 tabs with cross-scene guard and actions', async (t) => {
  const { api, byId, posts, html, document } = await makeVmPage(t);
  assert.ok(html.includes('<h2>官方传送石旅行</h2>'), 'official point replay card renamed');
  assert.ok(!html.includes('<h2>快速传送</h2>'), 'old ambiguous title removed');
  assert.ok(html.includes('<h2>真实传送</h2>') && html.includes("id='tpQuestBtn'"), 'real teleport card present');

  api.realTpUi.data = {
    sceneId: 10000030,
    saved: [{ id: 's1', label: '温泉点', x: 10, y: 1, z: 20, sceneId: 10000030 }, { id: 's2', label: '星屿点', x: 5, y: 1, z: 5, sceneId: 710000028 }],
    players: [{ id: 'u2', label: '旅伴阿明', x: 4, y: 0, z: 5, distance: 6 }],
    npcs: [{ id: 'g1', label: '听丰年', configId: 5, x: 2, y: 0, z: 3, distance: 3 }],
  };
  api.renderRealTpList();
  const rowsSaved = byId.get('realTpListBody').children;
  assert.equal(rowsSaved.length, 2);
  assert.equal(rowsSaved[0].children[3].children[0].disabled, true, 'cross-scene saved point teleport button disabled (reversed order puts s2 first)');
  assert.equal(rowsSaved[1].children[3].children[0].disabled, false, 'same-scene saved point teleport enabled');
  await rowsSaved[1].children[3].children[0].listeners.click[0]({});
  assert.ok(posts.some((p) => p.url === '/api/tp-tool/go' && p.body.kind === 'saved' && p.body.id === 's1'));

  // Switch to NPC tab and teleport
  for (const fn of (byId.get('tpTabNpcs').listeners.click || [])) fn();
  assert.equal(api.realTpUi.kind, 'npc');
  const rowsNpc = byId.get('realTpListBody').children;
  assert.equal(rowsNpc.length, 1); assert.equal(rowsNpc[0].children[0].textContent, '听丰年');
  await rowsNpc[0].children[3].children[0].listeners.click[0]({});
  assert.ok(posts.some((p) => p.url === '/api/tp-tool/go' && p.body.kind === 'npc' && p.body.id === 'g1'));

  // Player tab
  for (const fn of (byId.get('tpTabPlayers').listeners.click || [])) fn();
  assert.equal(byId.get('realTpListBody').children[0].children[0].textContent, '旅伴阿明');

  // Quest and Save buttons
  await byId.get('tpQuestBtn').listeners.click[0]();
  assert.ok(posts.some((p) => p.url === '/api/tp-tool/quest'), '传送至任务 posts quest endpoint');
  document.getElementById('tpSaveName').value = '钓鱼宝地';
  await byId.get('tpSaveBtn').listeners.click[0]();
  assert.ok(posts.some((p) => p.url === '/api/tp-tool/save' && p.body.label === '钓鱼宝地'), '保存当前点 posts custom label');
  assert.equal(api.realTpUi.kind, 'saved');
});
