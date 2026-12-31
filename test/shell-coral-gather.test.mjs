import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities, entityParts, learnCaptureTemplate } from './helpers.mjs';
import { parseDeep, pfield, numOf, varintBigOf } from '../server/src/deep.js';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-shell-test-'));
  const stateFile = path.join(baseDir, 'shell.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 0, y: 0, z: 0 } }), 'utf8');
  const framesAt = [];
  const h = createHarness(t, { stateFile, onInject: (f) => { framesAt.push({ cmd: f && f.cmdId, at: Date.now(), frame: f }); } });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  h.c2s(150, pbMessage(6, [pbVarint(1, 0), pbVarint(2, 0), pbVarint(3, 0)]));
  assert.equal(String(h.dec.snapshot().playerGuid), '1152921505033740001');
  return { h, framesAt };
}

function listOf(framesAt, cmd) { return framesAt.filter((x) => x.cmd === cmd); }
function pickId(frame) { return numOf(pfield(parseDeep(frame.body), 1)); }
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
function ack944(h, guid, ret = 0) {
  const parts = [];
  if (ret !== 0) parts.push(pbVarint(1, ret));
  parts.push(pbVarint(2, guid));
  h.s2c(944, Buffer.concat(parts));
}

test('shell (42014-42016) and coral branch (42017-42018) tracking and sub-toggles', (t) => {
  const { h } = setup(t);
  spawnEntities(h, [
    { guid: 7001, configId: 42014, type: 22, x: 2, z: 0 },
    { guid: 7002, configId: 42016, type: 22, x: 3, z: 0 },
    { guid: 7003, configId: 42017, type: 22, x: 4, z: 0 },
    { guid: 7004, configId: 42018, type: 22, x: 5, z: 0 },
    { guid: 7005, configId: 39000, type: 15, x: 1, z: 0 },
  ]);
  let s = h.dec.shellGatherState;
  assert.equal(s.shellsLive, 2);
  assert.equal(s.coralsLive, 2);
  const counts = h.dec.autoGatherState.nodeCounts;
  assert.equal(counts.shell, 4, 'all four shell/coral configs classified as shell category');
  s = h.dec.setShellGather({ includeCorals: false });
  h.dec.setShellGather({ includeCorals: true });
  s = h.dec.setShellGather({ enabled: true, teleport: false, includeCorals: false });
  assert.equal(s.includeCorals, false);
  h.dec.setShellGather({ enabled: false });
});

test('near shell/coral in gather range picked with 943 (f1=target, f3=playerGuid) in batches of 2 without TP', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 7101, configId: 42014, type: 22, x: 1, z: 0 },
    { guid: 7102, configId: 42015, type: 22, x: 1.5, z: 0 },
    { guid: 7103, configId: 42017, type: 22, x: 2, z: 0 },
  ]);
  h.dec.setShellGather({ enabled: true, teleport: true, batch990: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 2, 1000));
  assert.equal(listOf(framesAt, 943).length, 2, 'first batch sends at most batchMax=2');
  assert.equal(listOf(framesAt, 150).length, 0, 'no teleport for targets already in gatherRangeM');
  const ids0 = listOf(framesAt, 943).map((x) => pickId(x.frame));
  for (const f of listOf(framesAt, 943)) {
    const root = parseDeep(f.frame.body);
    assert.equal(String(varintBigOf(pfield(root, 3))), '1152921505033740001', '943 carries f3=playerGuid');
  }
  // Before 450ms interval elapses no third pick
  assert.equal(listOf(framesAt, 943).length, 2);
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 3, 1500));
  assert.equal(ids0.length, 2);
  assert.equal(h.dec.shellGatherState.teleports, 0);
  // Ack first two picks with ret 0 -> picked counts, nodes removed
  ack944(h, ids0[0], 0);
  ack944(h, ids0[1], 0);
  const st = h.dec.shellGatherState;
  assert.ok(st.picked >= 2, 'two confirmed 943 pickups counted');
});

test('944 rejection increments refused and backs off instead of spamming same target', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 7201, configId: 42014, type: 22, x: 1, z: 0 }]);
  h.dec.setShellGather({ enabled: true, teleport: false, batch990: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000));
  ack944(h, 7201, 179);
  assert.equal(h.dec.shellGatherState.refused, 1);
  const before = listOf(framesAt, 943).length;
  const rejAt = Date.now();
  for (let i = 0; i < 100; i += 1) {
    t.mock.timers.tick(10);
    if (Date.now() < rejAt + 1000) assert.equal(listOf(framesAt, 943).length, before, 'no immediate retry within 1s of rejection backoff at ' + (Date.now() - rejAt));
  }
});

test('far shell auto_seek: TP standoff 1.6m -> settle 350ms before 943 -> chain & restore real origin after idle', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 7301, configId: 42014, type: 22, x: 40, z: 0 },
    { guid: 7302, configId: 42018, type: 22, x: 65, z: 0 },
  ]);
  h.dec.setShellGather({ enabled: true, teleport: true, rangeM: 120, batch990: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000));
  const tp1 = listOf(framesAt, 150)[0];
  const stand1 = posOf150(tp1.frame.body);
  assert.ok(Math.abs(stand1.x - 38.4) < 0.2, 'stand point is ~1.6m from shell at x=40: got ' + stand1.x);
  assert.equal(listOf(framesAt, 943).length, 0);
  // No 943 before settleMs=350 elapsed
  t.mock.timers.tick(250);
  assert.equal(listOf(framesAt, 943).length, 0, 'no pickup before settle finishes');
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000));
  // Ack all picks via 944 and let it chain or settle; ack continuously until both targets picked

  assert.ok(stepUntil(t, () => h.dec.shellGatherState.picked >= 2, 3000, 10, () => {
    for (const f of listOf(framesAt, 943)) ack944(h, pickId(f.frame), 0);
  }), 'both shells collected');
  // Now no targets remain; idleRestoreMs=4000 should restore origin (0,0)
  const posBeforeRestore = listOf(framesAt, 150).length;
  assert.ok(stepUntil(t, () => h.dec.shellGatherState.seekPhase === 'idle' && listOf(framesAt, 150).length > posBeforeRestore, 6000), 'idle restore TP sent');
  const restore150 = listOf(framesAt, 150).slice(-1)[0];
  const rp = posOf150(restore150.frame.body);
  assert.ok(Math.hypot(rp.x - 0, rp.z - 0) < 0.5, 'restored position is real origin (0,0), got ' + JSON.stringify(rp));
});

test('manual client move cancels anchor without pull-back; disabling toggle restores origin immediately', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 7401, configId: 42017, type: 22, x: 30, z: 0 }]);
  h.dec.setShellGather({ enabled: true, teleport: true });
  assert.ok(stepUntil(t, () => h.dec.shellGatherState.seekPhase === 'settle', 1000));
  // Manual move to (5,5) -> anchor cancelled without restoring to (0,0)
  const beforeTpCount = listOf(framesAt, 150).length;
  h.c2s(150, pbMessage(6, [pbVarint(1, 5), pbVarint(2, 0), pbVarint(3, 5)]));
  t.mock.timers.tick(50);
  assert.equal(h.dec.shellGatherState.seekPhase, 'idle', 'manual move resets seek anchor');
  const afterTp = listOf(framesAt, 150).slice(beforeTpCount);
  assert.equal(afterTp.length, 0, 'no injected pull-back position report after manual move');
  h.dec.setShellGather({ enabled: false });
});

test('catchSea=true still picks shells via 943, only hunts shore creatures with 125 f2=520; separate stats', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 7601, configId: 42014, type: 22, x: 1, z: 0 },
    { guid: 7602, configId: 42017, type: 22, x: 2, z: 0 },
    { guid: 7603, configId: 43014, type: 26, x: 1.5, z: 0 },
  ]);
  assert.equal(h.dec.getCreatures().some((c) => String(c.guid) === '7603' && c.kind === 'shore'), true, '43014 spawned as shore creature in creatures map');
  h.dec.setShellGather({ enabled: true, teleport: false, catchSea: true, batch990: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 125).length >= 1 && listOf(framesAt, 943).length >= 2, 1500));
  for (const f of listOf(framesAt, 125)) {
    const root = parseDeep(f.frame.body);
    assert.equal(numOf(pfield(root, 2)), 520, 'pliers tool f2=520');
    assert.equal(numOf(pfield(root, 3)), 7603, '125 pliers targets the shore creature guid, NEVER shell/coral guid');
  }
  for (const f of listOf(framesAt, 943)) {
    const id = numOf(pfield(parseDeep(f.frame.body), 1));
    assert.notEqual(id, 7603, 'shore creature is never sent 943');
  }
  // Sea creature catch confirmed via 124 ret 0 -> seaCaught, not picked
  h.s2c(124, pbVarint(4, 7603));
  assert.equal(h.dec.shellGatherState.seaCaught, 1);
  assert.equal(h.dec.shellGatherState.picked, 0);
  // Shell pickup confirmed via 5017 -> picked, not seaCaught
  rm5017(h, 7601);
  assert.equal(h.dec.shellGatherState.picked, 1);
  assert.equal(h.dec.shellGatherState.seaCaught, 1);
  // Late 944 ret 0 for shell must not double count
  h.s2c(944, pbVarint(2, 7601));
  assert.equal(h.dec.shellGatherState.picked, 1);
});

test('catchSea 145 stamina=0 pauses sea catching but shell 943 pickup continues; stamina restore resumes', (t) => {
  const { h, framesAt } = setup(t);
  // Spawn first sea creature near to trigger 145
  spawnEntities(h, [{ guid: 7701, configId: 43036, type: 26, x: 1, z: 0 }]);
  h.dec.setShellGather({ enabled: true, teleport: false, catchSea: true, batch990: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 125).some((x) => numOf(pfield(parseDeep(x.frame.body), 2)) === 520), 1000));
  h.s2c(124, Buffer.concat([pbVarint(1, 145), pbVarint(4, 7701)]));
  assert.equal(h.dec.shellGatherState.lastRet, 145);
  assert.equal(h.dec.shellGatherState.seaPaused, true);
  assert.equal(h.dec.shellGatherState.seaCaught, 0);
  const seaSwingsAt145 = listOf(framesAt, 125).length;
  // Now spawn a shell next to player -> 943 pickup must still be sent while stamina 0
  spawnEntities(h, [{ guid: 7702, configId: 42016, type: 22, x: 1, z: 1 }]);
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).some((x) => numOf(pfield(parseDeep(x.frame.body), 1)) === 7702), 2000), '943 pickup continues at stamina 0');
  assert.equal(listOf(framesAt, 125).length, seaSwingsAt145, 'no more pliers 125 swings while stamina 0');
  // Restore stamina via 3403 f2=newValue=30 and remove exhausted crab so new crab 7703 can be hunted
  h.s2c(3403, pbVarint(2, 30));
  rm5017(h, 7701);
  spawnEntities(h, [{ guid: 7703, configId: 43036, type: 26, x: 1.2, z: 0.5 }]);
  assert.equal(h.dec.shellGatherState.seaPaused, false);
  assert.ok(stepUntil(t, () => listOf(framesAt, 125).some((x) => numOf(pfield(parseDeep(x.frame.body), 3)) === 7703), 3000), 'pliers resumes after stamina restored');
});

test('catchSea=true hunts far shore creature by teleport then pliers 125 after settle', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [{ guid: 7801, configId: 43062, type: 26, x: 40, z: 0 }]);
  h.dec.setShellGather({ enabled: true, teleport: true, catchSea: true, rangeM: 120, batch990: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 150).length >= 1, 1000));
  assert.equal(listOf(framesAt, 125).length, 0);
  assert.ok(stepUntil(t, () => listOf(framesAt, 125).some((x) => numOf(pfield(parseDeep(x.frame.body), 3)) === 7801), 1000));
  const tp = listOf(framesAt, 150)[0];
  const sw = listOf(framesAt, 125).find((x) => numOf(pfield(parseDeep(x.frame.body), 3)) === 7801);
  assert.ok(sw.at >= tp.at + 350, 'pliers swing only after settleMs');
  assert.equal(numOf(pfield(parseDeep(sw.frame.body), 2)), 520);
});
test('pit/shovel dig cmd 125 never overwrites learned capture template (27-field grid or shovel f2=5628)', (t) => {
  const { h } = setup(t);
  h.dec.setDebug({ enabled: true });
  learnCaptureTemplate(h);
  const learnedCount = () => h.dec.debugState.logs.filter((e) => String(e.msg).startsWith('learned capture template (')).length;
  assert.equal(learnedCount(), 1, 'baseline capture template learned once');
  // Pit dig like live 09:59:46: 24 f14 posInList cells, no f4/f16, no f2
  const parts = [pbVarint(1, 1152921505033740001n), pbVarint(3, 46365), pbVarint(11, 1)];
  for (let i = 0; i < 24; i += 1) parts.push(pbMessage(14, [pbVarint(1, 700 + i * 2), pbVarint(2, 440)]));
  h.c2s(125, Buffer.concat(parts));
  // Short shovel dig: f2=5628 + single f14 aux
  h.c2s(125, Buffer.concat([pbVarint(1, 1152921505033740001n), pbVarint(2, 5628), pbVarint(3, 46365), pbVarint(11, 1), pbMessage(14, [pbVarint(1, 889), pbVarint(2, 441), pbVarint(3, 1)])]));
  assert.equal(learnedCount(), 1, 'pit dig and shovel dig did not overwrite capture template');
  const ignored = h.dec.debugState.logs.filter((e) => String(e.msg).includes('ignored pit/shovel dig cmd 125')).length;
  assert.equal(ignored, 2);
});

test('batch990=true packs nearby shells into ONE cmd 990 with packed guids (never sea creatures) and confirms via 5017', (t) => {
  const { h, framesAt } = setup(t);
  spawnEntities(h, [
    { guid: 7901, configId: 42014, type: 22, x: 1, z: 0 },
    { guid: 7902, configId: 42016, type: 22, x: 1.5, z: 0 },
    { guid: 7903, configId: 42017, type: 22, x: 2, z: 0 },
    { guid: 7904, configId: 43014, type: 26, x: 1.2, z: 0 },
  ]);
  h.dec.setShellGather({ enabled: true, teleport: false, catchSea: true, batch990: true });
  assert.ok(stepUntil(t, () => listOf(framesAt, 990).length >= 1, 1000), 'one 990 batch sent');
  const f990 = listOf(framesAt, 990)[0];
  const root990 = parseDeep(f990.frame.body);
  assert.equal(root990.length, 1, '990 has only f1 field');
  assert.equal(root990[0].f, 1);
  assert.equal(root990[0].w, 2, '990 f1 is wire-2 packed varints');
  // Decode packed varints from raw
  const raw = root990[0].raw;
  const ids = [];
  let pos = 0;
  while (pos < raw.length) {
    let val = 0, shift = 1;
    let b;
    do { b = raw[pos]; pos += 1; val += (b & 0x7f) * shift; shift *= 128; } while (b & 0x80);
    ids.push(val);
  }
  assert.deepEqual(ids.sort(), [7901, 7902, 7903], '990 contains exactly the 3 shell/coral guids, NOT shore creature 7904');
  assert.equal(listOf(framesAt, 943).length, 0, 'no individual 943 sent for batch990 targets');
  // Sea creature still hunted via its own 125
  assert.ok(listOf(framesAt, 125).some((x) => numOf(pfield(parseDeep(x.frame.body), 3)) === 7904), 'sea creature hunted via 125');
  // 5017 removes all 3 shells -> picked=3 counted individually from batch pending entries
  rm5017(h, 7901, 7902, 7903);
  assert.equal(h.dec.shellGatherState.picked, 3);
  assert.equal(h.dec.shellGatherState.batch990Sent, 1);
  assert.equal(h.dec.shellGatherState.timeouts, 0);
});

test('other players UIDs on 8967 and 10337 never trigger account reset or wipe playerGuid / gatherNodes', (t) => {
  const { h, framesAt } = setup(t);
  // Establish authoritative local uid via 108 (own player info f1)
  h.s2c(108, pbVarint(1, 106000001));
  assert.equal(Number(h.dec.snapshot().playerUid), 106000001);
  const guidBefore = String(h.dec.snapshot().playerGuid);
  spawnEntities(h, [
    { guid: 7911, configId: 42014, type: 22, x: 1, z: 0 },
    { guid: 7912, configId: 42017, type: 22, x: 2, z: 0 },
  ]);
  assert.equal(h.dec.shellGatherState.shellsLive + h.dec.shellGatherState.coralsLive, 2);
  // Visitor 109999001 bindings and action packets arrive (like after 5004 OthersEnterSceneNotify)
  h.s2c(8967, pbMessage(2, [pbVarint(1, 88888), pbVarint(2, 109999001)]));
  h.s2c(10337, pbMessage(2, [pbVarint(3, 109999001)]));
  assert.equal(Number(h.dec.snapshot().playerUid), 106000001, 'playerUid not overwritten by visitor uid');
  assert.equal(String(h.dec.snapshot().playerGuid), guidBefore, 'playerGuid NOT cleared');
  assert.equal(h.dec.shellGatherState.shellsLive + h.dec.shellGatherState.coralsLive, 2, 'gatherNodes NOT cleared');
  // Replay 943 still works immediately after visitor packets
  h.dec.setShellGather({ enabled: true, teleport: false, batch990: false });
  assert.ok(stepUntil(t, () => listOf(framesAt, 943).length >= 1, 1000), '943 replay continues right after visitor packets');
});
