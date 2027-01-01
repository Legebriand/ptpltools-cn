import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

const flowerEnt = (guid, cfg, x, z, harvested = false) => Buffer.concat([
  pbVarint(1, guid), pbVarint(2, 27), pbVarint(3, cfg),
  pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])]),
  pbMessage(64, [pbVarint(1, harvested ? 1 : 0), pbVarint(2, 1)]),
]);

test('flowerPick auto-disables when raw flower pool empties after flower marked harvested, not prematurely inside grace', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-autoclose-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  h.s2c(5018, pbMessage(1, [flowerEnt(91101, 50289, 2, 0, false)]));
  h.dec.setFlowerPick({ enabled: true, teleport: false, gatherRangeM: 10 });
  await new Promise((r) => setTimeout(r, 250));
  // Server entity update marks flower harvested -> raw unpicked pool drops to 0
  h.s2c(5016, pbMessage(1, [flowerEnt(91101, 50289, 2, 0, true)]));
  assert.equal(h.dec.flowerPickState.rawRemaining, 0, 'rawRemaining drops to 0 immediately after harvest mark');
  assert.equal(h.dec.flowerPickState.enabled, true, 'still enabled within 1.2s grace window');
  await waitFor(() => h.dec.flowerPickState.enabled === false, 3000);
  assert.equal(h.dec.flowerPickState.lastRunFinished, true, 'lastRunFinished true so UI shows 已完成，已自动关闭');
});
