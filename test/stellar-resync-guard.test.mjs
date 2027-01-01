import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, spawnEntities } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

function setupWorldHarness(t, sceneId = 1001) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptpl-stellar-'));
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId, sceneConfigId: sceneId }), 'utf8');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const h = createHarness(t, { stateFile });
  // One ordinary fish creature present (bypasses 7s empty-scene wait so intervalMs=0 fires immediately on tick).
  spawnEntities(h, [{ guid: 910001, configId: 41002, type: 7, x: 2, z: 2 }]);
  h.c2s(150, pbMessage(6, [pbVarint(1, 1)])); // liveInWorld = true + real playerPos
  return h;
}

test('control: rapidSync with intervalMs=0 injects 5026 resync on a normal scene with creatures', (t) => {
  const h = setupWorldHarness(t, 1001);
  h.dec.setRapidSync({ enabled: true, intervalMs: 0 });
  t.mock.timers.tick(2000);
  assert.ok(h.dec.rapidSyncState.sent > 0 && h.injected.some((f) => f && f.cmdId === 5026), 'control fires 5026 when unguarded');
});

test('StellarSea departure cmd 9917 clears any active stealthHide and blocks rapidSync 5026 for 30s', (t) => {
  const h = setupWorldHarness(t, 1001);
  h.dec.setRapidSync({ enabled: true, intervalMs: 0 });
  t.mock.timers.tick(2000);
  const sentBefore = h.dec.rapidSyncState.sent;
  assert.ok(sentBefore > 0, 'precondition: rapidSync had sent at least one 5026 before departure');
  h.c2s(9917, Buffer.alloc(0)); // StellarSeaStartReq
  assert.equal(h.dec.isStealthHideNow(), false, '9917 immediately clears stealthHide');
  assert.equal(h.dec.consumeSuppressServerFrame(), false, 'no server frame suppressed after 9917');
  t.mock.timers.tick(20000); // strictly inside the 30s departure protection window
  assert.equal(h.dec.rapidSyncState.sent, sentBefore, 'zero additional rapidSync 5026 sent during StellarSea hold');
});

test('Star-islet 星屿 requirement: passive 9912 clears leftover stealthHide and NEVER blocks star-islet rapidSync resync', (t) => {
  const h = setupWorldHarness(t, 1001);
  h.dec.setRapidSync({ enabled: true, intervalMs: 0 });
  h.s2c(9912, Buffer.alloc(0)); // passive StellarSea notify before any hold, must NOT start departure hold
  // Pump simulated time while answering each new 5026 resync with fresh server 5001 + 5015 like the real game server does.
  for (let step = 0; step < 40; step += 1) {
    t.mock.timers.tick(400);
    const sceneAll = pbMessage(1, [pbVarint(1, 1001), pbVarint(3, 1001)]);
    h.s2c(5001, pbMessage(1, [sceneAll]));
    h.s2c(5015, Buffer.alloc(0));
    h.c2s(150, pbMessage(6, [pbVarint(1, 1)]));
    t.mock.timers.tick(1700); // settle window so next round can fire cleanly
  }
  assert.ok(h.dec.rapidSyncState.sent > 0 && h.injected.some((f) => f && f.cmdId === 5026), 'star-islet rapidSync 5026 resync still fires normally after 9912');
});
