import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities } from './helpers.mjs';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-mguard-test-'));
  const stateFile = path.join(baseDir, 'mg.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 50, y: 0, z: 50 } }), 'utf8');
  const framesAt = [];
  const h = createHarness(t, { stateFile, onInject: (f) => { framesAt.push(f); } });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  h.s2c(108, pbVarint(1, 106000001));
  assert.equal(Number(h.dec.snapshot().playerUid), 106000001);
  h.c2s(150, pbMessage(6, [pbVarint(1, 50), pbVarint(2, 0), pbVarint(3, 50)]));
  return { h, framesAt };
}

function enableSampleAutomations(h) {
  h.dec.setAutoCapture({ enabled: true });
  h.dec.setShellGather({ enabled: true, teleport: false });
  h.dec.setMushroomGather({ enabled: true, teleport: false });
  h.dec.setLootPickup({ enabled: true, teleport: false });
  h.dec.setStarEvents({ pickDriftingStar: true });
}
function anyAutomationOn(h) {
  return h.dec.autoCaptureState.enabled || h.dec.shellGatherState.enabled || h.dec.mushroomGatherState.enabled || h.dec.lootPickupState.enabled || h.dec.starEventsState.pickDriftingStar;
}
function visitorBind(uid, entityId = 888001) {
  return pbMessage(2, [pbVarint(1, entityId), pbVarint(2, uid)]);
}

test('detecting another player via 8967 immediately disables ALL enabled automations and trips banner state', (t) => {
  const { h } = setup(t);
  enableSampleAutomations(h);
  assert.equal(anyAutomationOn(h), true);
  // Visitor joins -> immediate trip WITHOUT needing timer tick
  h.s2c(8967, visitorBind(109999001, 777001));
  assert.equal(anyAutomationOn(h), false, 'all sample automations disabled immediately');
  const g = h.dec.multiGuardState;
  assert.equal(g.tripped, true);
  assert.equal(g.otherPlayersCount, 1);
  assert.equal(g.triggerCount, 1);
  assert.ok(g.stoppedLabels.length >= 5, 'stoppedLabels lists disabled features');
  assert.equal(g.canRestorePrev, true, 'prevFlags snapshot recorded for restore');
});

test('resume without confirmRisk rejected; resume with confirmRisk restores prior automations and holds override until players change', (t) => {
  const { h } = setup(t);
  enableSampleAutomations(h);
  h.s2c(8967, visitorBind(109999001, 777001));
  assert.equal(h.dec.multiGuardState.tripped, true);
  const bad = h.dec.setMultiGuard({ resume: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.needRiskConfirm, true);
  assert.equal(h.dec.multiGuardState.tripped, true, 'still tripped after unconfirmed resume');
  assert.equal(anyAutomationOn(h), false);

  const ok = h.dec.setMultiGuard({ resume: true, confirmRisk: true, restorePrev: true });
  assert.equal(ok.ok, true);
  assert.equal(h.dec.multiGuardState.tripped, false);
  assert.equal(anyAutomationOn(h), true, 'previous automations restored');
  assert.equal(h.dec.multiGuardState.overrideActive, true, 'override active while same visitor remains');
  t.mock.timers.tick(1500);
  assert.equal(h.dec.multiGuardState.tripped, false, 'same visitor does NOT immediately re-trigger within override');
  assert.equal(anyAutomationOn(h), true);

  // Another NEW visitor joins -> signature changes -> immediate re-trip!
  h.s2c(8967, visitorBind(100250999, 777002));
  assert.equal(h.dec.multiGuardState.tripped, true, 'new visitor composition change re-trips guard immediately');
  assert.equal(h.dec.multiGuardState.otherPlayersCount, 2);
  assert.equal(anyAutomationOn(h), false);

  // Visitors leave via 5005 OthersLeaveSceneNotify (f1 uid packed varint)
  h.s2c(5005, Buffer.concat([pbVarint(1, 109999001), pbVarint(2, 12345)]));
  h.s2c(5005, Buffer.concat([pbVarint(1, 100250999), pbVarint(2, 67890)]));
  assert.equal(h.dec.multiGuardState.otherPlayersCount, 0, '5005 leave removes players immediately from count');
});

test('manual stopNow works even when guard disabled; re-enabling guard with players present trips immediately; 5001 resets stale others', (t) => {
  const { h } = setup(t);
  enableSampleAutomations(h);
  h.dec.setMultiGuard({ enabled: false });
  h.s2c(8967, visitorBind(109999001, 777001));
  assert.equal(h.dec.multiGuardState.tripped, false, 'guard disabled: no auto trip');
  assert.equal(anyAutomationOn(h), true);
  // Manual panic stop works even with guard disabled
  h.dec.setMultiGuard({ stopNow: true });
  assert.equal(h.dec.multiGuardState.tripped, true);
  assert.equal(anyAutomationOn(h), false);
  // Re-enable guard -> trips because visitors still around
  h.dec.setMultiGuard({ resume: true, confirmRisk: true, restorePrev: false });
  assert.equal(h.dec.multiGuardState.tripped, false);
  h.dec.setMultiGuard({ enabled: false });
  enableSampleAutomations(h);
  h.dec.setMultiGuard({ enabled: true });
  assert.equal(h.dec.multiGuardState.tripped, true, 're-enabling guard while players present trips immediately');
});

test('10337 UpdateNpcClientEntityDataReq scene_index.world_id is NEVER mistaken for a player uid', (t) => {
  const { h } = setup(t);
  enableSampleAutomations(h);
  // f2 is scene_index { f1 scene_id, f2 instance_id, f3 world_id } (world_id happens to equal visitor uid)
  h.s2c(10337, pbMessage(2, [pbVarint(1, 2), pbVarint(2, 777), pbVarint(3, 109999001)]));
  assert.equal(h.dec.multiGuardState.tripped, false, '10337 world_id must not trip multiplayer guard');
  assert.equal(h.dec.multiGuardState.otherPlayersCount, 0, 'no other player recorded from 10337');
  assert.equal(anyAutomationOn(h), true, 'automations stay on');
  assert.equal(Number(h.dec.snapshot().playerUid), 106000001, 'playerUid untouched');
});

test('8967 with multiple brief entries checks all (not just first) and never learns playerUid from authority_uid', (t) => {
  // Fresh harness WITHOUT prior 108 own-info so playerUid is still null
  const baseDir = fs.mkdtempSync(path.join(process.cwd(), '.tmp-mguard-null-'));
  const stateFile = path.join(baseDir, 'mg.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 50, y: 0, z: 50 } }), 'utf8');
  const h = createHarness(t, { stateFile });
  t.after(() => { fs.rmSync(baseDir, { recursive: true, force: true }); });
  assert.equal(h.dec.snapshot().playerUid ?? null, null);
  const twoBriefs = Buffer.concat([visitorBind(109999001, 111), visitorBind(100250999, 222)]);
  h.s2c(8967, twoBriefs);
  assert.equal(h.dec.snapshot().playerUid ?? null, null, 'playerUid NOT learned from authority_uid');
  assert.equal(h.dec.multiGuardState.otherPlayersCount, 2, 'all brief_data_list entries scanned');
  assert.equal(h.dec.multiGuardState.tripped, true);
});

test('5001 PlayerSyncData roster populates nicknames, is sticky past 30s and clears cleanly via 5005', (t) => {
  const { h } = setup(t);
  enableSampleAutomations(h);
  const psSelf = pbMessage(1, [pbVarint(1, 106000001), pbVarint(2, 1152921505033740001n), pbBytes(3, Buffer.from('我自己', 'utf8'))]);
  const psVisitor = pbMessage(1, [pbVarint(1, 109999001), pbVarint(2, 1152921505099999999n), pbBytes(3, Buffer.from('阿明访客', 'utf8'))]);
  const playerWrap = pbMessage(2, [psSelf, psVisitor]); // scene_data.f2 = ScenePlayerData { repeated f1 PlayerSyncData }
  const sceneData = pbMessage(1, [pbMessage(1, [pbVarint(3, 2)]), playerWrap]); // SelfEnterSceneNotify.f1 SceneAllData (base f3 sceneId=2)
  h.s2c(5001, sceneData);
  const g = h.dec.multiGuardState;
  assert.equal(g.tripped, true, '5001 roster with visitor trips guard immediately');
  assert.equal(g.otherPlayersCount, 1);
  assert.equal(g.players[0].name, '阿明访客', 'visitor nickname decoded from PlayerSyncData.f3');
  assert.equal(Number(h.dec.snapshot().playerUid), 106000001);
  // Quiet visitor who sends no further packets must NOT expire after 30s
  for (let i = 0; i < 35; i += 1) t.mock.timers.tick(1000);
  assert.equal(h.dec.multiGuardState.otherPlayersCount, 1, 'roster player remains present past 30s (sticky)');
  h.s2c(5005, pbVarint(1, 109999001));
  assert.equal(h.dec.multiGuardState.otherPlayersCount, 0, '5005 leave removes roster player immediately');
});
