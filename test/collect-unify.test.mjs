import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor } from './helpers.mjs';
import { createPage } from '../server/src/page.js';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

const treeEnt = (guid, cfg, x, z) => Buffer.concat([
  pbVarint(1, guid), pbVarint(2, 1), pbVarint(3, cfg),
  pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]),
]);
const flowerEnt = (guid, cfg, x, z) => Buffer.concat([
  pbVarint(1, guid), pbVarint(2, 27), pbVarint(3, cfg),
  pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]),
  pbMessage(64, [pbVarint(1, 0), pbVarint(2, 0)]),
]);
const mkH = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collect-unify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  return { h: createHarness(t, { stateFile }), stateFile };
};

test('group defaults follow Photon (120m / 6.5m, batch990 on) and propagate atomically to sub modules; shake default swings=3; autoCapture initial governorMs=0', (t) => {
  const { h, stateFile } = mkH(t);
  const cg = h.dec.collectGroupsState;
  assert.equal(cg.stamina.rangeM, 120); assert.equal(cg.stamina.gatherRangeM, 4); assert.equal(cg.stamina.batch990, true);
  assert.equal(cg.noStamina.rangeM, 120); assert.equal(cg.noStamina.gatherRangeM, 4);
  assert.equal(h.dec.autoWaterState.gatherRangeM, 4, 'water near radius default 4m (Photon silent range)');
  assert.equal(h.dec.shakeTreeState.gatherRangeM, 4);
  assert.equal(h.dec.shakeTreeState.swings, 3, 'shakeTree default swings is 3');
  assert.equal(h.dec.autoCaptureState.governorMs, 0, 'autoCapture initial interval governorMs is 0');
  assert.equal(h.dec.setAutoCapture({ governorMs: 0 }).governorMs, 0, 'user can set interval 0 explicitly');

  const r = h.dec.setCollectGroup('noStamina', { rangeM: 90, gatherRangeM: 5, batch990: false });
  assert.equal(r.ok, true);
  h.dec.setCollectGroup('noStamina', { teleport: false });
  assert.equal(h.dec.flowerPickState.teleport, false, 'group teleport=false syncs flowerPick');
  assert.equal(h.dec.shakeTreeState.teleport, false, 'group teleport=false syncs shakeTree');
  assert.equal(h.dec.lootPickupState.teleport, false, 'group teleport=false syncs loot');
  assert.equal(h.dec.mushroomGatherState.teleport, false, 'group teleport=false syncs mushroom');
  assert.equal(h.dec.collectGroupsState.noStamina.standoffM, undefined, 'standoff is not a group setting key');
  assert.equal(h.dec.shellGatherState.standoffM, 0, 'shellGather standoff fixed to 0m');
  assert.equal(h.dec.mushroomGatherState.standoffM, 0, 'mushroomGather standoff fixed to 0m');
  assert.equal(h.dec.lootPickupState.standoffM, 0, 'lootPickup standoff fixed to 0m');
  assert.equal(h.dec.flowerPickState.rangeM, 90); assert.equal(h.dec.flowerPickState.gatherRangeM, 5);
  assert.equal(h.dec.shakeTreeState.rangeM, 90); assert.equal(h.dec.mushroomGatherState.batch990, false);
  assert.equal(h.dec.lootPickupState.batch990, false); assert.equal(h.dec.lootPickupState.rangeM, 90);
  const r2 = h.dec.setCollectGroup('stamina', { rangeM: 80, gatherRangeM: 4, batch990: false });
  assert.equal(r2.ok, true);
  assert.equal(h.dec.autoWaterState.rangeM, 80); assert.equal(h.dec.autoWaterState.gatherRangeM, 4);
  assert.equal(h.dec.autoChopState.batch990, false, 'toolJob batch990 follows stamina group setting');

  h.dec.flush();
  const disk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(disk.collectGroups.noStamina.rangeM, 90, 'group settings persisted to state-cache.json');
});

test('chop species filter restricts targets when selected and chops all by default (no max count cap)', (t) => {
  const { h } = mkH(t);
  h.s2c(5018, Buffer.concat([pbMessage(1, [treeEnt(8001, 50295, 2, 0)]), pbMessage(1, [treeEnt(8002, 50135, 4, 0)])]));
  const cf0 = h.dec.collectFilterState;
  assert.equal(cf0.treeOptions.length, 2, 'species list lists both tree species');
  assert.equal(h.dec.setSpeciesFilter('tree', [50295]).collectFilter.chopSelected.length, 1);
  const r1 = h.dec.startChopJob({ teleport: false, gatherRangeM: 20, maxHits: 1 });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const n1 = Number(h.dec.autoChopState.planned || h.dec.autoChopState.targetsTotal || 0);
  assert.equal(n1, 1, 'selected species filter restricts chop to 1 target tree');
  h.dec.stopChopJob();
  h.dec.setSpeciesFilter('tree', []);
  const r2 = h.dec.startChopJob({ teleport: false, gatherRangeM: 20, maxHits: 1 });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const n2 = Number(h.dec.autoChopState.planned || h.dec.autoChopState.targetsTotal || 0);
  assert.equal(n2, 2, 'empty species filter defaults to chopping ALL trees');
  h.dec.stopChopJob();
});

test('water flower species filter narrows watering candidates to selected flower configIds', (t) => {
  const { h } = mkH(t);
  h.s2c(5018, Buffer.concat([pbMessage(1, [flowerEnt(9101, 50195, 1, 1)]), pbMessage(1, [flowerEnt(9102, 50197, 2, 0)])]));
  assert.equal(h.dec.autoWaterState.candidates, 2, '2 unwatered flower candidates with empty filter');
  h.dec.setSpeciesFilter('flower', [50195]);
  assert.equal(h.dec.autoWaterState.candidates, 1, 'flower filter narrows candidates to selected configId');
  h.dec.setSpeciesFilter('flower', []);
  assert.equal(h.dec.autoWaterState.candidates, 2);
});

test('HTTP routes and HTML reflect group bars, removed items and compact labels', async (t) => {
  const { h } = mkH(t);
  const page = await createPage({
    relay: {
      counters: {}, fastTravelState: { points: [] },
      setCollectGroup: (g, o) => h.dec.setCollectGroup(g, o),
      setSpeciesFilter: (k, ids) => h.dec.setSpeciesFilter(k, ids),
      setAutoCapture: (o) => h.dec.setAutoCapture(o),
    },
    decoder: h.dec, host: '127.0.0.1', port: 0,
  });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const base = 'http://127.0.0.1:' + page.port;
  const html = await (await fetch(base + '/')).text();
  for (const gone of ['chopMaxTrees', 'chopRangeM', 'chopBatch990', 'mineRangeM', 'mineBatch990', 'autoWaterRangeM', 'flowerPickRangeM', 'shakeTreeRangeM', 'mushroomBatch990', 'lootBatch990', 'starPickRangeM', 'soundKingEnabled', 'autoWaterTeleport', 'flowerPickTeleport', 'shakeTreeTeleport', 'shellGatherStandoffM', 'mushroomStandoffM', 'grpNoStaminaStandoffM']) {
    assert.equal(html.includes(gone), false, 'removed element absent from page: ' + gone);
  }
  assert.ok(html.includes('id=' + String.fromCharCode(39) + 'grpStaminaRangeM' + String.fromCharCode(39)), 'stamina group bar present');
  assert.ok(html.includes('原地作业半径') && html.includes('本组统一设定'), 'unified group labels present');
  assert.ok(html.includes("id='grpStaminaTeleport'") && html.includes("id='grpNoStaminaTeleport'"), 'group-level teleport toggles present in both 需要瞬移 bars');
  assert.ok(html.includes("id='chopSpeciesDetails'") && html.includes("id='waterSpeciesDetails'"), 'species selector details present');
  assert.ok(html.includes('id=\'shakeTreeSwings\' min=\'1\' max=\'10\' step=\'1\' value=\'3\''), 'shake swings default 3 in HTML');
  assert.ok(!html.includes('采杂草（不耗体力）') && html.includes('<span>采杂草</span>'), 'weed label without redundant stamina words');
  assert.ok(html.includes('id=\'autoInterval\' min=\'0\' max=\'1500\' step=\'5\' value=\'0\''), 'auto capture interval default 0 in HTML');

  const r = await fetch(base + '/api/collect-group', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ group: 'stamina', rangeM: 66, gatherRangeM: 3 }) });
  assert.equal(r.status, 200);
  const rCap = await fetch(base + '/api/auto-capture', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ governorMs: 0 }) });
  assert.equal(rCap.status, 200, 'HTTP allows governorMs=0');
  assert.equal((await rCap.json()).autoCapture.governorMs, 0, 'manual interval 0 applies and stays 0');
  const rj = await r.json();
  assert.equal(rj.collectGroups.stamina.rangeM, 66);
  const r2 = await fetch(base + '/api/species-filter', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'flower', configIds: [50195] }) });
  assert.equal(r2.status, 200);
  assert.deepEqual((await r2.json()).collectFilter.chopSelected, []);
});
test('fresh start ignores legacy cached backoff governorMs and starts at 0', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-start-zero-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sf = path.join(dir, 's.json');
  fs.writeFileSync(sf, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 }, autoCaptureGovernor: { governorMs: 956, depth: 2 } }));
  const h = createHarness(t, { stateFile: sf });
  assert.equal(h.dec.autoCaptureState.governorMs, 0, 'startup governorMs is 0 even if cache had 956');
});
test('flowerPick auto-teleport seek lands at exact target x/z with 0m standoff', async (t) => {
  const { h } = mkH(t);
  h.s2c(5018, pbMessage(1, [flowerEnt(9201, 50289, 20, 5)]));
  h.dec.setFlowerPick({ enabled: true, teleport: true, rangeM: 60, gatherRangeM: 3 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 150), 3000);
  const f150 = h.injected.find((f) => f && f.cmdId === 150);
  const { parseDeep, pfield } = await import('../server/src/deep.js');
  const pos = pfield(parseDeep(f150.body), 6).m;
  const fx = pfield(pos, 1).f32, fz = pfield(pos, 3).f32;
  assert.ok(Math.abs(fx - 20) < 0.02 && Math.abs(fz - 5) < 0.02, 'lands at exact target (20,5) with 0m offset, got (' + fx.toFixed(3) + ', ' + fz.toFixed(3) + ')');
  h.dec.setFlowerPick({ enabled: false });
});
