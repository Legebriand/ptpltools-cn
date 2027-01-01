import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor, fieldNum } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

test('mushroom gather auto-disables after finishing target pool (instead of idling enabled forever)', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mush-auto-off-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  const weed = Buffer.concat([pbVarint(1, 46001), pbVarint(2, 3), pbVarint(3, 50111), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 2), pbVarint(3, 0)])])])]);
  h.s2c(5018, pbMessage(1, [weed]));
  const r = h.dec.setMushroomGather({ enabled: true, teleport: false, use992Prefix: false, batch990: false, gatherRangeM: 10 });
  assert.equal(r.enabled, true);
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 46001), 3000);
  h.s2c(944, pbVarint(2, 46001));
  await waitFor(() => h.dec.mushroomGatherState.picked >= 1 && h.dec.mushroomGatherState.inFlightPick === 0, 2000);
  assert.equal(h.dec.mushroomGatherState.enabled, true, 'still in grace window right after last ack, not prematurely off before 1.2s settle');
  await waitFor(() => h.dec.mushroomGatherState.enabled === false, 3000);
  assert.equal(h.dec.mushroomGatherState.lastRunFinished, true, 'lastRunFinished flagged for UI 已完成，已自动关闭 display');
  // Re-enabling manually clears lastRunFinished flag
  h.dec.setMushroomGather({ enabled: true });
  assert.equal(h.dec.mushroomGatherState.lastRunFinished, false);
});
