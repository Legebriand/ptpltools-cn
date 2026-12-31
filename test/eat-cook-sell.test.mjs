import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHarness, cookBatchReqBody, fieldNum, waitFor } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';
import { messageForCmd, validateMessageBody, isEscapeRetcode } from '../server/src/schema.js';

test('auto eat emits schema-valid 1619 for the selected quickbar food', async (t) => {
  const h = createHarness(t, {});
  h.s2c(3931, pbMessage(1, [pbVarint(1, 0), pbVarint(2, 50001)]));
  h.s2c(3403, Buffer.concat([pbVarint(2, 1), pbVarint(4, 40)]));
  h.dec.setAutoEat({ enabled: true, threshold: 5 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 1619), 2000);
  const f = h.injected.filter((x) => x && x.cmdId === 1619).slice(-1)[0];
  assert.equal(fieldNum(f.body, 1), 50001);
  assert.equal(validateMessageBody(messageForCmd(1619), f.body).ok, true);
});

test('cook retcode 504 applies retry backoff instead of being swallowed by escape skip', (t) => {
  const h = createHarness(t, {});
  const before = h.dec.autoCookState.failures;
  const body = Buffer.concat([pbVarint(1, 504), pbMessage(2, [cookBatchReqBody()])]);
  h.s2c(3936, body);
  const st = h.dec.autoCookState;
  assert.equal(st.lastError, 'cook rejected retcode 504');
  assert.equal(st.failures, before + 1);
  assert.equal(st.pending, false);

  const codes = [0x19a, 0x19b, 0x271, 0x322, 0x4b2, 0x1b64];
  const escCode = codes.find((c) => c !== 504 && isEscapeRetcode(3936, c));
  if (escCode !== undefined) {
    const fBefore = h.dec.autoCookState.failures;
    h.s2c(3936, Buffer.concat([pbVarint(1, escCode), pbMessage(2, [cookBatchReqBody()])]));
    assert.equal(h.dec.autoCookState.failures, fBefore, 'escape retcode does not count failure');
    assert.notEqual(String(h.dec.autoCookState.lastError), 'cook rejected retcode ' + escCode);
  }
});

test('582 scene transport cooldown blocks refresh injection requests', (t) => {
  const h0 = createHarness(t, {});
  const stateFile = path.join(h0.dir, 'scene-state.json');
  fsWrite(stateFile, JSON.stringify({ sceneId: 10000030, lastCreatureSceneId: 10000030 }));
  const h = createHarness(t, { stateFile });
  assert.equal(h.dec.snapshot().sceneId, 10000030);
  h.s2c(903, Buffer.concat([pbVarint(1, 582), pbVarint(2, 10000030)]));
  const r = h.dec.refreshSceneNow({ mode: 'resync' });
  assert.ok(r && r.error && String(r.error).includes('cooling down'), 'cooldown blocks refresh: ' + JSON.stringify(r));
  void h0;
});

import fs from 'node:fs';
function fsWrite(p, s) { fs.writeFileSync(p, s, 'utf8'); }

test('autoSellState exposes upstream gold and backoff contract fields', (t) => {
  const dec = createHarness(t, {}).dec;
  const s = dec.autoSellState;
  for (const k of ['totalUnits', 'estimatedGold', 'earnedGold', 'priceSource', 'backoffMs', 'soldUnits']) {
    assert.ok(Object.prototype.hasOwnProperty.call(s, k), 'missing field ' + k);
  }
  const c = dec.autoCaptureState;
  for (const k of ['priority', 'effectiveDepth', 'configLimit', 'governBackoffMs', 'skipCommon', 'skipOneStar']) {
    assert.ok(Object.prototype.hasOwnProperty.call(c, k), 'missing autoCapture field ' + k);
  }
  const ak = dec.autoCookState;
  for (const k of ['lastResult', 'missingIngredients', 'backoffMs']) {
    assert.ok(Object.prototype.hasOwnProperty.call(ak, k), 'missing autoCook field ' + k);
  }
});
