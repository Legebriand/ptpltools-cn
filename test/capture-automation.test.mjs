import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities, fieldNum, bodyOfCmd } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

function ready(t, opts = {}) {
  const h = createHarness(t, opts);
  assert.equal(h.dec.autoCaptureState.hasTemplate, false, 'direct protocol capture does not require a learned template');
  return h;
}

function triggerOneCapture(h) {
  const before = h.injected.filter((f) => f.cmdId === 125).length;
  spawnEntities(h, [{ guid: 899999, configId: 41003, x: 900, z: 900 }]);
  const list = h.injected.filter((f) => f.cmdId === 125);
  assert.ok(list.length > before, 'one capture request injected');
  return fieldNum(list[before].body, 3);
}

test('auto capture priority modes order targets and skipCommon still applies', (t) => {
  const hk = ready(t);
  spawnEntities(hk, [
    { guid: 501, configId: 41003, x: 10, z: 10 },
    { guid: 502, configId: 41008, x: 30, z: 10, fishKing: true },
  ]);
  hk.dec.setAutoCapture({ enabled: true, priority: 'fishking', governorMs: 45, depth: 1 });
  assert.equal(triggerOneCapture(hk), 502);

  const hr = ready(t);
  spawnEntities(hr, [
    { guid: 601, configId: 41003, x: 10, z: 10 },
    { guid: 602, configId: 41008, x: 20, z: 10 },
  ]);
  hr.dec.setAutoCapture({ enabled: true, priority: 'rarest', governorMs: 45, depth: 1 });
  assert.equal(triggerOneCapture(hr), 602);

  const hs = ready(t);
  spawnEntities(hs, [
    { guid: 701, configId: 41002, x: 10, z: 10 },
    { guid: 702, configId: 41003, x: 20, z: 10 },
  ]);
  hs.dec.setAutoCapture({ enabled: true, priority: 'nearest', skipCommon: true, governorMs: 45, depth: 1 });
  assert.equal(hs.dec.autoCaptureState.skipCommon, true);
  assert.equal(hs.dec.autoCaptureState.skipOneStar, true, 'legacy state field mirrors skipCommon');
  assert.equal(triggerOneCapture(hs), 702);

  hs.dec.setAutoCapture({ priority: 'not-a-mode' });
  assert.equal(hs.dec.autoCaptureState.priority, 'nearest');
});

test('retcode 145 stops auto capture and marks stamina 0 rather than generic failure', (t) => {
  const h = ready(t);
  spawnEntities(h, [{ guid: 801, configId: 41008, x: 10, z: 10 }]);
  h.dec.setAutoCapture({ enabled: true, governorMs: 45 });
  spawnEntities(h, [{ guid: 802, configId: 41003, x: 500, z: 500 }]);
  const sentBody = bodyOfCmd(h.injected, 125);
  assert.ok(sentBody);
  const target = fieldNum(sentBody, 3);
  h.s2c(124, Buffer.concat([pbVarint(1, 145), pbVarint(4, target)]));
  const st = h.dec.autoCaptureState;
  assert.equal(st.enabled, false);
  assert.ok(String(st.lastError).includes('145'));
  assert.equal(h.dec.snapshot().staminaPoints, 0);
  const log = h.dec.getCaptureLog();
  assert.equal(log[log.length - 1].status, 'stamina-empty');
});

test('cmd 22 callLimitMap caps effectiveDepth without changing stored depth, cmd 34 feeds rate governor', (t) => {
  const h = ready(t);
  h.dec.setAutoCapture({ depth: 3 });
  h.s2c(22, pbMessage(1, [pbVarint(1, 125), pbVarint(2, 1)]));
  const st = h.dec.autoCaptureState;
  assert.equal(st.depth, 3);
  assert.equal(st.configLimit, 1);
  assert.equal(st.effectiveDepth, 1);

  h.s2c(34, Buffer.concat([pbVarint(1, 1), pbVarint(2, 1619)]));
  const rg = h.dec.getRateGovernor();
  assert.ok(rg.stats['1619']);
  assert.ok(h.dec.autoEatState.backoffMs > 0);
});

test('confirmed 364 reward updates collection, fish king and capture log badges without leaking Set', (t) => {
  const h = ready(t);
  spawnEntities(h, [{ guid: 901, configId: 41008, x: 10, z: 10, fishKing: true }]);
  h.dec.setAutoCapture({ enabled: true, priority: 'fishking', governorMs: 45 });
  spawnEntities(h, [{ guid: 902, configId: 41003, x: 500, z: 500 }]);
  const sent = bodyOfCmd(h.injected, 125);
  assert.ok(sent);
  const target = fieldNum(sent, 3);
  // Authoritative 364 reward with colorVariantId > 0 (shiny) and matching configId
  h.s2c(364, Buffer.concat([pbVarint(1, 41008), pbVarint(4, 3), pbVarint(6, 2)]));
  const summary = h.dec.getCollectionSummary();
  assert.equal(summary.totalCaught, 1);
  assert.equal(summary.speciesCount, 1);
  assert.equal(summary.shinyCount, 1);
  assert.equal(summary.fishKingCount, 1);
  assert.ok(summary.bestRarity >= 1);
  summary.species.push('999999');
  assert.equal(h.dec.getCollectionSummary().speciesCount, 1);
  const log = h.dec.getCaptureLog();
  const okRow = log.filter((r) => r.ok).slice(-1)[0];
  assert.ok(okRow && okRow.newSpecies === true && okRow.isFishKing === true);
  // Confirming an already-counted guid must not double count
  h.s2c(364, Buffer.concat([pbVarint(1, 41008), pbVarint(4, 3), pbVarint(6, 2)]));
  assert.equal(h.dec.getCollectionSummary().totalCaught, 1);
  void target;
});

test('persistence restores priority and collection but not ghost creatures (G.4/G.9)', (t) => {
  const tmpDir = createHarness(t, {}).dir;
  const stateFile = path.join(tmpDir, 'persist.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    sceneId: 12345,
    autoCaptureEnabled: true,
    autoCaptureGovernor: { governorMs: 45, depth: 3, priority: 'unseen' },
    captureCollection: { totalCaught: 4, shinyCount: 1, fishKingCount: 1, bestRarity: 3, species: ['41008'] },
  }), 'utf8');
  const h = createHarness(t, { stateFile });
  assert.equal(h.dec.autoCaptureState.priority, 'unseen');
  assert.equal(h.dec.getCollectionSummary().totalCaught, 4);
  assert.equal(h.dec.getCollectionSummary().speciesCount, 1);
  assert.equal(h.dec.getCreatures().length, 0, 'cached creature guids never restored');

  const legacyFile = path.join(tmpDir, 'legacy.json');
  fs.writeFileSync(legacyFile, JSON.stringify({ at: Date.now() }), 'utf8');
  const legacy = createHarness(t, { stateFile: legacyFile }).dec;
  assert.equal(legacy.autoCaptureState.priority, 'nearest');
  assert.equal(legacy.getCollectionSummary().totalCaught, 0);
});
