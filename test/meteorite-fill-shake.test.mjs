import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor, fieldNum } from './helpers.mjs';
import { createPage } from '../server/src/page.js';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';
import { parseDeep } from '../server/src/deep.js';

const mkH = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shake-fill-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  return createHarness(t, { stateFile });
};
const treeE = (guid, x, z, shakeCountOrNull) => {
  const parts = [pbVarint(1, guid), pbVarint(2, 1), pbVarint(3, 50295), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])])];
  if (shakeCountOrNull !== null) parts.push(pbMessage(40, [pbMessage(2, [Buffer.from('0100', 'hex')]), pbVarint(4, shakeCountOrNull)]));
  return Buffer.concat(parts);
};
const moundE = (guid, x, z) => Buffer.concat([pbVarint(1, guid), pbVarint(2, 17), pbVarint(3, 10202), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])])]);
const pitE = (guid, x, z) => Buffer.concat([pbVarint(1, guid), pbVarint(2, 16), pbVarint(3, 10201), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])])]);
const rm5017 = (h, guid) => h.s2c(5017, pbBytes(1, pbVarint(1, guid).subarray(1)));

test('shakeTree candidates strictly require tree_info available_shaking_drop_count > 0 (unknown count excluded)', async (t) => {
  const h = mkH(t);
  h.s2c(5018, Buffer.concat([
    pbMessage(1, [treeE(8001, 1, 0, null)]),
    pbMessage(1, [treeE(8002, 2, 0, 3)]),
    pbMessage(1, [treeE(8003, 3, 0, 0)]),
  ]));
  assert.equal(h.dec.shakeTreeState.candidates, 1);
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 1 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 992 && fieldNum(f.body, 3) === 1017968191), 3000);
  const f992 = h.injected.find((f) => f && f.cmdId === 992 && fieldNum(f.body, 3) === 1017968191);
  assert.equal(fieldNum(f992.body, 1), 8002);
  h.dec.setShakeTree({ enabled: false });
});

test('verified auto fill-pit uses shovel 125 (AttackType=1) on 10201 pit and credits only when pit removed with NO respawn', async (t) => {
  const h = mkH(t);
  h.s2c(5018, pbMessage(1, [moundE(73001, 3, 0)]));
  const r = h.dec.startMeteoriteDig({ teleport: false, gatherRangeM: 10, fillPit: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 914 && fieldNum(f.body, 2) === 73001), 3000);
  h.s2c(5018, pbMessage(1, [pitE(77001, 3, 0)]));
  rm5017(h, 73001);
  h.s2c(915, Buffer.alloc(0));
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 125 && fieldNum(f.body, 3) === 77001), 3000);
  const f125 = h.injected.find((f) => f && f.cmdId === 125 && fieldNum(f.body, 3) === 77001);
  assert.equal(fieldNum(f125.body, 11), 1, 'AttackType=1 like manual real packet');
  assert.equal(fieldNum(f125.body, 2), null, 'exact real packet has NO f2 HandEquipGUID');
  assert.equal(fieldNum(f125.body, 4), null, 'no extra f4/f5/f6/f7 fields');
  const p125 = parseDeep(f125.body);
  assert.deepEqual(p125.filter(e => e.w === 0).map(e => e.f), [1, 3, 11], 'scalar fields strictly f1, f3, f11 in order');
  assert.equal(p125.filter(e => e.f === 14).length, 8, 'exact 8 PosInList f14 cells like manual sample');
  assert.equal(p125.filter(e => e.f === 15).length, 14, 'exact 14 PosOutList f15 cells like manual sample');
  assert.equal(h.injected.some((f) => f && f.cmdId === 912), false, 'never uses item-consuming bury 912');
  rm5017(h, 77001);
  h.s2c(124, Buffer.alloc(0));
  await waitFor(() => (h.dec.autoMeteoriteState.pitsFilled || 0) >= 1, 3000);
  assert.equal(h.dec.autoMeteoriteState.pitsFilled, 1);
  assert.equal(h.dec.autoMeteoriteState.fillFailed || 0, 0);
});

test('false-fill regression: if server respawns new 10201 at same spot after fill 125, never credit pitsFilled', async (t) => {
  const h = mkH(t);
  h.s2c(5018, pbMessage(1, [moundE(73101, 3, 0)]));
  h.dec.startMeteoriteDig({ teleport: false, gatherRangeM: 10, fillPit: true });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 914 && fieldNum(f.body, 2) === 73101), 3000);
  h.s2c(5018, pbMessage(1, [pitE(77101, 3, 0)]));
  rm5017(h, 73101);
  h.s2c(915, Buffer.alloc(0));
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 125 && fieldNum(f.body, 3) === 77101), 3000);
  rm5017(h, 77101);
  h.s2c(5018, pbMessage(1, [pitE(77199, 3, 0)]));
  h.s2c(124, Buffer.alloc(0));
  await waitFor(() => (h.dec.autoMeteoriteState.fillFailed || 0) >= 1, 3000);
  assert.equal(h.dec.autoMeteoriteState.pitsFilled || 0, 0, 'rebuilt pit never counted as filled');
  assert.equal(h.dec.autoMeteoriteState.fillFailed, 1);
});

test('meteorite card UI drops max-ores input, adds auto fill-pit checkbox, routes default maxTargets=0', async (t) => {
  let receivedOpts = null;
  const page = await createPage({
    relay: {
      counters: {}, fastTravelState: { points: [] },
      startMeteoriteDig: (o) => { receivedOpts = o; return { ok: true }; },
      autoMeteoriteState: { active: false },
      setMeteoriteFillPit: (v) => ({ fillPit: v }),
    },
    decoder: null, host: '127.0.0.1', port: 0,
  });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const base = 'http://127.0.0.1:' + page.port;
  const html = await (await fetch(base + '/')).text();
  assert.equal(html.includes('meteoriteMaxOres'), false);
  assert.ok(html.includes("id='meteoriteFillPit'"));
  const resp = await fetch(base + '/api/meteorite/all', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ teleport: true, fillPit: true }) });
  assert.equal(resp.status, 200);
  assert.equal(receivedOpts.maxTargets, 0);
  assert.equal(receivedOpts.fillPit, true);
});

test('meteoriteState tracks live 10201 pits via dedicated meteoritePits map (pitsLive/pits) and removes on 5017', (t) => {
  const h = mkH(t);
  h.s2c(5018, pbMessage(1, [pitE(77101, 3, 0)]));
  h.s2c(5018, pbMessage(1, [pitE(77102, -5, 4)]));
  const v = h.dec.autoMeteoriteState;
  assert.equal(v.pitsLive, 2, 'two tracked 10201 pits reported');
  assert.ok(v.pits.some((p) => p.guid === '77101' && Math.abs(p.x - 3) < 0.5) && v.pits.some((p) => p.guid === '77102'), 'pit coordinates exposed');
  rm5017(h, 77101);
  assert.equal(h.dec.autoMeteoriteState.pitsLive, 1);
  rm5017(h, 77102);
  assert.equal(h.dec.autoMeteoriteState.pitsLive, 0);
});

test('tracked pits persist across decoder restart via state-cache and are removed on 5017', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pit-persist-'));
  const stateFile = path.join(dir, 's.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h1 = createHarness(t, { stateFile });
  h1.s2c(5018, pbMessage(1, [pitE(78101, 4, 1)]));
  h1.s2c(5018, pbMessage(1, [pitE(78102, -2, 5)]));
  assert.equal(h1.dec.autoMeteoriteState.pitsLive, 2);
  await waitFor(() => fs.existsSync(stateFile) && (JSON.parse(fs.readFileSync(stateFile, 'utf8')).meteoritePitsCache || []).length === 2, 3500);
  // Seed a clean fresh state file directly from saved cache to avoid cross-harness timer interference
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pit-persist2-'));
  const stateFile2 = path.join(dir2, 's.json');
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  fs.writeFileSync(stateFile2, JSON.stringify(saved));
  const h2 = createHarness(t, { stateFile: stateFile2 });
  assert.equal(h2.dec.autoMeteoriteState.pitsLive, 2, 'restored pits from persisted cache on fresh decoder start');
  rm5017(h2, 78101);
  assert.equal(h2.dec.autoMeteoriteState.pitsLive, 1, '5017 still removes filled pit immediately');
});
