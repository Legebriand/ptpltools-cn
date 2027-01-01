import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor } from './helpers.mjs';
import { parseDeep, pfield, readVarintBig } from '../server/src/deep.js';
import { pbVarint, pbBytes, writeVarint } from '../server/src/proto-build.js';
import { pbMessage } from '../server/src/proto-build.js';

const spawnE = (guid, cfg, type, x) => Buffer.concat([
  pbVarint(1, guid), pbVarint(2, type), pbVarint(3, cfg),
  pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, 0)])])]),
]);

test('direct 990 batch pickup (no 992 prefix) correctly credits 金针菇 50131 as mushroom, not weed, and removes nodes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mush-990-credit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  h.s2c(5018, Buffer.concat([
    pbMessage(1, [spawnE(47101, 50131, 69, 1)]),
    pbMessage(1, [spawnE(47102, 50131, 69, 1.5)]),
    pbMessage(1, [spawnE(47103, 50111, 3, 2)]),
    pbMessage(1, [spawnE(47104, 50111, 3, 2.5)]),
    pbMessage(1, [spawnE(47105, 50111, 3, 3)]),
  ]));
  h.dec.setMushroomGather({ enabled: true, teleport: false, use992Prefix: false, batch990: true, gatherRangeM: 10 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 990), 3000);
  const f990 = h.injected.find((f) => f && f.cmdId === 990);
  const packed = pfield(parseDeep(f990.body), 1).raw;
  const guids = []; let pos = 0;
  while (pos < packed.length) { const r = readVarintBig(packed, pos); if (!r) break; guids.push(Number(r.value)); pos = r.pos; }
  assert.equal(guids.length, 5, 'all 5 spawned targets packed into single 990 batch');
  const okPack = []; for (const g of guids) writeVarint(okPack, BigInt(g));
  h.s2c(991, pbBytes(2, Buffer.from(okPack)));
  await waitFor(() => h.dec.mushroomGatherState.picked >= 5, 2000);
  const s = h.dec.mushroomGatherState;
  assert.equal(s.mushroomPicked, 2, 'two 金针菇 50131 credited to mushroomPicked instead of weedPicked');
  assert.equal(s.weedPicked, 3, 'three weeds credited to weedPicked');
  assert.equal(s.mushroomsLive, 0, 'picked mushroom nodes removed from gatherNodes immediately on 991');
  assert.equal(s.weedsLive, 0);
});
