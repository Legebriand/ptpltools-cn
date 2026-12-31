import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities, learnCaptureTemplate, fieldNum, bodyOfCmd } from './helpers.mjs';
import { sizeStarFromScale } from '../server/src/decoder.js';
import { pbVarint } from '../server/src/proto-build.js';

test('sizeStarFromScale follows BScaleStarCfg boundaries independent of rarity', () => {
  assert.equal(sizeStarFromScale(null), null);
  assert.equal(sizeStarFromScale(undefined), null);
  assert.equal(sizeStarFromScale(0), null);
  assert.equal(sizeStarFromScale(-2), null);
  assert.equal(sizeStarFromScale(NaN), null);
  assert.equal(sizeStarFromScale(1.0), 1);
  assert.equal(sizeStarFromScale(3.0), 1);
  assert.equal(sizeStarFromScale(3.01), 2);
  assert.equal(sizeStarFromScale(52.0), 2);
  assert.equal(sizeStarFromScale(52.01), 3);
  assert.equal(sizeStarFromScale(100), 3);
});

test('real 5018 sizeScale f20 double gives per-individual sizeStar while rarity comes from species catalog', (t) => {
  const h = createHarness(t, {});
  spawnEntities(h, [
    { guid: 101, configId: 41002, sizeScale: 1.5, x: 1, z: 1 },
    { guid: 102, configId: 41002, sizeScale: 30, x: 2, z: 1 },
    { guid: 103, configId: 41002, sizeScale: 80, x: 3, z: 1 },
    { guid: 104, configId: 41008, sizeScale: 1.0, x: 4, z: 1 },
  ]);
  const list = h.dec.getCreatures();
  assert.equal(list.length, 4);
  const byGuid = new Map(list.map((c) => [Number(c.guid), c]));
  assert.equal(byGuid.get(101).rarity, 1);
  assert.equal(byGuid.get(101).sizeStar, 1);
  assert.equal(byGuid.get(102).rarity, 1);
  assert.equal(byGuid.get(102).sizeStar, 2);
  assert.equal(byGuid.get(103).rarity, 1);
  assert.equal(byGuid.get(103).sizeStar, 3);
  assert.equal(byGuid.get(104).rarity, 3);
  assert.equal(byGuid.get(104).sizeStar, 1);
  assert.ok(byGuid.get(103).nameZh, 'nameZh still present');
  assert.ok(byGuid.get(101).sizeScale === 1.5, 'raw sizeScale also exposed');
});

test('skipCommon skips normal-quality species even when 3-star size, and catches purple 1-star size', (t) => {
  const h = createHarness(t, {});
  learnCaptureTemplate(h);
  spawnEntities(h, [
    { guid: 201, configId: 41002, sizeScale: 80, x: 10, z: 10 },
    { guid: 202, configId: 41003, sizeScale: 1.5, x: 20, z: 10 },
  ]);
  h.dec.setAutoCapture({ enabled: true, skipCommon: true, priority: 'nearest', governorMs: 45 });
  spawnEntities(h, [{ guid: 299, configId: 41003, sizeScale: 1.5, x: 900, z: 900 }]);
  const body = bodyOfCmd(h.injected, 125);
  assert.ok(body, 'one capture sent');
  assert.equal(fieldNum(body, 3), 202, 'skipCommon skips rarity-1 (普通品质), not 1-star size');
});

test('rarest priority and collection bestRarity use species rarity not sizeStar or 364 starLevel', (t) => {
  const h = createHarness(t, {});
  learnCaptureTemplate(h);
  spawnEntities(h, [
    { guid: 301, configId: 41003, sizeScale: 90, x: 10, z: 10 },
    { guid: 302, configId: 41008, sizeScale: 1, x: 20, z: 10 },
  ]);
  h.dec.setAutoCapture({ enabled: true, priority: 'rarest', governorMs: 45 });
  spawnEntities(h, [{ guid: 399, configId: 41003, sizeScale: 90, x: 900, z: 900 }]);
  const body = bodyOfCmd(h.injected, 125);
  assert.equal(fieldNum(body, 3), 302, 'rarest picks gold species rarity even with 1-star size');

  h.s2c(364, Buffer.concat([pbVarint(1, 41008), pbVarint(4, 1)]));
  const summary = h.dec.getCollectionSummary();
  assert.equal(summary.bestRarity, 3, 'bestRarity is species rarity (3=金), not 364 starLevel or size star');
  const okRow = h.dec.getCaptureLog().filter((r) => r.ok).slice(-1)[0];
  assert.ok(okRow, 'capture confirmed');
  assert.equal(okRow.rarity, 3, 'capture log rarity is species rarity');
  assert.equal(okRow.sizeStar, 1, 'capture log sizeStar is individual size star');
  assert.ok(okRow.nameZh, 'capture log has Chinese name');
});

test('persisted legacy autoCaptureSkipOneStar migrates to skipCommon and explicit false wins (G.9)', (t) => {
  const h0 = createHarness(t, {});
  const p1 = path.join(h0.dir, 'legacy-true.json');
  fs.writeFileSync(p1, JSON.stringify({
    autoCaptureSkipOneStar: true,
    captureCollection: { totalCaught: 3, shinyCount: 0, fishKingCount: 0, bestRarity: 1, species: ['41008'] },
  }), 'utf8');
  const dec1 = createHarness(t, { stateFile: p1 }).dec;
  assert.equal(dec1.autoCaptureState.skipCommon, true, 'legacy skipOneStar true migrated');
  assert.equal(dec1.autoCaptureState.skipOneStar, true, 'compat output mirror present');
  assert.equal(dec1.getCollectionSummary().bestRarity, 3, 'legacy persisted bestRarity=1 ignored; derived from species catalog');

  const p2 = path.join(h0.dir, 'explicit-false.json');
  fs.writeFileSync(p2, JSON.stringify({ autoCaptureSkipOneStar: true, autoCaptureSkipCommon: false }), 'utf8');
  const dec2 = createHarness(t, { stateFile: p2 }).dec;
  assert.equal(dec2.autoCaptureState.skipCommon, false, 'explicit new key false wins over legacy true');

  dec2.setAutoCapture({ skipOneStar: true });
  assert.equal(dec2.autoCaptureState.skipCommon, true, 'legacy setAutoCapture skipOneStar converted');
  dec2.setAutoCapture({ skipCommon: false, skipOneStar: true });
  assert.equal(dec2.autoCaptureState.skipCommon, false, 'new skipCommon parameter wins over legacy');
});
