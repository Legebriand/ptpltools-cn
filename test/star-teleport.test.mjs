import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities } from './helpers.mjs';
import { parseDeep, pfield, numOf } from '../server/src/deep.js';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-star-base-'));
  const stateFile = path.join(baseDir, 'star.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 0, y: 0, z: 0 } }), 'utf8');
  const framesAt = [];
  const h = createHarness(t, { stateFile, onInject: (f) => { framesAt.push({ cmd: f && f.cmdId, at: Date.now(), frame: f }); } });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  h.c2s(150, pbMessage(6, [pbVarint(1, 0), pbVarint(2, 0), pbVarint(3, 0)]));
  assert.equal(String(h.dec.snapshot().playerGuid), '1152921505033740001');
  return { h, framesAt };
}

function stepUntil(t, pred, maxMs = 4000, stepMs = 10, onStep = null) {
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

test('close drifting star (<= pickRangeM) is picked in place without teleporting', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 5001, configId: 25037, type: 18, x: 2, z: 0 }]);
  const st = h.dec.setStarEvents({ pickDriftingStar: true });
  assert.equal(st.pickTeleport, true);
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000));
  t.mock.timers.tick(100);
  assert.equal(listOf(framesAt, 150).length, 0);
  assert.equal(pickId(listOf(framesAt, 943)[0].frame), 5001);
  assert.equal(h.dec.starEventsState.teleports, 0);
});

test('far drifting star: TP -> settle before 943 -> pick -> restore origin after idleRestoreMs', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 5101, configId: 25037, type: 18, x: 40, z: 0 }]);
  h.dec.setStarEvents({ pickDriftingStar: true, rangeM: 120 });

  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000), 'teleport 150 sent');
  const tp = listOf(framesAt, 150)[0];
  assert.equal(h.dec.starEventsState.seekPhase, 'settle');

  // Advance in 10ms steps; until Date.now() reaches tp.at + settleMs no 943 may appear.
  while (Date.now() < tp.at + 400) {
    t.mock.timers.tick(10);
    if (Date.now() < tp.at + 400) assert.equal(listOf(framesAt, 943).length, 0, 'no 943 during settle at t=' + Date.now() + ' tpAt=' + tp.at);
  }

  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1500), 'pickup sent after settle');
  const pk = listOf(framesAt, 943)[0];
  assert.ok(pk.at - tp.at >= 400, 'interval tp->pick >= settleMs: diff=' + (pk.at - tp.at));
  assert.equal(pickId(pk.frame), 5101);
  h.s2c(944, pbVarint(2, 5101));
  const ackAt = Date.now();

  // Before idleRestoreMs (4000ms), no restore 150 must be sent.
  while (Date.now() - ackAt < 4000) {
    t.mock.timers.tick(10);
    assert.equal(listOf(framesAt, 150).length, 1, 'no early restore at elapsed=' + (Date.now() - ackAt));
  }
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 2, 1500), 'restore 150 sent after idle window');
  const rest = listOf(framesAt, 150)[1];
  assert.ok(rest.at - ackAt >= 4000, 'restore waited >= idleRestoreMs, diff=' + (rest.at - ackAt));
  assert.ok(Math.abs(posOf150(rest.frame.body).x) < 0.01 && Math.abs(posOf150(rest.frame.body).z) < 0.01);
  assert.equal(h.dec.starEventsState.teleported, false);
  // No more targets -> stays idle without re-teleporting.
  t.mock.timers.tick(1000);
  assert.equal(h.dec.starEventsState.teleports, 1);
});

test('chain of two far stars restores real start origin (0,0), not previous stand', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 5201, configId: 25037, type: 18, x: 40, z: 0 },
    { guid: 5202, configId: 25037, type: 18, x: 60, z: 0 },
  ]);
  h.dec.setStarEvents({ pickDriftingStar: true, rangeM: 120 });

  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 2000));
  h.s2c(944, pbVarint(2, 5201));
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).some((x) => pickId(x.frame) === 5202), 3000), 'picked second star too');
  h.s2c(944, pbVarint(2, 5202));
  assert.ok(h.dec.starEventsState.teleports >= 2, 'teleported twice for chain');

  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 3, 8000), 'restore after chain idle');
  const last150 = listOf(framesAt, 150).slice(-1)[0];
  const p = posOf150(last150.frame.body);
  assert.ok(Math.abs(p.x) < 0.01 && Math.abs(p.z) < 0.01, 'final restore is origin (0,0): ' + JSON.stringify(p));
});

test('manual movement cancels anchor without restore; toggle off restores immediately', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 5301, configId: 25037, type: 18, x: 40, z: 0 }]);
  h.dec.setStarEvents({ pickDriftingStar: true });
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000));
  // Manual real client move to (5,0,0)
  h.c2s(150, pbMessage(6, [pbVarint(1, 5), pbVarint(2, 0), pbVarint(3, 0)]));
  t.mock.timers.tick(30);
  assert.equal(h.dec.starEventsState.teleported, false);
  assert.equal(listOf(framesAt, 150).length, 1, 'manual move did not send restore packet');

  // Re-enable flow by letting it seek again, then disable explicitly
  spawnEntities(h, [{ guid: 5302, configId: 25037, type: 18, x: 50, z: 0 }]);
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 2, 3000));
  h.dec.setStarEvents({ pickDriftingStar: false });
  assert.equal(h.dec.starEventsState.teleported, false);
  const restore = listOf(framesAt, 150).slice(-1)[0];
  assert.ok(Math.abs(posOf150(restore.frame.body).x - 5) < 0.01, 'restored to current real pos x=5');
});

function listOf(framesAt, cmd) { return framesAt.filter((x) => x.cmd === cmd); }
function pickId(frame) { return numOf(pfield(parseDeep(frame.body), 1)); }
