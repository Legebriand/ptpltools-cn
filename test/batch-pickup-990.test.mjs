import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, spawnEntities } from './helpers.mjs';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';

const packedGuids = (guids) => {
  const b = [];
  for (const n of guids) { let v = BigInt(n); while (v > 127n) { b.push(Number((v & 127n) | 128n)); v >>= 7n; } b.push(Number(v)); }
  return Buffer.from(b);
};
const readPackedField = (body, fieldNo) => {
  const tag = body[0]; const out = [];
  void tag;
  // parse raw protobuf field wire2
  let pos = 0;
  while (pos < body.length) {
    const t = body[pos++];
    let len = 0, sh = 0, b;
    do { b = body[pos++]; len |= (b & 127) << sh; sh += 7; } while (b & 128);
    if ((t >> 3) === fieldNo) {
      const end = pos + len;
      while (pos < end) {
        let v = 0, s = 0, x;
        do { x = body[pos++]; v |= (x & 127) << s; s += 7; } while (x & 128);
        out.push(v);
      }
    } else pos += len;
  }
  return out;
};

test('batch990 defaults ON for chop/mine, mushroom and loot pickup', (t) => {
  const dec = createHarness(t, {}).dec;
  const s = dec.snapshot ? dec.snapshot() : null;
  void s;
  assert.equal(dec.autoChopState.batch990, true);
  assert.equal(dec.autoMiningState.batch990, true);
  assert.equal(dec.mushroomGatherState.batch990, true);
  assert.equal(dec.lootPickupState.batch990, true);
});

test('lootPickup default packs drops into 990 and 991 confirms without double count on late 5017', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptpl-b990-'));
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, sceneEntities: 5, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  const drop = (guid, x) => Buffer.concat([
    pbVarint(1, guid), pbVarint(2, 8), pbVarint(3, 30010),
    pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, 1)])])]),
    pbMessage(44, [pbVarint(1, 30010), pbVarint(2, 1)]),
  ]);
  h.s2c(5018, Buffer.concat([pbMessage(1, [drop(8002, 1)]), pbMessage(1, [drop(8003, 2)])]));
  h.dec.setLootPickup({ enabled: true, teleport: false, gatherRangeM: 10, ignoreDropped: false, batch990: true });
  const t0 = Date.now();
  while (!h.injected.some((f) => f && f.cmdId === 990) && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 25));
  assert.ok(h.injected.some((f) => f && f.cmdId === 990), '990 sent');
  assert.equal(h.injected.filter((f) => f && f.cmdId === 943).length, 0, 'no individual 943 sent when batch990 active');
  const f990 = h.injected.filter((f) => f && f.cmdId === 990).slice(-1)[0];
  assert.ok(readPackedField(f990.body, 1).length >= 2, 'one 990 carries packed multiple guids');
  h.s2c(991, Buffer.concat([pbBytes(2, packedGuids([8002])), pbBytes(3, packedGuids([8003]))]));
  const p1 = h.dec.lootPickupState.picked;
  assert.equal(p1, 1, '991 succ_guid_list credits 1 picked');
  assert.equal(h.dec.lootPickupState.refused >= 1, true, '991 fail_guid_list counts refusal');
  h.s2c(5017, pbBytes(1, packedGuids([8002])));
  assert.equal(h.dec.lootPickupState.picked, p1, 'late 5017 after 991 does not double-credit');
});

test('mushroom default merges 992 follow-up pickups into one 990 and 5017 confirms each once', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptpl-m990-'));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '1152921505033740001', playerPos: { x: 0, y: 0, z: 0 } }));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const h = createHarness(t, { stateFile });
  spawnEntities(h, [{ guid: 45109, configId: 50131, type: 69, x: 1, z: 0 }, { guid: 45110, configId: 50131, type: 69, x: 1.5, z: 0 }]);
  h.dec.setMushroomGather({ enabled: true, teleport: false, use992Prefix: true });
  for (let i = 0; i < 200 && !h.injected.some((f) => f && f.cmdId === 990); i++) t.mock.timers.tick(10);
  assert.ok(h.injected.some((f) => f && f.cmdId === 990), 'default mushroom flow emits 990 batch pickup');
  assert.equal(h.injected.filter((f) => f && f.cmdId === 943).length, 0, 'no single 943 follow-ups when batch990 default on');
  const f990 = h.injected.filter((f) => f && f.cmdId === 990)[0];
  assert.equal(readPackedField(f990.body, 1).length, 2, '990 packs both mushroom guids');
  // Simulate 992 ack + 5017 removal confirmation
  h.s2c(5017, pbBytes(1, packedGuids([45109, 45110])));
  assert.equal(h.dec.mushroomGatherState.mushroomPicked, 2, '5017 confirms both mushrooms once');
});

