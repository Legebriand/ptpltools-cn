import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities } from './helpers.mjs';
import { parseDeep, pfield, numOf, varintBigOf } from '../server/src/deep.js';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-snowdrift-test-'));
  const stateFile = path.join(baseDir, 'snowdrift.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 0, y: 0, z: 0 } }), 'utf8');
  const framesAt = [];
  const h = createHarness(t, { stateFile, onInject: (f) => { framesAt.push({ cmd: f && f.cmdId, at: Date.now(), frame: f }); } });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  h.c2s(150, pbMessage(6, [pbVarint(1, 0), pbVarint(2, 0), pbVarint(3, 0)]));
  assert.equal(String(h.dec.snapshot().playerGuid), '1152921505033740001');
  return { h, framesAt };
}

function listOf(framesAt, cmd) { return framesAt.filter((x) => x.cmd === cmd); }
function interactGuid(frame) {
  const root = parseDeep(frame.body);
  return String(varintBigOf(pfield(root, 1)));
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
function stepUntil(t, pred, maxMs = 5000, stepMs = 10, onStep = null) {
  const start = Date.now();
  while (!pred() && Date.now() - start < maxMs) {
    t.mock.timers.tick(stepMs);
    if (onStep) onStep();
  }
  return pred();
}
function ack4326(h, guid, ret = 0, rewards = []) {
  const parts = [];
  if (ret !== 0) parts.push(pbVarint(1, ret));
  parts.push(pbVarint(2, guid));
  for (const r of rewards) parts.push(pbMessage(3, [pbVarint(1, r.configId), pbVarint(2, r.count)]));
  h.s2c(4326, Buffer.concat(parts));
}

test('snowdrift configs 30269-30272 are tracked as snowdrift category, not auto-gather nodes', (t) => {
  const { h } = setup(t);
  spawnEntities(h, [
    { guid: 8001, configId: 30269, type: 82, x: 1, z: 0 },
    { guid: 8002, configId: 30270, type: 82, x: 2, z: 0 },
    { guid: 8003, configId: 30271, type: 6, x: 3, z: 0 },
    { guid: 8004, configId: 30272, type: 6, x: 4, z: 0 },
    { guid: 8005, configId: 39000, type: 15, x: 5, z: 0 },
  ]);
  const s = h.dec.snowdriftGatherState;
  assert.equal(s.enabled, false);
  assert.equal(s.snowdriftsLive, 4, 'all four Snow Mound configs tracked');
  assert.equal(s.teleport, true);
  const counts = h.dec.autoGatherState.nodeCounts;
  assert.equal(counts.snowdrift, 4, 'autoGather nodeCounts exposes snowdrift category');
  assert.equal(counts.mineral, 1, 'other categories unaffected');
});

test('near snowdrift (teleport off) sends 4325 with f1=snowdrift_guid only; 4326 reward adds Snow Crystal 30299', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 8101, configId: 30269, type: 82, x: 1, z: 0 },
    { guid: 8102, configId: 30272, type: 6, x: 2, z: 0 },
  ]);
  h.dec.setSnowdriftGather({ enabled: true, teleport: false, gatherRangeM: 4 });
  assert.ok(stepUntil(t, () => listOf(framesAt, 4325).length >= 1, 1000));
  assert.equal(listOf(framesAt, 150).length, 0, 'no teleport for near snowdrift');
  const first = listOf(framesAt, 4325)[0];
  assert.equal(interactGuid(first.frame), '8101');
  const root = parseDeep(first.frame.body);
  assert.equal(root.length, 1, '4325 body carries only field 1 (snowdrift_guid)');
  ack4326(h, 8101, 0, [{ configId: 30299, count: 1 }, { configId: 30300, count: 2 }]);
  let s = h.dec.snowdriftGatherState;
  assert.equal(s.swept, 1);
  assert.equal(s.crystals, 1);
  assert.equal(s.rewardTotals['30299'], 1);
  assert.equal(s.rewardTotals['30300'], 2);
  assert.deepEqual(s.lastRewards, [{ configId: 30299, count: 1 }, { configId: 30300, count: 2 }]);
  assert.equal(s.lastRet, 0);
  assert.equal(s.lastError, null);
  assert.equal(s.snowdriftsLive, 1, 'swept node removed from gatherNodes');
  // Second snowdrift is processed after intervalMs
  assert.ok(stepUntil(t, () => listOf(framesAt, 4325).length >= 2, 1500));
  assert.equal(interactGuid(listOf(framesAt, 4325)[1].frame), '8102');
  ack4326(h, 8102, 0, [{ configId: 30299, count: 2 }]);
  s = h.dec.snowdriftGatherState;
  assert.equal(s.swept, 2);
  assert.equal(s.crystals, 3);
  assert.equal(s.snowdriftsLive, 0);
  assert.equal(s.attempts, 2);
});

test('4326 rejection increments refused and backs off instead of spamming the same snowdrift', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 8201, configId: 30270, type: 82, x: 1, z: 0 }]);
  h.dec.setSnowdriftGather({ enabled: true, teleport: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 4325).length >= 1, 1000));
  ack4326(h, 8201, 179);
  const s = h.dec.snowdriftGatherState;
  assert.equal(s.refused, 1);
  assert.equal(s.swept, 0);
  assert.equal(s.lastRet, 179);
  assert.ok(String(s.lastError).includes('179'), 'lastError mentions retcode');
  assert.equal(s.snowdriftsLive, 1, 'rejected snowdrift stays tracked');
  const before = listOf(framesAt, 4325).length;
  const rejAt = Date.now();
  for (let i = 0; i < 100; i += 1) {
    t.mock.timers.tick(10);
    if (Date.now() < rejAt + 1000) assert.equal(listOf(framesAt, 4325).length, before, 'no immediate retry within 1s of rejection backoff');
  }
});

test('far snowdrift auto_seek: TP standoff 1.6m -> settle 350ms before 4325 -> ack -> restore origin after idle', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 8301, configId: 30269, type: 82, x: 40, z: 0 }]);
  h.dec.setSnowdriftGather({ enabled: true, teleport: true, rangeM: 120, gatherRangeM: 4 });
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000));
  const stand = posOf150(listOf(framesAt, 150)[0].frame.body);
  assert.ok(Math.abs(stand.x - 38.4) < 0.2, 'stand point is ~1.6m from snowdrift at x=40: got ' + stand.x);
  assert.equal(listOf(framesAt, 4325).length, 0);
  t.mock.timers.tick(250);
  assert.equal(listOf(framesAt, 4325).length, 0, 'no interaction before settle finishes');
  assert.ok(stepUntil(t, () => listOf(framesAt, 4325).length >= 1, 1000));
  assert.equal(interactGuid(listOf(framesAt, 4325)[0].frame), '8301');
  ack4326(h, 8301, 0, [{ configId: 30299, count: 1 }]);
  assert.equal(h.dec.snowdriftGatherState.crystals, 1);
  assert.equal(h.dec.snowdriftGatherState.swept, 1);
  // No targets remain; idleRestoreMs=4000 restores origin (0,0)
  const posBeforeRestore = listOf(framesAt, 150).length;
  assert.ok(stepUntil(t, () => h.dec.snowdriftGatherState.seekPhase === 'idle' && listOf(framesAt, 150).length > posBeforeRestore, 6000), 'idle restore TP sent');
  const restore = posOf150(listOf(framesAt, 150).slice(-1)[0].frame.body);
  assert.ok(Math.hypot(restore.x - 0, restore.z - 0) < 0.5, 'restored position is real origin (0,0), got ' + JSON.stringify(restore));
});

test('5017 removal arriving before 4326 counts the sweep once and still records 4326 rewards', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 8401, configId: 30271, type: 6, x: 1, z: 0 }]);
  h.dec.setSnowdriftGather({ enabled: true, teleport: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 4325).length >= 1, 1000));
  rm5017(h, 8401);
  let s = h.dec.snowdriftGatherState;
  assert.equal(s.swept, 1, '5017 confirms removal once');
  assert.equal(s.snowdriftsLive, 0, 'node removed on 5017');
  ack4326(h, 8401, 0, [{ configId: 30299, count: 2 }]);
  s = h.dec.snowdriftGatherState;
  assert.equal(s.swept, 1, '4326 after 5017 must not double-count sweep');
  assert.equal(s.crystals, 2, '4326 still records reward items');
  assert.equal(s.inFlight, 0);
});

test('manual client move cancels anchor without pull-back; disabling toggle restores origin immediately', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 8501, configId: 30269, type: 82, x: 30, z: 0 }]);
  h.dec.setSnowdriftGather({ enabled: true, teleport: true });
  assert.ok(stepUntil(t, () => h.dec.snowdriftGatherState.seekPhase === 'settle', 1000));
  const beforeTpCount = listOf(framesAt, 150).length;
  h.c2s(150, pbMessage(6, [pbVarint(1, 5), pbVarint(2, 0), pbVarint(3, 5)]));
  t.mock.timers.tick(50);
  assert.equal(h.dec.snowdriftGatherState.seekPhase, 'idle', 'manual move resets seek anchor');
  const afterTp = listOf(framesAt, 150).slice(beforeTpCount);
  assert.equal(afterTp.length, 0, 'no injected pull-back position report after manual move');
  // Wait out the 4s seek cooldown, start a fresh anchor, then disable -> immediate restore to the real position
  t.mock.timers.tick(4200);
  h.dec.setSnowdriftGather({ enabled: true, teleport: true });
  assert.ok(stepUntil(t, () => h.dec.snowdriftGatherState.seekPhase === 'settle', 1000));
  h.dec.setSnowdriftGather({ enabled: false });
  assert.equal(h.dec.snowdriftGatherState.seekPhase, 'idle');
  const restore = posOf150(listOf(framesAt, 150).slice(-1)[0].frame.body);
  assert.ok(Math.hypot(restore.x - 5, restore.z - 5) < 0.5, 'disabled sweep restored the moved real position (5,5), got ' + JSON.stringify(restore));
});
