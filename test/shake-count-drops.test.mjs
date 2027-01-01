import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor, fieldNum } from './helpers.mjs';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';

const ent = (guid, cfg, type, x, z, shakeOrNull) => {
  const parts = [pbVarint(1, guid), pbVarint(2, type), pbVarint(3, cfg), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])])];
  if (shakeOrNull !== null) parts.push(pbMessage(40, [pbMessage(2, [Buffer.from('0100', 'hex')]), pbVarint(4, shakeOrNull)]));
  return Buffer.concat(parts);
};
const drop909 = (srcGuid, dropGuid, cfg, x) => Buffer.concat([
  pbMessage(1, [pbVarint(1, srcGuid), pbVarint(2, 50295)]),
  pbBytes(4, Buffer.concat([pbVarint(1, dropGuid), pbVarint(2, 101), pbVarint(3, cfg), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, 0)])])]), pbMessage(44, [pbVarint(1, cfg), pbVarint(2, 1)])])),
]);
const mkH = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shake-cnt-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  return createHarness(t, { stateFile });
};

test('candidates stays stable total of shakeDropCount>0 trees (includes bamboo & cactus, ignores cooldowns)', async (t) => {
  const h = mkH(t);
  h.s2c(5018, Buffer.concat([
    pbMessage(1, [ent(9001, 50295, 1, 2, 0, 5)]),
    pbMessage(1, [ent(9002, 50270, 1, 3, 0, 7)]),
    pbMessage(1, [ent(9003, 50362, 1, 4, 0, 4)]),
    pbMessage(1, [ent(9004, 50135, 1, 5, 0, 0)]),
    pbMessage(1, [ent(9005, 50135, 1, 6, 0, null)]),
  ]));
  assert.equal(h.dec.shakeTreeState.candidates, 3, 'plum + bamboo + cactus counted; 0 and unknown excluded');
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 1, intervalMs: 250, pickDrops: false });
  await waitFor(() => h.dec.shakeTreeState.rounds >= 1, 3000);
  assert.equal(h.dec.shakeTreeState.candidates, 3, '10s per-tree target cooldown does NOT shrink displayed 可摇果树 total');
  assert.ok(h.dec.shakeTreeState.readyCount < 3, 'readyCount reflects cooldown-eligible subset');
  h.dec.setShakeTree({ enabled: false });
});

test('shake picks nearby leftover ground drops and late 909 drops including bamboo shoots 30268', async (t) => {
  const h = mkH(t);
  h.s2c(5018, Buffer.concat([
    pbMessage(1, [ent(9101, 50270, 1, 2, 0, 20)]),
    pbMessage(1, [dropEntity(92001, 30268, 3, 1)]),
  ]));
  function dropEntity(guid, cfg, x, z) {
    return Buffer.concat([pbVarint(1, guid), pbVarint(2, 101), pbVarint(3, cfg), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]), pbMessage(21, []), pbMessage(44, [pbVarint(1, cfg), pbVarint(2, 1)])]);
  }
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 1, intervalMs: 260, pickDrops: true });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 125 && fieldNum(f.body, 11) === 3), 3000);
  h.s2c(909, drop909(9101, 92002, 30268, 4));
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 92001), 4000);
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 92002), 4000);
  h.s2c(944, pbVarint(2, 92001));
  h.s2c(944, pbVarint(2, 92002));
  await waitFor(() => h.dec.shakeTreeState.picked >= 2, 2000);
  assert.equal(h.dec.shakeTreeState.picked, 2, 'both pre-existing nearby drop and session drop credited via 944');
  h.dec.setShakeTree({ enabled: false });
});

test('partial 5016 carrying only guid + tree_info f4=0 updates shakeDropCount and removes from candidates', async (t) => {
  const h = mkH(t);
  h.s2c(5018, pbMessage(1, [ent(9301, 50295, 1, 3, 0, 8)]));
  assert.equal(h.dec.shakeTreeState.candidates, 1);
  h.s2c(5016, pbMessage(1, [Buffer.concat([pbVarint(1, 9301), pbMessage(40, [pbVarint(4, 0)])])]));
  assert.equal(h.dec.shakeTreeState.candidates, 0, 'partial 5016 inherited type/cfg from prev node and zeroed shakeDropCount');
});

test('fruit_slot_list visible fruits prioritized over nearer empty tree and stop early once slots clear', async (t) => {
  const h = mkH(t);
  const withSlots = (guid, x, slotsHex, shakeCnt) => Buffer.concat([
    pbVarint(1, guid), pbVarint(2, 1), pbVarint(3, 50295), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, 0)])])]),
    pbMessage(40, [pbMessage(2, [Buffer.from(slotsHex, 'hex')]), pbVarint(4, shakeCnt)]),
  ]);
  h.s2c(5018, Buffer.concat([
    pbMessage(1, [withSlots(9601, 2, '0000', 20)]),
    pbMessage(1, [withSlots(9602, 4, '0100', 50)]),
  ]));
  assert.equal(h.dec.shakeTreeState.fruitBearing, 1, 'only tree 9602 has a true visible fruit slot');
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 3, intervalMs: 260, pickDrops: false });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 992 && fieldNum(f.body, 1) === 9602), 3000);
  const first992 = h.injected.find((f) => f && f.cmdId === 992);
  assert.equal(fieldNum(first992.body, 1), 9602, 'tree with visible fruit (9602) shaken BEFORE nearer empty-slot tree (9601)');
  await waitFor(() => h.injected.filter((f) => f && f.cmdId === 125 && fieldNum(f.body, 3) === 9602).length >= 1, 2000);
  h.s2c(5016, pbMessage(1, [withSlots(9602, 4, '0000', 49)]));
  await waitFor(() => h.dec.shakeTreeState.rounds >= 1, 2500);
  const swingsOn9602 = h.injected.filter((f) => f && f.cmdId === 125 && fieldNum(f.body, 3) === 9602).length;
  assert.ok(swingsOn9602 < 3, 'stopped early after visible fruit slots cleared, swings=' + swingsOn9602);
  h.dec.setShakeTree({ enabled: false });
});

test('is_dig_cost_ecology_value f58 marks eco island trees (ecoTreeCount) and survives partial 5016', (t) => {
  const h = mkH(t);
  const posB = pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 3), pbVarint(3, 0)])])]);
  const tiB = pbMessage(40, [pbMessage(2, [Buffer.from('0100', 'hex')]), pbVarint(4, 900)]);
  const e1 = Buffer.concat([pbVarint(1, 9701), pbVarint(2, 1), pbVarint(3, 50295), posB, pbVarint(58, 1), tiB]);
  const e2 = Buffer.concat([pbVarint(1, 9702), pbVarint(2, 1), pbVarint(3, 50135), posB, pbMessage(40, [pbMessage(2, [Buffer.from('0100', 'hex')]), pbVarint(4, 995)])]);
  h.s2c(5018, Buffer.concat([pbMessage(1, [e1]), pbMessage(1, [e2])]));
  assert.equal(h.dec.shakeTreeState.ecoTreeCount, 1, 'only f58=1 tree counted as eco island tree');
  assert.equal(h.dec.shakeTreeState.candidates, 2);
  h.s2c(5016, pbMessage(1, [Buffer.concat([pbVarint(1, 9701), pbMessage(40, [pbVarint(4, 899)])])]));
  assert.equal(h.dec.shakeTreeState.ecoTreeCount, 1, 'partial 5016 without f58 preserves known eco-tree flag');
});

test('993 retcode 179 (RET_INTERACT_DISTANCE_EXCEED) aborts before any 125 swing and backs off tree', async (t) => {
  const h = mkH(t);
  h.s2c(5018, pbMessage(1, [ent(9801, 50295, 1, 2, 0, 20)]));
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 3, intervalMs: 260, pickDrops: false });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 992 && fieldNum(f.body, 1) === 9801), 3000);
  h.s2c(993, Buffer.concat([pbVarint(1, 179), pbMessage(2, [pbVarint(1, 9801)])]));
  await waitFor(() => h.dec.shakeTreeState.refused >= 1, 2000);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(h.injected.filter((f) => f && f.cmdId === 125 && fieldNum(f.body, 3) === 9801).length, 0, 'never sends blind 125 swings after 993 interaction rejection');
  assert.equal(h.dec.shakeTreeState.refused, 1, 'tree backed off so session is not immediately retried in原地 loop');
  assert.equal(h.dec.shakeTreeState.lastRet, 179);
  h.dec.setShakeTree({ enabled: false });
});

test('124 retcode 179 during swing immediately stops further swings on that tree', async (t) => {
  const h = mkH(t);
  h.s2c(5018, pbMessage(1, [ent(9802, 50295, 1, 2, 0, 20)]));
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 3, intervalMs: 300, pickDrops: false });
  await waitFor(() => h.injected.filter((f) => f && f.cmdId === 125 && fieldNum(f.body, 3) === 9802).length >= 1, 3000);
  h.s2c(124, pbVarint(1, 179));
  await waitFor(() => h.dec.shakeTreeState.refused >= 1, 2000);
  await new Promise((r) => setTimeout(r, 700));
  const swingCount = h.injected.filter((f) => f && f.cmdId === 125 && fieldNum(f.body, 3) === 9802).length;
  assert.ok(swingCount <= 2, 'remaining swings cancelled after 124 distance reject, got ' + swingCount);
  assert.equal(h.dec.shakeTreeState.lastRet, 179);
  h.dec.setShakeTree({ enabled: false });
});

test('zero-slot timber trees (Fir 50135 with shakeDropCount 995) are excluded from 可摇果树 and never targeted', async (t) => {
  const h = mkH(t);
  const firNoSlots = Buffer.concat([pbVarint(1, 9901), pbVarint(2, 1), pbVarint(3, 50135), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 2), pbVarint(3, 0)])])]), pbMessage(40, [pbVarint(4, 995)])]);
  h.s2c(5018, Buffer.concat([pbMessage(1, [firNoSlots]), pbMessage(1, [ent(9902, 50270, 1, 3, 0, 10)])]));
  assert.equal(h.dec.shakeTreeState.candidates, 1, 'bamboo (2 slots) counted, fir (0 slots, shake 995) excluded');
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 1, intervalMs: 250, pickDrops: false });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 992), 3000);
  const firstGuid = fieldNum(h.injected.find((f) => f && f.cmdId === 992).body, 1);
  assert.equal(firstGuid, 9902, 'only bamboo 9902 shaken, never fir 9901');
  h.dec.setShakeTree({ enabled: false });
});

test('player-placed dish decorations (sourceType=2) and task props (sourceType=15) never pollute dropsLive or shake sweep, bag-drop still retrievable when ignoreDropped=false', async (t) => {
  const h = mkH(t);
  const decor = (guid, cfg, x, srcType, pUid) => {
    const p = [pbVarint(1, guid), pbVarint(2, 101), pbVarint(3, cfg), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, 0)])])]), pbVarint(21, 1), pbMessage(44, [pbVarint(1, cfg), pbVarint(2, 1)])];
    if (srcType) p.push(pbVarint(73, srcType));
    if (pUid) p.push(pbVarint(48, pUid));
    return Buffer.concat(p);
  };
  h.s2c(5018, Buffer.concat([
    pbMessage(1, [decor(99101, 120054, 1, 2, 0)]),
    pbMessage(1, [decor(99102, 1411, 2, 15, 106)]),
    pbMessage(1, [decor(99103, 30169, 3, 16, 0)]),
  ]));
  assert.equal(h.dec.lootPickupState.dropsLive, 1, 'only the wild ENTITY_DROP (sourceType 16) counted in dropsLive');
  h.dec.setLootPickup({ enabled: true, teleport: false, ignoreDropped: true, batch990: false, rangeM: 20 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 99103), 3000);
  assert.equal(h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 99101 || f && f.cmdId === 943 && fieldNum(f.body, 1) === 99102), false, 'never picks placed dish or scarecrow under default ignoreDropped');
  h.dec.setLootPickup({ enabled: true, teleport: false, ignoreDropped: false, batch990: false, rangeM: 20 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 99101), 3000);
  assert.ok(true, 'bag-drop retrievable when ignoreDropped explicitly turned off');
});

test('curated default skips empty-slot trees (0 picked fruit slots) and optional includeEmpty enables them', async (t) => {
  const h = mkH(t);
  const slotTree = (guid, x, hex, cnt) => Buffer.concat([
    pbVarint(1, guid), pbVarint(2, 1), pbVarint(3, 50295), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, 0)])])]),
    pbMessage(40, [pbMessage(2, [Buffer.from(hex, 'hex')]), pbVarint(4, cnt)]),
  ]);
  h.s2c(5018, Buffer.concat([pbMessage(1, [slotTree(99501, 2, '0000', 500)]), pbMessage(1, [slotTree(99502, 3, '0100', 50)])]));
  assert.equal(h.dec.shakeTreeState.slotTrees, 2, 'both have 2-slot tree_info');
  assert.equal(h.dec.shakeTreeState.candidates, 1, 'default candidates only counts tree with visible fruit slot');
  assert.equal(h.dec.shakeTreeState.fruitBearing, 1);
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 1, intervalMs: 250, pickDrops: false });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 992), 3000);
  assert.equal(fieldNum(h.injected.find((f) => f && f.cmdId === 992).body, 1), 99502, 'targets only visible-fruit tree 99502');
  h.dec.setShakeTree({ includeEmpty: true, enabled: false });
  assert.equal(h.dec.shakeTreeState.candidates, 2, 'includeEmpty opt-in adds empty-slot tree into candidates');
});
