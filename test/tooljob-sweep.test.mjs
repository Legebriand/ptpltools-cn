import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities } from './helpers.mjs';
import { parseDeep, pfield, numOf } from '../server/src/deep.js';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-sweep-test-'));
  const stateFile = path.join(baseDir, 'sw.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 50, y: 0, z: 50 } }), 'utf8');
  const framesAt = [];
  const h = createHarness(t, { stateFile, onInject: (f) => { framesAt.push({ cmd: f && f.cmdId, at: Date.now(), frame: f }); } });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  h.c2s(150, pbMessage(6, [pbVarint(1, 50), pbVarint(2, 0), pbVarint(3, 50)]));
  return { h, framesAt };
}
function listOf(framesAt, cmd) { return framesAt.filter((x) => x.cmd === cmd); }
function stepUntil(t, pred, maxMs = 20000, stepMs = 10, onStep = null) {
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
  h.s2c(5017, pbBytes(1, pbVarint(1, guid).subarray(1)));
}

test('chop toolJob picks next target nearest to current stand (A->B neighbor, not C across origin), processes all targets once and finishes', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 9101, configId: 50134, type: 1, x: 90, z: 50 },
    { guid: 9102, configId: 50134, type: 1, x: 96, z: 52 },
    { guid: 9103, configId: 50134, type: 1, x: 10, z: 50 },
  ]);
  const r = h.dec.startChopJob({ rangeM: 120, teleport: true, maxHits: 1 });
  assert.equal(r.ok, true);
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 2000));
  const tp1 = posOf150(listOf(framesAt, 150)[0].frame.body);
  assert.ok(tp1.x > 80, 'first seek goes to A near x=88, got ' + JSON.stringify(tp1));
  // Let job run through swings and collect; remove targeted tree via 5017 after it is swung
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 2, 20000, 10, () => {
    const st = h.dec.autoChopState;
    if (st.target && listOf(framesAt, 125).some((f) => numOf(pfield(parseDeep(f.frame.body), 3)) === Number(st.target.guid))) {
      rm5017(h, Number(st.target.guid));
    }
  }), 'second teleport happened');
  const tp2 = posOf150(listOf(framesAt, 150)[1].frame.body);
  assert.ok(tp2.x > 90, 'second seek chains to neighbor B (x~94.4) instead of jumping to far side C: got ' + JSON.stringify(tp2));
  // Continue until all 3 processed and job finishes cleanly
  stepUntil(t, () => !h.dec.autoChopState.active, 60000, 10, () => {
    const st = h.dec.autoChopState;
    if (st.target && listOf(framesAt, 125).some((f) => numOf(pfield(parseDeep(f.frame.body), 3)) === Number(st.target.guid))) {
      rm5017(h, Number(st.target.guid));
    }
  });
  assert.equal(h.dec.autoChopState.active, false, 'chop job finished cleanly after visiting planned targets');
  assert.equal(h.dec.autoChopState.planned, 3, 'planned total stays 3 (not shrunk mid-run)');
});

test('drifting star anchored far chain picks star nearest to current stand rather than nearest to origin', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 9201, configId: 25037, type: 18, x: 90, z: 50 },
    { guid: 9202, configId: 25037, type: 18, x: 102, z: 50 }, // 12m from A: outside 6.5m pickRange so B still needs TP (B closer to A than C at x=10)
    { guid: 9203, configId: 25037, type: 18, x: 10, z: 50 },
  ]);
  h.dec.setStarEvents({ pickDriftingStar: true, rangeM: 120 });
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 2000));
  // Ack 943 picks via 944 ret 0 so star is deleted from gatherNodes and starEvent advances
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 2, 10000, 10, () => {
    for (const f of listOf(framesAt, 943)) {
      const id = numOf(pfield(parseDeep(f.frame.body), 1));
      if (id) h.s2c(944, pbVarint(2, id));
    }
  }), 'second star teleport occurred');
  const tp2 = posOf150(listOf(framesAt, 150)[1].frame.body);
  assert.ok(tp2.x > 96 && tp2.x < 105, 'second star TP goes to neighbor B (x~102, 0m stand) instead of cross-origin C (x=10): ' + JSON.stringify(tp2));
});
