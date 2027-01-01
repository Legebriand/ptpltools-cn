import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from './helpers.mjs';

test('cached default gatherRangeM 6.5 migrates to 4 on load while custom values stay unchanged, and syncs group modules', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-migrate-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 },
    collectGroups: { stamina: { rangeM: 120, gatherRangeM: 6.5 }, noStamina: { rangeM: 120, gatherRangeM: 8 } },
  }));
  const h = createHarness(t, { stateFile });
  assert.equal(h.dec.collectGroupsState.stamina.gatherRangeM, 4, 'old default 6.5 migrated to new default 4');
  assert.equal(h.dec.collectGroupsState.noStamina.gatherRangeM, 8, 'custom non-default value 8 preserved');
  assert.equal(h.dec.shakeTreeState.gatherRangeM, 8, 'shakeTree synced from noStamina group (8)');
  assert.equal(h.dec.shellGatherState.gatherRangeM, 8, 'shellGather gatherRangeM synced from noStamina group (8)');
  assert.equal(h.dec.mushroomGatherState.gatherRangeM, 8, 'mushroomGather gatherRangeM synced from noStamina group (8)');
  assert.equal(h.dec.autoWaterState.gatherRangeM, 4, 'autoWater stamina group synced from migrated stamina (4)');
});
