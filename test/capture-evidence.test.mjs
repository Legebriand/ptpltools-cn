import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, spawnEntities, learnCaptureTemplate } from './helpers.mjs';
import { pbVarint, pbBytes } from '../server/src/proto-build.js';

function readEvidenceLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('confirmed auto capture writes JSONL evidence with raw entityFields and 364 reward fields', (t) => {
  const evFile = path.join(createHarness(t, {}).dir, 'ev.jsonl');
  const h = createHarness(t, { evidenceFile: evFile });
  learnCaptureTemplate(h);
  spawnEntities(h, [{ guid: 501, configId: 41008, sizeScale: 60, f61Raw: 3, colorId: 5, x: 10, z: 10 }]);
  h.dec.setAutoCapture({ enabled: true, priority: 'rarest', governorMs: 45 });
  spawnEntities(h, [{ guid: 599, configId: 41003, sizeScale: 1, x: 900, z: 900 }]);
  h.s2c(364, Buffer.concat([pbVarint(1, 41008), pbVarint(2, 0), pbVarint(3, 1), pbVarint(4, 3), pbVarint(5, 7777), pbVarint(6, 0)]));

  const rows = readEvidenceLines(evFile);
  assert.equal(rows.length, 1, 'exactly one evidence line for one confirmed capture');
  const r = rows[0];
  assert.equal(r.source, 'capture-confirmed');
  assert.equal(r.configId, 41008);
  assert.equal(r.rarity, 3, 'species rarity from catalog');
  assert.equal(r.sizeScale, 60);
  assert.equal(r.sizeStar, 3);
  assert.equal(r.isFishKing, true);
  assert.equal(r.f61, 3, 'raw f61 value captured');
  assert.ok(r.entityFields && r.entityFields['20'] === 60 && r.entityFields['61'] === 3);
  assert.ok(r.reward && r.reward.starLevel === 3 && r.reward.itemGuid === '7777');
  assert.equal(r.colorId, 5);
  assert.equal(h.dec.snapshot().evidenceWriteErrors || 0, 0);
});

test('manual 364 catch after 5017 removal correlates removed entity snapshot; non-creature 364 ignored', (t) => {
  const evFile = path.join(createHarness(t, {}).dir, 'manual-ev.jsonl');
  const h = createHarness(t, { evidenceFile: evFile });
  spawnEntities(h, [{ guid: 601, configId: 41003, sizeScale: 25, f61Raw: 1, x: 5, z: 5 }]);
  const packed601 = pbVarint(1, 601).subarray(1);
  h.s2c(5017, pbBytes(1, packed601));
  assert.equal(h.dec.getCreatures().length, 0, 'entity removed by 5017');
  h.s2c(364, Buffer.concat([pbVarint(1, 41003), pbVarint(4, 2), pbVarint(5, 8888), pbVarint(6, 0)]));
  h.s2c(364, Buffer.concat([pbVarint(1, 2010027), pbVarint(4, 1), pbVarint(5, 9999)]));

  const rows = readEvidenceLines(evFile);
  assert.equal(rows.length, 1, 'only creature 364 written: ' + JSON.stringify(rows));
  const r = rows[0];
  assert.equal(r.source, 'manual-364');
  assert.equal(r.configId, 41003);
  assert.equal(r.rarity, 2);
  assert.equal(r.sizeScale, 25);
  assert.equal(r.sizeStar, 2, 'sizeScale 25 <= 52 -> 2 stars');
  assert.equal(r.f61, 1);
  assert.equal(r.isFishKing, true);
  assert.ok(r.reward && r.reward.starLevel === 2 && r.reward.itemGuid === '8888');
});

test('evidenceFile: null disables file writes; captureLog persists via flush across reload (capped at 100)', (t) => {
  const h = createHarness(t, { evidenceFile: null });
  h.s2c(364, Buffer.concat([pbVarint(1, 41003), pbVarint(4, 2)]));
  assert.equal(h.dec.snapshot().evidenceWriteErrors || 0, 0);

  const h0 = createHarness(t, {});
  const stateFile = path.join(h0.dir, 'persist-log.json');
  const ev2 = path.join(h0.dir, 'ev2.jsonl');
  const h1 = createHarness(t, { stateFile, evidenceFile: ev2 });
  learnCaptureTemplate(h1);
  for (let round = 0; round < 3; round += 1) {
    const guid = 700 + round;
    spawnEntities(h1, [{ guid, configId: 41003, sizeScale: 10, x: 10 + round, z: 10 }]);
    h1.dec.setAutoCapture({ enabled: true, priority: 'nearest', governorMs: 45 });
    spawnEntities(h1, [{ guid: 800 + round, configId: 41003, sizeScale: 1, x: 900, z: 900 }]);
    h1.s2c(364, Buffer.concat([pbVarint(1, 41003), pbVarint(4, 2), pbVarint(5, 9000 + round)]));
    h1.dec.setAutoCapture({ enabled: false });
  }
  h1.dec.flush();
  assert.ok(fs.existsSync(stateFile));
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.ok(Array.isArray(saved.captureLog) && saved.captureLog.length <= 100, 'captureLog persisted in state-cache');
  assert.ok(saved.captureLog.length >= 1, 'at least one captureLog row persisted');
  const reloaded = createHarness(t, { stateFile }).dec;
  assert.equal(reloaded.getCaptureLog().length, saved.captureLog.length, 'captureLog restored on load');
});
