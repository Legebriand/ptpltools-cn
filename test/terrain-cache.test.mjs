import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTerrainCache, parseBtid, parseNvdb, defaultTerrainCacheRoot } from '../server/src/terrain-cache.js';
import { createHarness, spawnEntities } from './helpers.mjs';
import { pbVarint, pbMessage, pbBytes } from '../server/src/proto-build.js';
import { parseDeep, pfield, numOf } from '../server/src/deep.js';

// Build VAND v16 tile binary for an array of { verts, polys: [{ indices, kind, flags }] }
function buildVandTile(polys) {
  const verts = [];
  const vIndex = new Map();
  for (const p of polys) for (const v of p.verts) { const k = v.join(','); if (!vIndex.has(k)) { vIndex.set(k, verts.length); verts.push(v); } }
  const nV = verts.length, nP = polys.length;
  const total = 72 + nV * 12 + nP * 32;
  const buf = Buffer.alloc(total);
  buf.write('VAND', 0, 'latin1');
  buf.writeInt32LE(16, 4);
  buf.writeInt32LE(nP, 20);
  buf.writeInt32LE(nV, 24);
  for (let i = 0; i < nV; i++) {
    const o = 72 + i * 12;
    buf.writeFloatLE(verts[i][0], o); buf.writeFloatLE(verts[i][1], o + 4); buf.writeFloatLE(verts[i][2], o + 8);
  }
  const pStart = 72 + nV * 12;
  for (let i = 0; i < nP; i++) {
    const p = polys[i];
    const o = pStart + i * 32;
    for (let e = 0; e < p.verts.length; e++) buf.writeUInt16LE(vIndex.get(p.verts[e].join(',')), o + e * 2);
    buf.writeUInt16LE(p.flags || 0, o + 24);
    buf[o + 27] = p.kind || 0;
    buf[o + 28] = p.indices.length;
  }
  return buf;
}

function buildNvdbFixture(polys, mapId = 10000030) {
  const tiles = polys.length ? [buildVandTile(polys)] : [];
  const tileChunks = tiles.map((t) => { const l = Buffer.alloc(4); l.writeUInt32LE(t.length, 0); return Buffer.concat([l, t, Buffer.alloc(16)]); });
  const tilesBody = Buffer.concat(tileChunks);
  const name = Buffer.from('NavmeshSurface_0', 'latin1');
  const surfaceSize = 24 + tilesBody.length; // nameLen(4)+name(16)+tileCount(4) + tiles
  const secLen = 4 + surfaceSize;
  const sec = Buffer.alloc(secLen);
  sec.writeUInt32LE(surfaceSize, 0);
  sec.writeUInt32LE(name.length, 4);
  name.copy(sec, 8);
  sec.writeUInt32LE(tiles.length, 24);
  tilesBody.copy(sec, 28);
  const hdr = Buffer.alloc(20);
  hdr.write('NVDB', 0, 'latin1');
  hdr.writeUInt32LE(mapId, 4);
  hdr.writeUInt32LE(1, 16); // 1 surface
  return Buffer.concat([hdr, sec]);
}

function buildBtidFixture(pairs, scene = 2, mapId = 10000030) {
  const hdr = Buffer.alloc(24);
  hdr.write('BTID', 0, 'latin1');
  hdr.writeUInt32LE(2, 4); hdr.writeUInt32LE(scene, 8); hdr.writeUInt32LE(mapId, 12);
  hdr.writeUInt32LE(pairs.length ? 1 : 0, 20); // 1 region
  const rh = Buffer.alloc(24);
  rh.writeUInt32LE(pairs.length, 20);
  const cb = Buffer.alloc(pairs.length * 4);
  for (let i = 0; i < pairs.length; i++) { cb.writeInt16LE(pairs[i][0], i * 4); cb.writeInt16LE(pairs[i][1], i * 4 + 2); }
  return Buffer.concat([hdr, rh, cb]);
}

function makeFlatQuad(cx, cz, half, y, kind = 0) {
  const vs = [[cx - half, y, cz - half], [cx + half, y, cz - half], [cx + half, y, cz + half], [cx - half, y, cz + half]];
  return { verts: vs, indices: [0, 1, 2, 3], kind, flags: 1 };
}

test('BTID/NVDB pure parser: tilted plane exact height, higher platform overlay wins, kind!=0 ignored, strict bounds', () => {
  // Tilted plane y = 5 + 0.2x - 0.1z over [-10,10]^2
  const yf = (x, z) => 5 + 0.2 * x - 0.1 * z;
  const tilt = { verts: [[-10, yf(-10, -10), -10], [10, yf(10, -10), -10], [10, yf(10, 10), 10], [-10, yf(-10, 10), 10]], indices: [0, 1, 2, 3], kind: 0, flags: 1 };
  const upper = makeFlatQuad(0, 0, 3, 20, 0);
  const detail = makeFlatQuad(0, 0, 10, 50, 1); // kind=1 detail mesh must be skipped
  const nv = buildNvdbFixture([tilt, upper, detail]);
  const polys = parseNvdb(nv, 0, 10000030);
  assert.equal(polys.length, 2, 'kind=1 detail polygon skipped');

  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tc-unit-'));
  try {
    const nd = path.join(tmp, 'Navmesh', 'Uid_42'); fs.mkdirSync(nd, { recursive: true });
    fs.writeFileSync(path.join(nd, 'navmesh_2_10000030_1.nav'), nv);
    const bd = path.join(tmp, 'BlockTerrainInfo', 'Uid_42'); fs.mkdirSync(bd, { recursive: true });
    // Block cells: gx for x=0 is 416, gz for z=0 is 208; place Cliff at block (416, 208) and OpenArea at (416, 208) & (420, 208)
    fs.writeFileSync(path.join(bd, '2_10000030_Cliff.bin'), buildBtidFixture([[416, 208]]));
    fs.writeFileSync(path.join(bd, '2_10000030_OpenArea.bin'), buildBtidFixture([[416, 208], [420, 208]]));
    const tc = createTerrainCache({ root: tmp, getSceneKey: () => ({ scene: 2, mapId: 10000030 }), getUid: () => '42' });
    assert.ok(Math.abs(tc.groundHeightAt(5, -2) - yf(5, -2)) < 0.01, 'tilted plane height exact');
    assert.ok(Math.abs(tc.groundHeightAt(0, 0) - 20) < 0.001, 'higher platform overlays ground');
    assert.equal(tc.groundHeightAt(100, 100), null, 'outside all polygons returns null');
    assert.equal(tc.regionAt(0, 0).primary, '陡崖', 'Cliff priority beats OpenArea');
    assert.deepEqual(tc.regionAt(0, 0).labels, ['陡崖', '开阔地']);
    assert.equal(tc.regionAt(2.4, 0).primary, '开阔地', 'block gx=420 corresponds to x=(420-416)*0.6=2.4');
    assert.equal(tc.regionAt(100, 100), null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('corrupt BTID/NVDB files never crash terrain service (returns null gracefully)', () => {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tc-bad-'));
  try {
    const nd = path.join(tmp, 'Navmesh', 'Uid_1'); fs.mkdirSync(nd, { recursive: true });
    fs.writeFileSync(path.join(nd, 'navmesh_2_10000030_9.nav'), Buffer.from('NVDB broken'));
    assert.throws(() => parseNvdb(Buffer.from('NVDB broken')));
    assert.throws(() => parseBtid(Buffer.from('XXXX')));
    const tc = createTerrainCache({ root: tmp, getSceneKey: () => ({ scene: 2, mapId: 10000030 }) });
    assert.equal(tc.groundHeightAt(0, 0), null);
    assert.equal(tc.regionAt(0, 0), null);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('real LocalLow cache integration: parses main island navmesh cache and resolves real layers', (t) => {
  const root = defaultTerrainCacheRoot();
  const navRoot = path.join(root, 'Navmesh');
  if (!fs.existsSync(navRoot)) { t.skip('local game cache directory absent'); return; }
  const uidName = fs.readdirSync(navRoot).filter((d) => /^Uid_\d+$/.test(d)).find((d) => fs.readdirSync(path.join(navRoot, d)).some((f) => f.startsWith('navmesh_2_10000030_') && f.endsWith('.nav')));
  if (!uidName) { t.skip('local 2_10000030 navmesh cache absent'); return; }
  const tc = createTerrainCache({ root, getSceneKey: () => ({ scene: 2, mapId: 10000030 }), getUid: () => uidName.slice(4) });
  const y = tc.groundHeightAt(0, 30);
  assert.ok(y !== null && Math.abs(y - 1.2) < 0.08, 'height at (0,30) close to MaaPetit 1.2m, got ' + y);
  const info = tc.info();
  assert.ok(info.polygons > 10000 && info.polygons < 20000, 'polygon count within expected ~11k range (client cache rewrites vary), got ' + info.polygons);
  assert.ok(info.layers.length >= 4, 'most BTID layer files loaded (local cache rewrites can transiently drop a layer file), got ' + info.layers.length);
  // Sample a known OpenArea block cell center and verify region label resolves to Chinese
  // We know earlier MaaPetit found OpenArea at (20.2, -12.3) and (0, 30)
  const reg = tc.regionAt(0, 30);
  assert.ok(reg && reg.primary === '开阔地', 'region label at (0,30) matches MaaPetit OpenArea: ' + JSON.stringify(reg));
});

function f32val(buf, fieldNo) {
  const m = pfield(parseDeep(buf), 6);
  const e = m && m.m ? pfield(m.m, fieldNo) : null;
  return e ? numOf(e) : null;
}
function pbInt32(field, val) {
  let v = BigInt.asUintN(64, BigInt(val));
  const out = [(field << 3) | 0];
  while (v >= 0x80n) { out.push(Number(v & 0x7fn) | 0x80); v >>= 7n; }
  out.push(Number(v));
  return Buffer.from(out);
}
function moveBody(x, y, z, pg, ang = 90000) {
  const fl = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };
  const f6 = Buffer.concat([Buffer.from([0x0d]), fl(x), Buffer.from([0x15]), fl(y), Buffer.from([0x1d]), fl(z), pbInt32(4, ang)]);
  return Buffer.concat([pbMessage(2, [pbVarint(1, Math.floor(x / 0.3 + 832)), pbVarint(2, Math.floor(z / 0.3 + 416))]), pbVarint(3, pg), pbBytes(6, f6)]);
}

test('decoder outbound chop teleport y snaps to NavMesh ground height while restore keeps original y; default isolated null', (t) => {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tc-int-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const nd = path.join(tmp, 'Navmesh', 'Uid_990000001'); fs.mkdirSync(nd, { recursive: true });
  fs.writeFileSync(path.join(nd, 'navmesh_2_10000030_1.nav'), buildNvdbFixture([makeFlatQuad(0, 0, 10, 0.5), makeFlatQuad(50, 0, 30, 4.0)]));

  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const stateFile = path.join(tmp, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerGuid: '1152921505033740001', playerPos: { x: 0, y: 0.5, z: 0 } }), 'utf8');
  const h = createHarness(t, { stateFile, terrainCacheRoot: tmp });
  // Minimal 5001 first (enter scene), then player movement 150 to set real playerPos
  const sceneAll = pbMessage(1, [pbVarint(1, 2), pbVarint(3, 10000030)]);
  h.s2c(5001, pbMessage(1, [sceneAll]));
  assert.equal(h.dec.snapshot().sceneConfigId, 2);
  assert.equal(h.dec.snapshot().sceneId, 10000030);
  assert.equal(h.dec.getTerrainCacheInfo().loaded, true);
  h.c2s(150, moveBody(0, 0.5, 0, 1152921505033740001n));

  spawnEntities(h, [{ guid: 601, configId: 50134, type: 1, x: 40, z: 0 }, { guid: 603, configId: 41002, type: 7, x: 25, z: 0 }]);
  const cr = h.dec.getCreatures().find((c) => String(c.guid) === '603');
  assert.ok(cr && cr.groundY !== null && Math.abs(cr.groundY - 4.0) < 0.01, 'creature groundY from NavMesh: ' + JSON.stringify(cr && cr.groundY));
  assert.ok(typeof cr.heightDiff === 'number' && Math.abs(cr.heightDiff - 3.5) < 0.05, 'heightDiff 4.0-0.5=+3.5, got ' + JSON.stringify(cr.heightDiff));

  const job = h.dec.startChopJob({ teleport: true });
  assert.equal(job.ok, true, 'chop job started: ' + JSON.stringify(job));
  // Advance virtual clock / trigger ticks via packets until outbound 150 sent
  for (let i = 0; i < 200 && !h.injected.some((f) => f.cmdId === 150 && f32val(f.body, 2) > 3); i += 1) t.mock.timers.tick(50);
  const outTp = h.injected.filter((f) => f.cmdId === 150).map((f) => f32val(f.body, 2));
  assert.ok(outTp.some((yy) => Math.abs(yy - 4.15) < 0.05), 'outbound teleport y snapped to terrain 4.0+0.15=4.15: ' + JSON.stringify(outTp));

  h.dec.stopChopJob();
  const allY = h.injected.filter((f) => f.cmdId === 150).map((f) => f32val(f.body, 2));
  assert.ok(allY.some((yy) => Math.abs(yy - 0.5) < 0.05), 'restore origin teleport kept original player y=0.5 (not terrain 4.15), got ' + JSON.stringify(allY));

  // Default harness has terrainCacheRoot null -> null terrain fields
  const hIso = createHarness(t, {});
  spawnEntities(hIso, [{ guid: 602, configId: 41002, type: 7, x: 10, z: 0 }]);
  const cIso = hIso.dec.getCreatures().find((c) => String(c.guid) === '602');
  assert.ok(cIso && cIso.groundY === null && cIso.terrainRegion === null && cIso.heightDiff === null);
});

test('createTerrainCache.basemap merges BTID rows into rects, exports navmesh rings and caches per scene entry', () => {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp-tc-basemap-'));
  try {
    const nv = buildNvdbFixture([makeFlatQuad(0, 0, 2, 10), makeFlatQuad(6, 0, 2, 10)]);
    const nd = path.join(tmp, 'Navmesh', 'Uid_42'); fs.mkdirSync(nd, { recursive: true });
    fs.writeFileSync(path.join(nd, 'navmesh_2_10000030_1.nav'), nv);
    const bd = path.join(tmp, 'BlockTerrainInfo', 'Uid_42'); fs.mkdirSync(bd, { recursive: true });
    fs.writeFileSync(path.join(bd, '2_10000030_OpenArea.bin'), buildBtidFixture([[416, 208], [417, 208], [418, 208], [420, 208]]));
    fs.writeFileSync(path.join(bd, '2_10000030_Beach.bin'), buildBtidFixture([[416, 208]]));
    const tc = createTerrainCache({ root: tmp, getSceneKey: () => ({ scene: 2, mapId: 10000030 }), getUid: () => '42' });
    const bm = tc.basemap();
    assert.equal(bm.key, '2_10000030');
    assert.equal(bm.scene, 2);
    assert.equal(bm.mapId, 10000030);
    assert.equal(bm.nav.length, 2, 'two navmesh polygons exported');
    assert.equal(bm.nav[0].length, 12, 'bbox(4) + 4 vertices x/z(8)');
    assert.deepEqual(bm.bounds, { minX: -2, minZ: -2, maxX: 8, maxZ: 2 }, 'world bbox spans both quads');
    assert.deepEqual(bm.layers.map((l) => l.name), ['OpenArea', 'Beach'], 'paint order puts OpenArea before Beach regardless of file order');
    const openRects = bm.layers[0].rects;
    assert.equal(openRects.length, 2, 'contiguous gx 416..418 merged into one run; gx=420 separate');
    assert.ok(Math.abs(openRects[0][0] - 0) < 1e-6 && Math.abs(openRects[0][2] - 1.8) < 1e-6, 'gx 416..418 maps to world x [0, 1.8) with zero half-cell shift');
    assert.ok(Math.abs(openRects[1][0] - 2.4) < 1e-6 && Math.abs(openRects[1][2] - 0.6) < 1e-6, 'gx=420 maps to world x [2.4, 3.0)');
    assert.equal(tc.regionAt(2.1, 0), null, 'x=2.1 lies in gap cell gx=419 [1.8,2.4), not gx=420');
    assert.equal(tc.regionAt(2.45, 0).primary, '开阔地', 'x=2.45 lies in cell gx=420 [2.4,3.0)');
    assert.equal(tc.basemap(), bm, 'repeated calls return cached payload object for same scene entry');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('getRadar player coords follow live cmd 150 movement reports instead of stale entity-table snapshot', (t) => {
  const tmp = fs.mkdtempSync(path.join(process.cwd(), '.tmp-radar-pos-'));
  t.after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const stateFile = path.join(tmp, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ playerUid: 777, playerGuid: '88001', playerPos: { x: 50, y: 1, z: 50 } }), 'utf8');
  const h = createHarness(t, { stateFile });
  // cmd 10327 entity sync: sets uid=777, stale entity snapshot position (31, 1, 35) and links playerEntityId
  const syncBody = Buffer.concat([
    pbVarint(1, 88001),
    pbMessage(3, [pbVarint(3, 777)]),
    pbMessage(11, [pbMessage(100, [pbMessage(1, [pbVarint(1, 31), pbVarint(2, 1), pbVarint(3, 35)])])]),
  ]);
  h.s2c(10327, syncBody);
  assert.equal(h.dec.getRadar().player.x, 31, 'before any cmd 150 move report, radar falls back to entity snapshot');

  // Real client cmd 150 movement reports update radar immediately despite stale entity row
  h.c2s(150, moveBody(12.5, 1.2, 8.5, 88001n));
  assert.equal(Number(h.dec.getRadar().player.x.toFixed(2)), 12.5, 'first move report updates radar x immediately (not overwritten by pe.x=31)');
  assert.equal(Number(h.dec.getRadar().player.z.toFixed(2)), 8.5, 'first move report updates radar z immediately');
  h.c2s(150, moveBody(25.25, 0.5, -14.75, 88001n));
  assert.equal(Number(h.dec.getRadar().player.x.toFixed(2)), 25.25, 'second move report updates radar x (does not freeze at old spot)');
  assert.equal(Number(h.dec.getRadar().player.z.toFixed(2)), -14.75, 'second move report updates radar z');

  // Facing: inject stale entity yaw=180 via readTransform rot { f2: float32 } and verify PosF.Ang overrides it live
  const f32le = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };
  const rotF2 = Buffer.concat([Buffer.from([0x15]), f32le(180)]);
  const syncWithYaw = Buffer.concat([
    pbVarint(1, 88001),
    pbMessage(3, [pbVarint(3, 777)]),
    pbMessage(11, [pbMessage(100, [
      pbMessage(1, [pbVarint(1, 31), pbVarint(2, 1), pbVarint(3, 35)]),
      pbBytes(2, rotF2),
    ])]),
  ]);
  // Trigger entity transform sync AFTER >15s without move reports so pe.yaw=180 lands in entities
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  t.mock.timers.tick(20000);
  h.s2c(10327, syncWithYaw);
  assert.ok(Math.abs(h.dec.getRadar().player.yaw - 180) < 0.01, 'stale entity yaw=180 used only as fallback when no recent cmd 150');

  h.c2s(150, moveBody(26, 0.5, -10, 88001n, 339576));
  assert.ok(Math.abs(h.dec.getRadar().player.yaw - 339.576) < 1e-6, 'cmd 150 Ang=339576 (milli-degrees) -> yaw 339.576 deg, overriding stale entity yaw 180');
  h.c2s(150, moveBody(28, 0.5, -8, 88001n, 90000));
  assert.ok(Math.abs(h.dec.getRadar().player.yaw - 90) < 1e-6, 'Ang=90000 -> yaw 90 deg east (+x) on subsequent move');
  h.c2s(150, moveBody(30, 0.5, -6, 88001n, -90000));
  assert.ok(Math.abs(h.dec.getRadar().player.yaw - 270) < 1e-6, 'negative Ang=-90000 normalizes to 270 deg');
});
