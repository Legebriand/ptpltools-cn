import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor, fieldNum } from './helpers.mjs';
import { parseDeep, pfield } from '../server/src/deep.js';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';

const treeEnt = (guid, x, z, availShake) => Buffer.concat([
  pbVarint(1, guid), pbVarint(2, 1), pbVarint(3, 50295),
  pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]),
  pbMessage(40, [pbMessage(2, [Buffer.from('0100', 'hex')]), pbVarint(4, availShake)]),
]);
const drop909 = (srcGuid, dropGuid) => Buffer.concat([
  pbMessage(1, [pbVarint(1, srcGuid), pbVarint(2, 50295)]),
  pbBytes(4, Buffer.concat([
    pbVarint(1, dropGuid), pbVarint(2, 101), pbVarint(3, 30169),
    pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 2), pbVarint(3, 0)])])]),
    pbMessage(44, [pbVarint(1, 30169), pbVarint(2, 1)]),
  ])),
]);

test('shakeTree shakes only trees with available_shaking_drop_count>0 via 2614+992(tag 1017968191) + 125(f11=3) and picks drops via 943 without stamina cost', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shake-tree-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  h.s2c(5018, Buffer.concat([pbMessage(1, [treeEnt(7001, 2, 0, 3)]), pbMessage(1, [treeEnt(7002, 1, 0, 0)])]));
  assert.equal(h.dec.shakeTreeState.candidates, 1, 'tree with shakeDropCount=0 excluded from shake candidates');
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 6, swings: 2, intervalMs: 260, pickDrops: true });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 992 && fieldNum(f.body, 3) === 1017968191), 3000);
  const f2614 = h.injected.find((f) => f && f.cmdId === 2614 && fieldNum(f.body, 2) === 1017968191);
  assert.ok(f2614, 'shake sends 2614 interact tag 1017968191');
  const f992 = h.injected.find((f) => f && f.cmdId === 992 && fieldNum(f.body, 3) === 1017968191);
  assert.equal(fieldNum(f992.body, 1), 7001, 'only fruit-bearing plum tree 7001 targeted, empty tree 7002 ignored');
  assert.equal(fieldNum(f992.body, 2), 31, 'slot 31');
  assert.equal(fieldNum(f992.body, 4), 10001, 'f4 op_guid is playerGuid');
  assert.equal(f992.body.toString('hex').includes('28d5aad5aad5aad5aa55'), true, 'slot-31 check_value 0x5555555555555400 wire exact');

  await waitFor(() => h.injected.some((f) => f && f.cmdId === 125 && fieldNum(f.body, 11) === 3), 3000);
  // First drop arrives from tree 7001 -> server 909 notifies drop entity 88001 (plum item 30169)
  h.s2c(909, drop909(7001, 88001));
  await waitFor(() => h.injected.filter((f) => f && f.cmdId === 125 && fieldNum(f.body, 11) === 3).length >= 2, 3000);
  const swings = h.injected.filter((f) => f && f.cmdId === 125);
  for (const s of swings) {
    assert.equal(fieldNum(s.body, 3), 7001, '125 target is tree guid');
    assert.equal(fieldNum(s.body, 11), 3, 'shake uses 125 AttackType f11=3');
    assert.equal(fieldNum(s.body, 4), 8); assert.equal(fieldNum(s.body, 5), 2); assert.equal(fieldNum(s.body, 6), 8); assert.equal(fieldNum(s.body, 7), 1);
    assert.equal(fieldNum(s.body, 2), null, 'shake 125 has NO tool f2 (non-stamina tool swing)');
    assert.ok(pfield(parseDeep(s.body), 14) && pfield(parseDeep(s.body), 15), 'posInList f14/f15 present like real sample');
  }
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 994), 3000);
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 88001), 3000);
  const f943 = h.injected.find((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 88001);
  assert.equal(fieldNum(f943.body, 3), 10001, '943 pickup carries playerGuid in f3');
  h.s2c(944, pbVarint(2, 88001));
  assert.equal(h.dec.shakeTreeState.picked, 1, '944 retcode=0 credits 1 picked plum drop');
  assert.equal(h.injected.filter((f) => f && f.cmdId === 1619).length, 0, 'never uses stamina watering 1619');
  h.dec.setShakeTree({ enabled: false });
});
