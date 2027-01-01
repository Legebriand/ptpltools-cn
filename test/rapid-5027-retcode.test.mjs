import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

function setup(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ptpl-r5027-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sf = path.join(dir, 's.json');
  fs.writeFileSync(sf, JSON.stringify({ sceneId: 1001, sceneConfigId: 1001, playerGuid: '88001', playerPos: { x: 1, y: 0, z: 1 } }), 'utf8');
  const h = createHarness(t, { stateFile: sf, terrainCacheRoot: null });
  h.c2s(150, pbMessage(6, [pbVarint(1, 1)])); // liveInWorld
  return h;
}
const fresh5001 = (h) => { h.s2c(5001, pbMessage(1, [pbMessage(1, [pbVarint(1, 2), pbVarint(3, 1001)])])); h.s2c(5015, Buffer.alloc(0)); };

test('manual triggerRapidSyncNow completes on fresh 5001 even when auto rapidSync toggle is OFF (no stuck waiting:true)', (t) => {
  const h = setup(t);
  assert.equal(h.dec.rapidSyncState.enabled, false);
  const r = h.dec.triggerRapidSyncNow();
  assert.equal(r.error, null, 'manual trigger sent ok: ' + JSON.stringify(r));
  assert.equal(h.dec.rapidSyncState.waiting, true);
  t.mock.timers.tick(300);
  fresh5001(h);
  t.mock.timers.tick(100);
  assert.equal(h.dec.rapidSyncState.waiting, false, 'manual sync finished and cleared waiting even with enabled=false');
  assert.ok(h.dec.rapidSyncState.completed >= 1, 'completed counter incremented');
  assert.equal(h.dec.rapidSyncState.lastError, null);
});

test('5027 retcode=-1 rejection fails fast: clears stealth & waiting immediately, keeps lastError, backs off instead of instant retry', (t) => {
  const h = setup(t);
  h.dec.setRapidSync({ enabled: true, intervalMs: 0 });
  const trig = h.dec.triggerRapidSyncNow();
  assert.equal(trig.error, null);
  assert.equal(h.dec.isStealthHideNow(), true);
  const sentAtTrig = h.dec.rapidSyncState.sent;
  // Official wire capture: 5027 { retcode=-1 } hex = 08ffffffffffffffffff01
  h.s2c(5027, Buffer.from('08ffffffffffffffffff01', 'hex'));
  const st = h.dec.rapidSyncState;
  assert.equal(st.lastRetcode, -1, 'unsigned uint64 ffff...ff normalized to signed retcode -1');
  assert.equal(st.waiting, false, 'waiting cleared immediately on 5027 refusal without waiting 3.5s');
  assert.equal(h.dec.isStealthHideNow(), false, 'stealthHide cleared immediately so scene packets are not swallowed');
  assert.ok(st.failures >= 1);
  assert.ok(st.lastError && st.lastError.includes('5027') && st.lastError.includes('-1'), 'lastError shows 5027 -1 reason, got ' + st.lastError);
  t.mock.timers.tick(2000); // 2s later: must NOT have retried (exponential backoff >=5s); old code would still be waiting or loop
  assert.equal(h.dec.rapidSyncState.sent, sentAtTrig, 'no retry sent during backoff window');
  assert.ok(h.dec.rapidSyncState.lastError && h.dec.rapidSyncState.lastError.includes('5027'), 'lastError not wiped by timer/tick retries');
});
