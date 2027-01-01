import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities } from './helpers.mjs';
import { parseDeep, pfield, numOf, varintBigOf } from '../server/src/deep.js';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';

const PLAYER_GUID = 1152921505033740001n;

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-meteorite-test-'));
  const stateFile = path.join(baseDir, 'meteorite.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: String(PLAYER_GUID), playerPos: { x: 0, y: 0, z: 0 } }), 'utf8');
  const framesAt = [];
  const h = createHarness(t, { stateFile, onInject: (f) => { framesAt.push({ cmd: f && f.cmdId, at: Date.now(), frame: f }); } });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  // Minimal 5001 sets official SceneBaseData.sceneId (f1) = 2, matching live 914 scene_id.
  const sceneAll = pbMessage(1, [pbVarint(1, 2), pbVarint(3, 10000030)]);
  h.s2c(5001, pbMessage(1, [sceneAll]));
  h.s2c(5015, Buffer.alloc(0));
  h.c2s(150, pbMessage(6, [pbVarint(1, 0), pbVarint(2, 0), pbVarint(3, 0)]));
  assert.equal(h.dec.snapshot().sceneConfigId, 2);
  return { h, framesAt };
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
function rm5017(h, guid) {
  const packed = Buffer.concat([pbVarint(1, guid).subarray(1)]);
  h.s2c(5017, pbBytes(1, packed));
}
function ack915(h, ret = 0) {
  if (ret === 0) h.s2c(915, Buffer.alloc(0));
  else h.s2c(915, pbVarint(1, ret));
}

test('ordinary mining excludes 39009 ore; Dirt Mound 10202 (meteorite mound) gets its own 914 job', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 61645, configId: 10202, type: 17, x: 40, z: 0 },
    { guid: 9002, configId: 39000, type: 15, x: 2, z: 0 },
    { guid: 9901, configId: 39009, type: 15, x: 10, z: 0 },
  ]);
  const ms0 = h.dec.autoMiningState;
  assert.equal(ms0.oresLive, 1, 'ordinary mining only counts ordinary ores (not 39009 or Dirt Mound)');
  assert.deepEqual(ms0.ores.map((o) => o.configId), [39000]);
  const md0 = h.dec.autoMeteoriteState;
  assert.equal(md0.meteoritesLive, 1, 'meteorite job counts Dirt Mound 10202 separately');
  assert.equal(md0.active, false);
  const started = h.dec.startMeteoriteDig({ teleport: true, rangeM: 120 });
  assert.equal(started.ok, true);
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000), 'teleports to stand near meteorite');
  const stand = posOf150(listOf(framesAt, 150)[0].frame.body);
  assert.ok(Math.abs(stand.x - 38.2) < 0.2, 'stand is ~1.8m from meteorite at x=40, got ' + stand.x);
  assert.equal(listOf(framesAt, 914).length, 0, 'no dig before settle');
  t.mock.timers.tick(250);
  assert.equal(listOf(framesAt, 914).length, 0, 'no dig before settleMs=350');
  assert.ok(stepUntil(t, () => listOf(framesAt, 914).length >= 1, 1000), '914 sent after settle');
  assert.equal(listOf(framesAt, 125).length, 0, 'meteorite dig never uses cmd 125');
  const dig = listOf(framesAt, 914)[0].frame;
  const root = parseDeep(dig.body);
  assert.equal(numOf(pfield(root, 1)), 2, '914 f1 = scene_id 2');
  assert.equal(String(varintBigOf(pfield(root, 2))), '61645', '914 f2 = target guid');
  assert.equal(String(varintBigOf(pfield(root, 5))), String(PLAYER_GUID), '914 f5 = from_guid playerGuid');
  const loc = pfield(root, 3);
  assert.ok(loc && loc.m, '914 f3 = LocationData');
  const plane = pfield(loc.m, 101);
  assert.ok(plane && plane.m, 'LocationData has plane field 101');
  assert.ok(pfield(plane.m, 1) && pfield(plane.m, 2), 'plane carries grid x/z');
  assert.equal(dig.body.length, 29, '914 body length matches live capture (29 bytes)');
  // 5017 + empty 915 (retcode 0) confirms success
  rm5017(h, 61645);
  ack915(h, 0);
  assert.ok(stepUntil(t, () => h.dec.autoMeteoriteState.ores >= 1 && !h.dec.autoMeteoriteState.active, 1000));
  const md1 = h.dec.autoMeteoriteState;
  assert.equal(md1.ores, 1);
  assert.equal(md1.teleports, 1);
  assert.equal(md1.meteoritesLive, 0);
  assert.equal(md1.lastError, null);
  assert.equal(md1.lastRun.reason, 'done');
  const restores = listOf(framesAt, 150);
  assert.ok(restores.length >= 2, 'restores real player position on finish');
  const restore = posOf150(restores[restores.length - 1].frame.body);
  assert.ok(Math.hypot(restore.x - 0, restore.z - 0) < 0.5, 'restored to origin, got ' + JSON.stringify(restore));
});

test('915 rejection counts refused and preserves lastError', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 9101, configId: 10202, type: 17, x: 2, z: 0 }]);
  const r = h.dec.startMeteoriteDig({ teleport: false, gatherRangeM: 10 });
  assert.equal(r.ok, true);
  assert.equal(listOf(framesAt, 150).length, 0, 'near target does not teleport');
  assert.ok(stepUntil(t, () => listOf(framesAt, 914).length >= 1, 1000));
  ack915(h, 179);
  assert.ok(stepUntil(t, () => h.dec.autoMeteoriteState.refused === 1, 1000));
  assert.ok(stepUntil(t, () => h.dec.autoMeteoriteState.active === false, 1000));
  const md = h.dec.autoMeteoriteState;
  assert.equal(md.ores, 0);
  assert.equal(md.refused, 1);
  assert.equal(md.lastRet, 179);
  assert.ok(String(md.lastError).includes('179'), 'lastError keeps retcode 179');
  assert.equal(md.meteoritesLive, 1, 'rejected node stays on field');
});

test('5017 removal before 915 still counts one dig without waiting for timeout', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 9201, configId: 10202, type: 17, x: 2, z: 0 }]);
  assert.equal(h.dec.startMeteoriteDig({ teleport: false, gatherRangeM: 10 }).ok, true);
  assert.ok(stepUntil(t, () => listOf(framesAt, 914).length >= 1, 1000));
  rm5017(h, 9201);
  t.mock.timers.tick(300);
  assert.equal(h.dec.autoMeteoriteState.ores, 0, 'waits 350ms grace for 915 before counting 5017-only success');
  assert.ok(stepUntil(t, () => h.dec.autoMeteoriteState.ores === 1, 1000));
  assert.ok(stepUntil(t, () => !h.dec.autoMeteoriteState.active, 1000));
  const md = h.dec.autoMeteoriteState;
  assert.equal(md.ores, 1);
  assert.equal(md.refused, 0);
  assert.equal(md.timeouts, 0);
  assert.equal(md.meteoritesLive, 0);
});

test('start rejects when no meteorite in range; stop cancels active job and restores origin', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 9301, configId: 10202, type: 17, x: 40, z: 0 }]);
  const empty = h.dec.startMeteoriteDig({ rangeM: 5, teleport: true });
  assert.equal(empty.ok, false);
  assert.ok(String(empty.error).includes('10202'));
  assert.equal(h.dec.startMeteoriteDig({ rangeM: 120, teleport: true }).ok, true);
  assert.ok(stepUntil(t, () => h.dec.autoMeteoriteState.teleports === 1, 1000));
  const stopped = h.dec.stopMeteoriteDig();
  assert.equal(stopped.ok, true);
  assert.equal(h.dec.autoMeteoriteState.active, false);
  assert.equal(h.dec.autoMeteoriteState.lastRun.reason, 'cancelled');
  const restores = listOf(framesAt, 150);
  assert.ok(restores.length >= 2, 'stop injects restore 150');
  const restore = posOf150(restores[restores.length - 1].frame.body);
  assert.ok(Math.hypot(restore.x - 0, restore.z - 0) < 0.5, 'stop restored origin');
});
