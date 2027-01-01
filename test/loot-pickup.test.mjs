import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities, entityParts } from './helpers.mjs';
import { parseDeep, pfield, numOf } from '../server/src/deep.js';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';

const ZH = JSON.parse(fs.readFileSync(path.resolve('server', 'data', 'zh-names.json'), 'utf8'));

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-loot-test-'));
  const stateFile = path.join(baseDir, 'loot.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 0, y: 0, z: 0 } }), 'utf8');
  const framesAt = [];
  const h = createHarness(t, { stateFile, onInject: (f) => { framesAt.push({ cmd: f && f.cmdId, at: Date.now(), frame: f }); } });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  h.c2s(150, pbMessage(6, [pbVarint(1, 0), pbVarint(2, 0), pbVarint(3, 0)]));
  assert.equal(String(h.dec.snapshot().playerGuid), '1152921505033740001');
  return { h, framesAt };
}

function spawnDrops(h, specs) {
  // spec: { guid, itemCfg (dropItem config), x, z, droppedByPlayer }
  const wraps = specs.map((s) => {
    const parts = entityParts({ guid: s.guid, configId: s.itemCfg || 30104, type: 101, x: s.x, z: s.z });
    parts.push(pbMessage(44, [pbVarint(1, s.itemCfg || 30104), pbVarint(2, 1)]));
    if (s.droppedByPlayer) parts.push(pbVarint(45, 1));
    if (s.droppedPlayerUid) parts.push(pbVarint(48, s.droppedPlayerUid));
    return pbMessage(1, parts);
  });
  h.s2c(5018, Buffer.concat(wraps));
}

function listOf(framesAt, cmd) { return framesAt.filter((x) => x.cmd === cmd); }
function stepUntil(t, pred, maxMs = 5000, stepMs = 10, onStep = null) {
  const start = Date.now();
  while (!pred() && Date.now() - start < maxMs) {
    t.mock.timers.tick(stepMs);
    if (onStep) onStep();
  }
  return pred();
}
function posOf150(body) {
  const root = parseDeep(body);
  const f6 = pfield(root, 6);
  const m = f6 && f6.m ? f6.m : [];
  return { x: numOf(pfield(m, 1)), y: numOf(pfield(m, 2)), z: numOf(pfield(m, 3)) };
}
function rm5017(h, ...guids) {
  const packed = Buffer.concat(guids.map((g) => pbVarint(1, g).subarray(1)));
  h.s2c(5017, pbBytes(1, packed));
}

test('cmd 124 retcode -1 varint (2^64-1) normalized to signed -1 -> skippedUnavailable instead of refused retry storm', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 88001, configId: 50134, type: 1, x: 3, z: 0 }]);
  const r = h.dec.startChopJob({ rangeM: 60, gatherRangeM: 10, teleport: false, maxHits: 5 });
  assert.equal(r.ok, true, 'chop job starts: ' + JSON.stringify(r));
  assert.ok(stepUntil(t, () => listOf(framesAt, 125).length >= 1, 2000), 'chop sent first 125 swing');
  const minusOneVarint = Buffer.from('08' + 'ff'.repeat(9) + '01', 'hex');
  h.s2c(124, Buffer.concat([minusOneVarint, pbVarint(4, 88001)]));
  t.mock.timers.tick(50);
  const s = h.dec.autoChopState;
  assert.equal(s.skippedUnavailable, 1, 'ret -1 takes unavailable skip branch');
  assert.equal(s.active, false, 'job finishes cleanly after skipping -1 target instead of retrying dead tree');
});

test('lootPickup sends up to 3 per 300ms tick without serial in-flight lock; 5017 confirms once', (t) => {
  const { h, framesAt } = setup(t);
  const specs = [];
  for (let i = 0; i < 7; i += 1) specs.push({ guid: 88100 + i, itemCfg: 30104, x: 1 + i * 0.5, z: 0 });
  spawnDrops(h, specs);
  assert.equal(h.dec.lootPickupState.dropsLive, 7);
  h.dec.setLootPickup({ batch990: false, enabled: true, teleport: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 3, 1000));
  const firstAt = listOf(framesAt, 943)[0].at;
  assert.equal(listOf(framesAt, 943).length, 3, 'first batch sends exactly 3 immediately (no serial wait)');
  while (Date.now() < firstAt + 290) {
    t.mock.timers.tick(10);
    assert.equal(listOf(framesAt, 943).length, 3, 'no 4th before intervalMs=300 elapses');
  }
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 7, 2000), 'all 7 dispatched across 3 batches (~0.6s) without waiting 1.2s timeouts');
  const ids = new Set(listOf(framesAt, 943).map((x) => numOf(pfield(parseDeep(x.frame.body), 1))));
  assert.equal(ids.size, 7, 'all 7 distinct drop guids targeted');
  rm5017(h, 88100, 88101, 88102, 88103, 88104, 88105, 88106);
  assert.equal(h.dec.lootPickupState.picked, 7);
  h.s2c(944, pbVarint(2, 88100));
  assert.equal(h.dec.lootPickupState.picked, 7, 'late 944 no double count');
});

test('lootPickup ignoreDropped skips player-dropped items; filterText matches Chinese wood name', (t) => {
  const { h, framesAt } = setup(t);
  spawnDrops(h, [
    { guid: 88201, itemCfg: 30104, x: 1, z: 0 },
    { guid: 88202, itemCfg: 30104, x: 1.2, z: 0, droppedByPlayer: true },
    { guid: 88203, itemCfg: 30108, x: 1.4, z: 0 },
  ]);
  h.dec.setLootPickup({ batch990: false, enabled: true, teleport: false, ignoreDropped: true });
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 2, 1000));
  let ids = listOf(framesAt, 943).map((x) => numOf(pfield(parseDeep(x.frame.body), 1)));
  assert.ok(!ids.includes(88202), 'player-dropped item skipped when ignoreDropped=true');
  assert.ok(ids.includes(88201) && ids.includes(88203));
  // Fresh harness-like filter check on new drops with filterText = Chinese name of 30104
  const zh30104 = ZH['30104'] || '';
  assert.ok(zh30104.length > 0, '30104 has Chinese name');
  h.dec.setLootPickup({ batch990: false, enabled: false });
  spawnDrops(h, [{ guid: 88204, itemCfg: 30108, x: 0.8, z: 0.2 }]);
  h.dec.setLootPickup({ batch990: false, enabled: true, ignoreDropped: false, filterText: zh30104 });
  t.mock.timers.tick(1500);
  ids = listOf(framesAt, 943).map((x) => numOf(pfield(parseDeep(x.frame.body), 1)));
  assert.ok(!ids.includes(88204), 'filterText ' + zh30104 + ' excludes 30108 drop');
  // And keyword does match 30104 again after backoff
  assert.ok(ids.includes(88201), 'filterText matches 30104 Chinese name');
});

test('far drop auto_seek 0m stand lands on drop -> settle before 943 -> restore origin after idle', (t) => {
  const { h, framesAt } = setup(t);
  spawnDrops(h, [{ guid: 88301, itemCfg: 30104, x: 40, z: 0 }]);
  h.dec.setLootPickup({ batch990: false, enabled: true, teleport: true, rangeM: 120 });
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000));
  const tp1 = listOf(framesAt, 150)[0];
  const stand = posOf150(tp1.frame.body);
  assert.ok(Math.abs(stand.x - 40) < 0.25, '0m standoff lands at drop x=40, got ' + stand.x);
  t.mock.timers.tick(250);
  assert.equal(listOf(framesAt, 943).length, 0, 'no 943 during settle');
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000));
  rm5017(h, 88301);
  const cBefore = listOf(framesAt, 150).length;
  assert.ok(stepUntil(t, () => h.dec.lootPickupState.seekPhase === 'idle' && listOf(framesAt, 150).length > cBefore, 6000));
  const rp = posOf150(listOf(framesAt, 150).slice(-1)[0].frame.body);
  assert.ok(Math.hypot(rp.x, rp.z) < 0.5, 'restored origin near (0,0), got ' + JSON.stringify(rp));
});

test('while toolJob chop runs, lootPickup picks nearby drops in place without competing teleports', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 88401, configId: 50134, type: 1, x: 20, z: 0 }]);
  spawnDrops(h, [{ guid: 88402, itemCfg: 30104, x: 20.5, z: 0 }]);
  h.dec.setLootPickup({ batch990: false, enabled: true, teleport: true, rangeM: 120 });
  const r = h.dec.startChopJob({ rangeM: 60, gatherRangeM: 6.5, teleport: true });
  assert.equal(r.ok, true);
  // Advance until job is active and near its target stand
  t.mock.timers.tick(2000);
  assert.equal(h.dec.lootPickupState.teleports, 0, 'lootPickup performs 0 teleports while toolJob owns movement');
  // lootPickup should still have sent 943 for the drop near toolJob.serverPos
  assert.ok(listOf(framesAt, 943).some((x) => numOf(pfield(parseDeep(x.frame.body), 1)) === 88402), 'lootPickup 943 collects nearby wood during chop');
  h.dec.stopChopJob();
});

test('furniture decoration with f48 dropped_player_uid (no f45) counts as player-dropped and skips when ignoreDropped=true', (t) => {
  const { h, framesAt } = setup(t);
  spawnDrops(h, [{ guid: 88201, itemCfg: 120054, x: 1, z: 0, droppedPlayerUid: 106724257 }]);
  h.dec.setLootPickup({ batch990: false, enabled: true, teleport: false, ignoreDropped: true, rangeM: 120, gatherRangeM: 6.5 });
  for (let i = 0; i < 50; i++) t.mock.timers.tick(10);
  assert.equal(listOf(framesAt, 943).length, 0, 'player-placed decoration skipped when ignoreDropped=true');
  assert.equal(h.dec.lootPickupState.dropsLive, 0, 'player-placed decoration excluded from dropsLive loot count');
  h.dec.setLootPickup({ batch990: false, enabled: false });
  h.dec.setLootPickup({ batch990: false, enabled: true, teleport: false, ignoreDropped: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000), 'included again when ignoreDropped=false');
  const root = parseDeep(listOf(framesAt, 943)[0].frame.body);
  assert.equal(numOf(pfield(root, 1)), 88201);
});
