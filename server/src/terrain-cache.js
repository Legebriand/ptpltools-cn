// Read-only parser & spatial index for client LocalLow terrain caches
// (BlockTerrainInfo BTID v2 layer cells + Navmesh NVDB / VAND v16 navmesh polygons).
// Grounded in the formats verified in MaaPetit agent/navigation/game_cache.py.
// Never writes to game directories, never touches game memory.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const BTID_MAGIC = 'BTID';
const BTID_VERSION = 2;
const BTID_HEADER_BYTES = 24;
const BTID_REGION_HEADER_BYTES = 24;
const NVDB_MAGIC = 'NVDB';
const VAND_MAGIC = 'VAND';
const NVDB_TILE_VERSION = 16;
const NVDB_HEADER_BYTES = 20;
const VAND_HEADER_BYTES = 72;
const NVDB_TILE_TRAILER_BYTES = 16;
const NVDB_POLYGON_BYTES = 32;
const NVDB_VERTEX_BYTES = 12;
const MAX_EDGES = 6, MIN_EDGES = 3;

// WorldGrid defaults from client BTID layout (MaaPetit WorldGrid):
const METERS_PER_CELL = 0.6;
const ORIGIN_GX = 416.0;
const ORIGIN_GZ = 208.0;

export const TERRAIN_LAYER_ZH = {
  Beach: '沙滩',
  Cliff: '陡崖',
  Farmland: '农田',
  Fishing: '钓鱼区',
  OpenArea: '开阔地',
  RiverBank: '河岸',
  SeaCatchingArea: '赶海海面',
};
// Specific terrain labels first when multiple layers overlap a block cell.
const LAYER_PRIORITY = ['Cliff', 'SeaCatchingArea', 'RiverBank', 'Beach', 'Farmland', 'Fishing', 'OpenArea'];

export function defaultTerrainCacheRoot() {
  if (process.env.MAAPETIT_GAME_CACHE_ROOT) return process.env.MAAPETIT_GAME_CACHE_ROOT;
  return path.join(os.homedir(), 'AppData', 'LocalLow', 'miHoYo', '星布谷地');
}

export function parseBtid(data, expected = null) {
  if (!Buffer.isBuffer(data) || data.length < BTID_HEADER_BYTES) throw new Error('BTID header truncated');
  if (data.subarray(0, 4).toString('latin1') !== BTID_MAGIC) throw new Error('BTID bad magic');
  const version = data.readUInt32LE(4);
  const scene = data.readUInt32LE(8);
  const mapId = data.readUInt32LE(12);
  const regions = data.readUInt32LE(20);
  if (version !== BTID_VERSION) throw new Error('Unsupported BTID version: ' + version);
  if (expected && (scene !== Number(expected.scene) || mapId !== Number(expected.mapId))) throw new Error('BTID key mismatch: ' + scene + '_' + mapId);
  if (regions > Math.floor((data.length - BTID_HEADER_BYTES) / BTID_REGION_HEADER_BYTES)) throw new Error('BTID region headers truncated');
  let offset = BTID_HEADER_BYTES;
  const cells = [];
  for (let r = 0; r < regions; r += 1) {
    if (offset + BTID_REGION_HEADER_BYTES > data.length) throw new Error('BTID region header truncated');
    const count = data.readUInt32LE(offset + 20);
    offset += BTID_REGION_HEADER_BYTES;
    if (count > Math.floor((data.length - offset) / 4)) throw new Error('BTID cells truncated');
    for (let i = 0; i < count; i += 1) {
      cells.push([data.readInt16LE(offset + i * 4), data.readInt16LE(offset + i * 4 + 2)]);
    }
    offset += count * 4;
  }
  if (offset !== data.length) throw new Error('BTID trailing bytes: ' + (data.length - offset));
  return cells;
}

// Solve 3x3 linear system M * v = rhs via Gaussian elimination with partial pivoting.
function solve3x3(m, rhs) {
  const a = [0, 1, 2].map((i) => [m[i][0], m[i][1], m[i][2], rhs[i]]);
  for (let col = 0; col < 3; col += 1) {
    let piv = col;
    for (let r = col + 1; r < 3; r += 1) if (Math.abs(a[r][col]) > Math.abs(a[piv][col])) piv = r;
    if (Math.abs(a[piv][col]) < 1e-12) return null;
    if (piv !== col) { const t = a[col]; a[col] = a[piv]; a[piv] = t; }
    const div = a[col][col];
    for (let k = col; k < 4; k += 1) a[col][k] /= div;
    for (let r = 0; r < 3; r += 1) {
      if (r === col) continue;
      const f = a[r][col];
      for (let k = col; k < 4; k += 1) a[r][k] -= f * a[col][k];
    }
  }
  return [a[0][3], a[1][3], a[2][3]];
}

function fitPlane(verts) {
  // Least squares y = a*x + b*z + c (3x3 normal equations, same surface as lstsq).
  let sxx = 0, sxz = 0, szz = 0, sx = 0, sz = 0, n = 0;
  let sxy = 0, szy = 0, sy = 0, minY = Infinity, maxY = -Infinity;
  for (const v of verts) {
    const x = v[0], y = v[1], z = v[2];
    sxx += x * x; sxz += x * z; szz += z * z; sx += x; sz += z; n += 1;
    sxy += x * y; szy += z * y; sy += y;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const sol = solve3x3([[sxx, sxz, sx], [sxz, szz, sz], [sx, sz, n]], [sxy, szy, sy]);
  const coeff = sol && sol.every(Number.isFinite) ? sol : [0, 0, sy / Math.max(1, n)];
  return { coeff, minY, maxY };
}

export function parseNvdb(data, surface = 0, expectedMapId = null) {
  if (!Buffer.isBuffer(data) || data.length < NVDB_HEADER_BYTES) throw new Error('NVDB header truncated');
  if (data.subarray(0, 4).toString('latin1') !== NVDB_MAGIC) throw new Error('NVDB bad magic');
  const mapId = data.readUInt32LE(4);
  const surfaceCount = data.readUInt32LE(16);
  if (surface < 0 || surface >= surfaceCount) throw new Error('NVDB surface index out of range');
  if (expectedMapId !== null && expectedMapId !== undefined && mapId !== Number(expectedMapId)) throw new Error('NVDB map_id mismatch');

  let offset = NVDB_HEADER_BYTES;
  for (let idx = 0; idx <= surface; idx += 1) {
    if (offset + 8 > data.length) throw new Error('NVDB surface header truncated');
    const surfaceSize = data.readUInt32LE(offset);
    const nameLen = data.readUInt32LE(offset + 4);
    const end = offset + 4 + surfaceSize;
    const nameStart = offset + 8;
    const nameEnd = nameStart + nameLen;
    if (end > data.length || nameEnd + 4 > end) throw new Error('NVDB surface truncated');
    const tileCount = data.readUInt32LE(nameEnd);
    let cursor = nameEnd + 4;
    offset = end;
    if (idx < surface) continue;

    const polygons = [];
    for (let t = 0; t < tileCount; t += 1) {
      if (cursor + 4 > end) throw new Error('NVDB tile length field truncated');
      const length = data.readUInt32LE(cursor);
      const start = cursor + 4;
      const tileEnd = start + length;
      const nextCursor = tileEnd + NVDB_TILE_TRAILER_BYTES;
      if (length < VAND_HEADER_BYTES || nextCursor > end) throw new Error('NVDB tile truncated');
      if (data.subarray(start, start + 4).toString('latin1') !== VAND_MAGIC) throw new Error('NVDB tile not VAND');
      const tileVer = data.readInt32LE(start + 4);
      if (tileVer !== NVDB_TILE_VERSION) throw new Error('Unsupported VAND tile version: ' + tileVer);
      const polyCount = data.readInt32LE(start + 20);
      const vertCount = data.readInt32LE(start + 24);
      if (polyCount < 0 || vertCount < 0) throw new Error('Negative VAND counts');
      const vertsStart = start + VAND_HEADER_BYTES;
      const polyStart = vertsStart + vertCount * NVDB_VERTEX_BYTES;
      if (polyStart + polyCount * NVDB_POLYGON_BYTES > tileEnd) throw new Error('VAND arrays truncated');
      const verts = new Array(vertCount);
      for (let v = 0; v < vertCount; v += 1) {
        const vo = vertsStart + v * NVDB_VERTEX_BYTES;
        verts[v] = [data.readFloatLE(vo), data.readFloatLE(vo + 4), data.readFloatLE(vo + 8)];
      }
      for (let p = 0; p < polyCount; p += 1) {
        const po = polyStart + p * NVDB_POLYGON_BYTES;
        const kind = data[po + 27];
        if (kind !== 0) continue;
        const edges = data[po + 28];
        if (edges < MIN_EDGES || edges > MAX_EDGES) throw new Error('Invalid polygon edge count: ' + edges);
        const flags = data.readUInt16LE(po + 24);
        const pv = [];
        for (let e = 0; e < edges; e += 1) {
          const idx = data.readUInt16LE(po + e * 2);
          if (idx >= vertCount) throw new Error('Vertex index out of bounds');
          pv.push(verts[idx]);
        }
        let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, sumY = 0;
        for (const v of pv) {
          if (!Number.isFinite(v[0]) || !Number.isFinite(v[1]) || !Number.isFinite(v[2])) { minX = NaN; break; }
          if (v[0] < minX) minX = v[0];
          if (v[0] > maxX) maxX = v[0];
          if (v[2] < minZ) minZ = v[2];
          if (v[2] > maxZ) maxZ = v[2];
          sumY += v[1];
        }
        if (!Number.isFinite(minX)) continue;
        const { coeff, minY, maxY } = fitPlane(pv);
        polygons.push({ vertices: pv, flags, minX, maxX, minZ, maxZ, meanY: sumY / edges, minY, maxY, coeff });
      }
      cursor = nextCursor;
    }
    return polygons;
  }
  throw new Error('NVDB missing requested surface');
}

function pointInPolygonXZ(x, z, verts) {
  let inside = false;
  let j = verts.length - 1;
  for (let i = 0; i < verts.length; i += 1) {
    const xi = verts[i][0], zi = verts[i][2];
    const xj = verts[j][0], zj = verts[j][2];
    if ((zi > z) !== (zj > z)) {
      const xCross = ((xj - xi) * (z - zi)) / (zj - zi) + xi;
      if (x < xCross) inside = !inside;
    }
    j = i;
  }
  return inside;
}

const BUCKET_M = 6;
const bucketKey = (bx, bz) => bx * 100000 + bz;

export class TerrainMap {
  constructor({ scene, mapId, polygons, layerCells }) {
    this.scene = scene;
    this.mapId = mapId;
    this.polygons = polygons;
    this.layerCells = layerCells || {}; // layerName -> Set<number> key(gx, gz)
    this.buckets = new Map();
    this.stamps = new Int32Array(polygons.length);
    this.queryStamp = 1;
    for (let i = 0; i < polygons.length; i += 1) {
      const p = polygons[i];
      const bx0 = Math.floor(p.minX / BUCKET_M), bx1 = Math.floor(p.maxX / BUCKET_M);
      const bz0 = Math.floor(p.minZ / BUCKET_M), bz1 = Math.floor(p.maxZ / BUCKET_M);
      for (let bx = bx0; bx <= bx1; bx += 1) {
        for (let bz = bz0; bz <= bz1; bz += 1) {
          const k = bucketKey(bx, bz);
          let list = this.buckets.get(k);
          if (!list) { list = []; this.buckets.set(k, list); }
          list.push(i);
        }
      }
    }
  }

  // Highest containing surface plane height (MaaPetit overlays ascending mean_y).
  sampleGround(x, z) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    const list = this.buckets.get(bucketKey(Math.floor(x / BUCKET_M), Math.floor(z / BUCKET_M)));
    if (!list || !list.length) return null;
    this.queryStamp += 1;
    if (this.queryStamp > 2000000000) { this.stamps.fill(0); this.queryStamp = 1; }
    const st = this.queryStamp;
    let bestY = null, bestFlags = 0;
    for (let n = 0; n < list.length; n += 1) {
      const idx = list[n];
      if (this.stamps[idx] === st) continue;
      this.stamps[idx] = st;
      const p = this.polygons[idx];
      if (x < p.minX || x > p.maxX || z < p.minZ || z > p.maxZ) continue;
      if (!pointInPolygonXZ(x, z, p.vertices)) continue;
      const rawY = p.coeff[0] * x + p.coeff[1] * z + p.coeff[2];
      let y = rawY;
      if (y < p.minY) y = p.minY;
      if (y > p.maxY) y = p.maxY;
      if (bestY === null || y > bestY) { bestY = y; bestFlags = p.flags; }
    }
    return bestY === null ? null : { y: bestY, flags: bestFlags };
  }

  layersAt(x, z) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) return [];
    // MaaPetit continuous_cell_index: floor on left-closed [gx, gx+1) intervals.
    const gx = Math.floor(x / METERS_PER_CELL + ORIGIN_GX);
    const gz = Math.floor(z / METERS_PER_CELL + ORIGIN_GZ);
    const k = gx * 100000 + gz;
    const out = [];
    for (const [name, set] of Object.entries(this.layerCells)) if (set.has(k)) out.push(name);
    return out;
  }

  regionAt(x, z) {
    const names = this.layersAt(x, z);
    if (!names.length) return null;
    let primaryName = null;
    for (const pref of LAYER_PRIORITY) if (names.includes(pref)) { primaryName = pref; break; }
    const labels = LAYER_PRIORITY.filter((n) => names.includes(n)).map((n) => TERRAIN_LAYER_ZH[n] || n);
    const primary = primaryName ? (TERRAIN_LAYER_ZH[primaryName] || primaryName) : labels[0];
    return { primary, labels };
  }

  info() {
    return { scene: this.scene, mapId: this.mapId, polygons: this.polygons.length, layers: Object.keys(this.layerCells) };
  }
}

const UID_RE = /^Uid_(\d+)$/;
const NAV_RE = /^navmesh_(\d+)_(\d+)_(-?\d+)\.nav$/i;
const BTID_RE = /^(\d+)_(\d+)_(.+)\.bin$/;

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}
function statMtime(file) {
  try { const st = fs.statSync(file); return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null; } catch { return null; }
}

const BASEMAP_LAYER_PAINT_ORDER = ['SeaCatchingArea', 'Fishing', 'OpenArea', 'Farmland', 'RiverBank', 'Beach', 'Cliff'];

function round05(v) { return Math.round(v * 20) / 20; }
function round2(v) { return Math.round(v * 100) / 100; }

// Convert a scene's parsed BTID layer cells and Navmesh polygons into a compact 2D map payload.
// Layer rects are row-run merged horizontal strips [x0, z0, w, h] in world meters.
// Navmesh entries are [minX, minZ, maxX, maxZ, x0, z0, x1, z1, ...] for O(1) bbox culling.
function buildBasemapPayload(entry) {
  const map = entry.map;
  const layers = [];
  const byName = new Map();
  const paintAll = BASEMAP_LAYER_PAINT_ORDER.concat(Object.keys(map.layerCells || {}).filter((n) => !BASEMAP_LAYER_PAINT_ORDER.includes(n)));
  for (const name of paintAll) {
    const set = map.layerCells ? map.layerCells[name] : null;
    if (!set || !set.size) continue;
    const rows = new Map();
    for (const k of set) {
      const gx = Math.floor(k / 100000);
      const gz = k - gx * 100000;
      let arr = rows.get(gz);
      if (!arr) { arr = []; rows.set(gz, arr); }
      arr.push(gx);
    }
    const rects = [];
    const sortedRows = Array.from(rows.keys()).sort((a, b) => a - b);
    for (const gz of sortedRows) {
      const gxs = rows.get(gz).sort((a, b) => a - b);
      let start = gxs[0], prev = gxs[0];
      for (let i = 1; i <= gxs.length; i += 1) {
        const cur = gxs[i];
        if (i < gxs.length && cur === prev + 1) { prev = cur; continue; }
        // Left-closed cell [gx, gx+1) maps to world x in [(gx-ORIGIN_GX)*0.6, (gx+1-ORIGIN_GX)*0.6).
        const x0 = (start - ORIGIN_GX) * METERS_PER_CELL;
        const z0 = (gz - ORIGIN_GZ) * METERS_PER_CELL;
        rects.push([round2(x0), round2(z0), round2((prev - start + 1) * METERS_PER_CELL), METERS_PER_CELL]);
        if (i < gxs.length) { start = cur; prev = cur; }
      }
    }
    const item = { name, rects };
    byName.set(name, item);
  }
  for (const name of paintAll) if (byName.has(name)) layers.push(byName.get(name));

  const nav = new Array(map.polygons.length);
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < map.polygons.length; i += 1) {
    const p = map.polygons[i];
    if (p.minX < minX) minX = p.minX;
    if (p.minZ < minZ) minZ = p.minZ;
    if (p.maxX > maxX) maxX = p.maxX;
    if (p.maxZ > maxZ) maxZ = p.maxZ;
    const flat = [round05(p.minX), round05(p.minZ), round05(p.maxX), round05(p.maxZ)];
    for (const v of p.vertices) { flat.push(round05(v[0]), round05(v[2])); }
    nav[i] = flat;
  }
  let bounds = null;
  if (Number.isFinite(minX)) bounds = { minX: round05(minX), minZ: round05(minZ), maxX: round05(maxX), maxZ: round05(maxZ) };
  else {
    let a0 = Infinity, b0 = Infinity, a1 = -Infinity, b1 = -Infinity;
    for (const l of layers) for (const r of l.rects) {
      if (r[0] < a0) a0 = r[0]; if (r[1] < b0) b0 = r[1];
      if (r[0] + r[2] > a1) a1 = r[0] + r[2]; if (r[1] + r[3] > b1) b1 = r[1] + r[3];
    }
    if (Number.isFinite(a0)) bounds = { minX: round2(a0), minZ: round2(b0), maxX: round2(a1), maxZ: round2(b1) };
  }
  return { key: entry.key, scene: map.scene, mapId: map.mapId, bounds, nav, layers };
}

export function createTerrainCache(options = {}) {
  const root = options.root === null ? null : (options.root || defaultTerrainCacheRoot());
  const getSceneKey = typeof options.getSceneKey === 'function' ? options.getSceneKey : () => ({});
  const getUid = typeof options.getUid === 'function' ? options.getUid : () => null;
  const surface = Number.isInteger(options.surface) ? options.surface : 0;
  const entriesCache = new Map(); // key -> { navPath, btidPaths, mtimeMs, size, loadedAt, map }
  const recheckMs = Number.isFinite(options.recheckMs) ? options.recheckMs : 5000;
  let lastScanAt = 0;
  let lastScanKey = '';
  let currentEntry = null;

  function findSetForKey(scene, mapId) {
    if (!root) return null;
    const now = Date.now();
    const wantUid = getUid() ? String(getUid()) : null;
    const cacheId = (wantUid || '*') + ':' + String(scene || '') + ':' + String(mapId || '');
    if (now - lastScanAt < recheckMs && cacheId === lastScanKey) return currentEntry;
    lastScanAt = now;
    lastScanKey = cacheId;

    // Enumerate candidate sets grouped by (uid, scene, map_id)
    const navByKey = new Map(); // groupKey -> { file, mtimeMs, size }
    const btidByKey = new Map(); // groupKey -> { scene, mapId, uid, layers: { name: file } }
    const navRoot = path.join(root, 'Navmesh');
    const btidRoot = path.join(root, 'BlockTerrainInfo');
    const uidDirs = new Set();
    for (const d of safeReaddir(navRoot)) if (UID_RE.test(d)) uidDirs.add(d);
    for (const d of safeReaddir(btidRoot)) if (UID_RE.test(d)) uidDirs.add(d);

    for (const ud of uidDirs) {
      const uidStr = UID_RE.exec(ud)[1];
      const nd = path.join(navRoot, ud);
      for (const f of safeReaddir(nd)) {
        const m = NAV_RE.exec(f);
        if (!m) continue;
        const sc = Number(m[1]), mp = Number(m[2]);
        const st = statMtime(path.join(nd, f));
        if (!st) continue;
        const gk = uidStr + ':' + sc + ':' + mp;
        const prev = navByKey.get(gk);
        if (!prev || st.mtimeMs > prev.mtimeMs) navByKey.set(gk, { file: path.join(nd, f), mtimeMs: st.mtimeMs, size: st.size, uid: uidStr, scene: sc, mapId: mp });
      }
      const bd = path.join(btidRoot, ud);
      for (const f of safeReaddir(bd)) {
        const m = BTID_RE.exec(f);
        if (!m) continue;
        const sc = Number(m[1]), mp = Number(m[2]);
        const stem = f.slice(0, -4);
        const layer = stem.slice(String(sc + '_' + mp + '_').length);
        const gk = uidStr + ':' + sc + ':' + mp;
        let rec = btidByKey.get(gk);
        if (!rec) { rec = { uid: uidStr, scene: sc, mapId: mp, layers: {} }; btidByKey.set(gk, rec); }
        rec.layers[layer] = path.join(bd, f);
      }
    }

    const groupKeys = new Set([...navByKey.keys(), ...btidByKey.keys()]);
    const candidates = [];
    for (const gk of groupKeys) {
      const nav = navByKey.get(gk) || null;
      const bt = btidByKey.get(gk) || null;
      const sc = nav ? nav.scene : bt.scene;
      const mp = nav ? nav.mapId : bt.mapId;
      const uid = nav ? nav.uid : bt.uid;
      let score = 0;
      // Prefer explicit scene + mapId match; fallback map_id-only match.
      if (mapId !== null && mapId !== undefined && mp === Number(mapId)) score += 100;
      if (scene !== null && scene !== undefined && sc === Number(scene)) score += 40;
      if (score === 0) continue;
      if (wantUid && uid === wantUid) score += 30;
      const layersCount = bt ? Object.keys(bt.layers).length : 0;
      if (nav) score += 10;
      candidates.push({ score, layersCount, mtimeMs: nav ? nav.mtimeMs : 0, uid, scene: sc, mapId: mp, nav, bt });
    }
    candidates.sort((a, b) => b.score - a.score || b.layersCount - a.layersCount || b.mtimeMs - a.mtimeMs);
    if (!candidates.length) { currentEntry = null; return null; }

    const best = candidates[0];
    const btidPaths = best.bt ? best.bt.layers : {};
    const navFile = best.nav ? best.nav.file : null;
    const navMtime = best.nav ? best.nav.mtimeMs : 0;
    const navSize = best.nav ? best.nav.size : 0;
    const cacheKey = best.uid + ':' + best.scene + ':' + best.mapId + ':' + surface;
    const prev = entriesCache.get(cacheKey);
    if (prev && prev.navFile === navFile && prev.navMtime === navMtime && prev.navSize === navSize) {
      currentEntry = prev;
      return currentEntry;
    }
    try {
      const navBuf = navFile ? fs.readFileSync(navFile) : null;
      const polygons = navBuf ? parseNvdb(navBuf, surface, best.mapId) : [];
      const layerCells = {};
      for (const [lname, lfile] of Object.entries(btidPaths)) {
        try {
          const cells = parseBtid(fs.readFileSync(lfile), { scene: best.scene, mapId: best.mapId });
          const set = new Set();
          for (const [gx, gz] of cells) set.add(gx * 100000 + gz);
          layerCells[lname] = set;
        } catch { /* skip damaged layer file */ }
      }
      const map = new TerrainMap({ scene: best.scene, mapId: best.mapId, polygons, layerCells });
      const entry = { key: best.scene + '_' + best.mapId, uid: best.uid, navFile, navMtime, navSize, loadedAt: Date.now(), map };
      entriesCache.set(cacheKey, entry);
      if (entriesCache.size > 16) entriesCache.delete(entriesCache.keys().next().value);
      currentEntry = entry;
      return currentEntry;
    } catch {
      currentEntry = null;
      return null;
    }
  }

  return {
    isEnabled: () => root !== null,
    root: () => root,
    groundHeightAt(x, z) {
      if (!root) return null;
      try {
        const key = getSceneKey() || {};
        const entry = findSetForKey(key.scene ?? null, key.mapId ?? null);
        if (!entry || !entry.map) return null;
        const hit = entry.map.sampleGround(Number(x), Number(z));
        return hit ? hit.y : null;
      } catch { return null; }
    },
    regionAt(x, z) {
      if (!root) return null;
      try {
        const key = getSceneKey() || {};
        const entry = findSetForKey(key.scene ?? null, key.mapId ?? null);
        if (!entry || !entry.map) return null;
        return entry.map.regionAt(Number(x), Number(z));
      } catch { return null; }
    },
    basemap() {
      const empty = { key: null, scene: null, mapId: null, bounds: null, nav: [], layers: [] };
      if (!root) return empty;
      try {
        const k = getSceneKey() || {};
        const entry = findSetForKey(k.scene ?? null, k.mapId ?? null);
        if (!entry || !entry.map) return empty;
        if (!entry.basemapData) entry.basemapData = buildBasemapPayload(entry);
        return entry.basemapData;
      } catch { return empty; }
    },
    info() {
      const k = getSceneKey() || {};
      let e = currentEntry;
      if (root) {
        try { e = findSetForKey(k.scene ?? null, k.mapId ?? null); } catch { /* keep currentEntry */ }
      }
      return { enabled: root !== null, loaded: !!e, key: e ? e.key : null, uid: e ? e.uid : null, currentScene: k.scene ?? null, currentMapId: k.mapId ?? null, polygons: e && e.map ? e.map.polygons.length : 0, layers: e && e.map ? Object.keys(e.map.layerCells) : [] };
    },
  };
}
