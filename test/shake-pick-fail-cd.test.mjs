import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor, fieldNum } from './helpers.mjs';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';

const tree = (g, x, shake) => Buffer.concat([pbVarint(1, g), pbVarint(2, 1), pbVarint(3, 50295), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, 0)])])]), pbMessage(40, [pbMessage(2, [Buffer.from('0100', 'hex')]), pbVarint(4, shake)])]);
const drop = (g, cfg, type, x) => Buffer.concat([pbVarint(1, g), pbVarint(2, type), pbVarint(3, cfg), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, 0)])])]), pbVarint(73, 16), pbMessage(44, [pbVarint(1, cfg), pbVarint(2, 1)])]);

test('shake nearby sweep skips Snowball (type 83) entities and never sends 943 on them', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-skip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  h.s2c(5018, pbMessage(1, [tree(90001, 2, 10)]));
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 1, intervalMs: 260, pickDrops: true });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 125 && fieldNum(f.body, 11) === 3), 3000);
  h.s2c(909, Buffer.concat([pbMessage(1, [pbVarint(1, 90001), pbVarint(2, 50270)]), pbBytes(4, drop(95001, 30273, 83, 2)), pbBytes(4, drop(95002, 30169, 101, 2))]));
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 95002), 3000);
  assert.equal(h.injected.some((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 95001), false, 'Snowball 30273 type=83 never picked via 943');
  h.dec.setShakeTree({ enabled: false });
});

test('rejected shake pickup 944 retcode -1 normalizes to signed -1, sets lastError, and backs off guid across sessions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pick-fail-cd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  h.s2c(5018, Buffer.concat([pbMessage(1, [tree(90101, 2, 10)]), pbMessage(1, [tree(90102, 3.5, 10)])]));
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 1, intervalMs: 260, pickDrops: true });
  h.s2c(909, Buffer.concat([pbMessage(1, [pbVarint(1, 90101), pbVarint(2, 50270)]), pbBytes(4, drop(95010, 30169, 101, 2))]));
  await waitFor(() => h.injected.filter((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 95010).length >= 1, 4000);
  h.s2c(944, Buffer.concat([Buffer.from('08ffffffffffffffffff01', 'hex'), pbVarint(2, 95010)]));
  await waitFor(() => h.dec.shakeTreeState.failed >= 1, 2000);
  assert.equal(h.dec.shakeTreeState.lastRet, -1, 'retcode -1 shown as signed -1, not 18446744073709551615');
  assert.ok(h.dec.shakeTreeState.lastError && h.dec.shakeTreeState.lastError.includes('-1'), 'lastError records rejection');
  await new Promise((r) => setTimeout(r, 1800));
  assert.equal(h.injected.filter((f) => f && f.cmdId === 943 && fieldNum(f.body, 1) === 95010).length, 1, 'failed drop 95010 not retried across subsequent shake sweeps');
  h.dec.setShakeTree({ enabled: false });
});
