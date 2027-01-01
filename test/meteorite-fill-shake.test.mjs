import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness, waitFor, fieldNum } from './helpers.mjs';
import { createPage } from '../server/src/page.js';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

const mkH = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shake-fill-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  return createHarness(t, { stateFile });
};
const treeE = (guid, x, z, shakeCountOrNull) => {
  const parts = [pbVarint(1, guid), pbVarint(2, 1), pbVarint(3, 50295), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, x), pbVarint(3, z)])])])];
  if (shakeCountOrNull !== null) parts.push(pbMessage(40, [pbMessage(2, [Buffer.from('0100', 'hex')]), pbVarint(4, shakeCountOrNull)]));
  return Buffer.concat(parts);
};

test('shakeTree candidates strictly require tree_info available_shaking_drop_count > 0 (unknown count excluded)', async (t) => {
  const h = mkH(t);
  h.s2c(5018, Buffer.concat([
    pbMessage(1, [treeE(8001, 1, 0, null)]),
    pbMessage(1, [treeE(8002, 2, 0, 3)]),
    pbMessage(1, [treeE(8003, 3, 0, 0)]),
  ]));
  assert.equal(h.dec.shakeTreeState.candidates, 1, 'only tree with explicit tree_info shake count 3 counted');
  h.dec.setShakeTree({ enabled: true, teleport: false, gatherRangeM: 10, swings: 1 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 992 && fieldNum(f.body, 3) === 1017968191), 3000);
  const f992 = h.injected.find((f) => f && f.cmdId === 992 && fieldNum(f.body, 3) === 1017968191);
  assert.equal(fieldNum(f992.body, 1), 8002, 'shake targets ONLY tree 8002 with confirmed fruits, never 8001 unknown or 8003 empty');
  h.dec.setShakeTree({ enabled: false });
});

test('meteorite dig defaults to all mounds and auto fill-pit sends 914 for 10201 pit and credits on 915', async (t) => {
  const h = mkH(t);
  const mound = Buffer.concat([pbVarint(1, 73001), pbVarint(2, 17), pbVarint(3, 10202), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 3), pbVarint(3, 0)])])])]);
  h.s2c(5018, pbMessage(1, [mound]));
  const pit = Buffer.concat([pbVarint(1, 77001), pbVarint(2, 16), pbVarint(3, 10201), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 3), pbVarint(3, 0)])])])]);
  h.s2c(5018, pbMessage(1, [pit]));
  const r = h.dec.startMeteoriteDig({ teleport: false, gatherRangeM: 10, fillPit: true, fillProtocolVerified: true });
  assert.equal(r.ok, true, JSON.stringify(r));
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 914 && fieldNum(f.body, 2) === 73001), 3000);
  assert.equal(h.injected.filter((f) => f && f.cmdId === 914 && fieldNum(f.body, 2) === 77001).length, 0, 'fill 914 only after dig ack/completion');
  h.s2c(915, Buffer.alloc(0));
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 914 && fieldNum(f.body, 2) === 77001), 3000);
  assert.equal(h.injected.some((f) => f && f.cmdId === 912), false, 'NEVER uses item-consuming bury 912 for filling');
  h.s2c(915, Buffer.alloc(0));
  await waitFor(() => (h.dec.autoMeteoriteState.pitsFilled || 0) >= 1, 3000);
  assert.equal(h.dec.autoMeteoriteState.pitsFilled, 1, 'fill confirmed by 915 increments pitsFilled');
});

test('meteorite card UI drops max-ores input, adds auto fill-pit checkbox, routes default maxTargets=0', async (t) => {
  let receivedOpts = null;
  const page = await createPage({
    relay: {
      counters: {}, fastTravelState: { points: [] },
      startMeteoriteDig: (o) => { receivedOpts = o; return { ok: true }; },
      autoMeteoriteState: { active: false },
      setMeteoriteFillPit: (v) => ({ fillPit: v }),
    },
    decoder: null, host: '127.0.0.1', port: 0,
  });
  t.after(() => new Promise((resolve) => { if (page.server.closeAllConnections) page.server.closeAllConnections(); page.server.close(() => resolve()); }));
  const base = 'http://127.0.0.1:' + page.port;
  const html = await (await fetch(base + '/')).text();
  assert.equal(html.includes('meteoriteMaxOres'), false, 'meteorite max-ores input removed');
  assert.ok(html.includes("id='meteoriteFillPit'"), 'auto fill-pit checkbox present');
  const resp = await fetch(base + '/api/meteorite/all', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ teleport: true, fillPit: true }) });
  assert.equal(resp.status, 200);
  assert.equal(receivedOpts.maxTargets, 0, 'omitted max_ores defaults to 0 (dig all)');
  assert.equal(receivedOpts.fillPit, true);
  const r2 = await fetch(base + '/api/meteorite/fill-pit', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fillPit: false }) });
  assert.equal((await r2.json()).meteorite.fillPit, false);
});

test('by default fillPit does NOT fire unverified 914 on 10201 and exposes honest calibration fillNote', async (t) => {
  const h = mkH(t);
  const mound = Buffer.concat([pbVarint(1, 74001), pbVarint(2, 17), pbVarint(3, 10202), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 3), pbVarint(3, 0)])])])]);
  const pit = Buffer.concat([pbVarint(1, 78001), pbVarint(2, 16), pbVarint(3, 10201), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 3), pbVarint(3, 0)])])])]);
  h.s2c(5018, pbMessage(1, [mound]));
  h.s2c(5018, pbMessage(1, [pit]));
  h.dec.startMeteoriteDig({ teleport: false, gatherRangeM: 10, fillPit: true });
  assert.equal(h.dec.autoMeteoriteState.fillPit, true);
  assert.ok(h.dec.autoMeteoriteState.fillNote.includes('待校准'), 'UI note warns protocol unverified instead of reporting fake fills');
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 914 && fieldNum(f.body, 2) === 74001), 3000);
  h.s2c(915, Buffer.alloc(0));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(h.injected.some((f) => f && f.cmdId === 914 && fieldNum(f.body, 2) === 78001), false, 'no fake 914 sent to 10201 pit while protocol unverified');
  assert.equal(h.dec.autoMeteoriteState.pitsFilled, 0, 'no fake pitsFilled counted');
});
