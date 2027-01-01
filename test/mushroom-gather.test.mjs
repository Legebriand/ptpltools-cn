import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities } from './helpers.mjs';
import { parseDeep, pfield, numOf } from '../server/src/deep.js';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-mush-test-'));
  const stateFile = path.join(baseDir, 'mush.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 0, y: 0, z: 0 } }), 'utf8');
  const framesAt = [];
  const h = createHarness(t, { stateFile, onInject: (f) => { framesAt.push({ cmd: f && f.cmdId, at: Date.now(), frame: f }); } });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  h.c2s(150, pbMessage(6, [pbVarint(1, 0), pbVarint(2, 0), pbVarint(3, 0)]));
  assert.equal(String(h.dec.snapshot().playerGuid), '1152921505033740001');
  return { h, framesAt };
}

function listOf(framesAt, cmd) { return framesAt.filter((x) => x.cmd === cmd); }
function stepUntil(t, pred, maxMs = 6000, stepMs = 10, onStep = null) {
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

test('mushroom 992 -> 943 bodies are byte-identical to client capture, and 5017 confirms picked once', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 45109, configId: 50131, type: 69, x: 1, z: 0 }]);
  h.dec.setMushroomGather({ batch990: false, enabled: true, teleport: false, use992Prefix: true });
  assert.ok(stepUntil(t, () => listOf(framesAt, 992).length >= 1, 1000));
  const f992 = listOf(framesAt, 992)[0];
  const expected992 = Buffer.concat([pbVarint(1, 45109), pbVarint(2, 31), pbVarint(3, 964550612), pbVarint(4, 1152921505033740001n), pbVarint(5, 6148914691236517205n)]).toString('hex');
  assert.equal(f992.frame.body.toString('hex'), expected992, '992 matches exact expected protobuf encoding for synthetic playerGuid');
  assert.equal(listOf(framesAt, 943).length, 0);
  while (Date.now() < f992.at + 290) {
    t.mock.timers.tick(10);
    assert.equal(listOf(framesAt, 943).length, 0);
  }
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000));
  const f943 = listOf(framesAt, 943)[0];
  const expected943 = Buffer.concat([pbVarint(1, 45109), pbVarint(3, 1152921505033740001n)]).toString('hex');
  assert.equal(f943.frame.body.toString('hex'), expected943, '943 matches exact expected protobuf encoding');
  assert.ok(f943.at - f992.at >= 300, '943 sent after interactDelayMs: gap=' + (f943.at - f992.at));
  assert.equal(h.dec.mushroomGatherState.inFlightPick, 1, 'no duplicate 992 sent while pending');
  rm5017(h, 45109);
  assert.equal(h.dec.mushroomGatherState.picked, 1, '5017 removal confirms pickup');
  assert.equal(h.dec.mushroomGatherState.mushroomsLive, 0);
  h.s2c(944, pbVarint(2, 45109));
  assert.equal(h.dec.mushroomGatherState.picked, 1, 'late 944 does not double count');
  t.mock.timers.tick(3500);
  assert.equal(h.dec.mushroomGatherState.inFlightPick, 0);
  assert.equal(h.dec.mushroomGatherState.timeouts, 0);
  assert.equal(h.dec.mushroomGatherState.attempts, 1);
});

test('pure 943 mode and bamboo shoot (30268) never targeted (bamboo requires chop/shake)', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 45120, configId: 50130, type: 69, x: 1, z: 0 },
    { guid: 45121, configId: 30268, type: 69, x: 2, z: 0 },
  ]);
  const s0 = h.dec.mushroomGatherState;
  assert.equal(s0.mushroomsLive, 1);
  h.dec.setMushroomGather({ batch990: false, enabled: true, teleport: false, use992Prefix: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000));
  assert.equal(listOf(framesAt, 992).length, 0, 'use992Prefix=false never sends 992');
  assert.equal(numOf(pfield(parseDeep(listOf(framesAt, 943)[0].frame.body), 1)), 45120, 'bamboo excluded by default');
  h.dec.setMushroomGather({ batch990: false, includeBamboo: true, teleport: true });
  assert.equal(Object.prototype.hasOwnProperty.call(h.dec.mushroomGatherState, 'includeBamboo'), false, 'includeBamboo option removed');
  t.mock.timers.tick(2000);
  for (const f of listOf(framesAt, 943)) {
    assert.notEqual(String(numOf(pfield(parseDeep(f.frame.body), 1))), '45121', 'bamboo 30268 never targeted even if passed by caller');
  }
});

test('far mushroom auto_seek TP -> settle 350ms before 992 -> 943 -> idle restore origin', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 45150, configId: 50138, type: 69, x: 40, z: 0 }]);
  h.dec.setMushroomGather({ batch990: false, enabled: true, teleport: true, rangeM: 120 });
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000));
  const tp1 = listOf(framesAt, 150)[0];
  const stand = posOf150(tp1.frame.body);
  assert.ok(Math.abs(stand.x - 38.4) < 0.2, 'standoff 1.6m from mushroom at 40 -> ~38.4, got ' + stand.x);
  t.mock.timers.tick(250);
  assert.equal(listOf(framesAt, 992).length, 0, 'no 992 during settle window');
  assert.ok(stepUntil(t, () => listOf(framesAt, 992).length >= 1, 1000));
  const f992 = listOf(framesAt, 992)[0];
  assert.ok(f992.at >= tp1.at + 350, '992 only after settleMs=350');
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000));
  rm5017(h, 45150);
  assert.equal(h.dec.mushroomGatherState.picked, 1);
  const countBeforeRestore = listOf(framesAt, 150).length;
  assert.ok(stepUntil(t, () => h.dec.mushroomGatherState.seekPhase === 'idle' && listOf(framesAt, 150).length > countBeforeRestore, 6000));
  const rp = posOf150(listOf(framesAt, 150).slice(-1)[0].frame.body);
  assert.ok(Math.hypot(rp.x, rp.z) < 0.5, 'restored origin near (0,0), got ' + JSON.stringify(rp));
});

test('manual move cancels mushroom anchor without pull-back', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 45160, configId: 50139, type: 69, x: 30, z: 0 }]);
  h.dec.setMushroomGather({ batch990: false, enabled: true, teleport: true });
  assert.ok(stepUntil(t, () => h.dec.mushroomGatherState.seekPhase === 'settle', 1000));
  const c150 = listOf(framesAt, 150).length;
  h.c2s(150, pbMessage(6, [pbVarint(1, 6), pbVarint(2, 0), pbVarint(3, 6)]));
  t.mock.timers.tick(50);
  assert.equal(h.dec.mushroomGatherState.seekPhase, 'idle');
  assert.equal(listOf(framesAt, 150).length, c150, 'no pull-back 150 report after manual move');
});

test('shellGather credits picked on 5017 removal without 944 and never double-counts late 944', (t) => {
  const { h } = setup(t);
  spawnEntities(h, [{ guid: 48021, configId: 42014, type: 22, x: 1, z: 0 }]);
  h.dec.setShellGather({ enabled: true, teleport: false });
  assert.ok(stepUntil(t, () => h.dec.shellGatherState.inFlightPick >= 1, 1000));
  rm5017(h, 48021);
  assert.equal(h.dec.shellGatherState.picked, 1, 'shell 5017 removal increments picked');
  h.s2c(944, pbVarint(2, 48021));
  assert.equal(h.dec.shellGatherState.picked, 1, 'late 944 does not double count shell picked');
  assert.equal(h.dec.mushroomGatherState.picked, 0, 'shell ack does not leak into mushroom stats');
});

test('chained far mushrooms sweep locally by current stand distance instead of ping-ponging across origin', (t) => {
  const { h, framesAt } = setup(t);
  // Origin is (0,0). A is nearest to origin (40,0); C is 2nd nearest to origin (-40,0); B is close to A (46,2).
  // Old logic jumped A -> C (80m swing across origin); local-sweep logic must jump A -> B (~6m).
  spawnEntities(h, [
    { guid: 45201, configId: 50131, type: 69, x: 40, z: 0 },
    { guid: 45202, configId: 50131, type: 69, x: 46, z: 2 },
    { guid: 45203, configId: 50131, type: 69, x: -40, z: 0 },
  ]);
  h.dec.setMushroomGather({ batch990: false, enabled: true, teleport: true, rangeM: 120 });
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000));
  const firstPos = posOf150(listOf(framesAt, 150)[0].frame.body);
  assert.ok(firstPos.x > 35, 'first seek goes to A near (38.4, 0), got ' + JSON.stringify(firstPos));
  // Let 992 -> 943 happen for A, then confirm removal so chain advances to next far target
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 2000));
  rm5017(h, 45201);
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 2, 3000));
  const secondPos = posOf150(listOf(framesAt, 150)[1].frame.body);
  assert.ok(secondPos.x > 42, 'second seek chains to neighbor B (x~44.4) rather than far-side C (x~-38.4): got ' + JSON.stringify(secondPos));
});

test('weed plants (type=3, e.g. 50111/50000) gathered with same 992->943, zero stamina and separate weedPicked stat', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 45033, configId: 50111, type: 3, x: 1, z: 0 },
    { guid: 45034, configId: 50000, type: 3, x: 1.5, z: 0 },
    { guid: 45035, configId: 50000, type: 8, x: 0.5, z: 0 },
  ]);
  const s0 = h.dec.mushroomGatherState;
  assert.equal(s0.includeWeeds, true);
  assert.equal(s0.weedsLive, 2, 'only type=3 weed plants counted as weed targets (type=8 drop excluded)');
  h.dec.setMushroomGather({ batch990: false, enabled: true, teleport: false, use992Prefix: true });
  assert.ok(stepUntil(t, () => listOf(framesAt, 992).length >= 2, 1000), 'both weed plants get 992');
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 2, 2000), 'both weed plants get follow-up 943');
  const first992 = listOf(framesAt, 992)[0].frame.body.toString('hex');
  assert.equal(first992.slice(0, 2), '08', '992 starts with f1 tag');
  assert.equal(first992.includes('101f18d4bff7cb03'), true, 'weed 992 uses identical slot/tag fields as mushroom');
  // No 992/943 ever sent to the type=8 drop guid 45035
  for (const f of [...listOf(framesAt, 992), ...listOf(framesAt, 943)]) {
    const target = numOf(pfield(parseDeep(f.frame.body), 1));
    assert.ok(target === 45033 || target === 45034, 'target is a weed plant guid, not type=8 drop 45035: got ' + target);
  }
  rm5017(h, 45033, 45034);
  assert.equal(h.dec.mushroomGatherState.weedPicked, 2, 'two weed plants confirmed via 5017');
  assert.equal(h.dec.mushroomGatherState.mushroomPicked, 0);
  assert.equal(h.dec.mushroomGatherState.picked, 2, 'derived total picked equals sum');
  assert.equal(h.dec.mushroomGatherState.timeouts, 0);
});

test('includeWeeds / includeMushrooms sub-toggles filter targets independently', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 45040, configId: 50112, type: 3, x: 0.5, z: 0 },
    { guid: 45041, configId: 50131, type: 69, x: 2, z: 0 },
  ]);
  h.dec.setMushroomGather({ batch990: false, enabled: true, teleport: false, use992Prefix: false, includeWeeds: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000));
  assert.equal(numOf(pfield(parseDeep(listOf(framesAt, 943)[0].frame.body), 1)), 45041, 'includeWeeds=false only targets mushroom');
  h.dec.setMushroomGather({ batch990: false, includeWeeds: true, includeMushrooms: false });
  t.mock.timers.tick(2000);
  const ids = listOf(framesAt, 943).map((x) => numOf(pfield(parseDeep(x.frame.body), 1)));
  assert.ok(ids.includes(45040), 'weed picked once includeWeeds re-enabled');
  assert.equal(ids.filter((id) => id === 45041).length, 1, 'mushroom not re-targeted when includeMushrooms=false');
});

test('colored wildgrass clumps 50276 (黄杂草株) and 50280 (蓝杂草株) are tracked and picked; 伴生草/粟杂草 excluded', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 45025, configId: 50276, type: 3, x: 1, z: 0 },
    { guid: 45026, configId: 50280, type: 3, x: 2, z: 0 },
    { guid: 45027, configId: 50129, type: 3, x: 0.5, z: 0 },
    { guid: 45028, configId: 54000, type: 3, x: 0.5, z: 0.5 },
  ]);
  const s0 = h.dec.mushroomGatherState;
  assert.equal(s0.weedsLive, 2, '50276 黄杂草株 and 50280 蓝杂草株 both counted in weedsLive');
  h.dec.setMushroomGather({ batch990: false, enabled: true, teleport: false, use992Prefix: true });
  assert.ok(stepUntil(t, () => listOf(framesAt, 992).length >= 2 && listOf(framesAt, 943).length >= 2, 2000));
  const targeted = new Set([...listOf(framesAt, 992), ...listOf(framesAt, 943)].map((f) => numOf(pfield(parseDeep(f.frame.body), 1))));
  assert.ok(targeted.has(45025) && targeted.has(45026));
  assert.ok(!targeted.has(45027) && !targeted.has(45028), '伴生草 and 粟杂草 never targeted');
  rm5017(h, 45025, 45026);
  assert.equal(h.dec.mushroomGatherState.weedPicked, 2);
});
