import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

test('pitCapture ring records full >64B c2s 125 body hex even when debug logging is OFF', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pitcap-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  h.dec.setDebug({ enabled: false });
  const parts = [pbVarint(1, 10001), pbVarint(2, 7621), pbVarint(3, 55555), pbVarint(11, 1)];
  for (let i = 0; i < 12; i += 1) parts.push(pbMessage(14, [pbVarint(1, 800 + i), pbVarint(2, 340 + i), pbVarint(3, 1)]));
  const body = Buffer.concat(parts);
  assert.ok(body.length > 64, 'test body larger than default 64B debug limit (' + body.length + 'B)');
  h.c2s(125, body);
  const pc = h.dec.debugState.pitCapture || [];
  const hit = pc.find((e) => e.cmdId === 125 && e.hex === body.toString('hex'));
  assert.ok(hit, 'full raw 125 body hex captured in debug.pitCapture ring while debug.enabled=false');
});
