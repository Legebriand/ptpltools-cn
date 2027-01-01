// Game traffic decoder: KCP -> frame -> protobuf, feeding the relay status
// counters, the local map page and the auto capture / auto eat features.
//
// Wire format recovered from GameAssembly.dll:
//   F0DEC767047ED33D.B4770E924BF877E8  (parse frame from span)
//   BD61BA4E647DFE93.E84417B4782BA310  (parse frame head)
//
//   offset 0   u16le  0x6745              head magic ("45 67")
//   offset 2   u16be  cmdId
//   offset 4   u16be  headLen
//   offset 6   u32be  bodyLen
//   offset 10  head    Proto.PacketHead (protobuf), headLen bytes
//   +headLen   body    proto message for cmdId, bodyLen bytes
//   last 2     u16le  0xab89              end magic ("89 AB")
//
// Total frame size = 12 + headLen + bodyLen.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { KcpStream } from './kcp.js';
import { decodeMessage, summarize } from './proto.js';
import { parseDeep, pfield, pfields, numOf, readTransform, readVarintBig, varintBigOf } from './deep.js';
import { buildFrame, buildHead, pbVarint, pbMessage, pbBytes, writeVarint } from './proto-build.js';
import { itemInfo, creatureInfo, foodInfo, foodInfoByRecipeId, ingredientInfo, parseIngredientSlots, ingredientMatchesSlot, nameZhOf, npcNameZhOf } from './catalog.js';
import { detectRegion, getRegion, defaultRegion } from './regions.js';
import { DailyStats } from './daily-stats.js';
import { findOfficialCookRecipe, officialRecipeList, planCookByFlow, applianceLabel, loadCookOfficial } from './cook-flow.js';
import { createTerrainCache } from './terrain-cache.js';
import {
  messageForCmd, shortMessageName, summarizeSchema, decodeSchema, validateMessageBody,
  isGloballyEscapedRetcode, isEscapeRetcode,
} from './schema.js';

const HEREDIR = path.dirname(fileURLToPath(import.meta.url));

// Config id -> [[name, entityType, objectType, kind], ...] extracted from the
// game's ExcelData/EntityCfg.json (see tools/gen-entity-cfg.mjs). Kind is one
// of fish / insect / shore / shell / archpor for creature entities.
let ENTITY_CFG = {};
try {
  ENTITY_CFG = JSON.parse(fs.readFileSync(path.join(HEREDIR, '..', 'data', 'entity-cfg.json'), 'utf8'));
} catch { /* creature names unavailable */ }

// Cmd id -> proto message name ("MapPlayAttackReq" ...) extracted from the
// game's assembly (see decomp cmd-map.json). Used to label packets on the
// dashboard instead of showing bare command numbers.
let CMD_NAMES = {};
try {
  CMD_NAMES = JSON.parse(fs.readFileSync(path.join(HEREDIR, '..', 'data', 'cmd-names.json'), 'utf8'));
} catch { /* command names unavailable */ }

export function cmdName(id) {
  return CMD_NAMES[String(id)] || null;
}

function resolveEntityCfg(configId, entityType) {
  const rows = ENTITY_CFG[configId];
  if (!rows || !rows.length) return null;
  let pick = rows.find((r) => r[1] === entityType);
  if (!pick) pick = rows.find((r) => r[3]) || rows[0];
  const named = rows.find((r) => r[3]);
  return {
    name: pick[0] || (named && named[0]) || '',
    type: pick[1],
    objectType: pick[2],
    kind: pick[3] || (named && named[3]) || '',
  };
}

// The game XORs every logical message with a static byte[] table
// (BE7C37901D88AE7B.B51DEDA5CCFF639D: data[i] ^= arr[i % arr.Length]),
// restarting at index 0 for each message.
function loadKeyFile(file) {
  try {
    const key = fs.readFileSync(file);
    return key && key.length ? key : null;
  } catch {
    return null;
  }
}

const BOOTSTRAP_KEY_FILE = path.join(HEREDIR, '..', 'data', 'xor-bootstrap-key.bin');
function loadBootstrapKey(file) {
  const key = loadKeyFile(file);
  return key && key.length === 4096 ? key : null;
}

export function xorKeystream(buf, key) {
  if (!key || !key.length) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  const n = key.length;
  for (let i = 0; i < buf.length; i += 1) out[i] = buf[i] ^ key[i % n];
  return out;
}

/**
 * Map per-entity sizeScale (EntityData field 20) to size stars 1..3.
 * Matches GalleryModule.GetStarLevelBySizeScale (BScaleStarCfg): <=3 -> 1, <=52 -> 2, else 3.
 * Independent of species rarity. Returns null when sizeScale is missing or non-positive.
 * @param {number|null|undefined} scale raw sizeScale double
 * @returns {number|null} size star 1, 2, 3 or null
 */
export function sizeStarFromScale(scale) {
  if (scale === null || scale === undefined) return null;
  const s = Number(scale);
  if (!Number.isFinite(s) || s <= 0) return null;
  if (s <= 3) return 1;
  if (s <= 52) return 2;
  return 3;
}

function summarizeEntityWireFields(m) {
  const out = {};
  for (const e of m || []) {
    if (!e || !Number.isFinite(e.f)) continue;
    const key = String(e.f);
    let val = null;
    if (e.w === 0) {
      val = e.v > Number.MAX_SAFE_INTEGER ? String(e.v) : Number(e.v);
    } else if (e.w === 1) {
      val = Number.isFinite(e.d) ? e.d : String(e.d);
    } else if (e.w === 5) {
      val = e.f32;
    } else {
      val = 'len:' + (Number(e.len) || 0) + 'B';
    }
    if (out[key] === undefined) out[key] = val;
    else if (Array.isArray(out[key])) out[key].push(val);
    else out[key] = [out[key], val];
  }
  return out;
}

export const FRAME_HEAD_MAGIC = 0x6745;
export const FRAME_END_MAGIC = 0xab89;
export const FRAME_MIN_SIZE = 12;

// Proto.PacketHead field numbers (from its generated InternalWriteTo /
// InternalMergeFrom in GameAssembly.dll; names from the il2cpp dump).
export const PACKET_HEAD_FIELDS = {
  1: 'packetId', 2: 'rpcId', 3: 'clientSequenceId', 5: 'enetIsReliable',
  6: 'sentMs', 11: 'userId', 12: 'userIp', 13: 'userSessionId',
  21: 'recvTimeMs', 22: 'rpcBeginTimeMs', 23: 'extMap', 24: 'senderAppId', 25: 'senderLoad',
  26: 'spanContextStr', 31: 'sourceService', 32: 'targetService', 33: 'serviceAppIdMap',
  34: 'isSetGameThread', 35: 'gameThreadIndex', 36: 'dispatchId', 37: 'worldId',
};

export function parseFrame(buf) {
  if (!buf || buf.length < FRAME_MIN_SIZE) return null;
  if (buf.readUInt16LE(0) !== FRAME_HEAD_MAGIC) return null;
  const cmdId = buf.readUInt16BE(2);
  const headLen = buf.readUInt16BE(4);
  const bodyLen = buf.readUInt32BE(6);
  const total = 12 + headLen + bodyLen;
  if (bodyLen > 0x200000 || total !== buf.length) return null;
  if (buf.readUInt16LE(10 + headLen + bodyLen) !== FRAME_END_MAGIC) return null;
  return {
    cmdId,
    headLen,
    bodyLen,
    head: buf.subarray(10, 10 + headLen),
    body: buf.subarray(10 + headLen, 10 + headLen + bodyLen),
  };
}

// Find a frame inside a message that might have a small padding/prefix.
export function findFrame(buf) {
  const direct = parseFrame(buf);
  if (direct) return direct;
  for (let i = 2; i + FRAME_MIN_SIZE <= buf.length && i <= 16; i += 1) {
    const frame = parseFrame(buf.subarray(i));
    if (frame) return frame;
  }
  return null;
}

export function decodeHead(head) {
  const fields = decodeMessage(head);
  if (!fields) return null;
  const named = {};
  for (const entry of fields) {
    const name = PACKET_HEAD_FIELDS[entry.f] || `f${entry.f}`;
    if ((entry.f === 23 || entry.f === 33) && Array.isArray(entry.m)) {
      const map = {};
      let k = null;
      for (const pair of entry.m) {
        if (pair.f === 1) k = pair.v;
        else if (pair.f === 2 && k !== null) { map[String(k)] = pair.v; k = null; }
      }
      named[name] = map;
      continue;
    }
    let nv = entry.v;
    if (entry.s !== undefined) nv = entry.s;
    else if (entry.m) nv = entry.m;
    else if (entry.w === 5) {
      if (entry.f32 && Math.abs(entry.f32) > 1e-6 && Math.abs(entry.f32) < 1e9) nv = entry.f32;
    } else if (entry.w === 1) nv = entry.d;
    named[name] = nv;
  }
  return named;
}

// Split a protobuf body into its raw field chunks: [{ f, raw(Buffer) }].
function rawFields(buf) {
  const out = [];
  let pos = 0;
  const maxField = 536870911n;
  while (pos < buf.length) {
    const start = pos;
    const tag = readVarintBig(buf, pos);
    if (!tag) break;
    const fBig = tag.value >> 3n;
    const w = Number(tag.value & 7n);
    if (fBig === 0n || fBig > maxField) break;
    pos = tag.pos;
    if (w === 0) {
      const v = readVarintBig(buf, pos);
      if (!v) break;
      pos = v.pos;
    } else if (w === 5) {
      if (pos + 4 > buf.length) break;
      pos += 4;
    } else if (w === 1) {
      if (pos + 8 > buf.length) break;
      pos += 8;
    } else if (w === 2) {
      const lenR = readVarintBig(buf, pos);
      if (!lenR || lenR.value > BigInt(buf.length - lenR.pos)) break;
      pos = lenR.pos + Number(lenR.value);
    } else break;
    out.push({ f: Number(fBig), raw: buf.subarray(start, pos) });
  }
  return out;
}

// A real capture MapPlayAttackReq (cmd 125) carries the player's playGUID (1),
// the target objGUID (3) and at least one posInList Pos entry (14). Other tool
// swings share cmd 125 but omit posInList, so never let them overwrite the
// capture template.
// Includes 30050 (Broken Seashell 碎贝壳 loose ground entity, common on star islets, entity type 8) alongside 42014-42018 beach shell/coral nodes.
const SHELL_GATHER_IDS = new Set([30050, 42014, 42015, 42016, 42017, 42018]);
// Seasonal snowdrift entities: 30269/30270 (entityType 82) and 30271/30272 (entityType 6).
// PetitPlanetServer proto/cmd/cmd_world.proto: 4325 WeatherActivitySnowdriftInteractReq
// { snowdrift_guid = 1 } -> 4326 Rsp { retcode, snowdrift_guid, reward_item_list }.
// Snow Crystal item configId = 30299.
const SNOWDRIFT_CONFIG_IDS = new Set([30269, 30270, 30271, 30272]);
const SNOW_CRYSTAL_CONFIG_ID = 30299;
const CORAL_BRANCH_IDS = new Set([42017, 42018]);
const MUSHROOM_GATHER_IDS = new Set([50130, 50131, 50132, 50138, 50139]);
// Photon ESP Dew category: StarSea lucadrop trigger/container entity configIds.
const DEW_RADAR_CONFIG_IDS = new Set([10507, 10508]);
// 13 ESP categories aligned with Photon fcf esp_mask (user order: 鱼/虫/海产/矿/树/菇/花/作物/NPC/玩家/宝箱掉落/露水/流星).
const RADAR_ESP_CATEGORIES = [
  { key: 'fish', label: '鱼类', mask: 1, color: '#0284c7' },
  { key: 'insect', label: '昆虫', mask: 2, color: '#65a30d' },
  { key: 'sea', label: '海产', mask: 4, color: '#0891b2' },
  { key: 'ore', label: '矿物', mask: 16, color: '#64748b' },
  { key: 'tree', label: '树木', mask: 8, color: '#16a34a' },
  { key: 'mushroom', label: '蘑菇', mask: 32, color: '#9333ea' },
  { key: 'flower', label: '花卉', mask: 64, color: '#ec4899' },
  { key: 'crop', label: '作物', mask: 128, color: '#ca8a04' },
  { key: 'npc', label: 'NPC', mask: 256, color: '#7c3aed' },
  { key: 'player', label: '玩家', mask: 512, color: '#dc2626' },
  { key: 'drop', label: '宝箱掉落', mask: 1024, color: '#d97706' },
  { key: 'dew', label: '露水', mask: 2048, color: '#06b6d4' },
  { key: 'star', label: '流星', mask: 4096, color: '#e11d48' },
];
// Weed plant configIds (all have entityType 3 rows; rule: zh name ends with 杂草株
// or equals 杂草 / ends with 普通杂草): 杂草 50000, 杂草株 50107-50110 & 50263-50266,
// 普通杂草 50111-50124, 黄杂草株 50276-50279, 蓝杂草株 50280-50283 (31 ids total).
// Verified from live 5001: island wildgrass entities are cfg 50276 (黄杂草株, type 3),
// harvested guids sit in 44953..45057 and yield item 50000. 伴生草/粟杂草 excluded.
const WEED_GATHER_IDS = new Set([
  50000,
  50107, 50108, 50109, 50110,
  50111, 50112, 50113, 50114, 50115, 50116, 50117, 50118, 50119, 50120, 50121, 50122, 50123, 50124,
  50263, 50264, 50265, 50266,
  50276, 50277, 50278, 50279, 50280, 50281, 50282, 50283,
]);

// A cmd 125 ground-dig / pit-fill swing is NOT a creature capture. Real capture
// requests carry a single f14 posInList cell and a non-shovel tool, whereas
// shovel pit digs carry 20+ f14 grid cells or f2=shovel(5628)/axe(796).
function isDigGrid125(fields) {
  if (!Array.isArray(fields) || !fields.length) return false;
  let cellCount = 0;
  for (const e of fields) {
    if (!e) continue;
    if (e.f === 14) cellCount += 1;
    if (e.f === 2) {
      const raw = Buffer.isBuffer(e.raw) ? e.raw : Buffer.from(String(e.raw || ''), 'hex');
      if (raw.length >= 2 && raw[0] === 0x10) {
        let val = 0, shift = 0, ok = false;
        for (let i = 1; i < raw.length && i <= 9; i += 1) {
          val += (raw[i] & 0x7f) * Math.pow(2, shift);
          shift += 7;
          if ((raw[i] & 0x80) === 0) { ok = true; break; }
        }
        if (ok && (val === 5628 || val === 796)) return true;
      }
    }
  }
  return cellCount > 4;
}
function isValidCaptureTemplate(fields) {
  if (!Array.isArray(fields) || !fields.length) return false;
  if (isDigGrid125(fields)) return false;
  // Tool swings (chop/mine) carry drop-cell span fields f4..f7 and trailing f16;
  // never let them poison the creature-capture template.
  for (const e of fields) {
    if (e && (e.f === 16 || e.f === 4)) return false;
  }
  let hasPlay = false, hasObj = false, hasPos = false;
  for (const e of fields) {
    if (!e) continue;
    const raw = Buffer.isBuffer(e.raw) ? e.raw : Buffer.from(String(e.raw || ''), 'hex');
    if (raw.length < 2) continue;
    if (e.f === 1 && raw[0] === 0x08) hasPlay = true;
    else if (e.f === 3 && raw[0] === 0x18) hasObj = true;
    else if (e.f === 14 && raw[0] === 0x72 && raw.length >= 4) hasPos = true;
  }
  return hasPlay && hasObj && hasPos;
}

const SEMANTIC_CMDS = new Set([
  5001, 5004, 5005, 5015, 5017, 5018, 10327, 10328, 920, 150, 8967, 10337, 108, 4329, 4314, 4318,
  4589, 4590, 125, 124, 22, 34, 364, 1670, 3403, 1631, 3931, 178, 317, 366,
  3901, 3902, 909, 1634,
]);

function emptySemantic() {
  return {
    sceneId: null,
    sceneConfigId: null, // official SceneBaseData.scene_id (f1); legacy sceneId above is resource_id (f3)
    phase2Ready: false,
    creatures: 0,
    sceneResets: 0,
    opaqueSync: 0,
    staminaPoints: null,
    staminaLimit: null,
    staminaSource: 'none',
  };
}

function emptyAutoCapture() {
  return {
    enabled: false,
    skipCommon: false,    // ignore normal-quality (rarity 1) species in auto capture
    intervalMs: 30,       // legacy floor; the governor gates the real cadence
    paceMs: 0,            // last rate-limit backoff (display)
    running: true,
    captured: 0,
    failed: 0,
    attempts: 0,
    rateLimited: 0,
    currentTarget: null,
    lastError: null,
    nextAt: 0,
    // Adaptive max-speed governor (AIMD). Starts optimistic, cuts hard on a
    // cmd-34 rate-limit, recovers slowly after clean captures.
    governorMs: 0,
    minGapMs: 20,
    maxGapMs: 1200,
    governorFloorMs: 20,  // ratchets up from rejected gaps; recovery stops here
    capturesSinceLimit: 0,
    depth: 2,             // allowed attacks in flight (pipelining)
    maxDepth: 3,
    successStreak: 0,
    cleanSinceBackoff: 0,
    lastLimitAt: 0,       // rate-limit episode guard (bursts count once)
    pendings: new Map(),  // guid -> pending request (multiple may be in flight)
    pending: null,        // latest pending (status/tests)
    acks: [],             // FIFO [{ guid, configId, name, rpcId, at }] accepted, reward pending
    lastAcked: null,      // most recent acked attack (status)
    capturedGuids: new Set(),
    priority: 'nearest',  // nearest | fishking | shiny | rarest | unseen
    skipShiny: false,     // skip shiny/radiant colorId>0 creatures
    onlyShiny: false,     // only target shiny/radiant creatures
    autoToolMatch: true,  // matching tool f2 & per-kind f14 aux in 125 without manual template
    autoEquipTool: false, // also inject cmd 122 to switch tool when kind differs
    configLimit: null,    // cmd 22 callLimitMap[125], used as a conservative depth cap
  };
}

/** Effective pipeline depth from user depth capped by server callLimitMap. */
/** Derived best species rarity (1..3) from a Set of species configId strings. */
function bestSpeciesRarityOf(speciesSet) {
  let best = 0;
  for (const key of speciesSet) {
    const info = creatureInfo(Number(key));
    const r = info && info.rarity ? Number(info.rarity) : 0;
    if (r > best) best = r;
  }
  return best > 0 ? best : null;
}

function effectiveDepthOf(ac) {
  const limit = Number(ac.configLimit);
  let limitCap = ac.maxDepth;
  if (Number.isFinite(limit) && limit > 0) limitCap = Math.max(1, Math.min(ac.maxDepth, Math.floor(limit)));
  return Math.max(1, Math.min(ac.depth, ac.maxDepth, limitCap));
}

function emptyAutoEat() {
  return {
    enabled: false,
    fed: 0,
    attempts: 0,
    food: null,
    lastError: null,
    nextAt: 0,
    pendingUntil: 0,
    pendingGuid: null,
    preparedGuid: null,
    preparedAt: 0,
    quickbarAckAt: 0,
    quickbarRetries: 0,
    eatRetries: 0,
    threshold: 5,
    failCount: 0,
    offUntil: 0,
    pendingCur: 0,
    pendingSentAt: 0,
    useTemplateNext: false,
    useGoldFood: false,
    useEdibleIngredients: false,
    fixedMode: false,
    fixedConfigId: null,
  };
}

function emptyAutoCook() {
  return {
    enabled: false,
    intervalMs: 1200,
    attempts: 0,
    completed: 0,
    failures: 0,
    cmd: null, // learned c2s cook request command id (3935 CookFinishBatchReq)
    responseCmd: null, // learned s2c cook response command id (3936 CookFinishBatchRsp)
    mode: 'batch', // 'batch' = CookFinishBatchReq, 'single' = legacy CookFinishReq
    wireStyle: 'grouped', // batch f2 groups contain repeated f1 GuidCountPair
    recipeId: null,
    stoveGuid: null,
    sceneId: null, // scene where the manual stove cook happened
    stovePos: null, // { x, y, z } of the learned stove entity when known
    isFreeMode: false,
    hadFreeModeField: false,
    groups: [], // [[{ guid, configId, count }]] one ingredient list per cooked portion
    ingredients: [], // flattened [{ guid, configId, count }] for status/allocation
    outputConfigId: null, // cooked food item config learned from the cook response
    outputCount: 0,
    lastResult: null, // { at, recipeId, outputConfigId, outputRecipeId, starLevel, isGreatSuccess, isFirstTime, isPerfect, itemGuid, count, results }
    templateHex: null,
    learnedAt: 0,
    learnedFrom: null,
    lastError: null,
    lastResultAt: 0,
    lastResponseAt: 0,
    lastRetcode: null,
    nextAt: 0,
    pendingAt: 0,
    pendingUntil: 0,
    pending: null,
    keepRareSpecies: false,
    keepStar3: false,
    keepConfigIds: [],
    selectedRecipeId: null,
  };
}

function emptyAutoGather() {
  return {
    enabled: false,
    drops: true,     // real floor drops (pickup-flagged entities)
    shells: true,    // beach shells / beachcombing
    trees: true,     // trees / wood nodes (cmd 992)
    plants: true,    // flowers / crops (learned command; 3601 fallback)
    minerals: true,  // ore deposits (cmd 992)
    chests: false,   // chests (cmd 992) - off by default
    rangeM: 25,      // only gather within this distance of the player (0 = unlimited)
    swingMs: 280,    // chop-swing cadence for cmd 992 multi-hit nodes
    paceMs: 0,       // adaptive rate-limit backoff
    attempts: 0,
    picked: 0,
    chopped: 0,
    harvested: 0,
    failed: 0,
    pending: null,
    nextAt: 0,
    lastCategory: null,
    lastError: null,
    // Actions learned from the real client, keyed by category. Each entry is a
    // list of exact bodies (best/newest first) with an interaction signature,
    // so one rejected checkValue/slot variant never becomes a dead end.
    actions: new Map(),
    verbatim: new Map(), // guid -> exact 992 bodyHex (highest-confidence replay)
    learn: { category: null, at: 0, done: null, error: null },
  };
}

function emptyAutoWater() {
  return {
    enabled: false,
    rangeM: 120,      // search radius for unwatered flowers (teleport seek)
    gatherRangeM: 4.5, // local watering radius around the current stand
    teleport: true,    // teleport near flowers to water, restore origin when idle
    teleports: 0,
    seek: { phase: 'idle', originPos: null, serverPos: null, stand: null, targetGuid: null, nextAt: 0, idleSince: 0, lastMoveAt: 0 },
    batch: 6,         // max targets per watering-can request (can limit)
    intervalMs: 350,
    attempts: 0,
    watered: 0,
    failed: 0,
    pending: null,
    nextAt: 0,
    lastError: null,
    learnedAt: 0,
    itemGuid: null,
    itemNum: 1,
    pickEnabled: false,
    pickSkipHybrid: true,
    pickedFlowers: 0,
    itemF3: 2, // UseItemReq field 3 = official scene_id (learned from real manual watering packet; 2 on main island)
    templateHex: null,
    wateredGuids: new Map(), // guid -> at (optimistic, corrected by 5018)
  };
}

// Gather request command ids the decoder learns from the real client.
const GATHER_CMDS = new Set([943, 990, 3601, 992, 348]);

export function createDecoder(options = {}) {
  const log = options.log || (() => {});
  const onFrame = options.onFrame || null;
  const onInject = options.onInject || null; // (frameBuffer) => void (queued to c2s)
  const verbose = options.verbose === true;
  let key = options.key || (options.keyFile === null ? null
    : loadKeyFile(options.keyFile || path.join(HEREDIR, '..', 'keys-key1.bin')));
  let keySource = 'none';
  if (key) keySource = options.key ? 'option' : 'file';
  let manualKeyLock = options.manualKeyLock === true;
  if (manualKeyLock && key) keySource = 'manual';
  let bootstrapKey = null;
  if (options.bootstrapKey) bootstrapKey = Buffer.from(options.bootstrapKey);
  else if (options.bootstrapKeyFile !== null) bootstrapKey = loadBootstrapKey(options.bootstrapKeyFile || BOOTSTRAP_KEY_FILE);
  let derivedK0 = false;
  const streams = {
    c2s: new KcpStream('c2s'),
    s2c: new KcpStream('s2c'),
  };
  const semantic = emptySemantic();
  const counters = {
    gameFrames: 0,
    kcpPackets: 0,
    kcpMessages: 0,
    kcpPending: 0,
    kcpResyncs: 0,
    kcpAckSkips: 0,
    flows: 0,
    ...semantic,
    commands: {},
    decodeErrors: 0,
    unhandledCommands: {},
  };
  const recentFrames = [];
  const commandSchemas = new Map(); // cmdId -> decode(body) => partial semantic update

  // ---- debug mode ----------------------------------------------------
  let packetCaptureSizeBytes = -1;
  const pitCaptureLog = [];          // bounded ring of real client c2s 125/914/912 raw bodies (independent of debug toggle)
  const debugInfo = {
    enabled: false,
    tracePackets: false,
    seq: 0,
    maxLogs: 1000,
    logs: [],
    dropped: 0,
    decisions: {
      autoCapture: { at: 0, reason: 'idle', detail: '' },
      autoEat: { at: 0, reason: 'idle', detail: '' },
      autoCook: { at: 0, reason: 'idle', detail: '' },
      autoGather: { at: 0, reason: 'idle', detail: '' },
      autoWater: { at: 0, reason: 'idle', detail: '' },
      rapidSync: { at: 0, reason: 'idle', detail: '' },
      autoRefresh: { at: 0, reason: 'idle', detail: '' },
    },
  };
  const DEBUG_LOG_FILE = options.debugLogFile === undefined
    ? path.join(HEREDIR, '..', 'debug.log')
    : options.debugLogFile;
  function dlog(cat, msg, data, level = 'debug') {
    if (!debugInfo.enabled) return;
    const entry = { at: Date.now(), seq: ++debugInfo.seq, cat, level, msg };
    if (data !== undefined) entry.data = data;
    debugInfo.logs.push(entry);
    if (debugInfo.logs.length > debugInfo.maxLogs) {
      debugInfo.logs.splice(0, debugInfo.logs.length - debugInfo.maxLogs);
      debugInfo.dropped += 1;
    }
    if (DEBUG_LOG_FILE) {
      try {
        try {
          if (fs.existsSync(DEBUG_LOG_FILE) && fs.statSync(DEBUG_LOG_FILE).size > 8 * 1024 * 1024) {
            fs.writeFileSync(DEBUG_LOG_FILE, '', 'utf8');
          }
        } catch { /* ignore size check errors */ }
        const line = new Date(entry.at).toISOString() + ' [' + entry.cat + ']'
          + (entry.level !== 'debug' ? ' (' + entry.level + ')' : '') + ' ' + msg + '\n';
        fs.appendFileSync(DEBUG_LOG_FILE, line, 'utf8');
      } catch { /* file mirroring is best-effort */ }
    }
  }
  function ddecision(kind, reason, detail = '') {
    const cur = debugInfo.decisions[kind];
    if (cur && cur.reason === reason) {
      cur.at = Date.now();
      cur.detail = detail;
      return;
    }
    debugInfo.decisions[kind] = { at: Date.now(), reason, detail };
    dlog('tick', `${kind}: ${reason}${detail ? ' — ' + detail : ''}`, { kind, reason, detail });
  }

  // ---- shared rate-limit governor + protocol drift helpers ------------
  const RATE_BASE_MS = { 125: 90, 3935: 1500, 3926: 1500, 1619: 1000, 3932: 1000, 178: 500, 902: 2000 };
  const noteLimitConfig = (cmdId, limit) => {
    const id = Number(cmdId);
    const lim = Number(limit);
    if (!Number.isFinite(id) || !Number.isFinite(lim) || lim < 0) return;
    rateGovernor.limits.set(id, lim);
    if (id === 125) autoCapture.configLimit = lim > 0 ? lim : null;
    stateDirty = true;
    dlog('rate', `limit config cmd=${id} limit=${lim}`, { cmdId: id, limit: lim });
  };
  const noteFreqLimit = (cmdId, retcode, now, override = {}) => {
    const id = Number(cmdId);
    if (!Number.isFinite(id)) return null;
    let st = rateGovernor.stats.get(id);
    if (!st) {
      st = { limits: 0, lastLimitAt: 0, strikes: 0, backoffMs: 0, until: 0, lastRetcode: null, total: 0 };
      rateGovernor.stats.set(id, st);
    }
    const newEpisode = !st.lastLimitAt || now - st.lastLimitAt > 1500;
    st.limits += 1;
    st.total += 1;
    st.lastRetcode = retcode;
    if (newEpisode) {
      st.strikes += 1;
      const base = Number(override.baseMs) || RATE_BASE_MS[id] || 500;
      const prev = st.backoffMs || 0;
      st.backoffMs = Math.max(base, Math.min(15000, prev ? Math.round(prev * 1.8) : base));
    }
    if (Number.isFinite(Number(override.backoffMs))) {
      st.backoffMs = Math.max(1, Math.min(15000, Math.round(Number(override.backoffMs))));
    }
    const until = Number.isFinite(Number(override.until))
      ? Math.max(st.until, Number(override.until))
      : Math.max(st.until, now + st.backoffMs);
    st.until = Math.max(st.until, until);
    st.lastLimitAt = now;
    rateGovernor.lastNoticeAt = now;
    stateDirty = true;
    if (newEpisode || st.strikes <= 1) {
      dlog('rate', `freq-limit cmd=${id} retcode=${retcode} strikes=${st.strikes} backoff=${st.backoffMs}ms`, {
        cmdId: id, retcode, newEpisode, strikes: st.strikes, backoffMs: st.backoffMs,
      }, st.strikes >= 3 ? 'warn' : 'debug');
    }
    return { newEpisode, state: st, backoffMs: st.backoffMs, until: st.until };
  };
  const cmdBackoffLeft = (cmdId, now = Date.now()) => {
    const st = rateGovernor.stats.get(Number(cmdId));
    if (!st) return 0;
    return Math.max(0, (st.until || 0) - now);
  };
  const rateGovernorView = () => ({
    limits: Object.fromEntries([...rateGovernor.limits.entries()]),
    stats: Object.fromEntries([...rateGovernor.stats.entries()].map(([id, st]) => [id, { ...st }])),
    lastNoticeAt: rateGovernor.lastNoticeAt,
  });

  const recordProtocolDrift = (kind, cmdId, message, unknown, detail = '') => {
    const key = `${kind}:${cmdId}:${unknown.join(',')}`;
    const prev = protocolDrift.get(key);
    protocolDrift.set(key, { at: Date.now(), cmdId: Number(cmdId), kind, message, unknown, detail, count: (prev?.count || 0) + 1 });
    if (protocolDrift.size > 80) {
      const oldest = [...protocolDrift.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) protocolDrift.delete(oldest[0]);
    }
    if (!prev || Date.now() - prev.at > 5000) {
      dlog('schema', `protocol drift ${kind} cmd=${cmdId} ${message || ''} unknown=[${unknown.join(',')}]${detail ? ' ' + detail : ''}`, {
        kind, cmdId: Number(cmdId), message, unknown, detail,
      }, 'warn');
    }
  };
  const shadowNote = (cmdId, message, existing, schemaValue, detail = '') => {
    shadowStats.checks += 1;
    const mismatch = String(JSON.stringify(existing)) !== String(JSON.stringify(schemaValue));
    if (!mismatch) return false;
    shadowStats.mismatches += 1;
    shadowStats.lastMismatch = { at: Date.now(), cmdId: Number(cmdId), message, existing, schemaValue, detail };
    dlog('schema', `shadow mismatch cmd=${cmdId} ${shortMessageName(message)} existing=${JSON.stringify(existing)} schema=${JSON.stringify(schemaValue)}${detail ? ' ' + detail : ''}`, {
      cmdId: Number(cmdId), message, existing, schemaValue, detail,
    }, 'warn');
    return true;
  };
  const readUintMap = (fields, fieldNo) => {
    const out = {};
    for (const e of pfields(fields, fieldNo)) {
      if (!e.m) continue;
      const k = numOf(pfield(e.m, 1));
      const v = numOf(pfield(e.m, 2));
      if (k !== null && v !== null) out[String(k)] = v;
    }
    return out;
  };

  // ---- semantic extraction -------------------------------------------
  const entities = new Map(); // entityId -> { id, x, y, z, yaw, kind, uid, name, lastSeen }
  const creatures = new Map(); // guid -> { guid, configId, type, name, kind, x, y, z, yaw, plane, lastSeen }
  let playerUid = null;
  let playerName = null;
  let playerPos = null;
  let playerEntityId = null;
  let playerGuid = null;
  let sceneEntities = 0;
  let serverHost = null;
  let serverPort = null;
  let configuredRegionId = options.region ? (getRegion(options.region)?.id || options.region) : null;
  let regionMismatchLogged = '';
  // Best-effort cache of the extracted session state so restarting the relay
  // mid-game doesn't lose creatures/templates (the game only sends cmd 5001
  // when it enters a scene).
  const EVIDENCE_FILE = options.evidenceFile === undefined
    ? path.join(HEREDIR, '..', 'capture-evidence.jsonl')
    : options.evidenceFile;
  let savedTpPoints = [];
  let savedTpSeq = 0;
  const taskTargets = new Map(); // task config id -> { taskId, npcIds, positions, at }
  const trackingMap = new Map(); // composite key -> TrackingInfo summary
  let curTrackType = 1;
  let trackingSeq = 0;
  let lastQuestTp = null;
  const collectGroups = {
    stamina: { rangeM: 120, gatherRangeM: 4, batch990: true, teleport: true },
    noStamina: { rangeM: 120, gatherRangeM: 4, batch990: true, teleport: true },
  };
  let chopFilterIds = [];
  let waterFilterIds = [];
  let gatherTemplateLearn = false;
  const meteoritePits = new Map();    // guid(str) -> 10201 土坑 entity (persisted; removed only on 5017 or scene change)
  let meteoritePitsSceneId = null;
  const STATE_FILE = options.stateFile === undefined
    ? path.join(HEREDIR, '..', 'state-cache.json')
    : options.stateFile;
  let stateDirty = false;
  let evidenceWriteErrors = 0;
  const recentRemovedCreatures = [];
  let lastStateSave = 0;

  const autoCapture = emptyAutoCapture();
  const autoEat = emptyAutoEat();
  const autoCook = emptyAutoCook();
  // "Cook anywhere" one-shot requests: selected recipe + quantity 1-50.
  const cookAnywhere = {
    pending: null,
    last: null,
    lastError: null,
    attempts: 0,
    completed: 0,
    maxCookable: null,
  };
  const cookStoves = new Map(); // guid -> { guid, configId, name, x, z } seen in the scene
  const AUTO_UNSTUCK_DELAY_MS = 500;
  const autoUnstuck = {
    scheduledAt: 0,
    pending: false,
    attempts: 0,
    completed: 0,
    ok: null,
    lastRetcode: null,
    lastAt: 0,
    reason: null,
    lastError: null,
  };
  let autoUnstuckTimer = null;
  const removedBagGuids = new Set();
  let eatCmd = 1619;
  let eatTemplate = Buffer.from('08f0cd0b10011802', 'hex'); // seeded from last real eat request; refreshed on each real one
  // Bag inventory learned from s2c cmd 1631 (PlayerBagDataChangeNotify):
  // each operation carries an Item record where f1=configId, f2=itemGUID, f4=count (0/omitted = removed).
  // f8=isTakeOn, f14=starLevel, f16=sellPrice, f20=colorVariantId (0 = normal, >0 = shiny/radiant).
  const itemBag = new Map(); // guid string -> { guid, configId, count, at, colorVariantId, starLevel, sellPrice, isTakeOn }
  let bagFullSnapshot = false;
  const cookBadGuids = new Map(); // guid -> expiry ms; stale stacks rejected with cook 601/609/15032
  let captureToolKind = null; // tool kind currently held (learned from c2s 122/125 or injected 122)
  const DAILY_STATS_FILE = options.dailyStatsFile === undefined
    ? path.join(HEREDIR, '..', 'daily-stats.json')
    : options.dailyStatsFile;
  const dailyStats = new DailyStats(DAILY_STATS_FILE);
  const terrainCache = createTerrainCache({
    root: options.terrainCacheRoot === undefined ? undefined : options.terrainCacheRoot,
    getSceneKey: () => ({ scene: semantic.sceneConfigId, mapId: typeof semantic.sceneId === 'number' ? semantic.sceneId : null }),
    getUid: () => (playerUid !== null ? String(playerUid) : null),
  });
  const TERRAIN_Y_LIFT = 0.15;
  const snapTerrainYAt = (x, z) => {
    if (x === null || x === undefined || z === null || z === undefined) return null;
    const gy = terrainCache.groundHeightAt(Number(x), Number(z));
    if (gy === null || !Number.isFinite(gy)) return null;
    return Math.round((gy + TERRAIN_Y_LIFT) * 100) / 100;
  };
  const bagItemIsShiny = (it) => !!(it && Number(it.colorVariantId) > 0);
  const bagProtectedCfgIds = new Set(); // local-only item config lock (persisted in state-cache.json)
  const bagProtectedGuids = new Set();  // local-only specific stack guid lock
  const bagItemIsLocalLocked = (it) => !!(it && (bagProtectedGuids.has(String(it.guid)) || bagProtectedCfgIds.has(Number(it.configId))));
  const bagItemIsProtected = (it) => !!(it && (bagItemIsShiny(it) || bagItemIsLocalLocked(it)));
  // Auto sell: sell every sellable bag stack via PlaySellReq (c2s 178) in
  // batches of at most 99 units. Shiny/radiant variants are NEVER sold.
  const autoSell = {
    running: false,
    queue: [],
    current: null,
    pending: null,
    batchSize: 99,
    delayMs: 100,
    nextAt: 0,
    attempts: 0,
    batches: 0,
    soldUnits: 0,
    totalUnits: 0,
    estimatedGold: 0,
    earnedGold: 0,
    completedItems: 0,
    failedItems: 0,
    consecutiveFailures: 0,
    skippedUnsellable: 0,
    rejectedItems: 0,
    consecutiveRejects: 0,
    last: null,
    lastError: null,
    lastAt: 0,
    learnedNpcConfigId: null,
  };
  // Periodic auto sell: when enabled, run autoSellAll every N hours (1-10).
  const autoSellPeriodic = {
    enabled: false,
    hours: 1,
    nextAt: 0,
    lastRunAt: 0,
    lastAttemptAt: 0,
    lastError: null,
  };
  const autoSellPeriodicDelay = () => Math.max(1, Math.min(10, Math.floor(Number(autoSellPeriodic.hours) || 1))) * 3600 * 1000;
  // Scene shop sell lists from s2c 366 MultiNpcShopSellListNotify:
  // npcConfigId -> Map(itemConfigId -> price).
  const sellNpcs = new Map();
  let sellNpcsSceneId = null;
  let sellReqTemplate = null; // raw fields of a real c2s 178 manual sell
  let quickBarTemplate = null; // raw fields of a real c2s 3932 quickbar set
  let sceneRequestBackoffUntil = 0; // cmd 34 backoff for 902 scene requests
  // Shared adaptive rate-limit governor (cmd 22 config + cmd 34 notices).
  const rateGovernor = {
    limits: new Map(), // cmdId -> configured call limit from ProtoLimitConfigNotify
    stats: new Map(),  // cmdId -> { limits, lastLimitAt, strikes, backoffMs, until, lastRetcode, total }
    lastNoticeAt: 0,
  };
  // Recipe list from s2c 3901/3902 (CookRecipe) used for status + ingredient fallback.
  const cookRecipes = new Map(); // recipeId -> parsed CookRecipe
  // Persistent capture collection summary (saved in state-cache).
  const collection = {
    totalCaught: 0,
    shinyCount: 0,
    fishKingCount: 0,
    species: new Set(),
  };
  // Protocol drift / shadow-schema diagnostics.
  const protocolDrift = new Map(); // key -> { at, cmdId, message, unknown, detail }
  const shadowStats = { checks: 0, mismatches: 0, lastMismatch: null };
  const shadowSceneSeen = new Set();
  // Configs the server explicitly rejected as unsellable (retcode 620/601) or
  // that are tools/equipment we must never try to sell.
  const sellUnsellableConfigs = new Set([
    20001, 20003, 20004, 20005, 20006, 20012, 20014, 20015, 20090,
    21500, 21501, 21502, 21503, 21504, 21505, 21506,
  ]);
  const quickFoodSlots = new Map(); // slot index -> { guid, at } (s2c cmd 3931 FoodQuickBarNotify)
  const badFoodUntil = new Map(); // guid -> ms; rejected with retcode 601, skip for a while
  let attackTemplate = null;      // raw field chunks of a real c2s cmd 125
  const dailyCodexCache = new Map(); // subType -> Map(level -> takenBool)
  let dailyExpressCache = null;
  let dailyChefLevelCache = 0;
  // Learned real c2s tool-swing templates (chop / mine), kept separate from capture.
  const learnedSwingTemplates = []; // [{ kind, isShovel, f2, f4..f7, f11, f16, f14Offsets, f15Offsets, learnedAt }]
  let lastMoveReportAt = 0;        // timestamp of last real client PlayMoveReq (cmd 150)

  let insectAttackTemplate = null; // last real insect-net capture request (tool 236)
  let attackTemplateAt = 0;
  // Scene refresh: cmd 902 enters the small "home/visit" scene, then a second
  // cmd 902 returns to the creature scene; the server answers each with cmd 5001
  // and sends a fresh creature spawn list on the return.
  const refreshBodies = new Map(); // sceneId -> cmd 902 body that enters it
  refreshBodies.set(10030, Buffer.from('08a44e10adc604', 'hex'));
  refreshBodies.set(10000040, Buffer.from('08a54e10b1c704', 'hex'));
  let lastCreatureSceneId = null;
  let auxSceneId = 10030;
  let lastObserved902 = null; // { body: Buffer, at: ms }
  // Fast travel: every cmd 902 the real client sends is remembered
  // (pointId + pointGuid + body + the scene it led to), so the dashboard can
  // replay it with one click. Labels are user-assigned and persisted.
  const fastTravel = {
    points: new Map(), // pointId -> { pointId, pointGuid, label, sceneId, count, lastAt, bodyHex }
    lastPointId: null, // most recent observed 902 pointId (for 5001 pairing)
    lastPointAt: 0,
  };
  // Scene load handshake: 5001 -> client 5002/5021/5014 -> s2c 5015. Do not
  // inject anything while this is in flight or the client can stall loading.
  let sceneLoading = false;
  let sceneLoadingSince = 0;
  let sceneReadyAt = 0;
  let sceneLoadSeq = 0; // increments on every fresh 5001 scene data payload
  // Stealth same-scene resync (cmd 5026): we keep the fresh 5001 for the
  // decoder/radar/capture, do NOT forward it to the game client (so no loading
  // screen), and complete the 5002/5021/5014 handshake to the server ourselves.
  let sceneBaseFields = { f1: 0, f2: 0, uid: 0 };
  let sceneSyncPendingAt = 0;
  let stealthHide = false;
  let stealthHideAt = 0;
  let suppressServerPacket = false;
  let liveInWorld = false; // client has actually entered the world this session
  let clientSceneIntentAt = 0; // real client asked for a scene enter/transport
// StellarSea travel/scene-transition requests vs passive StellarSea notifies (cmd-names.json StellarSea*).
// Only explicit client departure/portal/star-enter/leave requests start a short 30s anti-interrupt window (long enough for
// departure loading), so normal 星屿 / Snow-Island scenes keep full rapidSync resync capability.
// Passive server notifies only clear leftover stealthHide so in-flight hidden resyncs never swallow travel scene loads.
const STELLAR_TRAVEL_CMDS = new Set([9913, 9917, 9921, 9925, 9927, 9945]);
const STELLAR_ACTIVITY_CMDS = new Set([9912, 9947].concat(Array.from(STELLAR_TRAVEL_CMDS)));
const STELLAR_RESYNC_HOLD_MS = 30000;
let lastStellarSeaAt = 0;
  let allowInjectDuringSceneLoad = false;
  const CLIENT_SCENE_INTENT_MS = 12000;
  const RAPID_SYNC_SETTLE_MS = 1500;
  const sceneLoadBusy = (now = Date.now()) => {
    if (!sceneLoading) return false;
    if (now - sceneLoadingSince >= 4000) { sceneLoading = false; return false; }
    return true;
  };
  const fastTravelCooldowns = new Map(); // pointId -> ms until retry allowed (903 retcode 582)
  const autoRefresh = {
    enabled: true,
    // 'resync' re-enters the current scene (no scene switch); 'switch' uses the
    // 10030 aux-scene round-trip. Resync automatically falls back to switch when
    // the current scene's 902 body has not been learned yet.
    mode: 'resync',
    delayMs: 2000, // how long the scene must stay empty before refreshing
    phase: 'idle', // idle | waiting_resync | waiting_enter | settle_enter | waiting_return
    phaseAt: 0,
    emptySince: 0,
    nextAt: 0,
    lastAt: 0,
    attempts: 0,
    completed: 0,
    failures: 0,
    lastError: null,
    targetScene: null,
    resyncSeq: 0,
    resyncFailedAt: 0,
  };
  // Rapid 5001 sync: keep replaying the current scene's cmd 902 body so the
  // server sends fresh SelfEnterSceneNotify (5001) payloads as fast as the
  // scene handshake allows, without switching scenes. New creatures are
  // captured immediately after each 5001 list is ready.
  const rapidSync = {
    enabled: false,
    intervalMs: 0,
    nextAt: 0,
    lastAt: 0,
    sent: 0,
    completed: 0,
    failures: 0,
    rejectStreak: 0,
    lastRetcode: null,
    waitingSeq: 0,
    waitingAt: 0,
    emptySince: 0,
    lastError: null,
  };
  const attempted = new Map();    // guid -> last attempt ms
  const ghostStrikes = new Map();  // guid -> consecutive unanswered capture attempts
  // ---- auto gather ----
  // Gatherable scene entities (trees, ore, flowers, floor drops) tracked in
  // parallel to creatures; they arrive through the same 5001/5018 entity
  // lists and cmd 909 drop notifications.
  const gatherNodes = new Map();  // guid -> node record
const radarDewNodes = new Map(); // Dew (10507/10508) entities are not gather targets, tracked separately for ESP
const radarNpcNodes = new Map(); // SceneAllData.f3 NpcSyncData guids -> { guid, configId, x, y, z }
  const gatherAttempted = new Map(); // guid -> last gather attempt ms
  const gatherLog = [];           // recent gather outcomes for the dashboard
  const pushGatherLog = (entry) => {
    gatherLog.push({ at: Date.now(), ...entry });
    if (gatherLog.length > 120) gatherLog.shift();
  };
  const autoGather = emptyAutoGather();
  const shellGather = {
    enabled: false,
    includeShells: true,
    includeCorals: true,
    teleport: true,
    catchSea: false,
        rangeM: 120,
    standoffM: 1.6,
    gatherRangeM: 4,
    settleMs: 350,
    idleRestoreMs: 4000,
    batchMax: 2,
    intervalMs: 450,
    teleports: 0, attempts: 0, picked: 0, seaAttempts: 0, seaCaught: 0, refused: 0, timeouts: 0,
    pendPick: new Map(),
    backOff: new Map(),
    seekCd: new Map(),
    nextAt: 0,
    lastError: null, lastRet: null,
    seek: { phase: 'idle', targetGuid: null, stand: null, originPos: null, serverPos: null, nextAt: 0, idleSince: 0, lastMoveAt: 0 },
  };
  // Seasonal snowdrift sweep: interact via cmd 4325 -> 4326 (reward_item_list,
  // e.g. Snow Crystal 30299), optional teleport to a 1.6m stand point.
  const snowdriftGather = {
    enabled: false,
    teleport: true,
    rangeM: 120,
    standoffM: 1.6,
    gatherRangeM: 4,
    settleMs: 350,
    idleRestoreMs: 4000,
    intervalMs: 350,
    teleports: 0, attempts: 0, swept: 0, refused: 0, timeouts: 0,
    crystals: 0,
    rewardTotals: {},
    lastRewards: [],
    pend: new Map(),
    backOff: new Map(),
    seekCd: new Map(),
    nextAt: 0,
    lastError: null, lastRet: null,
    seek: { phase: 'idle', targetGuid: null, stand: null, originPos: null, serverPos: null, nextAt: 0, idleSince: 0, lastMoveAt: 0 },
  };
  const mushroomGather = {
    enabled: false,
    includeMushrooms: true,
    includeWeeds: true,
    teleport: true,
    batch990: true,
    batch990Sent: 0,
    rangeM: 120,
    standoffM: 1.6,
    gatherRangeM: 4,
    settleMs: 350,
    idleRestoreMs: 4000,
    interactDelayMs: 300,
    batchMax: 2,
    intervalMs: 500,
    teleports: 0, attempts: 0, mushroomPicked: 0, weedPicked: 0, refused: 0, timeouts: 0, emptySince: 0, lastRunFinished: false,
    pend: new Map(),
    backOff: new Map(),
    seekCd: new Map(),
    nextAt: 0,
    lastError: null, lastRet: null,
    seek: { phase: 'idle', targetGuid: null, stand: null, originPos: null, serverPos: null, nextAt: 0, idleSince: 0, lastMoveAt: 0 },
  };
  const batch990Owners = new Map(); // guid -> 'toolJob'|'mushroom'|'loot' awaiting our cmd 990 result
  const lootPickup = {
    enabled: false,
    teleport: true,
    ignoreDropped: true,
    rangeM: 120,
    gatherRangeM: 4,
    standoffM: 1.4,
    settleMs: 350,
    idleRestoreMs: 4000,
    intervalMs: 300,
    batchMax: 3,
    batch990: true,
    batch990Sent: 0,
    filterText: '',
    teleports: 0, attempts: 0, picked: 0, refused: 0, timeouts: 0,
    pend: new Map(),
    backOff: new Map(),
    seekCd: new Map(),
    nextAt: 0,
    lastError: null, lastRet: null,
    seek: { phase: 'idle', targetGuid: null, stand: null, originPos: null, serverPos: null, nextAt: 0, idleSince: 0, lastMoveAt: 0 },
  };
  const otherPlayers = new Map(); // uid(str) -> { uid, name, lastSeen, entityId }
  const multiGuard = {
    enabled: true,        // 多人同岛保护默认开启：检测到同岛其他玩家立即关闭所有自动化
    radiusM: 0,           // 0 = 全岛/全场景；>0 只统计该半径米数内（需位置已知）的其他玩家
    tripped: false,
    trippedAt: 0, lastTriggerAt: 0, triggerCount: 0,
    overrideSig: '',       // 风险确认后针对当前这批玩家 UID 签名的临时放行签名（玩家变化自动失效）
    prevFlags: null,
    stoppedLabels: [],
    nextScanAt: 0,
  };
  const autoWater = emptyAutoWater();
  let headState = { clientSequenceId: 0, rpcId: 0 };
  const eventLog = [];            // small ring of recent auto-capture / eat events
  const captureLog = [];          // recent capture outcomes shown in the dashboard
  const pushCaptureLog = (entry) => {
    const rec = { at: Date.now(), ...entry };
    const info = rec.configId !== null && rec.configId !== undefined ? creatureInfo(rec.configId) : null;
    if (info) {
      if (!rec.icon) rec.icon = info.icon || null;
      if (!rec.rarity) rec.rarity = info.rarity || null;
      if (!rec.name || String(rec.name).startsWith('#')) rec.name = info.name;
    }
    if (!rec.nameZh) rec.nameZh = (info && info.nameZh) || nameZhOf(rec.configId) || null;
    captureLog.push(rec);
    if (captureLog.length > 160) captureLog.shift();
  };
  function clearStealth(reason = '') {
    if (!stealthHide && !sceneSyncPendingAt) return;
    stealthHide = false;
    stealthHideAt = 0;
    sceneSyncPendingAt = 0;
    suppressServerPacket = false;
    dlog('sync', `stealth cleared${reason ? ' (' + reason + ')' : ''}`);
  }
  const pushEvent = (type, message) => {
    eventLog.push({ at: Date.now(), type, message });
    if (eventLog.length > 40) eventLog.shift();
    dlog(type, message);
    if (verbose) log(`[decoder] ${type}: ${message}`);
  };

  function sceneDiagnostics() {
    const now = Date.now();
    const issues = [];
    const add = (level, code, msg) => issues.push({ level, code, msg });
    const scene = semantic.sceneId;
    const target = lastCreatureSceneId;
    const pendingAge = autoCapture.pending ? now - autoCapture.pending.at : null;
    if (stealthHide && now - stealthHideAt > 6000) {
      add('error', 'stealth_stuck', `stealth hide is stuck for ${now - stealthHideAt}ms; scene packets may be swallowed`);
    }
    if (stealthHide && !rapidSync.enabled && !rapidSync.waitingAt && autoRefresh.phase !== 'waiting_resync') {
      add('warn', 'stealth_orphan', 'stealth hide is active without an active resync/rapid sync');
    }
    if (rapidSync.enabled && rapidSync.waitingAt && now - rapidSync.waitingAt > 3500) {
      add('error', 'rapid_wait_timeout', `rapid sync waiting ${now - rapidSync.waitingAt}ms for fresh 5001`);
    }
    if (rapidSync.enabled && autoCapture.pending && pendingAge !== null && pendingAge > 1500) {
      add('warn', 'capture_stalled', `capture ${autoCapture.pending.name || autoCapture.pending.guid} pending ${pendingAge}ms blocks rapid sync`);
    }
    if (!rapidSync.enabled && autoRefresh.enabled && !autoCapture.enabled) {
      add('warn', 'refresh_needs_capture', 'auto refresh is enabled but auto capture is off; auto refresh will never fire');
    }
    if (!rapidSync.enabled && autoRefresh.enabled && autoRefresh.phase === 'waiting_resync'
        && now - autoRefresh.phaseAt > 7000) {
      add('error', 'resync_timeout', `waiting_resync for ${now - autoRefresh.phaseAt}ms`);
    }
    if (target === null) {
      add('warn', 'no_target_scene', 'target scene not learned yet (needs a 5001 with >= 5 creatures)');
    }
    if (scene !== null && scene !== undefined && !refreshBodies.has(scene)) {
      add('warn', 'no_scene_body', `no cmd 902 body learned for current scene ${scene} (switch/round-trip fallback unavailable)`);
    }
    if (target !== null && target !== scene && scene !== null && !refreshBodies.has(target)) {
      add('warn', 'no_return_body', `no return cmd 902 body learned for target scene ${target}`);
    }
    if (autoRefresh.mode === 'switch' && autoRefresh.enabled && !rapidSync.enabled) {
      const aux = [...refreshBodies.keys()].find((id) => id !== target);
      if (aux === undefined) add('warn', 'no_aux_scene', 'switch mode needs a second known scene (e.g. 10030)');
    }
    if (sceneLoadBusy(now)) {
      add('info', 'scene_loading', `scene load handshake busy since ${now - sceneLoadingSince}ms`);
    }
    if (creatures.size > 0 && autoCapture.enabled && pendingAge !== null && pendingAge > 1200) {
      add('warn', 'pending_no_ack', `no 124/1670 confirmation after ${pendingAge}ms (waiting timeout)`);
    }
    const noPos = [...creatures.values()].filter((c) => c.x === null || c.z === null).length;
    if (noPos > 0) add('info', 'creatures_without_pos', `${noPos}/${creatures.size} creatures have no x/z position and cannot be captured`);
    if (autoRefresh.enabled && !rapidSync.enabled && autoRefresh.phase === 'waiting_resync'
        && scene === target && scene !== null) {
      add('info', 'resync_waiting_seq', `waiting_resync seq=${autoRefresh.resyncSeq} current=${sceneLoadSeq}`);
    }
    if (rapidSync.enabled && rapidSync.waitingAt) {
      add('info', 'rapid_waiting_seq', `rapid waiting seq=${rapidSync.waitingSeq} current=${sceneLoadSeq}`);
    }
    for (const [id, st] of rateGovernor.stats.entries()) {
      if (st.until > now) {
        add(st.strikes >= 3 ? 'warn' : 'info', 'rate_backoff', `cmd ${id} rate-limit backoff ${st.until - now}ms left (strikes ${st.strikes})`);
      }
    }
    for (const d of protocolDrift.values()) {
      if (now - d.at < 60000) {
        add('warn', 'protocol_drift', `${d.kind} cmd=${d.cmdId} ${d.message || ''} unknown fields [${d.unknown.join(',')}]`);
      }
    }
    if (shadowStats.mismatches > 0 && shadowStats.lastMismatch && now - shadowStats.lastMismatch.at < 60000) {
      add('warn', 'schema_shadow_mismatch', `shadow parser mismatch cmd=${shadowStats.lastMismatch.cmdId} ${shortMessageName(shadowStats.lastMismatch.message)} (checks ${shadowStats.checks}, mismatches ${shadowStats.mismatches})`);
    }
    return {
      at: now,
      scene,
      targetScene: target,
      auxSceneId,
      phase: autoRefresh.phase,
      sceneLoadSeq,
      sceneLoading: sceneLoadBusy(now),
      stealthHide,
      stealthAgeMs: stealthHide ? now - stealthHideAt : 0,
      rapidWaiting: !!rapidSync.waitingAt,
      rapidWaitAgeMs: rapidSync.waitingAt ? now - rapidSync.waitingAt : 0,
      capturePending: autoCapture.pending
        ? { name: autoCapture.pending.name, guid: autoCapture.pending.guid, ageMs: pendingAge, rpcId: autoCapture.pending.rpcId }
        : null,
      creatures: creatures.size,
      creaturesWithPos: creatures.size - noPos,
      knownScenes: [...refreshBodies.keys()],
      hasAttackTemplate: !!attackTemplate,
      hasEatTemplate: eatCmd !== null,
      bagItems: itemBag.size,
      quickFoodSlots: quickFoodSlots.size,
      rateGovernor: rateGovernorView(),
      protocolDrift: [...protocolDrift.values()].sort((a, b) => b.at - a.at).slice(0, 12),
      shadow: { ...shadowStats },
      issues,
    };
  }

  const resolveCurrentRegion = () => {
    const hint = configuredRegionId ? getRegion(configuredRegionId) : null;
    const detected = detectRegion({ uid: playerUid, host: serverHost, port: serverPort });
    if (detected) {
      if (hint && hint.id !== detected.id && regionMismatchLogged !== detected.id) {
        regionMismatchLogged = detected.id;
        pushEvent('session', `detected ${detected.label} server but config region is ${hint.label}; using ${detected.label}`);
      }
      return { ...detected, configuredId: hint ? hint.id : null, source: 'detected' };
    }
    if (hint) return { ...hint, configuredId: hint.id, source: 'configured' };
    const fallback = defaultRegion() || { id: 'unknown', label: 'Unknown', timeZone: '' };
    return { ...fallback, configuredId: null, source: 'default' };
  };

  const setPlayerUid = (uid) => {
    if (uid === null || uid === undefined) return;
    const prevUid = playerUid;
    if (prevUid !== null && prevUid !== undefined && Number(prevUid) !== Number(uid)) {
      // Account/region switched: cached bag, quickbar, shop lists, cook groups,
      // entities and pending captures belong to the previous connection and are
      // not valid on the new server anymore. Learned protocol templates stay.
      const hadBag = itemBag.size;
      itemBag.clear();
      removedBagGuids.clear();
      badFoodUntil.clear();
      quickFoodSlots.clear();
      sellNpcs.clear();
      sellNpcsSceneId = null;
      fastTravelCooldowns.clear();
      sceneRequestBackoffUntil = 0;
      rateGovernor.stats.clear();
      cookRecipes.clear();
      autoSell.running = false;
      autoSell.pending = null;
      autoSell.current = null;
      autoSell.queue = [];
      autoSell.nextAt = 0;
      autoSell.lastError = 'account changed - cleared cached bag';
      const wasAutoCook = autoCook.enabled;
      Object.assign(autoCook, emptyAutoCook(), { enabled: wasAutoCook });
      if (cookAnywhere.pending) cookAnywhere.pending = null;
      const wasAutoCapture = autoCapture.enabled;
      const keepGovernor = autoCapture.governorMs;
      const keepDepth = autoCapture.depth;
      Object.assign(autoCapture, emptyAutoCapture(), {
        enabled: wasAutoCapture, governorMs: keepGovernor, depth: keepDepth,
      });
      autoEat.pendingUntil = 0;
      autoEat.pendingGuid = null;
      autoEat.preparedGuid = null;
      autoEat.preparedAt = 0;
      creatures.clear();
      entities.clear();
      attempted.clear();
      ghostStrikes.clear();
      gatherNodes.clear();
      gatherAttempted.clear();
      cookStoves.clear();
      autoGather.pending = null;
      autoWater.pending = null;
      refreshBodies.clear();
      refreshBodies.set(10030, Buffer.from('08a44e10adc604', 'hex'));
      refreshBodies.set(10000040, Buffer.from('08a54e10b1c704', 'hex'));
      playerPos = null;
      lastMoveReportAt = 0;
      playerEntityId = null;
      playerGuid = null;
      sceneEntities = 0;
      semantic.sceneId = null;
      counters.sceneId = null;
      lastCreatureSceneId = null;
      auxSceneId = 10030;
      regionMismatchLogged = '';
      stateDirty = true;
      dlog('session', `player account changed ${prevUid} -> ${uid}; cleared ${hadBag} cached bag item(s) and stale session state`, {
        prevUid, uid, hadBag,
      }, 'warn');
      pushEvent('session', `account/region changed (${prevUid} -> ${uid}) - cleared previous bag and session state`);
    }
    playerUid = uid;
    counters.playerUid = uid;
    for (const e of entities.values()) {
      if (e.uid === uid) {
        playerEntityId = e.id;
        if (e.x !== null && Date.now() - lastMoveReportAt > 15000) playerPos = { x: e.x, y: e.y, z: e.z };
      }
    }
  };

  const upsertEntity = (id, patch) => {
    if (id === null || id === undefined) return null;
    const key = String(id);
    let e = entities.get(key);
    if (!e) {
      e = { id: key, x: null, y: null, z: null, yaw: null, kind: null, uid: null, name: null, lastSeen: 0 };
      entities.set(key, e);
    }
    if (patch) {
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined && v !== null) e[k] = v;
      }
    }
    e.lastSeen = Date.now();
    if (e.uid !== null && playerUid !== null && e.uid === playerUid) {
      playerEntityId = e.id;
      if (e.x !== null && Date.now() - lastMoveReportAt > 15000) playerPos = { x: e.x, y: e.y, z: e.z };
    }
    // creature entities are keyed by the same guid/id: keep their position fresh
    const cr = creatures.get(e.id);
    if (cr && e.x !== null && e.z !== null) {
      cr.x = e.x;
      cr.y = e.y !== null ? e.y : cr.y;
      cr.z = e.z;
      if (e.yaw !== null) cr.yaw = e.yaw;
      cr.lastSeen = e.lastSeen;
    }
    return e;
  };

  const COOK_STOVE_RE = /^cooking\b|\bstove\b|\bgrill\b|\bcampfire\b|cooking pot/i;
  const noteCookStove = (m) => {
    if (!m) return;
    const guid = varintBigOf(pfield(m, 1));
    const type = numOf(pfield(m, 2));
    const configId = numOf(pfield(m, 3));
    if (guid === null || configId === null) return;
    const cfg = resolveEntityCfg(configId, type) || (Number(configId) === 10261 ? { name: '烹饪台' } : null);
    if (!cfg || (Number(configId) !== 10261 && !COOK_STOVE_RE.test(cfg.name || ''))) return;
    const pos = readLocation(pfield(m, 4));
    cookStoves.set(guid.toString(), {
      guid: guid.toString(),
      configId,
      name: cfg.name,
      x: pos && typeof pos.x === 'number' ? pos.x : null,
      z: pos && typeof pos.z === 'number' ? pos.z : null,
    });
  };

  const applyTransform = (fields, id, extra = null) => {
    const tr = readTransform(fields);
    if (!tr) return;
    const patch = { x: tr.pos.x, y: tr.pos.y, z: tr.pos.z };
    if (tr.yaw !== null) patch.yaw = tr.yaw;
    const e = upsertEntity(id, { ...patch, ...(extra || {}) });
    if (id !== null && playerEntityId !== null && String(id) === playerEntityId && e && Date.now() - lastMoveReportAt > 15000) {
      playerPos = { x: e.x, y: e.y, z: e.z };
    }
  };

  const readEntityRecord = (recFields) => {
    const id = numOf(pfield(recFields, 1));
    const kind = numOf(pfield(recFields, 2));
    const patch = {};
    if (kind !== null) patch.kind = kind;
    const trHost = pfield(recFields, 6);
    if (trHost && trHost.m) applyTransform(trHost.m, id, patch);
    else if (id !== null) upsertEntity(id, patch);
  };

  const applyEntitySync = (fields) => {
    if (!fields) return;
    const id = numOf(pfield(fields, 1));
    const f3 = pfield(fields, 3);
    let uid = null;
    if (f3 && f3.m) uid = numOf(pfield(f3.m, 3));
    const f11 = pfield(fields, 11);
    const patch = {};
    if (uid !== null) patch.uid = uid;
    if (f11 && f11.m) applyTransform(f11.m, id, patch);
    else if (id !== null) upsertEntity(id, patch);
  };

  const registerNames = (fields) => {
    if (!fields) return;
    for (const e of fields) {
      if (!e.m) continue;
      const txt = e.m.find((x) => x.txt && x.txt.length >= 1);
      const idEntry = e.m.find((x) => x.w === 0 && x.v > 1e9);
      if (txt && idEntry) {
        const ent = upsertEntity(idEntry.v, { name: txt.txt });
        if (playerUid !== null && ent && ent.uid === playerUid) playerName = txt.txt;
      }
      registerNames(e.m);
    }
  };

  // ---- cmd 5001 SelfEnterSceneNotify -> SceneAllData -----------------
  // body = "ZSTD" + zstd frame -> zstd decompress -> SelfEnterSceneNotify {
  //   f1 SceneAllData { f1 base, f2 player { f1 PlayerSyncData }, f3 comps,
  //                     f5 SceneEntityData { repeated f1 EntityData dataList } }
  //   }
  // EntityData: f1 guid, f2 entityType, f3 configId, f4 location
  //   location: f100 { f1 { f1:x f2:y f3:z } f2 { f2:yaw } }  (world)
  //          or f101 { f1:x100, f2:z100, f3:dir }             (placement grid)
  // Per-scene plane-grid origin in 0.3m cell-index units at world (x,z)=(0,0).
  // Verified on real client cmd 150 ToPos vs PosF pairs: main island (832,416), star islet 710000068 (64,64).
  // Cell (gx,gz) center world = ((gx-ox)+0.5)*0.3; client ToPos index = floor(x/0.3 + ox).
  const DEFAULT_GRID_ORIGIN = { x: 832, z: 416 };
  let sceneGridOrigin = { x: DEFAULT_GRID_ORIGIN.x, z: DEFAULT_GRID_ORIGIN.z };
  let sceneOriginLearned = false;
  let pendingOriginObs = null;
  const readLocation = (f4) => {
    if (!f4 || !f4.m) return null;
    const world = pfield(f4.m, 100);
    if (world && world.m) {
      const tr = readTransform([{ f: 100, w: 2, m: world.m }]);
      if (tr && tr.pos) return { x: tr.pos.x, y: tr.pos.y, z: tr.pos.z, yaw: tr.yaw, plane: null };
    }
    const plane = pfield(f4.m, 101);
    if (plane && plane.m) {
      const gx = numOf(pfield(plane.m, 1), 0);
      const gz = numOf(pfield(plane.m, 2), 0);
      const layer = numOf(pfield(plane.m, 3), 1);
      if (typeof gx === 'number' && typeof gz === 'number') {
        // f4.f101 PlaneLocationData holds integer cell (gx, gz) on the current scene's 0.3m plane grid.
        // Grid origin varies by scene (auto-learned from client cmd 150 ToPos/PosF pairs).
        const wx = Math.round(((gx - sceneGridOrigin.x + 0.5) * 0.3) * 1000) / 1000;
        const wz = Math.round(((gz - sceneGridOrigin.z + 0.5) * 0.3) * 1000) / 1000;
        return { x: wx, y: 0, z: wz, yaw: null, plane: { x: gx, y: gz, dir: layer || 1 } };
      }
    }
    return null;
  };

  // EntityData f20 is sizeScale as fixed64 double; keep raw source on the entity
  // and derive sizeStar via sizeStarFromScale when projecting to views.
  const readSizeScale = (m) => {
    const e = pfield(m, 20);
    if (!e || e.w !== 1) return null;
    const v = Number(numOf(e, NaN));
    if (!Number.isFinite(v) || v <= 0) return null;
    return Math.round(v * 10000) / 10000;
  };

  // Build a creature record from one EntityData message (cmd 5001 scene
  // entity list and cmd 5018 live entity-create notify share this layout).
  const creatureFromEntityData = (m) => {
    const guid = numOf(pfield(m, 1));
    const type = numOf(pfield(m, 2));
    const configId = numOf(pfield(m, 3));
    if (guid === null || configId === null) return null;
    const cfg = resolveEntityCfg(configId, type);
    const kind = cfg ? cfg.kind : '';
    if (!kind || kind === 'shell') return null; // creature entities only; shells are skipped
    const pos = readLocation(pfield(m, 4));
    const dropE = pfield(m, 44);
    const dropItem = dropE && dropE.m ? {
      configId: numOf(pfield(dropE.m, 1)),
      count: numOf(pfield(dropE.m, 2), 0),
    } : null;
    const rec = {
      guid: String(guid),
      configId,
      type,
      name: cfg.name,
      kind,
      x: pos ? pos.x : null,
      y: pos ? pos.y : 0,
      z: pos ? pos.z : null,
      yaw: pos ? pos.yaw : null,
      plane: pos ? pos.plane : null,
      // Extra EntityData metadata (decomp schema v1: fields 14/21/44/46/61).
      outConfigId: numOf(pfield(m, 14)),
      isAllowedPickup: (numOf(pfield(m, 21), 0) || 0) !== 0,
      sizeScale: readSizeScale(m),
      dropItem,
      colorId: numOf(pfield(m, 46), 0) || 0,
      isFishKing: (numOf(pfield(m, 61), 0) || 0) !== 0,
      outDataMap: readUintMap(m, 11),
      lastSeen: Date.now(),
    };
    Object.defineProperty(rec, 'entityWire', { value: summarizeEntityWireFields(m), enumerable: false });
    return rec;

  };

  // Classify a scene entity into an auto-gather category. Type 101 alone is
  // far too broad (furniture and decor are type 101 too), so floor items must
  // also be pickup-flagged or carry a drop payload.
  const STAR_SHOOTING_CONFIGS = new Set([25036]);
  const STAR_DRIFTING_CONFIGS = new Set([25037, 25038, 25040, 25041]);
  const starCategoryFor = (type, configId, name) => {
    const nm = String(name || '').trim().toLowerCase();
    if (STAR_SHOOTING_CONFIGS.has(Number(configId)) || (Number(type) === 44 && (nm === 'shooting star' || nm === '飞流星'))) return 'shooting-star';
    if (STAR_DRIFTING_CONFIGS.has(Number(configId)) || (Number(type) === 18 && (nm === 'drifting star' || nm === '漂流星'))) return 'drifting-star';
    return null;
  };
  const GATHER_CATEGORY_BY_TYPE = {
    1: 'tree', 8: 'tree',        // trees / wood nodes (type 8 without flowerInfo)
    15: 'mineral',               // Stone / Iron / Quartz / Goldflux deposits
    3: 'plant', 5: 'plant', 27: 'plant', 32: 'plant', 69: 'plant',
    73: 'plant', 74: 'plant', 75: 'plant', 76: 'plant', 77: 'plant',
    44: 'chest', 17: 'mound',
  };
  const SHELL_NAME_RE = /shell|conch|clam|cockle|scallop|oyster|whelk|snail|starfish|urchin/i;
  const gatherCategoryOf = (type, kind, m) => {
    if (!m) return null;
    const pickup = !!pfield(m, 21);
    const dropItem = !!pfield(m, 44);
    const droppedPlayerUid = numOf(pfield(m, 48), 0) || 0;
    const droppedByPlayer = !!pfield(m, 45) || droppedPlayerUid > 0;
    const sourceType = numOf(pfield(m, 73), 0);
    const flowerInfo = pfield(m, 64);
    const cropInfo = pfield(m, 42);
    const cfg = resolveEntityCfg(numOf(pfield(m, 3)), type);
    const shellName = !!(cfg && SHELL_NAME_RE.test(cfg.name || ''));
    if ((flowerInfo && flowerInfo.w === 2) || (cropInfo && cropInfo.w === 2)) return 'plant';
    const entityConfigId = numOf(pfield(m, 3));
    if (entityConfigId !== null && SHELL_GATHER_IDS.has(Number(entityConfigId)) && !droppedByPlayer) return 'shell';
    if (entityConfigId !== null && SNOWDRIFT_CONFIG_IDS.has(Number(entityConfigId))) return 'snowdrift';
    // Placed furniture/decor is also type 101 and often isAllowedPickup, so
    // the pickup flag alone is NOT enough: true loot carries a drop payload,
    // was dropped by a player, or has a drop source type (909 overrides this).
    if (droppedByPlayer || sourceType === 2) return 'bag-drop';
    if (sourceType === 15) return null;
    if (dropItem || sourceType === 16) {
      return shellName ? 'shell' : 'drop';
    }
    if (pickup && shellName) return 'shell';
    if (kind === 'shell') return 'shell';
    return GATHER_CATEGORY_BY_TYPE[type] || null;
  };

  // Build a gather-node record from one EntityData message (same layout as
  // creatureFromEntityData; trees/ores/plants/drops have empty creature kinds).
  const gatherNodeFromEntityData = (m, forceCategory = null) => {
    const guid = varintBigOf(pfield(m, 1));
    const prevNode = guid !== null ? gatherNodes.get(String(guid)) : null;
    const type = numOf(pfield(m, 2)) ?? (prevNode ? prevNode.type : null);
    const configId = numOf(pfield(m, 3)) ?? (prevNode ? prevNode.configId : null);
    if (guid === null || type === null || configId === null) return null;
    const cfg = resolveEntityCfg(configId, type);
    const kind = cfg ? cfg.kind : '';
    const category = starCategoryFor(type, configId, cfg ? cfg.name : '') || gatherCategoryOf(type, kind, m) || forceCategory;
    if (!category) return null;
    const pos = readLocation(pfield(m, 4));
    const fi = pfield(m, 64);
    const fiFields = fi && fi.w === 2 ? (fi.m || []) : null;
    const pi = pfield(m, 42);
    const piFields = pi && pi.w === 2 ? (pi.m || []) : null;
    const ecoRaw = numOf(pfield(m, 58), null);
    const treeInfo = pfield(m, 40);
    let shakeDropCount = null, shakeFruitTotal = null, shakeFruitRemain = null;
    if (treeInfo && treeInfo.w === 2 && treeInfo.m) {
      shakeDropCount = numOf(pfield(treeInfo.m, 4), 0) || 0;
      shakeFruitTotal = 0; shakeFruitRemain = 0;
      for (const fb of pfields(treeInfo.m, 2)) {
        if (fb.w === 0) { shakeFruitTotal += 1; if ((numOf(fb, 0) || 0) > 0) shakeFruitRemain += 1; }
        else if (fb.w === 2 && fb.raw) { for (const bb of fb.raw) { shakeFruitTotal += 1; if (bb) shakeFruitRemain += 1; } }
      }
    }
    const rawEntState = numOf(pfield(m, 5), 0), rawGadState = numOf(pfield(m, 19), 0), rawBehState = numOf(pfield(m, 7), 0);
    if ((type === 1 || type === 8) && ((rawEntState || 0) !== 0 || (rawGadState || 0) !== 0 || (rawBehState || 0) !== 0)) {
      const obKey = configId + ':' + (rawEntState || 0) + ':' + (rawGadState || 0) + ':' + (rawBehState || 0);
      if (!treeStateObs.has(obKey) && treeStateObs.size < 48) treeStateObs.set(obKey, { cfg: configId, state: rawEntState || 0, gadgetState: rawGadState || 0, behaviorId: rawBehState || 0, count: 0, lastAt: 0 });
      const ob = treeStateObs.get(obKey);
      if (ob) { ob.count += 1; ob.lastAt = Date.now(); }
    }
    // f64 FlowerEntityInfo: is_watered_today (bool, f2).
    // f42 CropPlantInfo: water_status enum (f1) 0=PLANT_WATERED, 1=PLANT_UNWATERED, 2=PLANT_DRIED.
    const waterStatus = piFields ? (numOf(pfield(piFields, 1), 0) ?? 0) : null;
    return {
      guid: guid.toString(),
      configId,
      type,
      name: cfg ? cfg.name : ('#' + configId),
      category,
      shakeDropCount,
      digCostEcology: ecoRaw === null ? null : ecoRaw === 1,
      shakeFruitTotal,
      shakeFruitRemain,
      x: pos ? pos.x : (prevNode ? prevNode.x : null),
      y: pos ? pos.y : (prevNode ? prevNode.y : 0),
      z: pos ? pos.z : (prevNode ? prevNode.z : null),
      planeGx: pos && pos.plane ? pos.plane.x : (prevNode && prevNode.planeGx !== undefined ? prevNode.planeGx : null),
      planeGz: pos && pos.plane ? pos.plane.y : (prevNode && prevNode.planeGz !== undefined ? prevNode.planeGz : null),
      addedAt: Date.now(),
      sourceGuid: null,
      pickup: !!pfield(m, 21),
      dropItem: !!pfield(m, 44),
      droppedByPlayer: (!!pfield(m, 45)) || (numOf(pfield(m, 48), 0) || 0) > 0,
      droppedPlayerUid: numOf(pfield(m, 48), 0) || 0,
      sourceType: numOf(pfield(m, 73), 0),
      flower: fiFields ? {
        harvested: numOf(pfield(fiFields, 1), 0) !== 0,
        watered: numOf(pfield(fiFields, 2), 0) !== 0,
        source: 'flower',
      } : (piFields ? {
        harvested: false,
        watered: waterStatus !== 1,
        waterStatus,
        source: 'crop',
      } : null),
    };
  };

  const trackGatherNode = (node) => {
    if (!node) return false;
    const prev = gatherNodes.get(node.guid);
    if (prev) {
      // Flower state notifications may carry only the flag; do not let an
      // update without flowerInfo erase known water/harvest state.
      const flower = node.flower || prev.flower || null;
      let shakeDropCount = node.shakeDropCount;
      if (shakeDropCount === null || shakeDropCount === undefined) shakeDropCount = prev.shakeDropCount;
      let digCostEcology = node.digCostEcology;
      if (digCostEcology === null || digCostEcology === undefined) digCostEcology = prev.digCostEcology === true;
      let shakeFruitRemain = node.shakeFruitRemain;
      if (shakeFruitRemain === null || shakeFruitRemain === undefined) shakeFruitRemain = prev.shakeFruitRemain;
      let shakeFruitTotal = node.shakeFruitTotal;
      if (shakeFruitTotal === null || shakeFruitTotal === undefined) shakeFruitTotal = prev.shakeFruitTotal;
      gatherNodes.set(node.guid, { ...prev, ...node, flower, shakeDropCount, digCostEcology, shakeFruitTotal, shakeFruitRemain, addedAt: prev.addedAt });
      // Server says this flower needs water again: let the next splash retry
      // immediately even if we optimistically marked it watered seconds ago.
      if (flower && flower.watered === false) autoWater.wateredGuids.delete(node.guid);
    } else {
      gatherNodes.set(node.guid, node);
    }
    return !prev;
  };

  let radarCookSetsCache = null;
  const getRadarCookSets = () => {
    if (radarCookSetsCache) return radarCookSetsCache;
    const flower = new Set(), crop = new Set(), forage = new Set();
    try {
      const loaded = loadCookOfficial();
      const items = loaded && loaded.items ? loaded.items : {};
      for (const k of Object.keys(items)) {
        const it = items[k];
        const id = Number(k);
        if (!it) continue;
        if (it.kind === 'flower') flower.add(id);
        if (it.kind === 'crop') crop.add(id);
        if (it.kind === 'forage') forage.add(id);
      }
    } catch { /* catalog optional */ }
    radarCookSetsCache = { flower, crop, forage };
    return radarCookSetsCache;
  };

  // Map a tracked gather node to a non-creature Photon ESP category using packet-side config/type data.
  const gatherEspCatFor = (n) => {
    if (!n) return null;
    const cfgId = Number(n.configId);
    if (MUSHROOM_GATHER_IDS.has(cfgId)) return 'mushroom';
    const sets = getRadarCookSets();
    if (sets.flower.has(cfgId)) return 'flower';
    if (n.flower && n.flower.source === 'flower') return 'flower';
    if (n.category === 'shooting-star' || n.category === 'drifting-star') return 'star';
    if (n.category === 'mineral') return 'ore';
    // Real trees are entity type 1; type 8 non-material entries are flowers or wildgrass 50000.
    if (n.category === 'tree' && Number(n.type) !== 8 && !sets.flower.has(cfgId)) return 'tree';
    if (n.category === 'plant' && (sets.crop.has(cfgId) || sets.forage.has(cfgId) || (n.flower && n.flower.source === 'crop'))) return 'crop';
    if (n.category === 'chest' || n.category === 'drop') return 'drop';
    return null;
  };

  const trackRadarDewEntity = (m) => {
    if (!m) return false;
    const cid = numOf(pfield(m, 3), null);
    if (cid === null || !DEW_RADAR_CONFIG_IDS.has(Number(cid))) return false;
    const g = varintBigOf(pfield(m, 1));
    if (g === null) return false;
    const pos = readLocation(pfield(m, 4));
    const key = String(g);
    const prev = radarDewNodes.get(key);
    let x = pos ? pos.x : null;
    const y = pos ? pos.y : 0;
    let z = pos ? pos.z : null;
    if ((x === null || x === undefined) && prev) x = prev.x;
    if ((z === null || z === undefined) && prev) z = prev.z;
    radarDewNodes.set(key, { guid: key, configId: Number(cid), x, y, z, lastSeen: Date.now() });
    return true;
  };

  // SceneAllData.f3 SceneNpcData { repeated NpcSyncData sync_data_list = 1 }; NpcSyncData { guid=1, config_id=2, location=5, is_hidden=12 }.
  const trackSceneNpcs = (sceneAllFields) => {
    const npcWrap = pfield(sceneAllFields, 3);
    if (!npcWrap || !npcWrap.m) return;
    for (const w of npcWrap.m) {
      if (w.f !== 1 || !w.m) continue;
      const g = varintBigOf(pfield(w.m, 1));
      if (g === null) continue;
      const hidden = numOf(pfield(w.m, 12), 0) || 0;
      const key = String(g);
      if (hidden) { radarNpcNodes.delete(key); continue; }
      const cfgId = numOf(pfield(w.m, 2), 0) || 0;
      const pos = readLocation(pfield(w.m, 5));
      radarNpcNodes.set(key, { guid: key, configId: cfgId, x: pos ? pos.x : null, y: pos ? pos.y : 0, z: pos ? pos.z : null, lastSeen: Date.now() });
    }
  };

  // cmd 5018 s2c EntityDataNotify: f1 = EntityData for one newly spawned or
  // updated entity. Creatures appear here the moment the server spawns them.
  const applyEntityCreateNotify = (body) => {
    const root = parseDeep(body);
    let added = 0;
    for (const wrap of pfields(root, 1)) {
      if (!wrap.m) continue;
      const rec = creatureFromEntityData(wrap.m);
      if (!rec) continue;
      const isNew = !creatures.has(rec.guid);
      creatures.set(rec.guid, rec);
      if (isNew) added += 1;
    }
    // Gatherable entities (trees / ores / plants / floor drops) share the
    // same notify; track them for auto gather.
    for (const wrap of pfields(root, 1)) {
      if (!wrap.m) continue;
      if (trackGatherNode(gatherNodeFromEntityData(wrap.m))) stateDirty = true;
      trackRadarDewEntity(wrap.m);
      trackMeteoritePitEntity(wrap.m);
      noteCookStove(wrap.m);
      noteStallEntity(wrap.m);
      notePlanetTreeEntity(wrap.m);
    }
    if (added > 0) stateDirty = true;
    return added;
  };

  // cmd 5017 s2c EntityRemoveNotify: f1 packed repeated uint64 guids.
  const applyEntityRemoveNotify = (body) => {
    const root = parseDeep(body);
    let removed = 0;
    for (const field of pfields(root, 1)) {
      if (!field.raw || !field.raw.length) continue;
      let pos = 0;
      while (pos < field.raw.length) {
        const v = readVarintBig(field.raw, pos);
        if (!v) break;
        pos = v.pos;
        const guid = v.value.toString();
        if (removeCreature(guid)) removed += 1;
        // A creature that disappears while we have an attack in flight (or
        // just acked) is a real capture; credit it for governor/statistics.
        const capPend = autoCapture.pendings.get(guid);
        if (capPend) {
          clearCapturePending(guid);
          pushCaptureAck(capPend);
          checkCaptureConfirmed(capPend.configId, capPend);
        } else {
          const ackIdx = autoCapture.acks.findIndex((a) => a.guid === guid);
          if (ackIdx >= 0) checkCaptureConfirmed(autoCapture.acks[ackIdx].configId, autoCapture.acks.splice(ackIdx, 1)[0]);
        }
        // Gather nodes disappear through the same notify: a tree that broke,
        // a drop that was picked up, a plant that was harvested.
        cookStoves.delete(guid);
        dailyStallCache.delete(guid);
        radarDewNodes.delete(guid);
        if (meteoritePits.delete(guid)) stateDirty = true;
        if (gatherNodes.delete(guid)) {
          stateDirty = true;
          const pg = autoGather.pending;
          if (pg && pg.guid === guid) {
            if (pg.cmd === 992) finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped');
            else if (pg.cmd === 943) finishGatherPending('picked');
            else if (pg.cmd === 3601) finishGatherPending('harvested');
          }
        }
      }
    }
    if (removed > 0) stateDirty = true;
    return removed;
  };

  const applySceneData = (body) => {
    let dec = body;
    if (body.length > 8 && body.subarray(0, 4).toString('latin1') === 'ZSTD') {
      dec = zlib.zstdDecompressSync(body.subarray(4));
    }
    const root = parseDeep(dec);
    const scene = pfield(root, 1);
    if (!scene || !scene.m) return;
    const f = scene.m;
    let parsedSceneId = null;
    let shadowExpect = null;
    const prevSceneBefore = semantic.sceneId;
    const base = pfield(f, 1);
    if (base && base.m) {
      const realSceneId = numOf(pfield(base.m, 1), null);
      if (typeof realSceneId === 'number') semantic.sceneConfigId = realSceneId;
      const sceneId = numOf(pfield(base.m, 3));
      if (sceneId !== null) {
        semantic.sceneId = sceneId; counters.sceneId = sceneId; parsedSceneId = sceneId;
        if (debugInfo.enabled || !shadowSceneSeen.has(sceneId)) {
          shadowSceneSeen.add(sceneId);
          try {
            const shadow = decodeSchema('Proto.SelfEnterSceneNotify', dec, { maxArray: 512, maxDepth: 4 });
            if (shadow) {
              if (shadow.unknown.length) recordProtocolDrift('body', 5001, 'Proto.SelfEnterSceneNotify', shadow.unknown);
              const sd = (shadow.value && shadow.value.sceneData) || {};
              const bd = sd.baseData || {};
              const list = sd.entityData && Array.isArray(sd.entityData.dataList) ? sd.entityData.dataList : [];
              shadowExpect = {
                sceneId: Number(bd.resourceId) || 0,
                entities: list.length,
                capped: list.length >= 512,
              };
            }
          } catch { /* shadow is diagnostics only */ }
        }
      }
      // Handshake bodies (5002/5021/5014) use base f1/f2/f5 (scene type,
      // instance, uid); remember them so hidden resyncs can synthesize them.
      sceneBaseFields = {
        f1: numOf(pfield(base.m, 1), 0) || 0,
        f2: numOf(pfield(base.m, 2), 0) || 0,
        uid: numOf(pfield(base.m, 5), playerUid ?? 0) || 0,
      };
    }
    const playerWrap = pfield(f, 2);
    const pmsg = playerWrap && playerWrap.m ? pfield(playerWrap.m, 1) : null;
    if (pmsg && pmsg.m) {
      const uid = numOf(pfield(pmsg.m, 1));
      if (uid !== null) setPlayerUid(uid);
      const gEntry = pfield(pmsg.m, 2);
      if (gEntry) playerGuid = varintBigOf(gEntry);
      const nm = pfield(pmsg.m, 3);
      if (nm && nm.txt) { playerName = nm.txt; counters.playerName = nm.txt; }
      // PlayerSyncData.location (SceneLocation): f1 -> PosF { f1:x, f2:y, f3:z, f4:ang }
      const loc = pfield(pmsg.m, 4);
      const posMsg = loc && loc.m ? pfield(loc.m, 1) : null;
      if (posMsg && posMsg.m) {
        const px = numOf(pfield(posMsg.m, 1), 0);
        const py = numOf(pfield(posMsg.m, 2), 0);
        const pz = numOf(pfield(posMsg.m, 3), 0);
        if (typeof px === 'number' && typeof pz === 'number' && Date.now() - lastMoveReportAt > 15000) playerPos = { x: px, y: py || 0, z: pz };
      }
    }
    const ed = pfield(f, 5);
    // A 5001 scene payload replaces the whole entity list. If field 5 is
    // missing/empty the scene genuinely has zero entities, so clear stale
    // creatures instead of keeping the previous list alive.
    if (parsedSceneId !== null || (ed && ed.m)) {
      creatures.clear();
      attempted.clear();       // guids are all new after a full scene rebuild
      ghostStrikes.clear();
      gatherNodes.clear();     // scene resources are rebuilt too
      if (meteoritePitsSceneId !== null && parsedSceneId !== null && Number(meteoritePitsSceneId) !== Number(parsedSceneId)) meteoritePits.clear();
      if (parsedSceneId !== null) meteoritePitsSceneId = Number(parsedSceneId);
      radarDewNodes.clear();
      radarNpcNodes.clear();
      trackSceneNpcs(f);
      shellGatherResetForScene();
      snowdriftGatherResetForScene();
      mushroomGatherResetForScene();
      lootPickupResetForScene();
      otherPlayers.clear();
      // Official SelfEnterSceneNotify -> SceneAllData.f2 (ScenePlayerData) -> repeated f1 PlayerSyncData:
      // each PlayerSyncData has f1 player_uid, f2 player_guid, f3 nickname. Roster entries are
      // authoritative for scene membership (sticky; removed by 5005 or next 5001 roster rebuild).
      if (playerWrap && playerWrap.m) {
        for (const pe of playerWrap.m) {
          if (pe.f !== 1 || !pe.m) continue;
          const pu = numOf(pfield(pe.m, 1));
          if (pu === null) continue;
          if (playerUid !== null && Number(pu) === Number(playerUid)) continue;
          const pgEntry = pfield(pe.m, 2);
          if (pgEntry && playerGuid !== null && String(varintBigOf(pgEntry)) === String(playerGuid)) continue;
          const nmE = pfield(pe.m, 3);
          multiGuardTouchPlayer(pu, nmE && nmE.txt ? nmE.txt : '', null, false, true);
        }
        multiGuardEvaluate(Date.now());
      }
      gatherAttempted.clear();
      cookStoves.clear();
      autoGather.pending = null;
      autoWater.pending = null;
      let total = 0;
      if (ed && ed.m) {
        for (const wrap of ed.m) {
          if (wrap.f !== 1 || !wrap.m) continue;
          const m = wrap.m;
          total += 1;
          const rec = creatureFromEntityData(m);
          if (rec) creatures.set(rec.guid, rec);
          trackGatherNode(gatherNodeFromEntityData(m));
          trackRadarDewEntity(m);
          trackMeteoritePitEntity(m);
          noteCookStove(m);
          noteStallEntity(m);
          notePlanetTreeEntity(m);
        }
      }
      sceneEntities = total;
      stateDirty = true;
      if (shadowExpect) {
        shadowNote(5001, 'Proto.SelfEnterSceneNotify', {
          sceneId: Number(parsedSceneId) || 0,
          entities: total,
        }, {
          sceneId: shadowExpect.sceneId,
          entities: shadowExpect.capped ? total : shadowExpect.entities,
        });
      }
    }
    if (parsedSceneId !== null) {
      // Shop sell lists are scene-scoped (same-scene resync keeps them).
      if (parsedSceneId !== prevSceneBefore) { sellNpcs.clear(); sellNpcsSceneId = parsedSceneId; }
      // Attach the scene to the fast-travel point that most recently produced
      // a client 902 (independent of the refreshBodies pairing below).
      if (fastTravel.lastPointId !== null && Date.now() - fastTravel.lastPointAt < 15000) {
        const rec = fastTravel.points.get(fastTravel.lastPointId);
        if (rec && rec.sceneId !== parsedSceneId) {
          rec.sceneId = parsedSceneId;
          stateDirty = true;
          dlog('travel', `fast-travel point ${rec.pointId} leads to scene ${parsedSceneId}`);
        }
      }
      if (parsedSceneId !== prevSceneBefore || autoRefresh.phase === 'waiting_resync') {
        if (autoCapture.pending) dlog('capture', `pending capture cleared by 5001 scene ${parsedSceneId}`, { guid: autoCapture.pending.guid });
        clearAllCapturePending();
        autoCapture.capturedGuids.clear();
        autoCapture.currentTarget = null;
      }
      sceneLoading = true;
      sceneLoadingSince = Date.now();
      sceneReadyAt = 0;
      sceneLoadSeq += 1;
      sceneGridOrigin = { x: DEFAULT_GRID_ORIGIN.x, z: DEFAULT_GRID_ORIGIN.z };
      sceneOriginLearned = false;
      pendingOriginObs = null;
      const now = Date.now();
      const clientIntent = clientSceneIntentAt > 0 && now - clientSceneIntentAt < CLIENT_SCENE_INTENT_MS;
      const hadPendingStealth = sceneSyncPendingAt > 0;
      const hideForStealth = hadPendingStealth && now - sceneSyncPendingAt < 6000
        && liveInWorld && !clientIntent;
      sceneSyncPendingAt = 0;
      // Pair a real cmd 902 request with the scene its cmd 5001 loaded, so the
      // refresh pair keeps working on accounts/scenes with different ids.
      // Never pair a hidden resync 5001 (same scene, fake reload) and never
      // map the same 902 body to a second scene (that corrupted refreshBodies
      // and made switch refresh enter the current scene -> 903 retcode 582).
      if (lastObserved902 && Date.now() - lastObserved902.at < 15000) {
        const bodyHex = lastObserved902.body.toString('hex');
        const owner = [...refreshBodies.entries()].find(([id, b]) => id !== parsedSceneId && b.toString('hex') === bodyHex);
        if (hideForStealth) {
          dlog('refresh', `paired 902 body ignored on hidden resync 5001 scene=${parsedSceneId}`);
        } else if (owner) {
          dlog('refresh', `paired 902 body ${bodyHex} already belongs to scene ${owner[0]}; not mapping to ${parsedSceneId}`);
          lastObserved902 = null;
        } else {
          refreshBodies.set(parsedSceneId, Buffer.from(lastObserved902.body));
          dlog('refresh', `learned 902 body for scene ${parsedSceneId}: ${bodyHex}`);
          lastObserved902 = null;
          stateDirty = true;
        }
      }
      const inSwitchPhase = autoRefresh.phase === 'waiting_enter' || autoRefresh.phase === 'settle_enter' || autoRefresh.phase === 'waiting_return';
      const switchingTarget = autoRefresh.targetScene;
      if (inSwitchPhase && switchingTarget !== null && parsedSceneId !== switchingTarget) {
        // 10030 aux scene: never let it overwrite the target scene even if it
        // happens to contain >=5 entities.
        auxSceneId = parsedSceneId;
        stateDirty = true;
      } else if (creatures.size >= 5) {
        lastCreatureSceneId = parsedSceneId;
        stateDirty = true;
      } else if (lastCreatureSceneId !== null && parsedSceneId !== lastCreatureSceneId) {
        auxSceneId = parsedSceneId;
        stateDirty = true;
      }
      dlog('scene', `5001 scene=${parsedSceneId} prev=${prevSceneBefore} entities=${sceneEntities} creatures=${creatures.size} phase=${autoRefresh.phase} seq=${sceneLoadSeq} stealth=${hideForStealth}`, {
        targetScene: lastCreatureSceneId, auxSceneId, sceneLoadSeq, sceneBaseFields,
      });
      if (hadPendingStealth && !hideForStealth) {
        // Not a resync answer (e.g. the real login 5001): make sure the client
        // still receives it instead of being swallowed by stealth.
        stealthHide = false;
        stealthHideAt = 0;
        suppressServerPacket = false;
        dlog('sync', '5001 arrived too late for pending resync (stealth window expired or not in world)', { parsedSceneId });
      }
      if (hideForStealth) {
        stealthHide = true;
        stealthHideAt = now;
        suppressServerPacket = true;
        const b = sceneBaseFields;
        const idx = pbMessage(1, [
          pbVarint(1, b.f1 || 0),
          pbVarint(2, b.f2 || 0),
          pbVarint(3, b.uid || 0),
        ]);
        allowInjectDuringSceneLoad = true;
        try {
          injectCommand(5002, Buffer.concat([pbVarint(1, b.f1 || 0), pbVarint(2, b.f2 || 0)]));
          injectCommand(5021, Buffer.from(idx));
          injectCommand(5014, Buffer.from(idx));
        } finally {
          allowInjectDuringSceneLoad = false;
        }
        pushEvent('sync', `stealth resync: 5001 hidden from client, handshake sent (${b.f1}/${b.f2}/${b.uid})`);
        dlog('sync', `synthetic handshake sent for scene ${parsedSceneId}`, { base: b });
      }
    }
  };

  const removeCreature = (guid) => {
    const key = String(guid);
    ghostStrikes.delete(key);
    const prevRemoved = creatures.get(key);
    if (prevRemoved) {
      recentRemovedCreatures.push({ at: Date.now(), rec: prevRemoved });
      if (recentRemovedCreatures.length > 64) recentRemovedCreatures.shift();
    }
    if (creatures.delete(key)) {
      attempted.delete(key);
      return true;
    }
    return false;
  };

  const findCreatureByConfig = (configId) => {
    for (const c of creatures.values()) if (c.configId === configId) return c;
    return null;
  };

  const syncCapturePendingView = () => {
    const list = [...autoCapture.pendings.values()];
    autoCapture.pending = list.length ? list[list.length - 1] : null;
    autoCapture.currentTarget = autoCapture.pending ? {
      guid: autoCapture.pending.guid,
      name: autoCapture.pending.name,
      configId: autoCapture.pending.configId,
    } : null;
  };

  const clearCapturePending = (guid) => {
    autoCapture.pendings.delete(String(guid));
    syncCapturePendingView();
  };

  const clearAllCapturePending = () => {
    autoCapture.pendings.clear();
    autoCapture.acks.length = 0;
    autoCapture.lastAcked = null;
    syncCapturePendingView();
  };

  const pushCaptureAck = (pend) => {
    const rec = {
      guid: pend.guid, configId: pend.configId, name: pend.name,
      rpcId: pend.rpcId, isFishKing: pend.isFishKing === true, at: Date.now(),
    };
    autoCapture.acks.push(rec);
    if (autoCapture.acks.length > 12) autoCapture.acks.shift();
    autoCapture.lastAcked = rec;
  };

  const takeCaptureAck = (configId) => {
    const now = Date.now();
    while (autoCapture.acks.length && now - autoCapture.acks[0].at > 8000) autoCapture.acks.shift();
    let idx = -1;
    if (configId !== null && configId !== undefined) {
      idx = autoCapture.acks.findIndex((a) => a.configId === configId);
    }
    if (idx < 0 && autoCapture.acks.length) idx = 0;
    if (idx < 0) return null;
    return autoCapture.acks.splice(idx, 1)[0];
  };

  function buildEvidenceRecord(source, cfg, base, fieldsSummary, sizeScale, isFishKingFlag, rewardMeta) {
    const info = creatureInfo(cfg);
    const recMeta = base || {};
    let reward = null;
    if (rewardMeta) {
      reward = {
        starLevel: rewardMeta.starLevel ?? null,
        colorVariantId: rewardMeta.colorVariantId ?? null,
        itemGuid: rewardMeta.itemGuid || null,
        countBefore: rewardMeta.countBefore ?? null,
        countPost: rewardMeta.countPost ?? null,
        shiny: !!rewardMeta.shiny,
      };
    }
    return {
      v: 1,
      at: Date.now(),
      source,
      configId: Number(cfg) || null,
      name: recMeta.name || (info && info.name) || null,
      nameZh: nameZhOf(cfg) || recMeta.nameZh || null,
      entityType: recMeta.type ?? null,
      rarity: info && info.rarity ? Number(info.rarity) : null,
      isFishKing: isFishKingFlag === true,
      f61: fieldsSummary ? (fieldsSummary['61'] ?? null) : null,
      sizeScale: sizeScale ?? null,
      sizeStar: sizeStarFromScale(sizeScale),
      colorId: recMeta.colorId ?? null,
      outConfigId: recMeta.outConfigId ?? null,
      outDataMap: recMeta.outDataMap || {},
      dropItem: recMeta.dropItem || null,
      entityFields: fieldsSummary || null,
      reward,
    };
  }

  function recordCaptureEvidence(entry) {
    if (!EVIDENCE_FILE) return false;
    try {
      const curSize = fs.existsSync(EVIDENCE_FILE) ? fs.statSync(EVIDENCE_FILE).size : 0;
      if (curSize > 4 * 1024 * 1024) fs.writeFileSync(EVIDENCE_FILE, '', 'utf8');
      fs.appendFileSync(EVIDENCE_FILE, JSON.stringify(entry) + '\n', 'utf8');
      return true;
    } catch (error) {
      // Evidence logging must never interrupt capture tracking; surface error count in state.
      evidenceWriteErrors += 1;
      return false;
    }
  }

  const checkCaptureConfirmed = (configId, record = null, rewardMeta = null) => {
    const pend = record || autoCapture.pending;
    if (!pend) return false;
    if (configId !== undefined && configId !== null && configId !== pend.configId) return false;
    if (autoCapture.capturedGuids.has(String(pend.guid))) return false;
    const info = creatureInfo(pend.configId);
    const shownName = info?.name || pend.name || ('#' + pend.guid);
    const rewardStars = rewardMeta && Number.isInteger(rewardMeta.starLevel) && rewardMeta.starLevel > 0
      ? rewardMeta.starLevel : null;
    const shiny = !!(rewardMeta && rewardMeta.shiny);
    const colorVariantId = rewardMeta && rewardMeta.colorVariantId !== undefined && rewardMeta.colorVariantId !== null
      ? rewardMeta.colorVariantId : null;
    const rewardCountBefore = rewardMeta && Number.isFinite(Number(rewardMeta.countBefore)) ? Number(rewardMeta.countBefore) : null;
    const rewardCountPost = rewardMeta && Number.isFinite(Number(rewardMeta.countPost)) ? Number(rewardMeta.countPost) : null;
    const rewardItemGuid = rewardMeta && rewardMeta.itemGuid ? String(rewardMeta.itemGuid) : null;
    const isFishKing = pend.isFishKing === true;
    const speciesKey = String(pend.configId);
    const newSpecies = !collection.species.has(speciesKey);
    collection.species.add(speciesKey);
    collection.totalCaught += 1;
    if (shiny) collection.shinyCount += 1;
    if (isFishKing) collection.fishKingCount += 1;
    // Shiny probe: record observed spawn color/out hints vs authoritative 364
    // reward (debug diagnostics only; never fabricates a shiny result).
    const spawnHint = (Number(pend.spawnColorId) > 0)
      || (pend.spawnOutConfigId !== null && pend.spawnOutConfigId !== undefined)
      || !!(pend.spawnOutDataMap && Object.keys(pend.spawnOutDataMap).length);
    if (shiny || spawnHint) {
      dlog('capture', `shiny probe ${shownName}: reward colorVariantId=${colorVariantId ?? 0} spawnColorId=${pend.spawnColorId ?? 0} outConfigId=${pend.spawnOutConfigId ?? '?'} outData=${JSON.stringify(pend.spawnOutDataMap || {})}`, {
        configId: pend.configId, guid: pend.guid, shiny, colorVariantId,
        spawnColorId: pend.spawnColorId ?? 0, spawnOutConfigId: pend.spawnOutConfigId ?? null,
        spawnOutDataMap: pend.spawnOutDataMap || {}, starLevel: rewardStars,
      });
    }
    autoCapture.capturedGuids.add(String(pend.guid));
    if (autoCapture.capturedGuids.size > 2000) {
      const oldest = autoCapture.capturedGuids.values().next().value;
      if (oldest !== undefined) autoCapture.capturedGuids.delete(oldest);
    }
    removeCreature(pend.guid);
    clearCapturePending(pend.guid);
    if (autoCapture.lastAcked && autoCapture.lastAcked.guid === pend.guid) autoCapture.lastAcked = null;
    autoCapture.captured += 1;
    dailyStats.recordCatch({
      configId: pend.configId,
      name: shownName,
      rarity: info && info.rarity ? Number(info.rarity) : 1,
      shiny,
      isFishKing,
      kind: dailyKindFor(pend.configId),
    });
    autoCapture.cleanSinceBackoff += 1;
    autoCapture.successStreak += 1;
    // Clean streak: walk the governor back down toward the floor and, after a
    // sustained clean run, allow one more pipelined attack. Do NOT touch
    // nextAt here: it was set at send time (lastSend + governor), so a fast
    // ack never pushes the next attack back.
    if (autoCapture.successStreak >= 5) {
      autoCapture.successStreak = 0;
      autoCapture.governorMs = Math.max(
        autoCapture.governorFloorMs || autoCapture.minGapMs,
        autoCapture.minGapMs,
        Math.round(autoCapture.governorMs * 0.93));
    }
    // If the server has been generous for a long clean run, slowly loosen the
    // remembered floor so a raised limit can be rediscovered.
    autoCapture.capturesSinceLimit = (autoCapture.capturesSinceLimit || 0) + 1;
    if (autoCapture.capturesSinceLimit >= 80) {
      autoCapture.capturesSinceLimit = 0;
      if (autoCapture.governorFloorMs > autoCapture.minGapMs) {
        autoCapture.governorFloorMs = Math.max(autoCapture.minGapMs, Math.round(autoCapture.governorFloorMs * 0.95));
      }
    }
    if (autoCapture.cleanSinceBackoff >= 12 && autoCapture.depth < autoCapture.maxDepth) {
      autoCapture.cleanSinceBackoff = 0;
      autoCapture.depth += 1;
    }
    // Display-only relaxation of the last backoff; the governor itself walks
    // down via the clean-capture streak above.
    autoCapture.paceMs = Math.max(0, (autoCapture.paceMs || 0) - 100);
    stateDirty = true;
    dlog('capture', `confirmed ${pend.name || pend.guid} (cfg ${pend.configId}, rpc ${pend.rpcId})`, { guid: pend.guid, left: creatures.size, governorMs: autoCapture.governorMs, depth: autoCapture.depth });
    pushEvent('capture', `captured ${shownName} (config ${pend.configId})`);
    const sizeStar = sizeStarFromScale(pend.sizeScale);
    pushCaptureLog({
      ok: true,
      status: 'success',
      name: shownName,
      guid: pend.guid,
      configId: pend.configId,
      rpcId: pend.rpcId,
      icon: info?.icon || null,
      rarity: info && info.rarity ? Number(info.rarity) : null,
      sizeScale: pend.sizeScale ?? null,
      sizeStar,
      starLevel: rewardStars,
      shiny,
      colorVariantId,
      rewardItemGuid,
      rewardCountBefore,
      rewardCountPost,
      isFishKing,
      newSpecies,
      detail: `config ${pend.configId} · rpc ${pend.rpcId}`
        + (sizeStar ? ` · 体型 ${sizeStar}★` : '')
        + (rewardCountPost !== null ? ` · count ${rewardCountPost}` : '')
        + (isFishKing ? ' · Fish King' : ''),
    });
    const evidenceBase = {
      name: pend.name,
      type: pend.entityType !== undefined ? pend.entityType : null,
      colorId: pend.spawnColorId ?? null,
      outConfigId: pend.spawnOutConfigId ?? null,
      outDataMap: pend.spawnOutDataMap || {},
    };
    recordCaptureEvidence(buildEvidenceRecord(
      'capture-confirmed',
      pend.configId,
      evidenceBase,
      pend.entityWire || null,
      pend.sizeScale,
      pend.isFishKing,
      rewardMeta,
    ));
    return true;
  };

  // cmd 1670 ItemOwnedStateNotify: collection ownership snapshot, not proof
  // that our capture request succeeded (it also fires for unrelated spawns).
  const applyOwnedNotify = (body) => {
    // Intentionally not used for capture confirmation; see cmd 364 / 1631.
  };

  // Parse a bag-change notification (s2c cmd 1631) and update item inventory.
  const trackBagItems = (body) => {
    const root = parseDeep(body);
    const now = Date.now();
    let changed = false;
    let captureCfg = null;
    let captureAck = null;
    const parsedOps = [];
    for (const opE of pfields(root, 3)) {
      const op = opE.m;
      if (!op) continue;
      const oper = pfield(op, 1);
      if (!oper || !oper.m) continue;
      const itemE = pfield(oper.m, 1);
      if (!itemE || !itemE.m) continue;
      const item = itemE.m;
      const cfg = numOf(pfield(item, 1));
      const guidBig = varintBigOf(pfield(item, 2));
      if (cfg === null || guidBig === null) continue;
      const guid = guidBig.toString();
      const itemCount = numOf(pfield(item, 4), 0);
      const targetCount = numOf(pfield(oper.m, 3));
      const fromCount = numOf(pfield(oper.m, 2));
      // ItemOperation.targetCount is the authoritative new stack count when
      // present; older/partial notifications only carry Item.count (f4).
      let count = itemCount;
      if (targetCount !== null && targetCount !== undefined) count = Number(targetCount) || 0;
      else if (!itemCount && fromCount !== null && fromCount !== undefined && Number(fromCount) === 0) count = 0;
      if (targetCount !== null && targetCount !== undefined && Number(targetCount) !== Number(itemCount) && debugInfo.enabled) {
        dlog('bag', `1631 count mismatch guid=${guid}: item.count=${itemCount} from=${fromCount ?? '?'} target=${targetCount}; using targetCount`);
      }
      parsedOps.push({ configId: cfg, guid, count });
      if (count > 0) {
        const prev = itemBag.get(guid) || null;
        const cvRaw = numOf(pfield(item, 20));
        const colorVariantId = cvRaw !== null ? cvRaw : (prev ? (prev.colorVariantId || 0) : 0);
        const spRaw = numOf(pfield(item, 16));
        const sellPrice = spRaw !== null ? spRaw : (prev && prev.sellPrice !== undefined ? prev.sellPrice : null);
        itemBag.set(guid, {
          guid, configId: cfg, count, at: now,
          uid: playerUid !== null ? playerUid : (prev ? prev.uid ?? null : null),
          colorVariantId: Number(colorVariantId) || 0,
          starLevel: numOf(pfield(item, 14), 0) || 0,
          sellPrice: sellPrice === null || sellPrice === undefined ? null : Number(sellPrice),
          isTakeOn: (numOf(pfield(item, 8), 0) || 0) !== 0,
        });
        badFoodUntil.delete(guid);
        removedBagGuids.delete(guid);
        if (autoCapture.pending && autoCapture.pending.configId === cfg) captureCfg = cfg;
        else if (!captureAck) {
          const ack = autoCapture.acks.find((a) => a.configId === cfg && Date.now() - a.at < 8000);
          if (ack) { captureAck = ack; captureCfg = cfg; }
        }
      } else {
        itemBag.delete(guid);
        removedBagGuids.add(guid);
      }
      changed = true;
    }
    // Shadow schema parser: decode the same 1631 payload with the field tables
    // and compare the operation list; never feeds itemBag.
    try {
      const shadow = decodeSchema('Proto.PlayerBagDataChangeNotify', body, { maxArray: 256 });
      if (shadow) {
        if (shadow.unknown.length) recordProtocolDrift('body', 1631, 'Proto.PlayerBagDataChangeNotify', shadow.unknown);
        const schemaOps = (shadow.value.operationListNew || []).map((op) => {
          const inner = op && op.operation ? op.operation : {};
          const item = inner.item || {};
          const tc = inner.targetCount !== undefined ? Number(inner.targetCount) || 0 : null;
          const ic = Number(item.count) || 0;
          return {
            configId: Number(item.conFigID),
            guid: String(item.gUID ?? ''),
            count: tc !== null ? tc : ic,
          };
        }).filter((o) => Number.isFinite(o.configId) && o.guid && o.guid !== 'undefined');
        shadowNote(1631, 'Proto.PlayerBagDataChangeNotify', parsedOps, schemaOps);
      }
    } catch { /* shadow is diagnostics only */ }
    if (changed && itemBag.size > 1200) {
      const all = [...itemBag.values()].sort((a, b) => (a.at || 0) - (b.at || 0));
      while (all.length > 1000) itemBag.delete(all.shift().guid);
    }
    if (changed) {
      syncCookIngredientConfigs();
      if (autoCook.pending) confirmAutoCookFromBag(now);
      if (captureCfg !== null) {
        checkCaptureConfirmed(captureCfg, captureAck);
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      }
    }
  };

  // s2c 1634 PlayerAllBagsNotify: { repeated f1 bagInfoList PlayerBagInfo, f2 bagManagerType }.
  // PlayerBagInfo.f2 itemManager (ItemManager): repeated f1 itemList Item, f3 gridCapacity.
  // bagManagerType 1 = full bag snapshot; 2 = capacity-only follow-up (NEVER clear rows).
  const trackFullBagSnapshot = (body) => {
    let decBuf = body;
    try {
      if (body && body.length >= 4 && body.subarray(0, 4).toString('latin1') === 'ZSTD') decBuf = zlib.zstdDecompressSync(body.subarray(4));
    } catch { return false; }
    if (!decBuf || !decBuf.length) return false;
    const root = parseDeep(decBuf);
    const managerType = numOf(pfield(root, 2));
    if (managerType !== 1) return false;
    const now = Date.now();
    const nextBag = new Map();
    for (const bagE of pfields(root, 1)) {
      if (!bagE.m) continue;
      const imE = pfield(bagE.m, 2);
      if (!imE || !imE.m) continue;
      for (const itE of pfields(imE.m, 1)) {
        if (!itE.m) continue;
        const cfg = numOf(pfield(itE.m, 1));
        const g5 = varintBigOf(pfield(itE.m, 5));
        const g2 = varintBigOf(pfield(itE.m, 2));
        const guidBig = (g5 !== null && g5 > 0n) ? g5 : g2;
        const cnt = numOf(pfield(itE.m, 4), 0);
        if (cfg === null || guidBig === null || guidBig <= 0n || cnt <= 0) continue;
        const guid = guidBig.toString();
        const prev = itemBag.get(guid);
        const cv = numOf(pfield(itE.m, 20), 0) || 0;
        const sp = numOf(pfield(itE.m, 16));
        let sellPrice = prev && prev.sellPrice !== undefined ? prev.sellPrice : null;
        if (sp !== null && sp !== undefined) sellPrice = Number(sp);
        nextBag.set(guid, {
          guid, configId: cfg, count: cnt, at: now,
          uid: playerUid !== null ? playerUid : (prev && prev.uid !== undefined ? prev.uid : null),
          colorVariantId: Number(cv) || 0,
          starLevel: numOf(pfield(itE.m, 14), 0) || 0,
          sellPrice,
          isTakeOn: (numOf(pfield(itE.m, 8), 0) || 0) !== 0,
        });
      }
    }
    for (const guid of itemBag.keys()) if (!nextBag.has(guid)) removedBagGuids.add(guid);
    itemBag.clear();
    for (const [guid, rec] of nextBag) {
      itemBag.set(guid, rec);
      removedBagGuids.delete(guid);
      badFoodUntil.delete(guid);
    }
    bagFullSnapshot = true;
    syncCookIngredientConfigs();
    stateDirty = true;
    dlog('bag', '1634 full bag snapshot applied items=' + nextBag.size);
    return true;
  };

  // ---- auto cook protocol learning -----------------------------------
  // Live game (2026-12 update) cooks with CookFinishBatchReq (c2s 3935):
  //   CookFinishBatchReq: f1 stoveGuid, repeated f2 CookFinishIngredientData
  //     { repeated f1 GuidCountPair { f1 guid, f2 count } },
  //     f3 recipeId, f4 isFreeMode
  //   CookFinishBatchRsp: f1 retcode?, f2 req echo, repeated f3 result
  //     { extraInfo, resultFood { itemConfigId, count } }
  // A batch entry is one cooked portion; the manual cook teaches the exact
  // command id, stove, recipe, ingredient configs and output food config.
  // Older/other builds use legacy CookFinishReq:
  //   repeated f1 { f1 guid, f2 count }, f2 bool, f3 recipeId, f4 stoveGuid
  //   rsp f1 extraInfo, f2 req echo, f3 resultFood, f4 retcode
  function parseCookPairFields(fields) {
    if (!fields || !fields.length) return null;
    let guid = null;
    let count = null;
    for (const e of fields) {
      if (e.f === 1 && e.w === 0 && guid === null) {
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        guid = gb.toString();
      } else if (e.f === 2 && e.w === 0 && count === null) {
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0 || v > 99) return null;
        count = v;
      } else {
        return null;
      }
    }
    if (!guid || count === null) return null;
    return { guid, count };
  }

  function parseCookFinishBatchReqBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    let stoveGuid = null;
    let recipeId = null;
    let isFreeMode = false;
    let hadFreeModeField = false;
    let wireStyle = null;
    const groups = [];
    for (const e of root) {
      if (e.f === 1 && e.w === 0 && stoveGuid === null) {
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        stoveGuid = gb.toString();
      } else if (e.f === 2 && e.w === 2 && e.m) {
        // nested CookFinishIngredientData (repeated f1 pairs) or direct pair
        let nestedPairs = [];
        let nestedOk = true;
        for (const se of e.m) {
          if (se.f !== 1 || se.w !== 2) { nestedOk = false; break; }
          const p = parseCookPairFields(se.m);
          if (!p) { nestedOk = false; break; }
          nestedPairs.push(p);
        }
        if (nestedOk && nestedPairs.length) {
          if (wireStyle === 'direct') return null;
          wireStyle = 'grouped';
          groups.push(nestedPairs);
        } else {
          const directPair = parseCookPairFields(e.m);
          if (!directPair) return null;
          if (wireStyle === 'grouped') return null;
          wireStyle = 'direct';
          groups.push([directPair]);
        }
      } else if (e.f === 3 && e.w === 0 && recipeId === null) {
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0) return null;
        recipeId = v;
      } else if (e.f === 4 && e.w === 0 && !hadFreeModeField) {
        const v = numOf(e);
        if (v !== 0 && v !== 1) return null;
        isFreeMode = v === 1;
        hadFreeModeField = true;
      } else {
        return null;
      }
    }
    if (!groups.length || recipeId === null || stoveGuid === null) return null;
    const pairs = groups.flat();
    return {
      mode: 'batch', wireStyle: wireStyle || 'grouped',
      groups, pairs, isFreeMode, hadFreeModeField, recipeId, stoveGuid,
    };
  }

  function parseCookFinishReqBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    const pairs = [];
    let isFreeMode = false;
    let hadFreeModeField = false;
    let recipeId = null;
    let stoveGuid = null;
    for (const e of root) {
      if (e.f === 1) {
        if (e.w !== 2 || !e.m) return null;
        const p = parseCookPairFields(e.m);
        if (!p) return null;
        pairs.push(p);
      } else if (e.f === 2) {
        if (e.w !== 0) return null;
        const v = numOf(e);
        if (v !== 0 && v !== 1) return null;
        isFreeMode = v === 1;
        hadFreeModeField = true;
      } else if (e.f === 3) {
        if (e.w !== 0 || recipeId !== null) return null;
        const v = numOf(e);
        if (!Number.isInteger(v) || v <= 0) return null;
        recipeId = v;
      } else if (e.f === 4) {
        if (e.w !== 0 || stoveGuid !== null) return null;
        const gb = varintBigOf(e);
        if (gb === null || gb <= 0n) return null;
        stoveGuid = gb.toString();
      } else {
        return null;
      }
    }
    if (!pairs.length || recipeId === null || stoveGuid === null) return null;
    return {
      mode: 'single', wireStyle: 'flat',
      groups: [pairs], pairs, isFreeMode, hadFreeModeField, recipeId, stoveGuid,
    };
  }

  // RewardItemData: f1 itemConfigId, f2 count (+ optional nested detail /
  // oneof extras). Keep this strict: CookExtraInfo also carries scalars in the
  // same numeric range (recipeId, starLevel, ...) and must never parse as food.
  function parseRewardItemFields(fields) {
    if (!fields || !fields.length || fields.length > 24) return null;
    const scalars = [];
    for (const e of fields) {
      if (e.w !== 0 || e.m) continue; // optional nested detail / float / fixed fields
      const v = numOf(e);
      if (Number.isInteger(v)) scalars.push({ f: e.f, v });
    }
    if (!scalars.length) return null;
    const f1 = scalars.find((x) => x.f === 1);
    const f2 = scalars.find((x) => x.f === 2);
    if (!f1 || !f2) return null;
    if (f1.v >= 1000 && f1.v <= 100000000 && f2.v >= 1 && f2.v <= 9999) return { configId: f1.v, count: f2.v };
    if (f2.v >= 1000 && f2.v <= 100000000 && f1.v >= 1 && f1.v <= 9999) return { configId: f2.v, count: f1.v };
    return null;
  }

  // CookExtraInfo (Proto.CookExtraInfo): 1 isFirstTime, 2 isLearned,
  // 3 isOverCooked, 4 isFullyProficient, 5 starLevel, 6 isFirstPerfect,
  // 7 recipeId, 9 isPerfectByFullyProficient, 11 itemGuid,
  // 13 isGreatSuccess, 14 isStirUpgrade, 15 outputRecipeId, 16 outputType.
  function parseCookExtraFields(fields) {
    if (!fields || !fields.length) return null;
    const extra = {
      isFirstTime: false, isLearned: false, isOverCooked: false, isFullyProficient: false,
      isFirstPerfect: false, isPerfectByFullyProficient: false, isGreatSuccess: false,
      isStirUpgrade: false, starLevel: null, recipeId: null, itemGuid: null,
      outputRecipeId: null, outputType: null,
    };
    let saw = false;
    for (const e of fields) {
      if (e.w !== 0) continue;
      const v = numOf(e, 0);
      if (e.f === 1) { extra.isFirstTime = !!v; saw = true; }
      else if (e.f === 2) { extra.isLearned = !!v; saw = true; }
      else if (e.f === 3) { extra.isOverCooked = !!v; saw = true; }
      else if (e.f === 4) { extra.isFullyProficient = !!v; saw = true; }
      else if (e.f === 5) { extra.starLevel = Number(v) || 0; saw = true; }
      else if (e.f === 6) { extra.isFirstPerfect = !!v; saw = true; }
      else if (e.f === 7) { extra.recipeId = Number(v) || null; saw = true; }
      else if (e.f === 9) { extra.isPerfectByFullyProficient = !!v; saw = true; }
      else if (e.f === 11) { const gb = varintBigOf(e); if (gb !== null) { extra.itemGuid = gb.toString(); saw = true; } }
      else if (e.f === 13) { extra.isGreatSuccess = !!v; saw = true; }
      else if (e.f === 14) { extra.isStirUpgrade = !!v; saw = true; }
      else if (e.f === 15) { extra.outputRecipeId = Number(v) || null; saw = true; }
      else if (e.f === 16) { extra.outputType = Number(v) || null; saw = true; }
    }
    return saw ? extra : null;
  }

  // CookFinishBatchResult (actual schema): f1 resultFood (RewardItemData),
  // f2 extraInfo (CookExtraInfo). Detect by content so older layouts work too.
  function parseCookBatchResult(fields) {
    if (!fields || !fields.length) return null;
    let extra = null;
    let extraFields = null;
    let food = null;
    for (const e of fields) {
      if (e.w !== 2 || !e.m) return null;
      if (e.f === 1) {
        const rf = parseRewardItemFields(e.m);
        if (rf) { if (!food) food = rf; continue; }
      }
      if (e.f === 2) {
        if (!extraFields) extraFields = parseCookExtraFields(e.m);
        if (!extra) extra = e.m;
        continue;
      }
      const rf = parseRewardItemFields(e.m);
      if (rf) {
        if (!food) food = rf;
        continue;
      }
      if (!extra) {
        extra = e.m;
        extraFields = parseCookExtraFields(e.m);
      }
    }
    if (!food) return null;
    return { extra: extraFields || extra, extraFields, food };
  }

  function parseCookFinishRspBody(buf) {
    if (!buf || !buf.length || buf.length > 4096) return null;
    const root = parseDeep(buf);
    if (!root || !root.length) return null;
    let req = null;
    let retcode = 0;
    let extra = null;
    let extraFields = null;
    let food = null;
    const results = [];
    for (const e of root) {
      if (e.w === 0) {
        if (e.f === 1) {
          const v = varintBigOf(e);
          if (v === null) return null;
          retcode = Number(BigInt.asIntN(32, v));
        }
        continue;
      }
      if (e.w !== 2 || !e.m) continue;
      // CookFinishBatchRsp: f1 retcode, f2 req, repeated f3 resultList
      // (each CookFinishBatchResult has f1 resultFood, f2 extraInfo).
      if (e.f === 3) {
        const res = parseCookBatchResult(e.m);
        if (res && res.food) {
          results.push(res);
          if (!food) food = res.food;
          if (!extraFields && res.extraFields) { extraFields = res.extraFields; extra = res.extra; }
          continue;
        }
      }
      // echoed request can be a batch req or legacy single req
      if (!req) {
        const r = parseCookFinishBatchReqBody(e.raw) || parseCookFinishReqBody(e.raw);
        if (r) { req = r; continue; }
      }
      // One CookFinishBatchResult entry (f1 resultFood, f2 extraInfo).
      const res = parseCookBatchResult(e.m);
      if (res && res.food) {
        results.push(res);
        if (!food) food = res.food;
        if (!extraFields && res.extraFields) { extraFields = res.extraFields; extra = res.extra; }
        continue;
      }
      // Legacy CookFinishRsp f2 resultFood (RewardItemData).
      const rf = parseRewardItemFields(e.m);
      if (rf) {
        if (!food) food = rf;
        continue;
      }
      const parsedExtra = parseCookExtraFields(e.m);
      if (parsedExtra) {
        extraFields = extraFields || parsedExtra;
        extra = extra || parsedExtra;
        continue;
      }
      if (!extra) { extra = e.m; continue; }
    }
    if (!req) return null;
    return { req, retcode, extra: extraFields || extra, extraFields, food, results, mode: req.mode };
  }

  function syncCookIngredientConfigs() {
    for (const ing of autoCook.ingredients) {
      if (ing.configId !== null && ing.configId !== undefined) continue;
      const it = itemBag.get(ing.guid);
      if (it) ing.configId = it.configId;
    }
    for (const group of autoCook.groups) {
      for (const ing of group) {
        if (ing.configId !== null && ing.configId !== undefined) continue;
        const it = itemBag.get(ing.guid);
        if (it) ing.configId = it.configId;
      }
    }
  }

  function finishAutoCookAttempt(now, ok, detail, consume = false) {
    const pend = autoCook.pending;
    autoCook.pending = null;
    autoCook.pendingAt = 0;
    autoCook.pendingUntil = 0;
    if (ok && consume && pend && Array.isArray(pend.pairs)) {
      // Optimistic bag decrement until the real 1631 notification arrives.
      for (const p of pend.pairs) {
        const it = itemBag.get(p.guid);
        if (!it) continue;
        it.count = Math.max(0, (it.count || 0) - p.count);
        if (it.count <= 0) {
          itemBag.delete(p.guid);
          removedBagGuids.add(p.guid);
        }
      }
      syncCookIngredientConfigs();
    }
    if (ok) {
      autoCook.completed += 1;
      autoCook.lastResultAt = now;
      autoCook.lastError = null;
      autoCook.nextAt = now + Math.max(autoCook.intervalMs, 1500);
      dlog('cook', `cook confirmed (${detail}) recipe=${autoCook.recipeId} total=${autoCook.completed}`, { recipeId: autoCook.recipeId, completed: autoCook.completed, detail });
      pushEvent('cook', `cooked recipe ${autoCook.recipeId} (total ${autoCook.completed})`);
      ddecision('autoCook', 'cook confirmed', detail);
      scheduleAutoUnstuck('auto cook');
    } else {
      autoCook.failures += 1;
      autoCook.lastError = detail;
      autoCook.nextAt = now + (/retcode 504\b/.test(detail)
        ? Math.max(5000, autoCook.intervalMs)
        : Math.max(1000, autoCook.intervalMs));
      dlog('cook', `cook failed: ${detail}`, { recipeId: autoCook.recipeId, failures: autoCook.failures }, 'warn');
      pushEvent('cook', detail);
      ddecision('autoCook', 'cook failed', detail);
    }
  }

  function confirmAutoCookFromBag(now) {
    const pend = autoCook.pending;
    if (!pend || !pend.before || !Array.isArray(pend.pairs)) return;
    for (const p of pend.pairs) {
      const before = pend.before[p.guid] !== undefined ? pend.before[p.guid] : 0;
      const it = itemBag.get(p.guid);
      const cur = it ? it.count : 0;
      if (cur > before - p.count) return;
    }
    finishAutoCookAttempt(now, true, 'ingredients consumed');
  }

  function abortAutoCookAttempt(now, detail) {
    autoCook.pending = null;
    autoCook.pendingAt = 0;
    autoCook.pendingUntil = 0;
    autoCook.lastError = detail || null;
    autoCook.nextAt = Math.max(autoCook.nextAt, now + Math.max(1500, autoCook.intervalMs || 1500));
    stateDirty = true;
    dlog('cook', `cook attempt ended without failure: ${detail || 'aborted'}`);
  }

  function readPackedVarints(fields, fieldNo) {
    const out = [];
    for (const e of pfields(fields, fieldNo)) {
      if (e.w === 0) { const v = numOf(e); if (v !== null) out.push(Number(v)); continue; }
      if (e.w !== 2 || !e.raw) continue;
      let pos = 0;
      while (pos < e.raw.length) {
        const v = readVarintBig(e.raw, pos);
        if (!v) break;
        pos = v.pos;
        out.push(Number(v.value));
      }
    }
    return out;
  }

  function parseCookRecipeFields(fields) {
    if (!fields || !fields.length) return null;
    const id = numOf(pfield(fields, 1));
    if (id === null || !Number.isFinite(Number(id)) || Number(id) <= 0) return null;
    const slots = [];
    for (const e of pfields(fields, 16)) {
      if (!e.m) continue;
      const slotIndex = numOf(pfield(e.m, 1));
      const itemIdList = readPackedVarints(e.m, 2);
      slots.push({ slotIndex, itemIdList });
    }
    return {
      id: Number(id),
      isLearned: (numOf(pfield(fields, 2), 0) || 0) !== 0,
      proficiency: numOf(pfield(fields, 3), 0) || 0,
      cookCount: numOf(pfield(fields, 4), 0) || 0,
      isFullyProficient: (numOf(pfield(fields, 5), 0) || 0) !== 0,
      isPerfectEver: (numOf(pfield(fields, 6), 0) || 0) !== 0,
      isCookwareDiscovered: (numOf(pfield(fields, 10), 0) || 0) !== 0,
      cookRecipeType: numOf(pfield(fields, 11), 0) || 0,
      stoveConfigId: varintBigOf(pfield(fields, 13))?.toString() || null,
      lastSelectedIngredientConfigIdList: readPackedVarints(fields, 14),
      isCollected: (numOf(pfield(fields, 15), 0) || 0) !== 0,
      lastSelectedIngredientList: slots,
      at: Date.now(),
    };
  }

  function learnedCookRecipeList() {
    const out = [];
    for (const r of cookRecipes.values()) {
      if (!r || r.isLearned !== true) continue;
      const off = findOfficialCookRecipe({ recipeId: r.id });
      out.push({
        recipeId: off ? Number(off.id) : Number(r.id),
        serverRecipeId: Number(r.id),
        name: off ? off.name : ('菜谱 #' + r.id),
        dishId: off ? Number(off.dishId) : null,
        appliance: off ? off.appliance : null,
        applianceZh: off ? applianceLabel(off.appliance) : '未知厨具',
        stamina: off ? Number(off.stamina) || 0 : 0,
        proficiency: Number(r.proficiency) || 0,
        canPlan: !!off,
      });
    }
    out.sort((a, b) => Number(b.canPlan) - Number(a.canPlan) || a.name.localeCompare(b.name, 'zh') || a.recipeId - b.recipeId);
    return out;
  }

  function trackCookRecipeNotify(cmdId, body) {
    const root = parseDeep(body);
    let updated = 0;
    const absorb = (fields) => {
      const rec = parseCookRecipeFields(fields);
      if (!rec) return;
      cookRecipes.set(rec.id, rec);
      updated += 1;
    };
    if (cmdId === 3901) {
      for (const e of pfields(root, 1)) if (e.m) absorb(e.m);
    } else if (cmdId === 3902) {
      const data = pfield(root, 2);
      if (data && data.m) absorb(data.m);
    }
    if (updated) {
      stateDirty = true;
      dlog('cook', `${cmdId === 3901 ? 'recipe list' : 'recipe update'}: ${updated} CookRecipe record(s), total=${cookRecipes.size}`, { cmdId, updated, total: cookRecipes.size });
    }
  }

  function learnCookResponseFrame(cmdId, body, parsed) {
    const now = Date.now();
    const firstResponse = autoCook.responseCmd !== cmdId;
    autoCook.responseCmd = cmdId;
    autoCook.lastResponseAt = now;
    autoCook.lastRetcode = parsed.retcode;
    if (firstResponse) stateDirty = true;
    if (firstResponse) dlog('cook', `learned cook response cmd=${cmdId} retcode=${parsed.retcode}`, { cmdId, retcode: parsed.retcode });
    if (parsed.retcode === 504) {
      // 504 is a transient retry cooldown; handle backoff before global escape skips.
      const detail = 'cook rejected retcode 504';
      autoCook.pending = null;
      autoCook.pendingAt = 0;
      autoCook.pendingUntil = 0;
      autoCook.failures += 1;
      autoCook.lastError = detail;
      if (typeof cookAnywhere === 'object' && cookAnywhere && cookAnywhere.pending) {
        cookAnywhere.pending = null;
        cookAnywhere.lastError = detail;
      }
      const backoff = Math.max(5000, Number(autoCook.intervalMs) || 0);
      autoCook.nextAt = Math.max(autoCook.nextAt, now + backoff);
      stateDirty = true;
      dlog('cook', `cook rejected retcode 504; retry after ${backoff}ms`, { retcode: 504, backoffMs: backoff }, 'warn');
      pushEvent('cook', detail);
      return;
    }
    if (parsed.retcode !== 0 && isEscapeRetcode(cmdId, parsed.retcode)) {
      dlog('cook', `cook response retcode=${parsed.retcode} is a global/escape retcode; ignoring without counting a failure`, {
        cmdId, retcode: parsed.retcode, req: parsed.req,
      });
      if (cookAnywhere.pending) {
        const p = cookAnywhere.pending;
        cookAnywhere.pending = null;
        cookAnywhere.lastError = null;
        cookAnywhere.last = { ok: false, skipped: true, retcode: parsed.retcode, recipeId: p.recipeId, foodConfigId: p.foodConfigId, quantity: p.quantity, detail: `retcode ${parsed.retcode} ignored`, at: now };
        stateDirty = true;
      }
      if (autoCook.pending) abortAutoCookAttempt(now, null);
      return;
    }
    if (parsed.food && Number.isInteger(parsed.food.configId) && parsed.food.configId > 0
        && parsed.retcode === 0) {
      const changed = autoCook.outputConfigId !== parsed.food.configId;
      const learnedCfg = parsed.food.configId;
      autoCook.outputConfigId = learnedCfg;
      autoCook.outputCount = Array.isArray(parsed.results) && parsed.results.length
        ? parsed.results.reduce((sum, r) => sum + ((r.food && r.food.count) || 0), 0)
        : (parsed.food.count || 0);
      const firstExtra = parsed.extraFields
        || parsed.extra
        || (Array.isArray(parsed.results) ? (parsed.results.find((r) => r && r.extraFields)?.extraFields
          || parsed.results.find((r) => r && r.extra && typeof r.extra === 'object' && !Array.isArray(r.extra))?.extra) : null)
        || {};
      const firstResult = Array.isArray(parsed.results) && parsed.results.length ? parsed.results[0] : null;
      autoCook.lastResult = {
        at: now,
        recipeId: parsed.req.recipeId,
        outputConfigId: learnedCfg,
        outputRecipeId: firstExtra.outputRecipeId ?? null,
        outputType: firstExtra.outputType ?? null,
        starLevel: Number(firstExtra.starLevel) || null,
        isGreatSuccess: firstExtra.isGreatSuccess === true,
        isFirstTime: firstExtra.isFirstTime === true,
        isPerfect: firstExtra.isFirstPerfect === true || firstExtra.isPerfectByFullyProficient === true,
        isOverCooked: firstExtra.isOverCooked === true,
        isFullyProficient: firstExtra.isFullyProficient === true,
        itemGuid: firstExtra.itemGuid || null,
        count: autoCook.outputCount,
        results: (parsed.results || []).map((r) => ({
          configId: r.food ? r.food.configId : null,
          count: r.food ? r.food.count : 0,
          starLevel: Number(r.extraFields?.starLevel) || null,
          isGreatSuccess: r.extraFields?.isGreatSuccess === true,
          outputRecipeId: r.extraFields?.outputRecipeId ?? null,
          itemGuid: r.extraFields?.itemGuid || null,
        })),
      };
      dlog('cook', `cook result recipe=${parsed.req.recipeId} food=${learnedCfg} x${autoCook.outputCount} star=${firstExtra.starLevel ?? '-'} great=${firstExtra.isGreatSuccess === true} perfect=${firstExtra.isFirstPerfect === true || firstExtra.isPerfectByFullyProficient === true} outputRecipe=${firstExtra.outputRecipeId ?? '-'} itemGuid=${firstExtra.itemGuid || '-'}`, {
        recipeId: parsed.req.recipeId, outputConfigId: learnedCfg, outputCount: autoCook.outputCount,
        extra: firstExtra, results: autoCook.lastResult.results,
      });
      if (changed) {
        stateDirty = true;
        dlog('cook', `learned cooked food item config=${autoCook.outputConfigId} count=${autoCook.outputCount}`, { outputConfigId: autoCook.outputConfigId, outputCount: autoCook.outputCount });
        pushEvent('cook', `learned cooked meal ${learnedCfg} (${autoCook.outputCount} portion${autoCook.outputCount === 1 ? '' : 's'})`);
      }
      // Both auto-cook and auto-eat follow the food that the cook actually made,
      // whether this was a manual cook or an auto-cook batch.
      if (!autoEat.food || Number(autoEat.food.configId) !== Number(learnedCfg)) {
        autoEat.food = { ...(autoEat.food || {}), guid: null, configId: learnedCfg };
        stateDirty = true;
        dlog('cook', `auto eat food config -> ${learnedCfg} (learned from cook result)`);
        pushEvent('eat', `food target learned from cook: config ${learnedCfg}`);
      }
    }
    const anywherePending = cookAnywhere.pending;
    if (anywherePending && parsed.req.recipeId === anywherePending.recipeId
        && parsed.req.stoveGuid === anywherePending.stoveGuid) {
      if (parsed.retcode !== 0) {
        markStaleCookGuids(anywherePending.pairs, parsed.retcode);
        cookAnywhere.pending = null;
        cookAnywhere.lastError = `cook rejected retcode ${parsed.retcode}` + ([601, 609, 15032].includes(Number(parsed.retcode)) ? '（已剔除失效食材堆叠，可直接重排重试）' : '');
        cookAnywhere.last = {
          ok: false,
          recipeId: anywherePending.recipeId,
          foodConfigId: anywherePending.foodConfigId,
          quantity: anywherePending.quantity,
          retcode: parsed.retcode,
          detail: cookAnywhere.lastError,
          at: now,
        };
        dlog('cook', `cook anywhere rejected retcode=${parsed.retcode} recipe=${anywherePending.recipeId}`, { recipeId: anywherePending.recipeId, retcode: parsed.retcode }, 'warn');
        pushEvent('cook', `cook anywhere rejected retcode ${parsed.retcode}`);
      } else {
        // Optimistic bag decrement until the real 1631 notification arrives.
        if (Array.isArray(anywherePending.pairs)) {
          for (const p of anywherePending.pairs) {
            const it = itemBag.get(p.guid);
            if (!it) continue;
            it.count = Math.max(0, (it.count || 0) - p.count);
            if (it.count <= 0) {
              itemBag.delete(p.guid);
              removedBagGuids.add(p.guid);
            }
          }
          syncCookIngredientConfigs();
        }
        const resultFoodCfg = parsed.food && Number.isInteger(parsed.food.configId) && parsed.food.configId > 0
          ? parsed.food.configId : anywherePending.foodConfigId;
        const resultCount = Array.isArray(parsed.results) && parsed.results.length
          ? parsed.results.reduce((sum, r) => sum + ((r.food && r.food.count) || 0), 0)
          : ((parsed.food && parsed.food.count) || anywherePending.quantity);
        cookAnywhere.pending = null;
        cookAnywhere.completed += 1;
        if (autoCook.selectedRecipeId !== null && Number(anywherePending.recipeId) === Number(autoCook.selectedRecipeId)) {
          autoCook.completed += 1;
          autoCook.lastError = null;
        }
        cookAnywhere.lastError = null;
        cookAnywhere.last = {
          ok: true,
          recipeId: anywherePending.recipeId,
          foodConfigId: anywherePending.foodConfigId,
          resultFoodConfigId: resultFoodCfg,
          quantity: anywherePending.quantity,
          resultCount,
          detail: 'cooked',
          at: now,
        };
        dlog('cook', `cook anywhere confirmed recipe=${anywherePending.recipeId} qty=${anywherePending.quantity} food=${resultFoodCfg} count=${resultCount}`, { recipeId: anywherePending.recipeId, quantity: anywherePending.quantity, resultFoodCfg, resultCount });
        const foodName = foodInfo(anywherePending.foodConfigId)?.name || ('#' + anywherePending.foodConfigId);
        pushEvent('cook', `cooked ${anywherePending.quantity} portion(s) of ${foodName}`);
        scheduleAutoUnstuck('cook anywhere');
      }
      stateDirty = true;
      return;
    }
    const pend = autoCook.pending;
    if (pend && parsed.req.recipeId === pend.recipeId && parsed.req.stoveGuid === pend.stoveGuid) {
      if (parsed.retcode !== 0) {
        markStaleCookGuids(pend.pairs, parsed.retcode);
        finishAutoCookAttempt(now, false, `cook rejected retcode ${parsed.retcode}`);
      } else {
        finishAutoCookAttempt(now, true, 'server response', true);
      }
      return;
    }
    // Manual cook response while auto cook is enabled: hold off until the
    // bag update adds the cooked food; autoCookTick waits for it to run out.
    if (!pend && autoCook.enabled && autoCook.cmd !== null
        && parsed.req.recipeId === autoCook.recipeId && parsed.req.stoveGuid === autoCook.stoveGuid) {
      autoCook.nextAt = now + Math.max(1500, autoCook.intervalMs);
      dlog('cook', 'manual cook finished; waiting for cooked food to appear/run out', { at: autoCook.nextAt, outputConfigId: autoCook.outputConfigId });
    }
  }

  function observeCookPacket(direction, frame) {
    const body = frame.body;
    if (!body || body.length < 4 || body.length > 4096) return;
    if (direction === 'c2s') {
      const parsed = parseCookFinishBatchReqBody(body) || parseCookFinishReqBody(body);
      // manual cook requests are never learned: autoCook uses direct official recipe cooking
    } else {
      const parsed = parseCookFinishRspBody(body);
      if (parsed) {
        learnCookResponseFrame(frame.cmdId, body, parsed);
        if (frame.cmdId === 3936) {
          try {
            const shadow = decodeSchema('Proto.CookFinishBatchRsp', body, { maxArray: 64 });
            if (shadow) {
              if (shadow.unknown.length) recordProtocolDrift('body', 3936, 'Proto.CookFinishBatchRsp', shadow.unknown);
              const list = Array.isArray(shadow.value.resultList) ? shadow.value.resultList : [];
              const first = list[0] || {};
              const rf = first.resultFood || {};
              const ex = first.extraInfo || {};
              const schemaInfo = {
                retcode: Number(shadow.value.retcode) || 0,
                foodConfigId: Number(rf.itemConfigId) || (shadow.value.resultFood ? Number(shadow.value.resultFood.itemConfigId) || 0 : 0),
                foodCount: Number(rf.count) || (shadow.value.resultFood ? Number(shadow.value.resultFood.count) || 0 : 0),
                results: list.length,
                starLevel: Number(ex.starLevel) || 0,
              };
              const existingInfo = {
                retcode: parsed.retcode,
                foodConfigId: parsed.food ? parsed.food.configId : 0,
                foodCount: parsed.food ? parsed.food.count : 0,
                results: Array.isArray(parsed.results) ? parsed.results.length : 0,
                starLevel: Number(parsed.extraFields?.starLevel) || 0,
              };
              shadowNote(3936, 'Proto.CookFinishBatchRsp', existingInfo, schemaInfo);
            }
          } catch { /* shadow is diagnostics only */ }
        }
      }
    }
  }

  // FoodQuickBarNotify (s2c cmd 3931): repeated f1 { f1: slotIndex, f2: itemGUID }.
  const trackFoodQuickBar = (body) => {
    const root = parseDeep(body);
    const now = Date.now();
    const next = new Map();
    for (const e of pfields(root, 1)) {
      if (!e.m) continue;
      const idx = numOf(pfield(e.m, 1), 0);
      const gb = varintBigOf(pfield(e.m, 2));
      if (gb === null) continue;
      const guid = gb.toString();
      if (!guid || guid === '0') continue;
      next.set(idx, { guid, at: now });
    }
    quickFoodSlots.clear();
    for (const [idx, slot] of next) quickFoodSlots.set(idx, slot);
    stateDirty = true;
  };

  const validateInjectedBody = (cmdId, body) => {
    const msg = messageForCmd(cmdId);
    if (!msg) return { ok: true, skipped: true };
    const res = validateMessageBody(msg, body);
    if (!res.ok) {
      counters.injectionSchemaWarnings = (counters.injectionSchemaWarnings || 0) + 1;
      dlog('inject', `schema warning cmd=${cmdId} ${shortMessageName(msg)}: ${res.reason}`, {
        cmdId, message: msg, reason: res.reason,
      }, 'warn');
    }
    return res;
  };
  const replaceRawTemplateField = (templateBufOrFields, fieldNo, valueBig) => {
    const fields = Array.isArray(templateBufOrFields)
      ? templateBufOrFields
      : rawFields(Buffer.isBuffer(templateBufOrFields)
        ? templateBufOrFields
        : Buffer.from(String(templateBufOrFields || ''), 'hex'));
    const parts = [];
    let wrote = false;
    for (const f of fields) {
      if (f.f === fieldNo) {
        if (!wrote) { parts.push(pbVarint(fieldNo, valueBig)); wrote = true; }
      } else {
        parts.push(f.raw);
      }
    }
    if (!wrote) parts.unshift(pbVarint(fieldNo, valueBig));
    return Buffer.concat(parts);
  };

  const buildEatBodyForGuid = (guid) => Buffer.concat([
    pbVarint(1, BigInt(guid)),
    pbVarint(2, 1),
    pbVarint(3, Number(semantic.sceneConfigId) || 2),
  ]);

  // FoodQuickBarSetReq (c2s cmd 3932): set slot 0 to the food we are about to eat.
  // The server rejects PlayEateReq with retcode 601 unless the item is the active
  // (slot 0) quickbar food, even when it is in the bag.
  const buildQuickBarSetBody = (guid) => {
    const body = pbMessage(1, [pbVarint(2, BigInt(guid))]);
    const check = validateInjectedBody(3932, body);
    if (check.ok || !quickBarTemplate) return body;
    const parts = [];
    let wrote = false;
    for (const f of quickBarTemplate) {
      if (f.f === 1) {
        if (!wrote) { parts.push(body); wrote = true; }
      } else {
        parts.push(f.raw);
      }
    }
    if (!wrote) parts.unshift(body);
    const fallback = Buffer.concat(parts);
    dlog('eat', `schema validation failed for FoodQuickBarSetReq; using captured template fallback`, { reason: check.reason }, 'warn');
    validateInjectedBody(3932, fallback);
    return fallback;
  };

  // Cooked meals use entity type 204 in entity-cfg.json. Detecting food by type
  // means auto eat also works when the learned meal is not the one in the
  // portable meal pack.
  const FOOD_ENTITY_TYPE = 204;
  const isFoodConfig = (configId) => {
    const rows = ENTITY_CFG[String(configId)];
    if (!rows || !rows.length) return false;
    for (const r of rows) if (r && Number(r[1]) === FOOD_ENTITY_TYPE) return true;
    return false;
  };
  const isGoldFoodConfig = (configId) => {
    const ii = itemInfo(configId);
    const fi = foodInfo(configId);
    return Number(ii && ii.rank) >= 3 || !!(fi && fi.quality === 'Stellar');
  };
  const foodStrengthOf = (configId) => {
    const fi = foodInfo(configId);
    return fi ? (Number(fi.baseStrength) || 0) : 0;
  };
  const bagFoodOptionsList = () => {
    const map = new Map();
    for (const it of itemBag.values()) {
      if (!it || it.count <= 0) continue;
      const fi = foodInfo(it.configId);
      if (!fi) continue;
      const c = Number(it.configId);
      const cur = map.get(c) || { configId: c, name: nameZhOf(c) || fi.name || ('料理 #' + c), strength: Number(fi.baseStrength) || 0, count: 0, gold: isGoldFoodConfig(c) };
      cur.count += Number(it.count) || 0;
      map.set(c, cur);
    }
    return [...map.values()].sort((a, b) => b.strength - a.strength || a.configId - b.configId);
  };

  // Edible raw ingredients: fruit / vegetable / grain crops in official cook item table
  // (tags any_fruit / any_veg / any_grain; kind crop|forage). Excludes fish/meat/mushroom/flower.
  const EDIBLE_INGREDIENT_TAGS = ['any_fruit', 'any_veg', 'any_grain'];
  const isEdibleIngredientConfig = (configId) => {
    if (foodInfo(configId)) return false;
    const entry = loadCookOfficial().items[String(configId)];
    if (!entry || (entry.kind !== 'crop' && entry.kind !== 'forage')) return false;
    const tags = Array.isArray(entry.tags) ? entry.tags : [];
    return EDIBLE_INGREDIENT_TAGS.some((t) => tags.includes(t));
  };
  // Bag foods sorted by stamina recovery (baseStrength) descending.
  // Cooked dishes have exact baseStrength in food-catalog; raw edible ingredients
  // do not carry a stamina value in catalog data, so they rank after cooked dishes.
  const foodsInBag = () => {
    const out = [];
    for (const it of itemBag.values()) {
      if (!it || it.count <= 0) continue;
      if (bagItemIsProtected(it)) continue;
      if (autoEat.useGoldFood !== true && isGoldFoodConfig(it.configId)) continue;
      const isDish = !!foodInfo(it.configId);
      const isIng = !isDish && autoEat.useEdibleIngredients === true && isEdibleIngredientConfig(it.configId);
      if (!isDish && !isIng) continue;
      out.push(it);
    }
    out.sort((a, b) => foodStrengthOf(b.configId) - foodStrengthOf(a.configId) || (b.at || 0) - (a.at || 0));
    return out;
  };

  const pickFoodCandidate = (now) => {
    const isBad = (g) => (badFoodUntil.get(String(g)) || 0) > now;
    // Mutually exclusive fixed-dish mode: eat ONLY the selected dish configId from bag,
    // bypassing quickbar 0-2 and highest-stamina auto selection. (Bag locks still honored.)
    if (autoEat.fixedMode === true) {
      const targetCfg = Number(autoEat.fixedConfigId);
      if (!Number.isInteger(targetCfg) || targetCfg <= 0) return null;
      let bestFixed = null;
      for (const it of itemBag.values()) {
        if (!it || Number(it.configId) !== targetCfg || it.count <= 0) continue;
        if (bagItemIsProtected(it)) continue;
        if (isBad(it.guid)) continue;
        if (!bestFixed || (it.at || 0) > (bestFixed.at || 0)) bestFixed = it;
      }
      if (!bestFixed) return null;
      return { guid: String(bestFixed.guid), configId: bestFixed.configId, at: bestFixed.at || 0, source: 'bag-fixed-dish' };
    }
    // 1) Portable meal packs in quickbar slots 0 -> 1 -> 2 in order (Photon Silent Eat).
    for (let slotIdx = 0; slotIdx <= 2; slotIdx += 1) {
      const slot = quickFoodSlots.get(slotIdx);
      if (!slot || !slot.guid) continue;
      const g = String(slot.guid);
      const it = itemBag.get(g);
      if (it && it.count <= 0) continue;
      if (it && autoEat.useGoldFood !== true && isGoldFoodConfig(it.configId)) continue;
      if (bagItemIsProtected(it)) continue;
      if (isBad(g)) continue;
      return { guid: g, configId: it ? it.configId : undefined, at: slot.at || 0, source: 'slot-' + slotIdx };
    }
    // 2) Quickbar exhausted: bag food ordered from highest stamina recovery first.
    const foods = foodsInBag().filter((it) => !isBad(it.guid));
    if (foods.length) {
      const best = foods[0];
      const src = foodInfo(best.configId) ? 'bag-best-dish' : 'bag-edible-ing';
      return { guid: String(best.guid), configId: best.configId, at: best.at || 0, source: src };
    }
    return null;
  };

  const learnSceneGridOrigin = (x, z, toX, toY) => {
    const vals = [x, z, toX, toY];
    if (!vals.every((v) => typeof v === 'number' && Number.isFinite(v))) return;
    const ox = Math.round(toX - Math.floor(x / 0.3));
    const oz = Math.round(toY - Math.floor(z / 0.3));
    if (Math.abs(ox) > 100000 || Math.abs(oz) > 100000) return;
    let accept = false;
    if (!sceneOriginLearned || (ox === sceneGridOrigin.x && oz === sceneGridOrigin.z)) accept = true;
    else if (pendingOriginObs && pendingOriginObs.ox === ox && pendingOriginObs.oz === oz) accept = true;
    pendingOriginObs = { ox, oz };
    if (!accept) return;
    const changed = ox !== sceneGridOrigin.x || oz !== sceneGridOrigin.z;
    sceneOriginLearned = true;
    if (!changed) return;
    sceneGridOrigin = { x: ox, z: oz };
    for (const n of gatherNodes.values()) {
      if (typeof n.planeGx === 'number' && typeof n.planeGz === 'number') {
        n.x = Math.round(((n.planeGx - ox + 0.5) * 0.3) * 1000) / 1000;
        n.z = Math.round(((n.planeGz - oz + 0.5) * 0.3) * 1000) / 1000;
      }
    }
    stateDirty = true;
  };

  const applySemantic = (direction, frame) => {
    const cmd = frame.cmdId;
    if (STELLAR_ACTIVITY_CMDS.has(cmd)) {
      if (STELLAR_TRAVEL_CMDS.has(cmd)) lastStellarSeaAt = Date.now();
      if (stealthHide || sceneSyncPendingAt || suppressServerPacket) {
        clearStealth('stellar sea packet cmd ' + cmd);
        sceneSyncPendingAt = 0;
        suppressServerPacket = false;
      }
      if (STELLAR_TRAVEL_CMDS.has(cmd)) {
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.emptySince = 0;
      }
    }
    if (cmd === 9401 && direction === 's2c') {
      try {
        const root = parseDeep(frame.body);
        trackingMap.clear();
        for (const f of pfields(root, 1)) if (f.m) noteTrackingInfoFields(f.m);
        const ct = numOf(pfield(root, 2), null);
        if (ct !== null) curTrackType = Number(ct);
      } catch { /* malformed 9401 */ }
    }
    if (cmd === 9411 && direction === 's2c') {
      try {
        const root = parseDeep(frame.body);
        const ti = pfield(root, 1);
        const ct = numOf(pfield(root, 2), null);
        if (ti && ti.m) noteTrackingInfoFields(ti.m);
        if (ct !== null) curTrackType = Number(ct);
      } catch { /* malformed 9411 */ }
    }
    if (cmd === 9402 && direction === 'c2s') {
      try {
        const m = parseDeep(frame.body);
        const tt = Number(numOf(pfield(m, 1), 0)) || 0;
        const tid = Number(numOf(pfield(m, 3), 0)) || 0;
        const st2 = Number(numOf(pfield(m, 2), 0)) || 0;
        const isTr = (numOf(pfield(m, 4), 0) || 0) !== 0;
        const lg = varintBigOf(pfield(m, 6));
        trackingMap.set(tt + ':' + tid + ':' + st2, { id: tid, isTracking: isTr, sourceType: st2, trackType: tt, longId: lg !== null ? String(lg) : null, at: Date.now(), seq: ++trackingSeq });
        if (isTr) curTrackType = tt;
      } catch { /* malformed 9402 */ }
    }
    if (cmd === 9406 && direction === 'c2s') {
      try { const ct = numOf(pfield(parseDeep(frame.body), 1), null); if (ct !== null) curTrackType = Number(ct); } catch { /* malformed */ }
    }
    if (cmd === 2017 && direction === 's2c') {
      try {
        const root = parseDeep(frame.body);
        for (const cg of pfields(root, 5)) {
          if (!cg.m) continue;
          for (const ch of pfields(cg.m, 2)) {
            if (!ch.m) continue;
            for (const t of pfields(ch.m, 4)) if (t.m) upsertTaskTargetsFromNode(t.m);
          }
        }
      } catch { /* malformed 2017 */ }
    }
    if (cmd === 2044 && direction === 's2c') {
      try {
        const root = parseDeep(frame.body);
        for (const t of pfields(root, 5)) if (t.m) upsertTaskTargetsFromNode(t.m);
        const ti = pfield(root, 9);
        if (ti && ti.m) noteTrackingInfoFields(ti.m, numOf(pfield(root, 8), null));
        const ct = numOf(pfield(root, 8), null);
        if (ct !== null) curTrackType = Number(ct);
      } catch { /* malformed 2044 */ }
    }
    if (cmd === 5027 && direction === 's2c') {
      // SceneEnterCurSceneRsp: proto int32 retcode=1 (non-zero means server refused the 5026 resync, no 5001 follows).
      let ret = 0;
      try {
        const body = parseDeep(frame.body);
        const big = varintBigOf(pfield(body, 1));
        if (big !== null && big !== undefined) ret = Number(BigInt.asIntN(32, BigInt(big)));
      } catch { /* empty body => retcode 0 */ }
      rapidSync.lastRetcode = ret;
      if (ret !== 0) {
        const tNow = Date.now();
        clearStealth('5027 rejected retcode ' + ret);
        sceneSyncPendingAt = 0;
        suppressServerPacket = false;
        rapidSync.rejectStreak = (rapidSync.rejectStreak || 0) + 1;
        if (rapidSync.waitingAt) {
          rapidSync.waitingAt = 0;
          rapidSync.waitingSeq = 0;
          rapidSync.failures += 1;
        }
        if (autoRefresh.phase === 'waiting_resync') {
          autoRefresh.phase = 'idle';
          autoRefresh.failures += 1;
          autoRefresh.resyncFailedAt = tNow;
          autoRefresh.lastError = '5027 retcode ' + ret;
        }
        const shiftExp = Math.min(4, Math.max(0, rapidSync.rejectStreak - 1));
        const backoffMs = 5000 * Math.pow(2, shiftExp); // 5s -> 10s -> 20s -> 40s -> 60s cap, stops penalty-window hammering
        rapidSync.nextAt = tNow + backoffMs;
        rapidSync.lastError = '服务器拒绝重同步（5027 retcode ' + ret + '），' + Math.round(backoffMs / 1000) + ' 秒后重试';
        stateDirty = true;
        dlog('sync', rapidSync.lastError, { retcode: ret, backoffMs, rejectStreak: rapidSync.rejectStreak });
        pushEvent('sync', rapidSync.lastError);
      }
      return;
    }
    let stealthAck = false;
    if (direction === 's2c') {
      const now = Date.now();
      if (stealthHide && now - stealthHideAt > 6000) stealthHide = false;
      if (stealthHide) {
        if (cmd === 5015) {
          // Server accepted the synthetic handshake: keep this ack away from
          // the client too, then resume normal forwarding (5017/5018 etc).
          suppressServerPacket = true;
          stealthHide = false;
          stealthAck = true;
        } else if (cmd === 5017 || cmd === 5018) {
          // live entity spawn/despawn updates are forwarded to the client
        } else if ((cmd >= 5000 && cmd < 5100) || cmd === 903) {
          suppressServerPacket = true;
        }
      }
      // Evidence that the client is really in the world (not on the loading
      // or login screen). Resync/5026 must stay quiet until one of these hits.
      if (cmd === 5016 || cmd === 5017 || cmd === 5018 || cmd === 10328) liveInWorld = true;
      if (cmd === 5015 && !stealthAck) liveInWorld = true;
    }
    if (direction === 'c2s') {
      if (cmd === 10327 || cmd === 150 || cmd === 125) liveInWorld = true;
      if (cmd === 125) dailyStats.recordAttack(1);
      if (cmd === 122 || cmd === 125) {
        try {
          const toolBody = parseDeep(frame.body);
          const tcfg = numOf(pfield(toolBody, 2));
          const tk = toolKindForToolConfig(tcfg);
          if (tk) captureToolKind = tk;
        } catch { /* ignore malformed tool body */ }
      }
      // Real client scene enter/transport/interaction request: let the game's
      // own 5001 + handshake through untouched and stop stealth for it.
      if (cmd === 902 || cmd === 910 || cmd === 961 || cmd === 966 || cmd === 983
          || cmd === 5002 || cmd === 5006 || cmd === 5014 || cmd === 5019
          || cmd === 5021 || cmd === 5026 || cmd === 5036 || cmd === 5038
          || cmd === 4427 || STELLAR_TRAVEL_CMDS.has(cmd)) {
        const now = Date.now();
        clientSceneIntentAt = now;
        clearStealth('client scene request cmd ' + cmd);
        sceneSyncPendingAt = 0;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.emptySince = 0;
        rapidSync.nextAt = Math.max(rapidSync.nextAt, now + RAPID_SYNC_SETTLE_MS);
        dlog('scene', `client scene request cmd=${cmd}; pausing stealth resync`);
      }
    }
    if (cmd === 5031 && direction === 's2c') {
      const root = parseDeep(frame.body);
      const ret = numOf(pfield(root, 1), 0);
      const retcode = ret === null || ret === undefined ? 0 : ret;
      autoUnstuck.pending = false;
      autoUnstuck.ok = retcode === 0;
      autoUnstuck.lastRetcode = retcode;
      autoUnstuck.completed += 1;
      autoUnstuck.lastError = retcode === 0 ? null : `I'm Stuck rejected retcode ${retcode}`;
      stateDirty = true;
      dlog('cook', `I'm Stuck response retcode=${retcode}`, { retcode });
      return;
    }
    if (cmd === 5001) {
      if (direction === 's2c') applySceneData(frame.body);
      return;
    }
    if (cmd === 5015 && direction === 's2c') {
      // Scene loading done ack: the client finished the 5001 handshake.
      const wasSeq = sceneLoadSeq;
      sceneLoading = false;
      sceneReadyAt = Date.now();
      if (!stealthAck) {
        // Visible client scene load just finished: give the game a moment to
        // process its post-enter packets before stealth resync kicks in again.
        clientSceneIntentAt = 0;
        rapidSync.nextAt = Math.max(rapidSync.nextAt, sceneReadyAt + RAPID_SYNC_SETTLE_MS);
      }
      dlog('scene', `5015 loading done seq=${wasSeq} phase=${autoRefresh.phase} rapidWait=${!!rapidSync.waitingAt} creatures=${creatures.size} stealthAck=${stealthAck}`);
      // Fire immediately instead of waiting for the periodic tick.
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { autoEatTick(); } catch (error) { autoEat.lastError = error.message; }
      try { autoCookTick(); } catch (error) { autoCook.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (cmd === 5016 && direction === 's2c') {
      // 0x1398 entity state update (tree/ore hit progress): record hit evidence.
      try {
        const root = parseDeep(frame.body);
        const rec = pfield(root, 1);
        const eid = rec && rec.m ? varintBigOf(pfield(rec.m, 1)) : null;
        if (eid !== null) toolJobOnEntityUpdate(String(eid));
        // UpdateEntitiesNotify carries repeated EntityData in f1 (watering,
        // harvesting, state deltas). Track plant flower_info updates too.
        for (const wrap of pfields(root, 1)) {
          if (!wrap.m) continue;
          if (trackGatherNode(gatherNodeFromEntityData(wrap.m))) stateDirty = true;
      trackRadarDewEntity(wrap.m);
      trackMeteoritePitEntity(wrap.m);
        }
      } catch { /* malformed 5016 */ }
      return;
    }
    if (cmd === 987 && direction === 's2c') {
      // PickUpFlowerNotify: f1 old_flower_entity_guid, f2 new EntityData (same guid in capture,
      // flower_info.is_harvested becomes 1). Updates flower state without 5017.
      try {
        const root = parseDeep(frame.body);
        const oldBig = varintBigOf(pfield(root, 1));
        const entE = pfield(root, 2);
        if (entE && entE.m) {
          const nn = gatherNodeFromEntityData(entE.m);
          if (nn) trackGatherNode(nn);
        }
        if (oldBig !== null) {
          const og = String(oldBig);
          const n = gatherNodes.get(og);
          if (n) n.flower = { ...(n.flower || {}), harvested: true };
          if (waterPickPending.has(og)) {
            waterPickPending.delete(og);
            flowerPick.picked = (flowerPick.picked || 0) + 1;
            dlog('flower-pick', 'picked flower guid=' + og + ' total=' + flowerPick.picked);
          }
        }
        stateDirty = true;
      } catch { /* malformed 987 */ }
      return;
    }
    if (cmd === 5017 && direction === 's2c') {
      starEventOnRemoveBody(frame.body);
      toolJobOnEntityRemove(frame.body);
      meteoriteOnEntityRemove(frame.body);
      shellGatherOnRemoveBody(frame.body);
      snowdriftOnRemoveBody(frame.body);
      mushroomGatherOnRemoveBody(frame.body);
      lootPickupOnRemoveBody(frame.body);
      const removed = applyEntityRemoveNotify(frame.body);
      if (removed) dlog('capture', `5017 removed ${removed} creature(s)`, { removed, left: creatures.size });
      return;
    }
    if (cmd === 5018 && direction === 's2c') {
      const added = applyEntityCreateNotify(frame.body);
      if (added > 0) {
        dlog('capture', `5018 added ${added} creature(s)`, { added, total: creatures.size });
        // Capture spawned creatures immediately, in the same packet tick.
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      }
      return;
    }
    if (cmd === 10327 || cmd === 10328) {
      const root = parseDeep(frame.body);
      if (!root.length) return;
      if (cmd === 10328) { const w = pfield(root, 2); if (w && w.m) applyEntitySync(w.m); }
      else applyEntitySync(root);
      return;
    }
    if (cmd === 920) {
      const root = parseDeep(frame.body);
      for (const batch of pfields(root, 1)) {
        if (!batch.m) continue;
        for (const rec of batch.m) if (rec.m) readEntityRecord(rec.m);
      }
      return;
    }
    if (cmd === 150) { // PlayMoveReq: f6 NewPos PosF { X=1, Y=2, Z=3, Ang=4 } is the real client position + heading
      const root = parseDeep(frame.body);
      let posNode = pfield(root, 6);
      // ClientMoveSync.position (f11.f1) is also a PosF; use it only when f6 NewPos is absent.
      if (!posNode || !posNode.m) {
        const f11 = pfield(root, 11);
        if (f11 && f11.m) posNode = pfield(f11.m, 1);
      }
      if (posNode && posNode.m) {
        const x = numOf(pfield(posNode.m, 1));
        const y = numOf(pfield(posNode.m, 2));
        const z = numOf(pfield(posNode.m, 3));
        if (typeof x === 'number' && typeof z === 'number') {
          counters.lastToolPos = { x, y, z };
          if (direction === 'c2s') {
            // PosF.Ang is int32 in milli-degrees (verified on real captures: 339576 = 339.576 deg).
            const angRaw = numOf(pfield(posNode.m, 4));
            let yaw = playerPos && typeof playerPos.yaw === 'number' ? playerPos.yaw : undefined;
            if (angRaw !== null && angRaw !== undefined && Number.isFinite(Number(angRaw))) {
              yaw = ((Number(angRaw) / 1000) % 360 + 360) % 360;
            }
            playerPos = { x, y: typeof y === 'number' ? y : 0, z, yaw };
            lastMoveReportAt = Date.now();
            const toNode = pfield(root, 2);
            if (toNode && toNode.m) {
              learnSceneGridOrigin(x, z, numOf(pfield(toNode.m, 1)), numOf(pfield(toNode.m, 2)));
            }
          }
        }
      }
      return;
    }
    if (cmd === 8967) { // ClientAuthorityBriefChangeNotify: repeated f2 brief_data_list { f1 entity_guid, f2 authority_uid }
      // authority_uid is the controller of that entity (may be another player); NEVER
      // use it to learn playerUid. Scan every brief entry (not just the first) and
      // treat non-self authority entries as non-sticky supporting presence hints.
      const root = parseDeep(frame.body);
      for (const entry of pfields(root, 2)) {
        if (!entry.m) continue;
        const id = numOf(pfield(entry.m, 1));
        const uid = numOf(pfield(entry.m, 2));
        if (id !== null && uid !== null) upsertEntity(id, { uid });
        if (uid !== null && (playerUid === null || Number(uid) !== Number(playerUid))) {
          multiGuardTouchPlayer(uid, null, id !== null ? String(id) : null, false, false);
        }
      }
      return;
    }
    if (cmd === 10337) {
      // Official proto: UpdateNpcClientEntityDataReq { guid=1, scene_index=2, client_data=3 }.
      // scene_index (f2) is { f1 scene_id, f2 instance_id, f3 world_id }: its f3 is world_id,
      // NOT a player uid. Never learn playerUid or touch multiGuard from 10337.
      return;
    }
    if (cmd === 5004 && direction === 's2c') { // OthersEnterSceneNotify: f1 PlayerSyncData
      try {
        const root = parseDeep(frame.body);
        const w = pfield(root, 1);
        if (w && w.m) {
          const u = numOf(pfield(w.m, 1));
          const nmE = pfield(w.m, 3);
          if (u !== null) multiGuardTouchPlayer(u, nmE && nmE.txt ? nmE.txt : '', null, true, true);
        }
      } catch { /* malformed 5004 */ }
      return;
    }
    if (cmd === 5005 && direction === 's2c') { // OthersLeaveSceneNotify: f1 = uid
      const root = parseDeep(frame.body);
      const u = numOf(pfield(root, 1));
      if (u !== null && u !== undefined) {
        otherPlayers.delete(String(u));
        dlog('guard', 'other player left scene uid=' + String(u));
        if (multiGuard.enabled) multiGuardEvaluate(Date.now());
      }
      return;
    }
    if (cmd === 108) { // own player info (s2c)
      const root = parseDeep(frame.body);
      const uid = numOf(pfield(root, 1));
      if (uid !== null) setPlayerUid(uid);
      const nm = pfield(root, 4);
      if (nm && nm.txt) { playerName = nm.txt; counters.playerName = nm.txt; }
      const p22 = pfield(root, 22);
      if (p22 && p22.raw) {
        const pf = parseDeep(p22.raw);
        const x = numOf(pfield(pf, 1));
        const y = numOf(pfield(pf, 2));
        const z = numOf(pfield(pf, 3));
        if (typeof x === 'number' && typeof z === 'number') counters.lastToolPos = { x, y, z };
      }
      return;
    }
    if (cmd === 4329) { // interaction/target position (c2s)
      const root = parseDeep(frame.body);
      const f3 = pfield(root, 3);
      if (f3 && f3.m) {
        const tr = readTransform([{ f: 100, w: 2, m: f3.m }]);
        if (tr) counters.lastActionPos = tr.pos;
      }
      return;
    }
    if (cmd === 4314 || cmd === 4318) {
      registerNames(parseDeep(frame.body));
      return;
    }
    if (cmd === 4589 || cmd === 4590) {
      registerNames(parseDeep(frame.body));
      return;
    }
    if (cmd === 1631 && direction === 's2c') {
      trackBagItems(frame.body);
      return;
    }
    if (cmd === 1634 && direction === 's2c') {
      trackFullBagSnapshot(frame.body);
      return;
    }
    if (cmd === 366 && direction === 's2c') {
      // MultiNpcShopSellListNotify: f1 npcID, f2 map<itemConfigId, price>.
      const root = parseDeep(frame.body);
      const npcId = numOf(pfield(root, 1));
      if (npcId !== null) {
        const prices = new Map();
        for (const e of pfields(root, 2)) {
          if (!e.m) continue;
          const cfg = numOf(pfield(e.m, 1));
          const price = numOf(pfield(e.m, 2), 0);
          if (cfg !== null) prices.set(cfg, price);
        }
        sellNpcs.set(npcId, prices);
        sellNpcsSceneId = semantic.sceneId;
        stateDirty = true;
        dlog('sell', `scene shop NPC ${npcId}: buys ${prices.size} item config(s)`, { npcConfigId: npcId, items: prices.size });
      }
      return;
    }
    if (cmd === 178 && direction === 'c2s') {
      // PlaySellReq: learn the shop NPC from a manual sell and never treat
      // our own injected sell request as a manual one.
      const root = parseDeep(frame.body);
      const npcId = numOf(pfield(root, 2));
      if (npcId !== null && npcId > 0 && !autoSell.pending) {
        const rf = rawFields(frame.body);
        if (rf.length) /* direct sell body */
        if (autoSell.learnedNpcConfigId !== npcId) {
          autoSell.learnedNpcConfigId = npcId;
          stateDirty = true;
          dlog('sell', `learned shop npcConfigId=${npcId} from manual sell`, { npcConfigId: npcId });
        }
      }
      return;
    }
    if (cmd === 3932 && direction === 'c2s') {
      // Learn the real quickbar-set request layout (used as schema fallback).
      const rf = rawFields(frame.body);
      if (rf.length) {
        const v = validateMessageBody('Proto.FoodQuickBarSetReq', frame.body);
        if (v.ok) {
          quickBarTemplate = rf;
          if (debugInfo.enabled) dlog('eat', `learned quickbar set template (${rf.length} fields)`, { fields: rf.length });
        } else if (!quickBarTemplate) {
          quickBarTemplate = rf;
        }
      }
      return;
    }
    if (cmd === 317 && direction === 's2c') {
      applySellResponse(frame.body);
      return;
    }
    if (cmd === 3931 && direction === 's2c') {
      trackFoodQuickBar(frame.body);
      return;
    }
    if (cmd === 1620 && direction === 's2c') {
      // UseItemRsp: 1 retcode (0 omitted) 2 echo of request. A watering-can
      // request is identified by detail field 101 inside the echoed request.
      const root = parseDeep(frame.body);
        const retB = varintBigOf(pfield(root, 1));
        const ret = retB === null ? 0 : Number(BigInt.asIntN(64, retB));
      const reqE = pfield(root, 2);
      const looksLikeWater = reqE && reqE.m && pfield(reqE.m, 101);
      if (looksLikeWater || (autoWater.pending && (!reqE || !reqE.m))) {
        const pw = autoWater.pending;
        const paramE = reqE && reqE.m ? pfield(reqE.m, 101) : null;
        const echoGuids = paramE && paramE.m ? readVarintList(paramE.m, 1).map((v) => String(v)) : [];
        if (ret === 0) {
          const nowW = Date.now();
          const guids = echoGuids.length ? echoGuids : (pw ? pw.guids.map(String) : []);
          autoWater.watered += guids.length;
          for (const g of guids) {
            const n = gatherNodes.get(g);
            if (n) n.flower = { ...(n.flower || {}), watered: true };
            autoWater.wateredGuids.set(g, nowW);
          }
          autoWater.pending = null;
          autoWater.lastError = null;
          autoWater.nextAt = Date.now() + autoWater.intervalMs;
          stateDirty = true;
          dlog('water', `watered ${guids.length} flower(s)${pw ? ' (auto)' : ' (manual)'}`, { guids });
          pushGatherLog({ ok: true, status: 'watered', name: `${guids.length} flower(s)`, guid: '', detail: pw ? 'auto watering accepted' : 'manual watering observed' });
        } else {
          const nowF = Date.now();
          const guids = echoGuids.length ? echoGuids : (pw ? pw.guids.map(String) : []);
          // 628 RET_USE_ITEM_WATERING_CAN_TARGET_WATERED / 923 RET_FLOWER_PLANT_ALREADY_WATERED:
          // server confirms already watered; mark locally so we stop selecting them.
          if (ret === 628 || ret === 923) {
            for (const g of guids) {
              const n = gatherNodes.get(g);
              if (n) n.flower = { ...(n.flower || {}), watered: true };
              autoWater.wateredGuids.set(g, nowF);
            }
          } else {
            // 179 distance exceed -> 60s cooldown; 625/925 not plant/not waterable -> 10min cooldown.
            const cooldownMs = ret === 179 ? 60000 : (ret === 625 || ret === 925 ? 600000 : 15000);
            for (const g of guids) waterFailUntil.set(g, nowF + cooldownMs);
          }
          if (pw) {
            autoWater.pending = null;
            autoWater.nextAt = Date.now() + Math.max(600, autoWater.intervalMs * 2);
            if (ret !== 628 && ret !== 923) autoWater.failed += 1;
            autoWater.lastError = (ret === 628 || ret === 923) ? null : `watering rejected (retcode ${ret})`;
            pushGatherLog({ ok: ret === 628 || ret === 923, status: ret === 628 || ret === 923 ? 'watered' : 'water-failed', name: `${guids.length || 1} flower(s)`, guid: '', detail: `retcode ${ret}` });
          }
          stateDirty = true;
        }
        return;
      }
      // Eat response: 1 retcode (0 omitted) 2 echo of request
      if (ret !== 0 && isEscapeRetcode(1620, ret)) {
        dlog('eat', `UseItemRsp retcode=${ret} is a global/escape retcode; ignoring without blacklisting food`, { retcode: ret });
        autoEat.pendingUntil = 0;
        autoEat.pendingGuid = null;
        autoEat.preparedGuid = null;
        autoEat.nextAt = Math.max(autoEat.nextAt, Date.now() + 1200);
        stateDirty = true;
        return;
      }
      if (ret !== 0) {
        const badGuid = autoEat.pendingGuid || (autoEat.food && autoEat.food.guid ? String(autoEat.food.guid) : null);
        if (ret === 601) {
          // Direct eat was rejected as non-slot-0: fall back to setting slot 0 and template body.
          autoEat.useTemplateNext = true;
          autoEat.eatRetries = (autoEat.eatRetries || 0) + 1;
          autoEat.lastError = 'eat rejected (601): re-setting the food slot';
          autoEat.pendingUntil = 0;
          autoEat.pendingGuid = null;
          if (badGuid && autoEat.eatRetries < 4) {
            autoEat.preparedGuid = badGuid;
            autoEat.preparedAt = 0;
            autoEat.quickbarAckAt = 0;
            autoEat.quickbarRetries = 0;
            injectCommand(3932, buildQuickBarSetBody(badGuid));
            autoEat.preparedAt = Date.now();
            autoEat.nextAt = Date.now() + 500;
          } else {
            if (badGuid) badFoodUntil.set(String(badGuid), Date.now() + 30000);
            autoEat.preparedGuid = null;
            autoEat.eatRetries = 0;
            autoEat.nextAt = Date.now() + 2000;
          }
          pushEvent('eat', `eat retcode 601 -> re-setting slot 0 (attempt ${autoEat.eatRetries})`);
          return;
        }
        if (badGuid) {
          // Do NOT delete the item locally: the server still owns it, and a
          // wrong delete makes the food vanish from the tracker for good.
          badFoodUntil.set(String(badGuid), Date.now() + 60000);
        }
        autoEat.lastError = 'eat retcode ' + ret;
        autoEat.pendingUntil = 0;
        autoEat.pendingGuid = null;
        autoEat.preparedGuid = null;
        autoEat.nextAt = Date.now() + 400;
        pushEvent('eat', 'eat rejected retcode ' + ret + (badGuid ? ` (guid ${badGuid})` : ''));
      } else {
        autoEat.eatRetries = 0;
      }
      return;
    }
    if (cmd === 3933 && direction === 's2c') {
      // FoodQuickBarSetRsp: f1 retcode (0 omitted), f2 echoed FoodQuickBarSetReq.
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        if (ret === 0) {
          autoEat.quickbarAckAt = Date.now();
          autoEat.quickbarRetries = 0;
          if (autoEat.preparedGuid) autoEat.nextAt = 0;
          dlog('eat', 'quickbar slot 0 confirmed by server');
        } else {
          // Slot set refused: do not fire an eat that is certain to be rejected.
          autoEat.quickbarAckAt = 0;
          autoEat.preparedGuid = null;
          autoEat.lastError = `quickbar set rejected retcode ${ret}`;
          autoEat.nextAt = Date.now() + 1200;
          pushEvent('eat', autoEat.lastError);
        }
        stateDirty = true;
      } catch { /* malformed 3933 */ }
      return;
    }
    if (cmd === 3403 && direction === 's2c') {
      // StaminaChangeNotify: 1 changeValue(int32) 2 newValue 3 playerUid 4 limit 5 foodItemId 6 reason
      // proto3 omits zero fields, so a missing newValue means stamina = 0.
      const root = parseDeep(frame.body);
      const newVal = numOf(pfield(root, 2), 0);
      const limit = numOf(pfield(root, 4));
      const food = numOf(pfield(root, 5));
      const reason = numOf(pfield(root, 6));
      const changeBig = varintBigOf(pfield(root, 1));
      const change = changeBig === null ? null : Number(BigInt.asIntN(32, changeBig));
      if (newVal !== null) { semantic.staminaPoints = newVal; semantic.staminaSource = 'packet'; }
      if (limit !== null) semantic.staminaLimit = limit;
      toolJobOnStamina();
      if (newVal !== null && newVal >= ((autoEat.pendingCur || 0) + 3) && autoEat.pendingUntil && Date.now() <= autoEat.pendingUntil) {
        autoEat.fed += 1;
        autoEat.failCount = 0;
        const used = autoEat.pendingGuid ? String(autoEat.pendingGuid) : null;
        if (used) {
          const it = itemBag.get(used);
          if (it) {
            it.count = Math.max(0, (it.count || 1) - 1);
            if (it.count <= 0) itemBag.delete(used);
          }
        }
        autoEat.pendingUntil = 0;
        autoEat.pendingGuid = null;
        autoEat.preparedGuid = null;
        pushEvent('eat', `stamina restored to ${newVal}/${limit ?? semantic.staminaLimit ?? '?'}`);
      }
      if (food) {
        // The stamina packet only says what was just eaten; if a cook result
        // already taught the meal config, keep that as the single source of
        // truth so a stale/other food can never override the cooked meal.
        if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
          if (!autoEat.food || Number(autoEat.food.configId) !== Number(autoCook.outputConfigId)) {
            autoEat.food = { ...(autoEat.food || {}), guid: null, configId: Number(autoCook.outputConfigId) };
            stateDirty = true;
          }
        } else {
          autoEat.food = { ...(autoEat.food || {}), configId: food };
        }
      }
      return;
    }
    if (direction === 'c2s' && cmd === 1619) {
      // UseItemReq. A watering-can splash carries detail field 101
      // (UseItemWateringCanParam with targetGuidList); otherwise it is the
      // food/eat request auto-eat learns.
      const t = parseDeep(frame.body);
      if (pfield(t, 101)) { learnWaterTemplate(frame.body); return; }
      // Eat request (CsPacketModuleUtil.EatFood -> server): 1 itemGUID 2 count 3 type
      eatCmd = 1619;
      /* direct eat body */
      const guildVal = numOf(pfield(t, 1));
      if (guildVal !== null && eatTemplate) {
        autoEat.food = { ...(autoEat.food || {}), guid: String(guildVal) };
      }
      return;
    }
    if (cmd === 902 && direction === 'c2s') {
      // Scene enter / refresh request (enter home/visit scene or return).
      lastObserved902 = { body: Buffer.from(frame.body), at: Date.now() };
      dlog('refresh', `observed c2s 902 body=${frame.body.toString('hex')}`, { at: lastObserved902.at });
      // Fast-travel bookkeeping: remember the point so it can be replayed.
      try {
        const root902 = parseDeep(frame.body);
        const pid = numOf(pfield(root902, 1));
        if (pid !== null && pid !== undefined && Number.isFinite(Number(pid))) {
          const pguid = varintBigOf(pfield(root902, 2));
          const key = Number(pid);
          const rec = fastTravel.points.get(key) || {
            pointId: key, pointGuid: null, label: '', sceneId: null, count: 0, lastAt: 0,
            bodyHex: frame.body.toString('hex'),
          };
          if (pguid !== null) rec.pointGuid = pguid.toString();
          rec.count += 1;
          rec.lastAt = Date.now();
          rec.bodyHex = frame.body.toString('hex');
          fastTravel.points.set(key, rec);
          fastTravel.lastPointId = key;
          fastTravel.lastPointAt = Date.now();
          stateDirty = true;
          dlog('travel', `learned fast-travel point ${key}${rec.label ? ' (' + rec.label + ')' : ''}`, { pointId: key, guid: rec.pointGuid });
        }
      } catch { /* malformed 902 body: keep refresh logic, skip fast travel */ }
      return;
    }
    if (cmd === 903 && direction === 's2c') {
      const root = parseDeep(frame.body);
      const ret = numOf(pfield(root, 1));
      const ackPointId = numOf(pfield(root, 2));
      const now903 = Date.now();
      dlog('refresh', `s2c 903 scene enter ack retcode=${ret} point=${ackPointId ?? '-'}`, { retcode: ret, pointId: ackPointId ?? null, body: frame.body.toString('hex') });
      if (ret !== null && ret !== undefined && ret !== 0 && isEscapeRetcode(903, ret)) {
        dlog('refresh', `903 retcode=${ret} is a global/escape retcode; ignored`, { retcode: ret });
        return;
      }
      if (ret === 582) {
        let pid = null;
        if (ackPointId !== null && ackPointId !== undefined) pid = Number(ackPointId);
        else if (fastTravel.lastPointId !== null && fastTravel.lastPointId !== undefined) pid = Number(fastTravel.lastPointId);
        else pid = autoRefresh.targetScene ?? null;
        if (pid !== null && Number.isFinite(pid)) fastTravelCooldowns.set(pid, now903 + 30000);
        sceneRequestBackoffUntil = Math.max(sceneRequestBackoffUntil, now903 + 3000);
        dlog('refresh', `scene transport replay rejected retcode 582; cooling point ${pid ?? '?'} for 30s`, { retcode: ret, pointId: pid }, 'warn');
      }
      if (ret !== null && ret !== undefined && ret !== 0
          && (autoRefresh.phase === 'waiting_enter' || autoRefresh.phase === 'waiting_return')) {
        const phase = autoRefresh.phase;
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now903 + (ret === 582 ? 30000 : 5000);
        const dirLabel = phase === 'waiting_enter' ? 'enter' : 'return';
        if (ret === 582) autoRefresh.lastError = `scene refresh ${dirLabel} replay rejected (retcode 582); retry cooled down`;
        else autoRefresh.lastError = `scene refresh ${dirLabel} rejected (retcode ${ret})`;
        dlog('refresh', autoRefresh.lastError, { phase, retcode: ret, target: autoRefresh.targetScene, auxSceneId });
        pushEvent('refresh', autoRefresh.lastError);
      }
      return;
    }
    if (direction === 'c2s' && GATHER_CMDS.has(cmd)) {
      // 模板学习默认关闭：仅在用户在系统设置中显式开启时才学习客户端采集请求。
      if (gatherTemplateLearn) learnGatherTemplate(cmd, frame.body);
      return;
    }
    if (cmd === 125 && direction === 'c2s') {
      // Capture and tool-swing packets are built directly from protocol fields;
      // manual 125 packets are never learned as templates.
      return;
    }
    if (cmd === 22 && direction === 's2c') {
      // ProtoLimitConfigNotify: f1 map<cmdId, limit> (callLimitMap).
      const root = parseDeep(frame.body);
      let count = 0;
      for (const e of pfields(root, 1)) {
        if (!e.m) continue;
        const id = numOf(pfield(e.m, 1));
        const lim = numOf(pfield(e.m, 2), 0);
        if (id !== null && id !== undefined) { noteLimitConfig(id, lim); count += 1; }
      }
      if (count) dlog('rate', `cmd 22 limit config updated (${count} entries)`, { entries: count });
      return;
    }
    if ((cmd === 3901 || cmd === 3902) && direction === 's2c') {
      trackCookRecipeNotify(cmd, frame.body);
      return;
    }
    if (cmd === 34 && direction === 's2c') {
      // ProtoFreqLimitNotify: retcode + rejected cmdId. The attack was not
      // processed, so back off the governor and leave the target retryable.
      const root = parseDeep(frame.body);
      const ret = numOf(pfield(root, 1));
      const related = numOf(pfield(root, 2));
      const now34 = Date.now();
      const shared = related !== 125 ? noteFreqLimit(related, ret, now34) : null;
      if (related === 125) {
        // A burst caused by our tool-job swings should back off the job, not
        // raise the creature-capture governor floor.
        if (Date.now() - toolJob.lastSwingAt < 1500 && autoCapture.pendings.size === 0) {
          toolJob.nextAt = Math.max(toolJob.nextAt, now34 + 1500);
          if (toolJob.phase === 'wait' && toolJob.swing && (toolJob.swing.ack === null || toolJob.swing.ack === undefined)) {
            toolJob.swing = null;
            toolJob.phase = 'swing';
          }
          dlog('gather', 'tool job hit cmd-34 rate limit; backing off 1.5s');
          return;
        }
        const pend = autoCapture.pending;
        const prevLimitAt = autoCapture.lastLimitAt || 0;
        const newEpisode = now34 - prevLimitAt > 1500;
        const factor = prevLimitAt > 0 ? 1.35 : 2;
        autoCapture.lastLimitAt = now34;
        autoCapture.rateLimited += 1;
        autoCapture.successStreak = 0;
        autoCapture.cleanSinceBackoff = 0;
        if (newEpisode) {
          // A burst produces one cmd-34 per rejected frame: back off ONCE per
          // episode, not once per notification. The first limit doubles the
          // gap; later episodes grow it by 1.35x. A rejected gap also raises
          // the remembered floor, so recovery settles just above the known
          // server ceiling instead of repeatedly walking into it.
          if (prevLimitAt > 0) {
            autoCapture.governorFloorMs = Math.min(autoCapture.maxGapMs,
              Math.max(autoCapture.governorFloorMs || autoCapture.minGapMs, Math.round(autoCapture.governorMs * 1.03)));
          }
          autoCapture.capturesSinceLimit = 0;
          autoCapture.depth = Math.max(1, autoCapture.depth - 1);
          autoCapture.governorMs = Math.min(autoCapture.maxGapMs, Math.max(autoCapture.governorFloorMs, 90, Math.round(autoCapture.governorMs * factor)));
          autoCapture.paceMs = autoCapture.governorMs;
        }
        autoCapture.nextAt = Math.max(autoCapture.nextAt, now34 + autoCapture.governorMs);
        // Every in-flight attack belongs to the rejected burst.
        const affected = newEpisode ? [...autoCapture.pendings.values()] : (pend ? [pend] : []);
        for (const p of affected) {
          clearCapturePending(p.guid);
          autoCapture.failed += 1;
          attempted.set(String(p.guid), now34); // normal retry cooldown, not instant re-attack
          pushCaptureLog({ ok: false, status: 'rejected', name: p.name || ('#' + p.guid), guid: p.guid, configId: p.configId, rpcId: p.rpcId, detail: `rate-limited retcode ${ret} (cmd ${related}); backoff ${autoCapture.governorMs}ms` });
        }
        if (affected.length || autoCapture.lastError !== `rate-limited (retcode ${ret})`) {
          autoCapture.lastError = `rate-limited (retcode ${ret}); governor now ${autoCapture.governorMs}ms, depth ${autoCapture.depth}`;
          dlog('capture', `rate-limited retcode ${ret} (cmd ${related}); governor=${autoCapture.governorMs}ms depth=${autoCapture.depth} episode=${newEpisode}`, { retcode: ret, cmdId: related, affected: affected.length, rpcId: pend && pend.rpcId });
          if (affected.length) pushEvent('capture', `rate-limited; slowing to ${autoCapture.governorMs}ms`);
        }
        noteFreqLimit(125, ret, now34, { backoffMs: autoCapture.governorMs, until: autoCapture.nextAt });
      } else if (Number(related) === 3935 || Number(related) === 3926
          || (autoCook.cmd !== null && Number(related) === Number(autoCook.cmd))) {
        if (autoCook.pending) {
          finishAutoCookAttempt(now34, false, `cook rate-limited retcode ${ret} (cmd ${related})`);
        }
        autoCook.nextAt = Math.max(autoCook.nextAt, shared ? shared.until : now34 + 1500);
        autoCook.lastError = `rate-limited retcode ${ret} (cmd ${related}); backoff ${shared ? shared.backoffMs : 1500}ms`;
        stateDirty = true;
        dlog('cook', autoCook.lastError, { retcode: ret, cmdId: Number(related), shared }, 'warn');
        pushEvent('cook', autoCook.lastError);
      } else if (Number(related) === 1619 || Number(related) === 3932) {
        if (Number(related) === 1619 && autoEat.pendingGuid) {
          autoEat.pendingUntil = 0;
          autoEat.pendingGuid = null;
          autoEat.preparedGuid = null;
        }
        autoEat.nextAt = Math.max(autoEat.nextAt, shared ? shared.until : now34 + 1000);
        autoEat.lastError = `eat rate-limited retcode ${ret} (cmd ${related}); backoff ${shared ? shared.backoffMs : 1000}ms`;
        stateDirty = true;
        dlog('eat', autoEat.lastError, { retcode: ret, cmdId: Number(related), shared }, 'warn');
        pushEvent('eat', autoEat.lastError);
      } else if (Number(related) === 902) {
        sceneRequestBackoffUntil = Math.max(sceneRequestBackoffUntil, shared ? shared.until : now34 + 2000);
        autoRefresh.nextAt = Math.max(autoRefresh.nextAt, shared ? shared.until : now34 + 2000);
        rapidSync.nextAt = Math.max(rapidSync.nextAt, shared ? shared.until : now34 + 2000);
        if (autoRefresh.phase === 'waiting_enter' || autoRefresh.phase === 'waiting_return' || autoRefresh.phase === 'waiting_resync') {
          autoRefresh.phase = 'idle';
          autoRefresh.failures += 1;
        }
        autoRefresh.lastError = `scene request rate-limited retcode ${ret} (cmd 902); backoff ${shared ? shared.backoffMs : 2000}ms`;
        stateDirty = true;
        dlog('refresh', autoRefresh.lastError, { retcode: ret, cmdId: 902, shared }, 'warn');
        pushEvent('refresh', autoRefresh.lastError);
      } else if (autoGather.pending && Number(related) === autoGather.pending.cmd) {
        const pg = autoGather.pending;
        autoGather.paceMs = Math.min(1500, Math.max(250, Math.round((autoGather.paceMs || 0) * 2) || 250));
        autoGather.nextAt = Math.max(autoGather.nextAt, now34 + autoGather.paceMs, shared ? shared.until : 0);
        failGatherPending(`rate-limited (retcode ${ret}, cmd ${related}); pacing +${autoGather.paceMs}ms`, pg);
      } else if (autoWater.pending && Number(related) === 1619) {
        const pw = autoWater.pending;
        autoWater.failed += 1;
        autoWater.pending = null;
        autoWater.nextAt = Math.max(now34 + Math.max(500, autoWater.intervalMs * 2), shared ? shared.until : 0);
        autoWater.lastError = `watering rate-limited (retcode ${ret})`;
        pushGatherLog({ ok: false, status: 'water-failed', name: `${pw.guids.length} flowers`, guid: '', detail: autoWater.lastError });
      } else if (autoSell.pending && Number(related) === 178) {
        const ps = autoSell.pending;
        autoSell.pending = null;
        autoSell.failedItems += 1;
        autoSell.consecutiveFailures += 1;
        autoSell.delayMs = Math.min(1000, Math.max(250, Math.round((autoSell.delayMs || 100) * 2)));
        const nm = autoSell.current ? autoSell.current.name : sellItemName(ps.configId);
        autoSell.lastError = `sell rate-limited (retcode ${ret}, cmd ${related})`;
        autoSell.last = { ok: false, guid: ps.guid, configId: ps.configId, name: nm, count: ps.count, retcode: ret, detail: autoSell.lastError, at: now34 };
        autoSell.current = null;
        stateDirty = true;
        dlog('sell', `sell rate-limited retcode ${ret} (${nm}); pacing ${autoSell.delayMs}ms`, { retcode: ret, cmdId: related, guid: ps.guid }, 'warn');
        pushEvent('sell', `sell rate-limited; pacing ${autoSell.delayMs}ms`);
        if (autoSell.consecutiveFailures >= 3) finishAutoSell(false, `stopped after ${autoSell.consecutiveFailures} failures: ${autoSell.lastError}`);
        else autoSell.nextAt = Math.max(now34 + autoSell.delayMs, shared ? shared.until : 0);
      } else if (related !== null && related !== undefined) {
        dlog('rate', `freq-limit notify for cmd=${related} retcode=${ret} (no matching in-flight injector)`, { retcode: ret, cmdId: related, shared });
      }
      return;
    }
    if (cmd === 364 && direction === 's2c') {
      // DailyObtainItemNotify: f1 itemConfigId, f2 countBeforeObtain,
      // f3 countPostObtain, f4 starLevel, f5 itemGuid, f6 colorVariantId.
      // Real capture rewards arrive here with the captured creature's config;
      // only this (or the matching bag add in 1631) confirms a capture.
      const root = parseDeep(frame.body);
      const cfg = numOf(pfield(root, 1));
      if (cfg === null) return;
      const countBefore = numOf(pfield(root, 2));
      const countPost = numOf(pfield(root, 3));
      const starLevel = numOf(pfield(root, 4));
      const itemGuidBig = varintBigOf(pfield(root, 5));
      const itemGuid = itemGuidBig !== null ? itemGuidBig.toString() : null;
      const colorVariantId = numOf(pfield(root, 6));
      const rewardMeta = {
        countBefore,
        countPost,
        itemGuid,
        starLevel,
        colorVariantId,
        shiny: colorVariantId !== null && colorVariantId !== 0,
      };
      try {
        const shadow = decodeSchema('Proto.DailyObtainItemNotify', frame.body);
        if (shadow) {
          if (shadow.unknown.length) recordProtocolDrift('body', 364, 'Proto.DailyObtainItemNotify', shadow.unknown);
          const sv = shadow.value;
          shadowNote(364, 'Proto.DailyObtainItemNotify', {
            itemConfigId: Number(cfg) || 0,
            countBefore: Number(countBefore) || 0,
            countPost: Number(countPost) || 0,
            starLevel: Number(starLevel) || 0,
            itemGuid: itemGuid || '0',
            colorVariantId: Number(colorVariantId) || 0,
          }, {
            itemConfigId: Number(sv.itemConfigId) || 0,
            countBefore: Number(sv.countBeforeObtain) || 0,
            countPost: Number(sv.countPostObtain) || 0,
            starLevel: Number(sv.starLevel) || 0,
            itemGuid: String(sv.itemGuid ?? '0'),
            colorVariantId: Number(sv.colorVariantId) || 0,
          });
        }
      } catch { /* shadow is diagnostics only */ }
      const pend = [...autoCapture.pendings.values()].find((p) => p.configId === cfg);
      const acked = pend ? null : takeCaptureAck(cfg);
      if (pend || acked) {
        checkCaptureConfirmed(cfg, pend || acked, rewardMeta);
        try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
        try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      } else {
        dlog('capture', `364 reward for cfg=${cfg} star=${starLevel ?? '-'} colorVariant=${colorVariantId ?? 0} count=${countBefore ?? '?'}->${countPost ?? '?'} (no pending capture)`, rewardMeta);
        if (creatureInfo(cfg)) {
          const nowE = Date.now();
          let lastRem = null;
          for (let k = recentRemovedCreatures.length - 1; k >= 0; k -= 1) {
            const item = recentRemovedCreatures[k];
            if (item.rec.configId === Number(cfg) && nowE - item.at <= 10000) { lastRem = item.rec; break; }
          }
          recordCaptureEvidence(buildEvidenceRecord(
            'manual-364',
            Number(cfg),
            lastRem || null,
            lastRem ? lastRem.entityWire || null : null,
            lastRem ? lastRem.sizeScale ?? null : null,
            lastRem ? lastRem.isFishKing === true : false,
            rewardMeta,
          ));
        }
      }
      return;
    }
    if (cmd === 124 && direction === 's2c') {
      // MapPlayAttackRsp: f1 retcode, f4 objGUID (the attacked creature).
      // retcode 0 = accepted. With pipelining, match the specific guid; an
      // omitted guid falls back to the oldest in-flight request.
      const root124 = parseDeep(frame.body);
      const ret124big = varintBigOf(pfield(root124, 1));
      // -1 is encoded as two's-complement uint64 varint (2^64-1); normalize signed so
      // ret === -1 (unavailable node) skip branches actually fire.
      const ret124 = ret124big === null || ret124big === undefined ? 0 : Number(BigInt.asIntN(64, ret124big));
      const objGuid124 = varintBigOf(pfield(root124, 4));
      const head124 = decodeHead(frame.head);
      const rpcId124 = head124 && typeof head124.rpcId === 'number' ? head124.rpcId : null;
      if (meteoriteDig.phase === 'fill' && meteoriteDig.pend) {
        if (objGuid124 === null || objGuid124 === undefined || String(objGuid124) === String(meteoriteDig.pend.guid)) {
          if (meteoriteDig.pend.ret === null || meteoriteDig.pend.ret === undefined) meteoriteDig.pend.ret = ret124;
          meteoriteDig.pend.ackAt = Date.now();
          return;
        }
      }
      if (toolJobOnAck(ret124, objGuid124, rpcId124)) return;
      if (shellGatherOnAttackAck(ret124, objGuid124, rpcId124)) return;
      if (shakeSession && ret124 !== 0) {
        if (shakeRejectSession(ret124, objGuid124, 124)) return;
      }
      if (ret124 !== 0 && isEscapeRetcode(124, ret124)) {
        dlog('capture', `MapPlayAttackRsp retcode=${ret124} is a global/escape retcode; ignoring without failure`, { retcode: ret124 });
        return;
      }
      let pend124 = null;
      if (objGuid124 !== null) pend124 = autoCapture.pendings.get(String(objGuid124)) || null;
      if (!pend124 && autoCapture.pendings.size) pend124 = autoCapture.pendings.values().next().value;
      if (pend124) {
        if (ret124 === 0) {
          if (!pend124.ackedAt) {
            pend124.ackedAt = Date.now();
            pushCaptureAck(pend124);
            clearCapturePending(pend124.guid);
            dlog('capture', `attack accepted (124 ret 0) for ${pend124.name || pend124.guid}`, { guid: pend124.guid, rpcId: pend124.rpcId, governorMs: autoCapture.governorMs, depth: autoCapture.depth });
          }
        } else {
          clearCapturePending(pend124.guid);
          autoCapture.successStreak = 0;
          if (ret124 === 145) {
            attempted.delete(String(pend124.guid));
            autoCapture.failed += 1;
            if (semantic.staminaPoints === null || semantic.staminaPoints > 0) {
              semantic.staminaPoints = 0;
              semantic.staminaSource = 'packet';
            }
            if (autoEat.enabled) {
              autoCapture.nextAt = Date.now() + 4000;
              autoCapture.lastError = 'stamina is 0 (retcode 145) - auto eat replenishing, capture resumes after refill';
              dlog('capture', '124 ret 145 stamina 0: pausing capture briefly for auto eat to refill', { retcode: 145, guid: pend124.guid });
              pushEvent('capture', 'stamina is 0 (ret 145) - waiting for auto eat refill');
            } else {
              autoCapture.enabled = false;
              autoCapture.nextAt = 0;
              autoCapture.lastError = 'stamina is 0 (retcode 145) - Auto capture disabled';
              dlog('capture', 'attack rejected (124 ret 145, stamina is 0) for ' + (pend124.name || pend124.guid) + '; Auto capture disabled', { retcode: 145, guid: pend124.guid, rpcId: pend124.rpcId });
              pushEvent('capture', 'stamina is 0 (ret 145) - Auto capture disabled');
            }
            pushCaptureLog({ ok: false, status: 'stamina-empty', name: pend124.name || ('#' + pend124.guid), guid: pend124.guid, configId: pend124.configId, rpcId: pend124.rpcId, detail: 'attack rejected retcode 145 (stamina is 0)' });
          } else if (ret124 === 146) {
            attempted.delete(String(pend124.guid));
            autoCapture.nextAt = Date.now() + 1200;
            autoCapture.lastError = 'retcode 146 RET_NO_PERMISSION - retry shortly';
            dlog('capture', '124 ret 146 busy: retry shortly for ' + (pend124.name || pend124.guid));
            pushCaptureLog({ ok: false, status: 'retry-later', name: pend124.name || ('#' + pend124.guid), guid: pend124.guid, configId: pend124.configId, rpcId: pend124.rpcId, detail: 'attack rejected retcode 146 (RET_NO_PERMISSION, auto retry)' });
          } else {
            autoCapture.failed += 1;
            attempted.set(String(pend124.guid), Date.now());
            if (ret124 === 43) {
              autoCapture.governorMs = Math.min(autoCapture.maxGapMs, Math.max(240, Math.round(autoCapture.governorMs * 1.8)));
              autoCapture.paceMs = autoCapture.governorMs;
            }
            dlog('capture', 'attack rejected (124 ret ' + ret124 + ') for ' + (pend124.name || pend124.guid), { retcode: ret124, guid: pend124.guid, rpcId: pend124.rpcId });
            pushEvent('capture', 'attack rejected (ret ' + ret124 + ') for ' + (pend124.name || pend124.guid));
            pushCaptureLog({ ok: false, status: 'rejected', name: pend124.name || ('#' + pend124.guid), guid: pend124.guid, configId: pend124.configId, rpcId: pend124.rpcId, detail: 'attack rejected retcode ' + ret124 });
          }
        }
      }
      if (starEventOnCatchAck(ret124, objGuid124)) return;
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (cmd === 909 && direction === 's2c') {
      // SceneEntityDropNotify: f1 = dropSource { guid, configId, pos, rot },
      // f4 = dropEntityList (same EntityData layout as 5018: guid, type=101,
      // configId, pos). New floor drops become pickup targets; a dropSource
      // matching the pending chop target means the node broke.
      try {
        const root = parseDeep(frame.body);
        let srcGuid = null;
        const src = pfield(root, 1);
        if (src && src.m) srcGuid = varintBigOf(pfield(src.m, 1));
        let added = 0;
        const dropGuidsNew = [];
        for (const de of pfields(root, 4)) {
          if (!de.m) continue;
          const node = gatherNodeFromEntityData(de.m, 'drop');
          if (node) {
            node.sourceGuid = srcGuid !== null ? srcGuid.toString() : null;
            node.fromDropNotify = true;
            trackGatherNode(node);
            added += 1;
            dropGuidsNew.push(node.guid);
          }
        }
        if (added > 0) {
          stateDirty = true;
          dlog('gather', `${added} floor drop(s) appeared near ${srcGuid !== null ? 'entity ' + srcGuid : 'unknown source'}`);
        }
        toolJobOnDropNotify(srcGuid);
        shakeTreeOnDropNotify(srcGuid, dropGuidsNew);
        const pg = autoGather.pending;
        if (pg && pg.cmd === 992 && srcGuid !== null && String(srcGuid) === pg.guid) {
          finishGatherPending('chopped'); // node broke and dropped its loot
        }
      } catch { /* malformed 909 */ }
      return;
    }
    if (cmd === 944 && direction === 's2c') {
      // PickUpEntityRsp: f1 retcode (0 omitted), f2 entityGuid.
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        const guid = varintBigOf(pfield(root, 2));
        if (starEventOnPickAck(ret, guid)) return;
        if (toolJobOnPickup(ret, guid)) return;
        if (shellGatherOnPickAck(ret, guid)) return;
        if (mushroomGatherOnPickAck(ret, guid)) return;
        if (lootPickupOnPickAck(ret, guid)) return;
        if (shakeTreeOnPickAck(ret, guid)) return;
        const pg = autoGather.pending;
        if (pg && pg.cmd === 943 && (guid === null || String(guid) === pg.guid)) {
          if (ret === 0) {
            finishGatherPending('picked');
          } else {
            gatherNodes.delete(pg.guid); // unusable drop (expired / too far)
            failGatherPending(`pickup rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 944 */ }
      return;
    }
    if (cmd === 991 && direction === 's2c') {
      // BatchPickUpEntityRsp: f1 retcode, f2 succ_guid_list, f3 fail_guid_list.
      // Only handles guids belonging to our 4 batch-990 loops (shell keeps its own flow).
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        const readGuids = (fno) => {
          const out = [];
          for (const e of pfields(root, fno)) {
            if (e.w === 0) { const b = varintBigOf(e); if (b !== null) out.push(String(b)); continue; }
            if (e.w !== 2 || !e.raw) continue;
            let pos = 0;
            while (pos < e.raw.length) { const v = readVarintBig(e.raw, pos); if (!v) break; pos = v.pos; out.push(v.value.toString()); }
          }
          return out;
        };
        const succ = new Set(readGuids(2));
        const fail = new Set(readGuids(3));
        const nowB = Date.now();
        for (const [guid, owner] of [...batch990Owners.entries()]) {
          const listed = succ.has(guid) || fail.has(guid) || (succ.size === 0 && fail.size === 0);
          if (!listed) continue;
          batch990Owners.delete(guid);
          const ok = succ.has(guid) || (!fail.has(guid) && ret === 0 && succ.size === 0);
          if (owner === 'toolJob') {
            if (toolJob.batchPend && toolJob.batchPend.has(guid)) {
              toolJob.batchPend.delete(guid);
              toolJob.knownDrops.add(guid);
              if (ok) { toolJob.stats.picks += 1; gatherNodes.delete(guid); }
            }
          } else if (owner === 'mushroom') {
            const p = mushroomGather.pend.get(guid);
            if (p) {
              if (ok) {
                if (!p.confirmed) { p.confirmed = true; p.at = nowB; mushroomCreditConfirmed(p); }
                mushroomGather.pend.delete(guid);
                gatherNodes.delete(guid);
                mushroomGather.backOff.set(guid, { n: 1, until: nowB + 3000 });
              } else {
                mushroomGather.pend.delete(guid);
                mushroomNoteBackOff(guid, 2000, nowB);
                mushroomGather.lastRet = ret || 1;
              }
            }
          } else if (owner === 'loot') {
            if (lootPickup.pend.has(guid)) {
              lootPickup.pend.delete(guid);
              if (ok) {
                lootPickup.picked += 1; lootPickup.lastRet = 0; lootPickup.lastError = null;
                gatherNodes.delete(guid); lootPickup.backOff.set(guid, { n: 1, until: nowB + 2000 });
              } else {
                lootPickup.refused += 1; lootNoteBackOff(guid, 1500, nowB); lootPickup.lastRet = ret || 1;
              }
            }
          }
        }
        for (const g of [...waterPickPending.keys()]) {
          if (fail.has(g) || (ret !== 0 && succ.size === 0 && fail.size === 0)) {
            waterPickPending.delete(g);
            waterPickFailUntil.set(g, nowB + 60000);
          }
        }
        stateDirty = true;
      } catch { /* malformed 991 */ }
      return;
    }
    if (cmd === 4326 && direction === 's2c') {
      // WeatherActivitySnowdriftInteractRsp: f1 retcode (0 omitted),
      // f2 snowdrift_guid, f3 repeated RewardItemData { f1 item_config_id, f2 count }.
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        const guid = varintBigOf(pfield(root, 2));
        const rewards = [];
        for (const r of pfields(root, 3)) {
          if (!r || !r.m) continue;
          rewards.push({ configId: numOf(pfield(r.m, 1), 0), count: numOf(pfield(r.m, 2), 0) });
        }
        snowdriftOnInteractAck(ret, guid, rewards);
      } catch { /* malformed 4326 */ }
      return;
    }
    if (cmd === 915 && direction === 's2c') {
      // SceneDigPitRsp: f1 retcode (0 omitted), f2 echoed req, f3 rewards.
      try {
        const root = parseDeep(frame.body);
        const retRaw = numOf(pfield(root, 1));
        const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
        meteoriteOnAck(ret);
      } catch { /* malformed 915 */ }
      return;
    }
    if (cmd === 993 && direction === 's2c') {
      // InteractEntityStartRsp: f1 retcode, f2 = echoed InteractEntityStartReq.
      try {
        const root = parseDeep(frame.body);
        const ret = numOf(pfield(root, 1));
        const reqE = pfield(root, 2);
        const guid = reqE && reqE.m ? varintBigOf(pfield(reqE.m, 1)) : null;
        if (shakeSession && ret !== null && ret !== undefined && ret !== 0) {
          if (shakeRejectSession(ret, guid, 993)) return;
        }
        if (waterPickSession && waterPickSession.stage === 'interact' && guid !== null && String(guid) === String(waterPickSession.anchorGuid)) {
          if (ret !== null && ret !== undefined && ret !== 0) {
            waterPickFailUntil.set(String(guid), Date.now() + 120000);
            waterCancelPickSession(true);
            autoWater.nextAt = Date.now() + 400;
            stateDirty = true;
          }
        }
        const pg = autoGather.pending;
        if (pg && pg.cmd === 992 && (guid === null || String(guid) === pg.guid)) {
          if (ret === null || ret === undefined || ret === 0) {
            pg.acked = true;
            if (pg.templateKey) markGatherTemplateResult(pg.templateKey, true);
            pg.nextSwingAt = Date.now() + Math.max(120, autoGather.swingMs || 350);
            dlog('gather', `swing ${pg.swings} accepted on ${pg.name || pg.guid}`);
          } else {
            // Rejected: remember this variant as bad and let the next attempt
            // try another learned signature instead of giving up entirely.
            if (pg.templateKey) markGatherTemplateResult(pg.templateKey, false);
            autoGather.verbatim.delete(pg.guid); // a rejected exact replay is no longer trustworthy
            gatherAttempted.delete(pg.guid); // retry immediately with the next variant
            failGatherPending(`interaction rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 993 */ }
      return;
    }
    if (cmd === 3602 && direction === 's2c') {
      // HarvestPlantRsp: f1 retcode, f2 = echoed HarvestPlantReq.
      try {
        const root = parseDeep(frame.body);
        const ret = numOf(pfield(root, 1));
        const reqE = pfield(root, 2);
        const guid = reqE && reqE.m ? varintBigOf(pfield(reqE.m, 1)) : null;
        const pg = autoGather.pending;
        if (pg && pg.cmd === 3601 && (guid === null || String(guid) === pg.guid)) {
          if (ret === null || ret === undefined || ret === 0) {
            markGatherTemplateResult(pg.actionKey || 'plant:3601', true);
            finishGatherPending('harvested');
          } else {
            markGatherTemplateResult(pg.actionKey || 'plant:3601', false);
            failGatherPending(`harvest rejected (retcode ${ret})`, pg);
          }
        }
      } catch { /* malformed 3602 */ }
      return;
    }
    if (cmd === 1670 && direction === 's2c') {
      applyOwnedNotify(frame.body);
      try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
      try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
      return;
    }
    if (commandSchemas.has(cmd)) {
      const schema = commandSchemas.get(cmd);
      try {
        const fieldsDeep = parseDeep(frame.body);
        schema({ frame, fields: fieldsDeep, semantic, counters, log, decoder: api });
      } catch (error) {
        counters.decodeErrors += 1;
        log(`[decoder] schema for cmd ${cmd} failed: ${error.message}`);
      }
    }
  };

  // Build a cmd 125 (MapPlayAttackReq) body for `creature`, reusing the field
  // layout of the last real request (only objGUID changes).
  const fieldEntryValue = (fieldsArr, fno) => {
    for (const e of fieldsArr || []) if (e && e.f === fno) return numOf(e) || null;
    return null;
  };
  const toolKindForToolConfig = (cfg) => {
    const n = Number(cfg);
    if (n === 160) return 'fish';
    if (n === 236) return 'insect';
    if (n === 520) return 'shore';
    return null;
  };
  const captureToolSpec = (c) => {
    const k = String((c && c.kind) || '').toLowerCase();
    const t = Number(c && c.type);
    if (k === 'insect' || t === 66) return { kind: 'insect', toolCfg: 236, aux: [889, 441, 1] };
    if (k === 'shore' || k === 'beach' || t === 26) return { kind: 'shore', toolCfg: 520, aux: [888, 400, 1] };
    if (k === 'fish' || t === 7 || t === 50 || t === 85) return { kind: 'fish', toolCfg: 160, aux: [888, 400, 1] };
    return { kind: null, toolCfg: null, aux: [888, 400, 1] };
  };
  const isDecoNonCatchable = (c) => {
    const cfg = Number(c && c.configId);
    return cfg === 50284 || (cfg >= 81010000 && cfg <= 81019999);
  };
  const shinyRankVal = (c) => (Number(c && c.colorId) > 0 ? 1 : 0);
  function dailyKindFor(configId) {
    const n = Number(configId);
    if (n >= 41000 && n < 42000) return 'fish';
    if (n >= 43000 && n < 44000) return 'shore';
    if (n >= 44000 && n < 45000) return 'insect';
    return 'other';
  }
  const markStaleCookGuids = (pairs, retcode) => {
    const code = Number(retcode);
    if (![601, 609, 15032].includes(code)) return false;
    const until = Date.now() + 60000;
    let marked = 0;
    for (const p of pairs || []) {
      const g = String(p.guid || '');
      if (g) { cookBadGuids.set(g, until); marked += 1; }
    }
    if (marked) dlog('cook', 'retcode ' + code + ': excluded ' + marked + ' stale ingredient guid(s) for 60s', undefined, 'warn');
    return marked > 0;
  };

  const buildAttackBody = (creature) => {
    const spec = captureToolSpec(creature);
    const toolCfg = spec.toolCfg !== null ? spec.toolCfg : 236;
    const bodyParts = [];
    if (playerGuid !== null) bodyParts.push(pbVarint(1, playerGuid));
    bodyParts.push(pbVarint(2, toolCfg));
    bodyParts.push(pbVarint(3, creature.guid));
    bodyParts.push(pbVarint(11, 1));
    bodyParts.push(pbMessage(14, [pbVarint(1, spec.aux[0]), pbVarint(2, spec.aux[1]), pbVarint(3, spec.aux[2])]));
    return Buffer.concat(bodyParts);
  };

  const sendCaptureRequest = (creature) => {
    const spec = captureToolSpec(creature);
    if (typeof onInject !== 'function') {
      autoCapture.lastError = 'no injector';
      return false;
    }
    if (autoCapture.autoEquipTool && spec.toolCfg !== null && spec.kind && spec.kind !== captureToolKind) {
      const eqBody = pbVarint(2, spec.toolCfg);
      const eqRes = injectCommand(122, eqBody);
      if (eqRes) {
        captureToolKind = spec.kind;
        autoCapture.nextAt = Date.now() + 350;
        stateDirty = true;
        dlog('capture', 'auto equip tool cmd=122 toolConfig=' + spec.toolCfg + ' for kind=' + spec.kind);
        pushEvent('capture', 'switch tool cmd=122 tool=' + spec.toolCfg + ' for ' + spec.kind);
      }
      return false;
    }
    const body = buildAttackBody(creature);
    const res = injectCommand(125, body);
    if (!res) { autoCapture.lastError = 'no injector'; return false; }
    const rpcId = res.rpcId;
    dailyStats.recordAttack(1);
    autoCapture.attempts += 1;
    const pend = {
      guid: creature.guid, configId: creature.configId, name: creature.name,
      rpcId, at: Date.now(), ackedAt: 0,
      isFishKing: creature.isFishKing === true,
      sizeScale: creature.sizeScale ?? null,
      entityWire: creature.entityWire || null,
      spawnColorId: creature.colorId || 0,
      spawnOutConfigId: creature.outConfigId ?? null,
      spawnOutDataMap: creature.outDataMap || {},
    };
    autoCapture.pendings.set(String(creature.guid), pend);
    autoCapture.pending = pend;
    autoCapture.currentTarget = { guid: creature.guid, name: creature.name, configId: creature.configId };
    attempted.set(String(creature.guid), Date.now());
    dlog('capture', `sent capture cfg=${creature.configId} name='${creature.name || '?'}' guid=${creature.guid} rpc=${rpcId} schema=${res.schemaOk === null ? 'n/a' : (res.schemaOk ? 'ok' : 'warn')}`, {
      rpcId, guid: creature.guid, configId: creature.configId, dist: distanceToCreature(creature),
      isFishKing: creature.isFishKing === true, spawnColorId: creature.colorId || 0, spawnOutConfigId: creature.outConfigId ?? null,
    });
    pushEvent('attack', `sent capture request for ${creature.name || creature.guid} (rpc ${rpcId})`);
    return true;
  };

  const distanceToCreature = (c) => {
    if (c.x === null || c.z === null) return Infinity;
    if (!playerPos || typeof playerPos.x !== 'number') return 0;
    const dx = c.x - playerPos.x;
    const dz = c.z - playerPos.z;
    return Math.hypot(dx, dz);
  };

  let lastManualCaptureAt = 0;
  const captureOnce = (guid, opts = {}) => {
    const key = String(guid);
    const creature = creatures.get(key);
    if (!creature) return { ok: false, error: 'unknown creature guid ' + key };
    const now = Date.now();
    if (sceneLoadBusy(now)) return { ok: false, error: 'scene is loading, try again in a moment' };
    if (autoCapture.pendings.has(key)) return { ok: false, error: 'capture already in flight for this creature' };
    if (!autoCapture.autoToolMatch && !isValidCaptureTemplate(attackTemplate)) return { ok: false, error: 'no valid capture template (catch one creature manually first)' };
    if (!opts.force && now - lastManualCaptureAt < 500) {
      return { ok: false, error: 'capture cooldown (500ms)', retryInMs: 500 - (now - lastManualCaptureAt) };
    }
    const sent = sendCaptureRequest(creature);
    if (!sent) return { ok: false, error: autoCapture.lastError || 'could not send capture request' };
    lastManualCaptureAt = now;
    const pend = autoCapture.pending;
    return { ok: true, guid: creature.guid, name: creature.name, configId: creature.configId, rpcId: pend ? pend.rpcId : null };
  };

  const creatureRarity = (c) => {
    const info = creatureInfo(c.configId);
    return info && info.rarity ? Number(info.rarity) : null;
  };

  const autoCaptureTick = () => {
    if (!autoCapture.enabled) { ddecision('autoCapture', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoCapture', 'blocked by refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoCapture', 'scene loading'); return; }

    // Expire each in-flight attack independently.
    for (const pend of [...autoCapture.pendings.values()]) {
      const waitMs = pend.ackedAt ? 80 : 1200;
      if (now - (pend.ackedAt || pend.at) < waitMs) continue;
      clearCapturePending(pend.guid);
      autoCapture.failed += 1;
      const wasAcked = !!pend.ackedAt;
      let strikes = ghostStrikes.get(String(pend.guid)) || 0;
      if (!wasAcked) {
        strikes += 1;
        ghostStrikes.set(String(pend.guid), strikes);
        // An unanswered pipelined attack usually means the server processes
        // one attack at a time for this command: collapse the pipeline.
        if (autoCapture.depth > 1) autoCapture.depth -= 1;
      }
      dlog('capture', `no confirmation for ${pend.name || pend.guid} after ${now - pend.at}ms${wasAcked ? ' (attack was accepted)' : ''} (rpc ${pend.rpcId})`, { guid: pend.guid, rpcId: pend.rpcId });
      pushEvent('capture', `no confirmation for ${pend.name || pend.guid}`);
      pushCaptureLog({ ok: false, status: 'timeout', name: pend.name || ('#' + pend.guid), guid: pend.guid, configId: pend.configId, rpcId: pend.rpcId, detail: `no reward packet after ${now - pend.at}ms${wasAcked ? ' (attack accepted)' : ''}` });
      if (strikes >= 2 && creatures.delete(String(pend.guid))) {
        ghostStrikes.delete(String(pend.guid));
        attempted.delete(String(pend.guid));
        dlog('capture', `evicted ghost creature ${pend.name || pend.guid} (guid ${pend.guid}) after ${strikes} unanswered attempts`, { guid: pend.guid, configId: pend.configId });
        pushEvent('capture', `removed stale creature ${pend.name || pend.guid} - server no longer has it`);
        pushCaptureLog({ ok: false, status: 'evicted', name: pend.name || ('#' + pend.guid), guid: pend.guid, configId: pend.configId, rpcId: pend.rpcId, detail: `removed after ${strikes} unanswered attempts (server no longer has this entity)` });
      }
    }

    const effectiveDepth = effectiveDepthOf(autoCapture);
    if (autoCapture.pendings.size >= effectiveDepth) {
      ddecision('autoCapture', 'pipeline full', `${autoCapture.pendings.size}/${effectiveDepth}`);
      return;
    }
    if (now < autoCapture.nextAt) { ddecision('autoCapture', 'governor cooldown', `${autoCapture.nextAt - now}ms left`); return; }
    const all = [...creatures.values()];
    const positionsReady = all.filter((c) => c.kind !== 'shell' && c.x !== null && c.z !== null
      && !isDecoNonCatchable(c)
      && !autoCapture.pendings.has(String(c.guid))
      && !(autoCapture.skipCommon && creatureRarity(c) === 1)
      && !(autoCapture.skipShiny && shinyRankVal(c) > 0)
      && (!autoCapture.onlyShiny || shinyRankVal(c) > 0));
    const candidates = positionsReady;
    if (!candidates.length) {
      ddecision('autoCapture', 'no capturable creatures', `total=${all.length} positioned=${positionsReady.length}`);
      return;
    }
    const priority = autoCapture.priority || 'nearest';
    const rarityNum = (c) => Number(creatureInfo(c.configId)?.rarity) || 0;
    candidates.sort((a, b) => {
      if (priority === 'shiny') {
        const d = shinyRankVal(b) - shinyRankVal(a);
        if (d) return d;
      } else if (priority === 'fishking') {
        const d = (b.isFishKing ? 1 : 0) - (a.isFishKing ? 1 : 0);
        if (d) return d;
      } else if (priority === 'rarest') {
        const d = rarityNum(b) - rarityNum(a);
        if (d) return d;
      } else if (priority === 'unseen') {
        const ua = collection.species.has(String(a.configId)) ? 1 : 0;
        const ub = collection.species.has(String(b.configId)) ? 1 : 0;
        if (ua !== ub) return ua - ub;
      }
      return distanceToCreature(a) - distanceToCreature(b);
    });
    const retryMs = Math.max(5000, autoCapture.governorMs * 20);
    const pick = candidates.find((c) => now - (attempted.get(String(c.guid)) || 0) >= retryMs);
    if (!pick) { ddecision('autoCapture', 'all creatures in retry cooldown', `candidates=${candidates.length} retryMs=${retryMs}`); return; }
    if (sendCaptureRequest(pick)) {
      autoCapture.nextAt = now + autoCapture.governorMs;
      ddecision('autoCapture', 'sent capture request', `${pick.name || pick.guid} cfg=${pick.configId} dist=${Math.round(distanceToCreature(pick))} governor=${autoCapture.governorMs} depth=${effectiveDepth} priority=${priority}`);
    }
  };

  const autoEatTick = () => {
    if (!autoEat.enabled) { ddecision('autoEat', 'disabled'); return; }
    if (autoRefresh.phase !== 'idle') { ddecision('autoEat', 'blocked by refresh phase', autoRefresh.phase); return; }
    const now = Date.now();
    if (sceneLoadBusy(now)) { ddecision('autoEat', 'scene loading'); return; }
    const eatBackoff = Math.max(cmdBackoffLeft(1619, now), cmdBackoffLeft(3932, now));
    if (eatBackoff > 0) { ddecision('autoEat', 'rate-limit backoff', `${eatBackoff}ms left`); return; }
    if (semantic.staminaPoints === null) { ddecision('autoEat', 'waiting for stamina packet'); return; }
    if (now < (autoEat.offUntil || 0)) { ddecision('autoEat', 'circuit breaker', `paused ${Math.ceil((autoEat.offUntil - now) / 1000)}s`); return; }
    if (autoEat.pendingGuid) {
      const age = now - (autoEat.pendingSentAt || now);
      if (age < 3000) { ddecision('autoEat', 'waiting stamina confirm', `${age}ms`); return; }
      const failedGuid = String(autoEat.pendingGuid);
      autoEat.pendingUntil = 0; autoEat.pendingGuid = null; autoEat.preparedGuid = null;
      badFoodUntil.set(failedGuid, now + 20000);
      autoEat.failCount = (autoEat.failCount || 0) + 1;
      if (autoEat.failCount >= 2) {
        autoEat.failCount = 0;
        autoEat.offUntil = now + 60000;
        autoEat.lastError = 'auto eat paused for 60s after 2 unconfirmed eats';
        pushEvent('eat', autoEat.lastError);
        ddecision('autoEat', 'circuit breaker', '2 unconfirmed eats');
      } else {
        autoEat.lastError = 'eat did not raise stamina (+3 within 3s); trying another food';
        autoEat.nextAt = now + 1000;
        ddecision('autoEat', 'unconfirmed eat', failedGuid);
      }
      return;
    }
    const threshold = Number.isFinite(Number(autoEat.threshold)) ? Math.max(0, Math.min(50, Number(autoEat.threshold))) : 5;
    if (semantic.staminaPoints > threshold) { ddecision('autoEat', 'stamina ok', `${semantic.staminaPoints}/${semantic.staminaLimit ?? '?'} (eat at <=${threshold})`); return; }
    if (!autoEat.preparedGuid && (now < autoEat.nextAt || now - (autoEat.lastSentAt || 0) < 2000)) { ddecision('autoEat', 'cooldown', `${Math.max(autoEat.nextAt - now, 2000 - (now - (autoEat.lastSentAt || 0)))}ms left`); return; }
    if (eatCmd === null) {
      if (autoEat.lastError !== 'no PlayEateReq seen yet (eat a food item once)') {
        autoEat.lastError = 'no PlayEateReq seen yet (eat a food item once)';
        dlog('eat', 'no eat template learned yet');
        pushEvent('eat', 'no food packet yet - eat one food item in game once');
      }
      ddecision('autoEat', 'no eat packet template');
      return;
    }
    if (typeof onInject !== 'function') { autoEat.lastError = 'no injector'; return; }
    if (autoEat.preparedGuid) {
      if (autoEat.useTemplateNext) {
        const waited = now - autoEat.preparedAt;
        const acked = autoEat.quickbarAckAt >= autoEat.preparedAt;
        if (!acked && waited < 600) return;
        if (!acked && autoEat.quickbarRetries < 2) {
          autoEat.quickbarRetries += 1;
          const guid = autoEat.preparedGuid;
          injectCommand(3932, buildQuickBarSetBody(guid));
          autoEat.preparedAt = now; autoEat.nextAt = now + 400;
          return;
        }
      }
      const guid = autoEat.preparedGuid;
      const body = autoEat.useTemplateNext
        ? buildEatBodyForGuid(guid)
        : Buffer.concat([pbVarint(1, BigInt(guid)), pbVarint(2, 1), pbVarint(3, 2)]);
      autoEat.useTemplateNext = false;
      autoEat.food = { ...(autoEat.food || {}), guid };
      const res = injectCommand(eatCmd, body);
      if (!res) { autoEat.lastError = 'no injector'; return; }
      autoEat.attempts += 1;
      autoEat.nextAt = now + 2000;
      autoEat.lastSentAt = now;
      autoEat.pendingUntil = now + 10000;
      autoEat.pendingCur = semantic.staminaPoints ?? 0;
      autoEat.pendingSentAt = now;
      autoEat.pendingGuid = guid;
      autoEat.preparedGuid = null;
      autoEat.quickbarRetries = 0;
      autoEat.lastError = null;
      let schemaLabel = 'n/a';
      if (res.schemaOk === true) schemaLabel = 'ok';
      else if (res.schemaOk === false) schemaLabel = 'warn';
      dlog('eat', `sent direct eat cmd=${eatCmd} guid=${guid} rpc=${res.rpcId} scene=${semantic.sceneId ?? '-'} schema=${schemaLabel}`, {
        cmdId: eatCmd, guid, sceneId: semantic.sceneId,
      });
      pushEvent('eat', `sent eat request (cmd ${eatCmd}, guid ${guid})`);
      return;
    }
    const pick = pickFoodCandidate(now);
    if (!pick) {
      const msg = autoEat.fixedMode ? '所选固定料理背包中暂无存货（请在下拉框重选或关闭固定料理模式）' : 'no food item in bag/quickbar slots 0-2 (eat/cook once to resync)';
      if (autoEat.lastError !== msg) { autoEat.lastError = msg; pushEvent('eat', msg); }
      autoEat.nextAt = now + 2000;
      ddecision('autoEat', 'no food candidate', `bag=${itemBag.size} quick=${quickFoodSlots.size}`);
      return;
    }
    if (autoEat.useTemplateNext) {
      const slot0 = quickFoodSlots.get(0);
      if (slot0 && slot0.guid === pick.guid) {
        autoEat.preparedGuid = pick.guid; autoEat.preparedAt = now; autoEat.quickbarAckAt = now; autoEat.quickbarRetries = 0; autoEat.nextAt = 0;
        return;
      }
      injectCommand(3932, buildQuickBarSetBody(pick.guid));
      autoEat.food = { ...(autoEat.food || {}), guid: pick.guid };
      autoEat.preparedGuid = pick.guid; autoEat.preparedAt = now; autoEat.quickbarAckAt = 0; autoEat.quickbarRetries = 0; autoEat.nextAt = now + 500;
      return;
    }
    autoEat.food = { ...(autoEat.food || {}), guid: pick.guid };
    autoEat.preparedGuid = pick.guid;
    autoEat.preparedAt = now;
    autoEat.quickbarAckAt = now;
    autoEat.quickbarRetries = 0;
    autoEat.nextAt = 0;
  };

  const cookFoodInBag = (cfg) => {
    if (cfg === null || cfg === undefined) return null;
    let total = 0;
    for (const it of itemBag.values()) {
      if (it && it.configId === Number(cfg) && it.count > 0) total += it.count;
    }
    return total;
  };

  const activeCookExcludedGuids = () => {
    const now = Date.now();
    for (const [g, exp] of cookBadGuids) if (exp <= now) cookBadGuids.delete(g);
    return [...cookBadGuids.keys()];
  };
  const cookFlowStacks = (keepOpts = {}) => {
    const out = [];
    for (const it of itemBag.values()) {
      if (!it || it.count <= 0 || bagItemIsProtected(it)) continue;
      const protectRare = keepOpts.keepRareSpecies !== undefined ? keepOpts.keepRareSpecies : autoCook.keepRareSpecies;
      const protectStar3 = keepOpts.keepStar3 !== undefined ? keepOpts.keepStar3 : autoCook.keepStar3;
      if (protectRare) {
        const cr = creatureInfo(it.configId);
        if (cr && Number(cr.rarity) >= 2) continue;
      }
      if (protectStar3 && Number(it.starLevel) >= 3) continue;
      out.push({ guid: it.guid, configId: it.configId, count: it.count, starLevel: it.starLevel || 0, sellPrice: it.sellPrice, uid: it.uid });
    }
    return out;
  };
  const pickCookFlowSelection = (recipe, quantity, keepOpts = {}) => {
    const r = planCookByFlow({
      recipe, quantity, stacks: cookFlowStacks(keepOpts),
      excludeGuids: activeCookExcludedGuids(),
      excludeConfigIds: keepOpts.keepConfigIds !== undefined ? keepOpts.keepConfigIds : (autoCook.keepConfigIds || []),
    });
    if (!r.ok) return { ok: false, error: r.error, maxCookable: r.maxCookable || 0 };
    return { ok: true, groups: r.groups, pairs: r.pairs, maxCookable: r.maxCookable };
  };
  const pickCookIngredients = () => {
    const offRecipe = autoCook.recipeId !== null ? findOfficialCookRecipe({ recipeId: autoCook.recipeId }) : null;
    if (offRecipe) {
      const q = Math.max(1, Math.min(5, (autoCook.groups && autoCook.groups.length) || 1));
      return pickCookFlowSelection(offRecipe, q);
    }
    const allocated = new Map(); // live bag guid -> count already reserved this request
    let sourceGroups = [autoCook.ingredients];
    if (autoCook.mode === 'batch' && autoCook.groups.length) sourceGroups = autoCook.groups;
    const recipeFood = autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined
      ? foodInfo(autoCook.outputConfigId)
      : (autoCook.recipeId !== null
        ? (foodInfoByRecipeId(autoCook.recipeId) || foodInfo(autoCook.recipeId))
        : null);
    const recipeSlots = recipeFood ? parseIngredientSlots(recipeFood.ingredients) : [];
    const recipeMeta = autoCook.recipeId !== null ? cookRecipes.get(Number(autoCook.recipeId)) : null;
    const altConfigIds = recipeMeta && Array.isArray(recipeMeta.lastSelectedIngredientConfigIdList)
      ? recipeMeta.lastSelectedIngredientConfigIdList.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [];
    const outGroups = [];
    let fallbackUsed = false;
    for (const group of sourceGroups) {
      const outGroup = [];
      for (let slotIdx = 0; slotIdx < group.length; slotIdx += 1) {
        const ing = group[slotIdx];
        const need = Math.max(1, Math.floor(Number(ing.count) || 1));
        if (ing.configId === null || ing.configId === undefined) {
          const it = itemBag.get(ing.guid);
          if (it) ing.configId = it.configId;
        }
        const cfg = ing.configId !== null && ing.configId !== undefined ? Number(ing.configId) : null;
        let remaining = need;
        if (cfg !== null) {
          while (remaining > 0) {
            const cands = [];
            for (const it of itemBag.values()) {
              if (!it || it.count <= 0 || it.configId !== cfg) continue;
              if (bagItemIsProtected(it)) continue;
              const avail = it.count - (allocated.get(it.guid) || 0);
              if (avail <= 0) continue;
              cands.push({ it, avail });
            }
            if (!cands.length) break;
            cands.sort((a, b) => {
              const ag = a.it.guid === ing.guid ? 0 : 1;
              const bg = b.it.guid === ing.guid ? 0 : 1;
              if (ag !== bg) return ag - bg;
              return (b.avail - a.avail) || ((b.it.at || 0) - (a.it.at || 0));
            });
            const pick = cands[0];
            const take = Math.min(remaining, pick.avail);
            allocated.set(pick.it.guid, (allocated.get(pick.it.guid) || 0) + take);
            outGroup.push({ guid: pick.it.guid, count: take });
            remaining -= take;
          }
        } else {
          const it = itemBag.get(ing.guid);
          if (it) {
            const avail = bagItemIsProtected(it) ? 0 : it.count - (allocated.get(it.guid) || 0);
            if (avail >= need) {
              allocated.set(it.guid, (allocated.get(it.guid) || 0) + need);
              outGroup.push({ guid: it.guid, count: need });
              remaining = 0;
            }
          } else if (!removedBagGuids.has(ing.guid)) {
            allocated.set(ing.guid, (allocated.get(ing.guid) || 0) + need);
            outGroup.push({ guid: ing.guid, count: need });
            remaining = 0;
          }
        }
        // Learned/config-specific stack missing: fall back to recipe slot tags
        // (from food catalog) and 3901/3902 recipe ingredient config hints.
        if (remaining > 0) {
          const slot = recipeSlots[slotIdx];
          const usedCfg = new Set();
          const trySub = (it, wantCfg) => {
            if (!it || it.count <= 0 || usedCfg.has(it.guid)) return 0;
            if (bagItemIsProtected(it)) return 0;
            if (wantCfg !== null && Number(it.configId) !== Number(wantCfg)) return 0;
            const avail = it.count - (allocated.get(it.guid) || 0);
            if (avail <= 0) return 0;
            return avail;
          };
          const subs = [];
          if (slot) {
            for (const it of itemBag.values()) {
              if (!it || it.count <= 0 || bagItemIsProtected(it)) continue;
              const avail = trySub(it, null);
              if (avail <= 0) continue;
              const ii = ingredientInfo(it.configId);
              if (!ii || !ingredientMatchesSlot(ii, slot)) continue;
              const ig = Number(ii.grade) || 1;
              if (slot.grade && ig < slot.grade) continue;
              let score = slot.grade ? Math.abs(ig - slot.grade) * 1000 : ig * 100;
              if (typeof it.sellPrice !== 'number' || it.sellPrice <= 0) score += 50;
              if (it.uid !== undefined && it.uid !== null && playerUid !== null && Number(it.uid) !== Number(playerUid)) score += 100000;
              score -= Math.min(avail, 50) * 0.01;
              subs.push({ it, avail, score });
            }
          } else if (altConfigIds.length) {
            for (const it of itemBag.values()) {
              if (!it || it.count <= 0 || bagItemIsProtected(it)) continue;
              if (!altConfigIds.includes(Number(it.configId))) continue;
              const avail = trySub(it, null);
              if (avail <= 0) continue;
              let score = 0;
              if (typeof it.sellPrice !== 'number' || it.sellPrice <= 0) score += 50;
              if (it.uid !== undefined && it.uid !== null && playerUid !== null && Number(it.uid) !== Number(playerUid)) score += 100000;
              subs.push({ it, avail, score });
            }
          }
          subs.sort((a, b) => a.score - b.score || b.avail - a.avail);
          for (const c of subs) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, c.avail);
            allocated.set(c.it.guid, (allocated.get(c.it.guid) || 0) + take);
            const existing = outGroup.find((p) => p.guid === c.it.guid);
            if (existing) existing.count += take;
            else outGroup.push({ guid: c.it.guid, count: take });
            remaining -= take;
            fallbackUsed = true;
          }
        }
        if (remaining > 0) {
          return {
            ok: false,
            error: cfg !== null
              ? `ingredient config ${cfg} x${need} not in bag`
              : `ingredient ${ing.guid} x${need} not in bag`,
          };
        }
      }
      outGroups.push(outGroup);
    }
    if (fallbackUsed) {
      dlog('cook', `auto cook used recipe slot fallback for missing learned ingredient config(s)`, {
        recipeId: autoCook.recipeId, recipeSlots: recipeSlots.length,
      });
    }
    return { ok: true, groups: outGroups, pairs: outGroups.flat() };
  };

  const autoCookTick = () => {
    if (!autoCook.enabled) { ddecision('autoCook', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoCook', 'blocked by refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoCook', 'scene loading'); return; }
    if (cookAnywhere.pending) { ddecision('autoCook', 'waiting for cook result'); return; }
    const cookBackoff = Math.max(cmdBackoffLeft(3935, now), cmdBackoffLeft(3926, now));
    if (cookBackoff > 0) { ddecision('autoCook', 'rate-limit backoff', `${cookBackoff}ms left`); return; }
    if (now < autoCook.nextAt) { ddecision('autoCook', 'cooldown', `${autoCook.nextAt - now}ms left`); return; }
    if (!autoCook.selectedRecipeId) {
      autoCook.lastError = '请先选择已学会菜谱';
      ddecision('autoCook', 'no selected recipe');
      return;
    }
    const res = sendCookAnywhere({
      recipeId: autoCook.selectedRecipeId,
      quantity: 1,
      keepRareSpecies: autoCook.keepRareSpecies,
      keepStar3: autoCook.keepStar3,
      keepConfigIds: autoCook.keepConfigIds,
    });
    autoCook.nextAt = now + Math.max(1500, Number(autoCook.intervalMs) || 1200);
    if (!res || !res.ok) {
      const msg = res && res.error ? String(res.error) : 'direct cook failed';
      if (msg !== 'already cooking') {
        autoCook.lastError = msg;
        stateDirty = true;
      }
      ddecision('autoCook', 'direct cook skipped', msg);
      return;
    }
    autoCook.attempts += 1;
    autoCook.lastError = null;
    stateDirty = true;
    ddecision('autoCook', 'direct cook sent', `recipe=${res.recipeId}`);
  };
  const injectCommand = (cmdId, body) => {
    if (typeof onInject !== 'function') return null;
    const id = Number(cmdId);
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
    const schemaMsg = messageForCmd(id);
    let schemaOk = null;
    if (schemaMsg) {
      const check = validateMessageBody(schemaMsg, buf);
      schemaOk = check.ok;
      if (!check.ok) {
        counters.injectionSchemaWarnings = (counters.injectionSchemaWarnings || 0) + 1;
        dlog('inject', `schema warning cmd=${id} ${shortMessageName(schemaMsg)}: ${check.reason}`, {
          cmdId: id, message: schemaMsg, reason: check.reason, bodyHex: buf.toString('hex'),
        }, 'warn');
      } else {
        // Cheap roundtrip: raw wire fields vs schema-decoded field list.
        const raw = decodeMessage(buf) || [];
        const decodedFields = check.decoded && Array.isArray(check.decoded.fields) ? check.decoded.fields : [];
        if (raw.length && decodedFields.length < raw.length) {
          dlog('inject', `schema roundtrip field count differs cmd=${id} ${shortMessageName(schemaMsg)}: raw=${raw.length} schema=${decodedFields.length}`, {
            cmdId: id, rawFields: raw.length, schemaFields: decodedFields.length,
          });
        }
      }
    }
    headState.rpcId += 1;
    headState.clientSequenceId += 1;
    const rpcId = headState.rpcId;
    const head = buildHead({
      rpcId,
      clientSequenceId: headState.clientSequenceId,
      sentMs: Date.now(),
    });
    const frame = buildFrame(id, head, buf);
    dlog('inject', `cmd=${id} rpc=${rpcId} len=${frame.length} schema=${schemaOk === null ? 'n/a' : (schemaOk ? 'ok' : 'warn')}${buf.length ? ' body=' + buf.subarray(0, 24).toString('hex') : ''}`, {
      cmdId: id, rpcId, bytes: frame.length, schemaOk,
    });
    onInject(frame);
    return { cmdId: id, rpcId, bytes: frame.length, schemaOk };
  };

  const findCookStoveGuid = () => {
    if (cookStoves.size) {
      let best = null;
      let bestD = Infinity;
      const hasPlayer = playerPos && typeof playerPos.x === 'number' && typeof playerPos.z === 'number';
      for (const s of cookStoves.values()) {
        if (hasPlayer && typeof s.x === 'number' && typeof s.z === 'number') {
          const dx = playerPos.x - s.x;
          const dz = playerPos.z - s.z;
          const d = dx * dx + dz * dz;
          if (d < bestD) { bestD = d; best = s; }
        } else if (!best) {
          best = s;
        }
      }
      if (best) return best.guid;
    }
    if (autoCook.stoveGuid !== null && autoCook.stoveGuid !== undefined) return String(autoCook.stoveGuid);
    return null;
  };

  const selectCookIngredients = (food, quantity, recipeId) => {
    const slots = parseIngredientSlots(food.ingredients);
    let template = null;
    if (!slots.length) {
      if (autoCook.recipeId !== null && Number(autoCook.recipeId) === Number(recipeId) && autoCook.groups.length) {
        template = autoCook.groups[0].map((p) => ({
          configId: p.configId,
          count: Math.max(1, Math.floor(Number(p.count) || 1)),
        }));
      } else {
        const recipeMeta = cookRecipes.get(Number(recipeId));
        if (recipeMeta) {
          const cfgs = Array.isArray(recipeMeta.lastSelectedIngredientConfigIdList)
            ? recipeMeta.lastSelectedIngredientConfigIdList.map(Number).filter((n) => Number.isFinite(n) && n > 0)
            : [];
          if (cfgs.length) {
            template = cfgs.map((configId) => ({ configId, count: 1 }));
          } else if (Array.isArray(recipeMeta.lastSelectedIngredientList)) {
            const picked = [];
            for (const s of recipeMeta.lastSelectedIngredientList) {
              if (s && Array.isArray(s.itemIdList) && s.itemIdList.length) {
                picked.push({ configId: Number(s.itemIdList[0]), count: 1 });
              }
            }
            if (picked.length) template = picked;
          }
        }
        if (!template) {
          return { ok: false, error: 'ingredient list unknown for this recipe (cook it once manually to learn it)' };
        }
      }
    }
    const avail = new Map();
    for (const it of itemBag.values()) {
      if (it && it.count > 0) avail.set(it.guid, it.count);
    }
    const groups = [];
    for (let g = 0; g < quantity; g += 1) {
      const groupSlots = template || slots;
      const groupPairs = [];
      for (const slot of groupSlots) {
        let pick = null;
        if (template) {
          const need = Math.max(1, slot.count || 1);
          let tmplBest = null;
          let tmplScore = Infinity;
          for (const [guid, count] of avail) {
            if (count < need) continue;
            const it = itemBag.get(guid);
            if (!it || it.configId !== slot.configId) continue;
            if (bagItemIsProtected(it)) continue;
            let score = 0;
            if (typeof it.sellPrice !== 'number' || it.sellPrice <= 0) score += 50;
            if (it.uid !== undefined && it.uid !== null && playerUid !== null
                && Number(it.uid) !== Number(playerUid)) score += 100000;
            if (score < tmplScore) { tmplScore = score; tmplBest = { guid, count: need }; }
          }
          pick = tmplBest;
          if (!pick) return { ok: false, error: `missing ingredient config ${slot.configId} x${need} for portion ${g + 1}` };
        } else {
          let best = null;
          let bestScore = Infinity;
          for (const [guid, count] of avail) {
            if (count <= 0) continue;
            const it = itemBag.get(guid);
            if (!it) continue;
            if (bagItemIsProtected(it)) continue;
            const ing = ingredientInfo(it.configId);
            if (!ing || !ingredientMatchesSlot(ing, slot)) continue;
            const ig = Number(ing.grade) || 1;
            if (slot.grade && ig < slot.grade) continue;
            let score = 0;
            if (slot.grade) score += Math.abs(ig - slot.grade) * 1000;
            else score += ig * 100;
            // Prefer stacks whose sellPrice is confirmed by the server (fresh
            // bag sync); legacy cached stacks can belong to an old account.
            if (typeof it.sellPrice !== 'number' || it.sellPrice <= 0) score += 50;
            if (it.uid !== undefined && it.uid !== null && playerUid !== null
                && Number(it.uid) !== Number(playerUid)) score += 100000;
            score -= Math.min(count, 50) * 0.01;
            if (score < bestScore) { bestScore = score; best = { guid, count: 1 }; }
          }
          if (!best) return { ok: false, error: `missing ingredient ${slot.label} for portion ${g + 1}` };
          pick = best;
        }
        avail.set(pick.guid, (avail.get(pick.guid) || 0) - pick.count);
        const existing = groupPairs.find((p) => p.guid === pick.guid);
        if (existing) existing.count += pick.count;
        else groupPairs.push({ guid: pick.guid, count: pick.count });
      }
      groups.push(groupPairs);
    }
    const byGuid = new Map();
    for (const group of groups) {
      for (const p of group) byGuid.set(p.guid, (byGuid.get(p.guid) || 0) + p.count);
    }
    const pairs = [];
    for (const [guid, count] of byGuid) pairs.push({ guid, count });
    return { ok: true, groups, pairs };
  };

  const sendCookAnywhere = (opts = {}) => {
    const now = Date.now();
    const rawQty = opts.quantity !== undefined ? Number(opts.quantity) : 1;
    if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > 50) {
      return { ok: false, error: 'quantity must be an integer between 1 and 50' };
    }
    const ridOpt = opts.recipeId !== undefined && opts.recipeId !== null && opts.recipeId !== '' ? Number(opts.recipeId) : null;
    const foodCfgRaw = opts.foodConfigId !== undefined ? opts.foodConfigId : opts.foodId;
    const foodCfgNum = Number(foodCfgRaw);
    let fcArg = null;
    if (Number.isFinite(foodCfgNum)) fcArg = foodCfgNum;
    const offRecipe = opts.useFlow !== false ? findOfficialCookRecipe({ recipeId: ridOpt, foodConfigId: fcArg }) : null;
    if (offRecipe && rawQty > 5) return { ok: false, error: '官方批量烹饪单包最多 5 份（协议上限）' };
    if (!offRecipe) {
      if (!Number.isFinite(foodCfgNum) || !foodInfo(foodCfgNum)) return { ok: false, error: 'pick a food first' };
    }
    if (cookAnywhere.pending) return { ok: false, error: 'already cooking' };
    let foodCfg = Number.isFinite(foodCfgNum) ? foodCfgNum : 0;
    let recipeId = ridOpt;
    let food = foodCfg ? foodInfo(foodCfg) : null;
    if (offRecipe) {
      recipeId = Number(offRecipe.id);
      foodCfg = Number(offRecipe.dishId) || foodCfg;
    } else {
      if (!food) return { ok: false, error: 'unknown food recipe' };
      recipeId = Number.isInteger(recipeId) && recipeId > 0 ? recipeId : Number(food.cookRecipeId || (foodCfg + 100000));
    }
    if (!Number.isInteger(recipeId) || recipeId <= 0) return { ok: false, error: 'recipe id unknown' };
    const keepOpts = {};
    if (typeof opts.keepRareSpecies === 'boolean') keepOpts.keepRareSpecies = opts.keepRareSpecies;
    if (typeof opts.keepStar3 === 'boolean') keepOpts.keepStar3 = opts.keepStar3;
    if (Array.isArray(opts.keepConfigIds)) keepOpts.keepConfigIds = opts.keepConfigIds.map(Number).filter(Number.isFinite);
    let selection;
    if (offRecipe) selection = pickCookFlowSelection(offRecipe, rawQty, keepOpts);
    else selection = selectCookIngredients(food, rawQty, recipeId);
    if (!selection.ok) return { ok: false, error: selection.error, maxCookable: selection.maxCookable };
    if (typeof onInject !== 'function') return { ok: false, error: 'no injector' };
    const stoveGuid = opts.stoveGuid !== undefined && opts.stoveGuid !== null ? String(opts.stoveGuid) : findCookStoveGuid();
    if (!stoveGuid) return { ok: false, error: '未在场景内找到烹饪台（10261），请先进入烹饪台所在场景' };
    let stoveBig = 0n;
    try { stoveBig = BigInt(stoveGuid); } catch { return { ok: false, error: 'invalid stove guid' }; }
    if (stoveBig <= 0n) return { ok: false, error: 'invalid stove guid' };
    const parts = [pbVarint(1, stoveBig)];
    for (const group of selection.groups) {
      const groupParts = group.map((p) => pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
      if (groupParts.length) parts.push(pbMessage(2, groupParts));
    }
    parts.push(pbVarint(3, recipeId));
    const body = Buffer.concat(parts);
    const res = injectCommand(3935, body);
    if (!res) return { ok: false, error: 'no injector' };
    const before = {};
    for (const p of selection.pairs) {
      const it = itemBag.get(p.guid);
      before[p.guid] = it ? it.count : 0;
    }
    cookAnywhere.attempts += 1;
    cookAnywhere.maxCookable = selection.maxCookable !== undefined ? selection.maxCookable : rawQty;
    cookAnywhere.pending = {
      recipeId,
      foodConfigId: foodCfg,
      quantity: selection.groups.length,
      stoveGuid,
      pairs: selection.pairs,
      groups: selection.groups,
      before,
      rpcId: res.rpcId,
      at: now,
      until: now + 8000,
    };
    cookAnywhere.lastError = null;
    const dishLabel = (food && (food.nameZh || food.name)) || (offRecipe && offRecipe.name) || String(foodCfg);
    dlog('cook', 'cook anywhere sent cmd=3935 rpc=' + res.rpcId + ' recipe=' + recipeId + ' food=' + foodCfg + ' qty=' + selection.groups.length + ' stove=' + stoveGuid);
    pushEvent('cook', 'cook anywhere sent ' + dishLabel + ' x' + selection.groups.length);
    stateDirty = true;
    return { ok: true, maxCookable: cookAnywhere.maxCookable, recipeId, dishId: foodCfg, cookAnywhere: api.cookAnywhereState };
  };

  const scheduleAutoUnstuck = (reason) => {
    if (typeof onInject !== 'function') return;
    if (autoUnstuckTimer) clearTimeout(autoUnstuckTimer);
    autoUnstuck.scheduledAt = Date.now() + AUTO_UNSTUCK_DELAY_MS;
    autoUnstuck.reason = reason;
    autoUnstuckTimer = setTimeout(() => {
      autoUnstuckTimer = null;
      autoUnstuck.scheduledAt = 0;
      if (typeof onInject !== 'function') return;
      const res = injectCommand(5030, Buffer.alloc(0));
      if (!res) return;
      autoUnstuck.pending = true;
      autoUnstuck.attempts += 1;
      autoUnstuck.lastAt = Date.now();
      autoUnstuck.reason = reason;
      stateDirty = true;
      dlog('cook', `auto I'm Stuck (5030) sent after ${reason} rpc=${res.rpcId}`, { reason, rpcId: res.rpcId });
      pushEvent('cook', `auto I'm Stuck sent after ${reason}`);
      const t = setTimeout(() => {
        if (autoUnstuck.pending) {
          autoUnstuck.pending = false;
          autoUnstuck.ok = false;
          autoUnstuck.lastError = "I'm Stuck response timeout";
          stateDirty = true;
        }
      }, 4000);
      t.unref?.();
    }, AUTO_UNSTUCK_DELAY_MS);
    autoUnstuckTimer.unref?.();
    dlog('cook', `scheduled auto I'm Stuck in ${AUTO_UNSTUCK_DELAY_MS}ms after ${reason}`);
  };

  // ---- auto sell (PlaySellReq cmd 178, creatures only, batches of 99) -----
  const sellItemName = (configId) => {
    const info = creatureInfo(configId) || foodInfo(configId) || ingredientInfo(configId);
    return info && info.name ? info.name : ('#' + configId);
  };
  const sellNpcLabel = (npcId) => {
    const ent = resolveEntityCfg(npcId);
    return ent && ent.name ? ent.name : ('NPC #' + npcId);
  };
  const findBestSellOffer = (configId) => {
    let best = null;
    for (const [npcId, prices] of sellNpcs.entries()) {
      if (!prices || !prices.has(Number(configId))) continue;
      const price = Number(prices.get(Number(configId))) || 0;
      // A shop price map is the server's sell allowlist; 0 means not valued.
      if (price <= 0) continue;
      if (!best || price > best.score) best = { npcConfigId: npcId, price, score: price };
    }
    if (best) return { npcConfigId: best.npcConfigId, price: best.price, priceSource: 'shop' };
    return null;
  };
  const findSellNpcForItem = (configId) => {
    const offer = findBestSellOffer(configId);
    return offer ? offer.npcConfigId : null;
  };
  const finishAutoSell = (ok, detail) => {
    autoSell.running = false;
    autoSell.pending = null;
    autoSell.current = null;
    autoSell.queue = [];
    autoSell.nextAt = 0;
    autoSell.lastAt = Date.now();
    autoSell.last = {
      ok,
      detail,
      batches: autoSell.batches,
      soldUnits: autoSell.soldUnits,
      totalUnits: autoSell.totalUnits,
      estimatedGold: autoSell.estimatedGold,
      earnedGold: autoSell.earnedGold,
      completedItems: autoSell.completedItems,
      failedItems: autoSell.failedItems,
      skippedUnsellable: autoSell.skippedUnsellable,
      rejectedItems: autoSell.rejectedItems,
      at: autoSell.lastAt,
    };
    if (!ok) autoSell.lastError = detail;
    stateDirty = true;
    dlog('sell', `auto sell finished: ${detail}`, autoSell.last, ok ? undefined : 'warn');
    pushEvent('sell', `auto sell finished: ${detail}`);
  };
  const autoSellTick = () => {
    if (!autoSell.running) return;
    const now = Date.now();
    if (autoSell.pending) {
      if (now < autoSell.pending.until) return;
      const p = autoSell.pending;
      const cur = autoSell.current;
      autoSell.pending = null;
      autoSell.failedItems += 1;
      autoSell.consecutiveFailures += 1;
      const nm = cur ? cur.name : sellItemName(p.configId);
      autoSell.lastError = `sell response timeout (${nm})`;
      autoSell.last = { ok: false, guid: p.guid, configId: p.configId, name: nm, count: p.count, detail: autoSell.lastError, at: now };
      autoSell.current = null;
      stateDirty = true;
      dlog('sell', autoSell.lastError, { guid: p.guid, configId: p.configId, count: p.count }, 'warn');
      pushEvent('sell', autoSell.lastError);
      if (autoSell.consecutiveFailures >= 3) {
        finishAutoSell(false, `stopped after ${autoSell.consecutiveFailures} failures: ${autoSell.lastError}`);
      } else {
        autoSell.nextAt = now + autoSell.delayMs;
      }
      return;
    }
    if (now < autoSell.nextAt) return;
    if (cmdBackoffLeft(178, now) > 0) return;
    if (!autoSell.current) {
      while (autoSell.queue.length) {
        const next = autoSell.queue.shift();
        const it = itemBag.get(next.guid);
        if (!it || it.count <= 0) continue;
        if (!creatureInfo(it.configId)) { autoSell.skippedUnsellable += 1; continue; }
        if (bagItemIsProtected(it) || it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) { autoSell.skippedUnsellable += 1; continue; }
        const offer = findBestSellOffer(it.configId);
        if (!offer) { autoSell.skippedUnsellable += 1; continue; }
        if (offer.price !== null && offer.price <= 0) { autoSell.skippedUnsellable += 1; continue; }
        if (offer.price !== null) { next.price = offer.price; next.priceSource = offer.priceSource; }
        next.npcConfigId = offer.npcConfigId;
        next.remaining = Math.min(next.remaining, it.count);
        if (next.remaining <= 0) continue;
        autoSell.current = next;
        break;
      }
      if (!autoSell.current) {
        const parts = [`sold ${autoSell.soldUnits} unit(s) in ${autoSell.batches} batch(es)`];
        if (autoSell.completedItems) parts.push(`from ${autoSell.completedItems} item stack(s)`);
        if (autoSell.earnedGold > 0) parts.push(`earned ~${autoSell.earnedGold}g`);
        if (autoSell.failedItems) parts.push(`${autoSell.failedItems} failed`);
        if (autoSell.skippedUnsellable) parts.push(`${autoSell.skippedUnsellable} unsellable skipped`);
        finishAutoSell(autoSell.failedItems === 0, parts.join('; '));
        return;
      }
    }
    const cur = autoSell.current;
    const it = itemBag.get(cur.guid);
    if (!it || it.count <= 0) {
      autoSell.completedItems += 1;
      autoSell.current = null;
      autoSell.consecutiveFailures = 0;
      autoSell.nextAt = now;
      return;
    }
    if (!creatureInfo(it.configId)) {
      autoSell.skippedUnsellable += 1;
      autoSell.current = null;
      autoSell.nextAt = now;
      return;
    }
    if (bagItemIsProtected(it) || it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) {
      autoSell.skippedUnsellable += 1;
      autoSell.current = null;
      autoSell.nextAt = now;
      return;
    }
    cur.remaining = Math.min(cur.remaining, it.count);
    if (cur.remaining <= 0) {
      autoSell.completedItems += 1;
      autoSell.current = null;
      autoSell.nextAt = now;
      return;
    }
    const offer = findBestSellOffer(it.configId);
    const npcConfigId = offer ? offer.npcConfigId : cur.npcConfigId;
    if (!npcConfigId || (offer && offer.price !== null && offer.price <= 0)) {
      autoSell.skippedUnsellable += 1;
      autoSell.current = null;
      autoSell.nextAt = now;
      return;
    }
    if (offer && offer.price !== null) {
      cur.price = offer.price;
      cur.priceSource = offer.priceSource;
    }
    if (typeof onInject !== 'function') {
      finishAutoSell(false, 'no injector');
      return;
    }
    const count = Math.min(autoSell.batchSize, cur.remaining);
    let guidBig;
    try { guidBig = BigInt(cur.guid); } catch { guidBig = null; }
    if (guidBig === null || guidBig <= 0n) {
      autoSell.failedItems += 1;
      autoSell.current = null;
      autoSell.nextAt = now + autoSell.delayMs;
      return;
    }
    let body = Buffer.concat([
      pbMessage(1, [pbVarint(1, guidBig), pbVarint(2, count)]),
      pbVarint(2, npcConfigId),
    ]);
    const res = injectCommand(178, body);
    if (!res) { finishAutoSell(false, 'no injector'); return; }
    autoSell.attempts += 1;
    autoSell.pending = {
      guid: cur.guid,
      configId: cur.configId,
      count,
      npcConfigId,
      price: cur.price !== undefined && cur.price !== null ? cur.price : null,
      priceSource: cur.priceSource || null,
      beforeCount: it.count,
      rpcId: res.rpcId,
      at: now,
      until: now + 5000,
    };
    cur.npcConfigId = npcConfigId;
    stateDirty = true;
    dlog('sell', `sell req cmd=178 rpc=${res.rpcId} ${cur.name} cfg=${cur.configId} guid=${cur.guid} count=${count} remain=${cur.remaining} npc=${npcConfigId}`, {
      rpcId: res.rpcId, guid: cur.guid, configId: cur.configId, count, remaining: cur.remaining, npcConfigId,
    });
  };
  const startAutoSellAll = () => {
    const now = Date.now();
    if (autoSell.running) return { ok: false, error: 'auto sell already running' };
    if (!itemBag.size) {
      autoSell.lastError = 'bag is empty (waiting for bag sync)';
      autoSell.last = { ok: false, detail: autoSell.lastError, at: now };
      stateDirty = true;
      return { ok: false, error: autoSell.lastError };
    }
    const hasSceneNpcs = sellNpcs.size > 0;
    if (!hasSceneNpcs && (autoSell.learnedNpcConfigId === null || autoSell.learnedNpcConfigId === undefined)) {
      autoSell.lastError = 'no shop NPC price table yet; move near a shop/market so the server sends shop prices';
      autoSell.last = { ok: false, detail: autoSell.lastError, at: now };
      stateDirty = true;
      dlog('sell', `auto sell blocked: ${autoSell.lastError}`, { bag: itemBag.size }, 'warn');
      pushEvent('sell', autoSell.lastError);
      return { ok: false, error: autoSell.lastError };
    }
    const items = [];
    let skippedUnsellable = 0;
    for (const it of itemBag.values()) {
      if (!it || it.count <= 0) continue;
      if (!creatureInfo(it.configId)) { skippedUnsellable += 1; continue; }
      if (bagItemIsProtected(it) || it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) { skippedUnsellable += 1; continue; }
      const offer = findBestSellOffer(it.configId);
      if (!offer) { skippedUnsellable += 1; continue; }
      const shopPrice = offer.price !== null && offer.price !== undefined ? Number(offer.price) : null;
      if (shopPrice !== null && shopPrice <= 0) { skippedUnsellable += 1; continue; }
      const itemPrice = Number.isFinite(Number(it.sellPrice)) && Number(it.sellPrice) > 0 ? Number(it.sellPrice) : null;
      const unitPrice = shopPrice !== null ? shopPrice : itemPrice;
      if (!hasSceneNpcs && (unitPrice === null || unitPrice <= 0)) {
        skippedUnsellable += 1;
        continue;
      }
      const count = Math.floor(Number(it.count) || 0);
      if (count <= 0) continue;
      items.push({
        guid: it.guid,
        configId: it.configId,
        name: sellItemName(it.configId),
        total: count,
        remaining: count,
        sold: 0,
        npcConfigId: offer.npcConfigId,
        sellPrice: it.sellPrice === undefined ? null : it.sellPrice,
        price: unitPrice,
        priceSource: shopPrice !== null ? offer.priceSource : (unitPrice !== null ? 'item' : null),
        estimatedGold: unitPrice !== null ? unitPrice * count : 0,
      });
    }
    // Try stacks with a known positive shop price first, then config/guid,
    // so a bad NPC/shop is obvious immediately; fall back to item sellPrice
    // when no shop price map is known.
    const hasKnownPrice = (x) => {
      const p = Number(x.price);
      if (Number.isFinite(p) && p > 0) return 0;
      const sp = Number(x.sellPrice);
      return Number.isFinite(sp) && sp > 0 ? 0 : 1;
    };
    items.sort((a, b) => (hasKnownPrice(a) - hasKnownPrice(b))
      || (a.configId - b.configId) || String(a.guid).localeCompare(String(b.guid)));
    autoSell.queue = items;
    autoSell.current = null;
    autoSell.pending = null;
    autoSell.batches = 0;
    autoSell.attempts = 0;
    autoSell.soldUnits = 0;
    autoSell.totalUnits = items.reduce((sum, i) => sum + i.total, 0);
    autoSell.estimatedGold = items.reduce((sum, i) => sum + (i.estimatedGold || 0), 0);
    autoSell.earnedGold = 0;
    autoSell.completedItems = 0;
    autoSell.failedItems = 0;
    autoSell.consecutiveFailures = 0;
    autoSell.rejectedItems = 0;
    autoSell.consecutiveRejects = 0;
    autoSell.skippedUnsellable = skippedUnsellable;
    autoSell.last = null;
    autoSell.lastAt = 0;
    autoSell.lastError = null;
    if (!items.length) {
      const why = 'no sellable items in bag';
      autoSell.lastError = why;
      autoSell.last = { ok: false, detail: why, at: now, skippedUnsellable };
      stateDirty = true;
      dlog('sell', `auto sell: ${why}`, { skippedUnsellable, bag: itemBag.size, sceneNpcs: sellNpcs.size }, 'warn');
      pushEvent('sell', why);
      return { ok: false, error: why };
    }
    autoSell.running = true;
    autoSell.nextAt = now;
    stateDirty = true;
    const totalUnits = autoSell.totalUnits;
    dlog('sell', `auto sell started: ${items.length} stack(s), ${totalUnits} unit(s), est ${autoSell.estimatedGold}g, batches of ${autoSell.batchSize}`, {
      items: items.map((i) => ({ configId: i.configId, count: i.total, npcConfigId: i.npcConfigId, price: i.price, priceSource: i.priceSource })),
      skippedUnsellable, estimatedGold: autoSell.estimatedGold,
    });
    pushEvent('sell', `auto sell started (${items.length} stack(s), batches of ${autoSell.batchSize})`);
    autoSellTick();
    return { ok: true, autoSell: api.autoSellState };
  };
  const autoSellPeriodicTick = () => {
    if (!autoSellPeriodic.enabled) return;
    const now = Date.now();
    if (!autoSellPeriodic.nextAt) {
      autoSellPeriodic.nextAt = now + autoSellPeriodicDelay();
      stateDirty = true;
      return;
    }
    if (now < autoSellPeriodic.nextAt) return;
    // Schedule the next window first; if a sell run is already in progress
    // skip this window instead of stacking an immediate extra sell after it.
    autoSellPeriodic.nextAt = now + autoSellPeriodicDelay();
    autoSellPeriodic.lastAttemptAt = now;
    stateDirty = true;
    if (autoSell.running) {
      dlog('sell', `periodic auto sell skipped: manual/previous auto sell is still running (next in ${autoSellPeriodic.hours}h)`);
      return;
    }
    const r = startAutoSellAll();
    if (r && r.ok) {
      autoSellPeriodic.lastRunAt = now;
      autoSellPeriodic.lastError = null;
      dlog('sell', `periodic auto sell started (every ${autoSellPeriodic.hours}h)`);
    } else {
      autoSellPeriodic.lastError = (r && r.error) || 'auto sell start failed';
      dlog('sell', `periodic auto sell failed: ${autoSellPeriodic.lastError} (next in ${autoSellPeriodic.hours}h)`, {}, 'warn');
    }
  };
  const setAutoSellPeriodic = (opts = {}) => {
    const wasEnabled = autoSellPeriodic.enabled;
    let scheduleChanged = false;
    if (typeof opts.enabled === 'boolean') autoSellPeriodic.enabled = opts.enabled;
    const hoursRaw = Number(opts.hours !== undefined ? opts.hours : opts.intervalHours);
    if (Number.isFinite(hoursRaw)) {
      const nextHours = Math.max(1, Math.min(10, Math.round(hoursRaw)));
      if (nextHours !== autoSellPeriodic.hours) {
        autoSellPeriodic.hours = nextHours;
        scheduleChanged = true;
      }
    }
    if (!autoSellPeriodic.enabled) {
      autoSellPeriodic.nextAt = 0;
      autoSellPeriodic.lastError = null;
    } else if (!wasEnabled || scheduleChanged || !autoSellPeriodic.nextAt) {
      autoSellPeriodic.nextAt = Date.now() + autoSellPeriodicDelay();
      autoSellPeriodic.lastError = null;
    }
    stateDirty = true;
    dlog('sell', `periodic auto sell ${autoSellPeriodic.enabled ? `enabled (every ${autoSellPeriodic.hours}h)` : 'disabled'}`, {
      enabled: autoSellPeriodic.enabled, hours: autoSellPeriodic.hours, nextAt: autoSellPeriodic.nextAt,
    });
    return api.autoSellState;
  };
  const applySellResponse = (body) => {
    const root = parseDeep(body);
    const retRaw = numOf(pfield(root, 1));
    const ret = retRaw === null || retRaw === undefined ? 0 : retRaw;
    const pend = autoSell.pending;
    if (!pend) {
      dlog('sell', `observed sell response retcode=${ret} (no pending auto sell)`, { retcode: ret });
      return;
    }
    const now = Date.now();
    autoSell.pending = null;
    const cur = autoSell.current;
    if (ret !== 0 && isEscapeRetcode(317, ret)) {
      dlog('sell', `sell response retcode=${ret} is a global/escape retcode; ignoring without counting a failure`, {
        rpcId: pend.rpcId, configId: pend.configId, retcode: ret,
      });
      autoSell.lastError = null;
      autoSell.nextAt = Math.max(now + Math.max(500, autoSell.delayMs * 2), now + cmdBackoffLeft(178, now));
      stateDirty = true;
      autoSellTick();
      return;
    }
    if (ret === 0) {
      const it = itemBag.get(pend.guid);
      const before = Number(pend.beforeCount) || 0;
      const expected = Math.max(0, before - pend.count);
      if (it && (Number(it.count) || 0) > expected) {
        it.count = expected;
        if (it.count <= 0) { itemBag.delete(pend.guid); removedBagGuids.add(pend.guid); }
      }
      autoSell.batches += 1;
      autoSell.soldUnits += pend.count;
      const unitPrice = Number(pend.price) || Number(cur && cur.price) || 0;
      if (unitPrice > 0) autoSell.earnedGold += unitPrice * pend.count;
      autoSell.consecutiveFailures = 0;
      autoSell.consecutiveRejects = 0;
      autoSell.lastError = null;
      autoSell.delayMs = Math.max(100, Math.round((autoSell.delayMs || 100) * 0.85));
      if (cur) {
        cur.sold += pend.count;
        cur.remaining = Math.max(0, cur.remaining - pend.count);
        const live = itemBag.get(pend.guid);
        if (live) cur.remaining = Math.min(cur.remaining, live.count);
        else cur.remaining = 0;
        if (cur.remaining <= 0 || !live || live.count <= 0) {
          autoSell.completedItems += 1;
          autoSell.current = null;
        }
      }
      const nm = cur ? cur.name : sellItemName(pend.configId);
      autoSell.last = {
        ok: true, guid: pend.guid, configId: pend.configId, name: nm,
        count: pend.count, soldUnits: autoSell.soldUnits, totalUnits: autoSell.totalUnits,
        estimatedGold: autoSell.estimatedGold, earnedGold: autoSell.earnedGold,
        unitPrice, batches: autoSell.batches, at: now,
      };
      stateDirty = true;
      dlog('sell', `sell accepted rpc=${pend.rpcId} ${nm} x${pend.count} @${unitPrice || '?'}g (total ${autoSell.soldUnits}/${autoSell.totalUnits}, earned ${autoSell.earnedGold}g)`, {
        rpcId: pend.rpcId, guid: pend.guid, configId: pend.configId, count: pend.count, total: autoSell.soldUnits,
        unitPrice, earnedGold: autoSell.earnedGold,
      });
      autoSell.nextAt = now + autoSell.delayMs;
      autoSellTick();
    } else if (ret === 620 || ret === 601) {
      // Item-level rejection (e.g. 620 = cannot sell this item). Mark the
      // config unsellable and move on to the next stack instead of aborting
      // the whole batch. Still stop if nothing succeeds (wrong NPC/shop).
      const nm = cur ? cur.name : sellItemName(pend.configId);
      sellUnsellableConfigs.add(Number(pend.configId));
      autoSell.rejectedItems += 1;
      autoSell.skippedUnsellable += 1;
      autoSell.consecutiveRejects += 1;
      autoSell.lastError = `item rejected retcode ${ret} (${nm})`;
      autoSell.last = {
        ok: false, skipped: true, guid: pend.guid, configId: pend.configId,
        name: nm, count: pend.count, retcode: ret, detail: autoSell.lastError, at: now,
      };
      autoSell.current = null;
      stateDirty = true;
      dlog('sell', `sell skipped retcode=${ret} ${nm} cfg=${pend.configId} (unsellable)`, {
        rpcId: pend.rpcId, guid: pend.guid, configId: pend.configId, count: pend.count, retcode: ret,
      }, 'warn');
      if (autoSell.soldUnits === 0 && autoSell.consecutiveRejects >= 5) {
        finishAutoSell(false, `stopped: server rejected ${autoSell.consecutiveRejects} items with retcode ${ret} (check the sell NPC / shop)`);
      } else {
        autoSell.nextAt = now + autoSell.delayMs;
        autoSellTick();
      }
    } else {
      autoSell.failedItems += 1;
      autoSell.consecutiveFailures += 1;
      const nm = cur ? cur.name : sellItemName(pend.configId);
      autoSell.lastError = `sell rejected retcode ${ret} (${nm})`;
      autoSell.last = { ok: false, guid: pend.guid, configId: pend.configId, name: nm, count: pend.count, retcode: ret, detail: autoSell.lastError, at: now };
      autoSell.current = null;
      stateDirty = true;
      dlog('sell', `sell rejected retcode=${ret} ${nm} cfg=${pend.configId}`, {
        rpcId: pend.rpcId, guid: pend.guid, configId: pend.configId, count: pend.count, retcode: ret,
      }, 'warn');
      pushEvent('sell', `sell rejected retcode ${ret} (${nm})`);
      if (autoSell.consecutiveFailures >= 3) {
        finishAutoSell(false, `stopped after ${autoSell.consecutiveFailures} rejections: ${autoSell.lastError}`);
      } else {
        autoSell.nextAt = now + autoSell.delayMs;
        autoSellTick();
      }
    }
  };

  const pickEnterRequest = (targetScene) => {
    const targetBody = targetScene !== null && targetScene !== undefined ? refreshBodies.get(targetScene) : null;
    const targetHex = targetBody ? targetBody.toString('hex') : null;
    const valid = (id, body) => id !== targetScene && body && body.toString('hex') !== targetHex;
    let aux = auxSceneId;
    if (aux === targetScene) aux = null;
    let enter = aux !== null ? refreshBodies.get(aux) : null;
    if (aux === null || !valid(aux, enter)) {
      aux = null;
      enter = null;
      // Prefer the well-known 10030 aux scene when it has a distinct body.
      if (valid(10030, refreshBodies.get(10030))) {
        aux = 10030;
        enter = refreshBodies.get(10030);
      } else {
        for (const [id, body] of refreshBodies) {
          if (valid(id, body)) { aux = id; enter = body; break; }
        }
      }
    }
    return enter ? { aux, body: enter } : null;
  };

  const pickReturnRequest = (targetScene) => {
    if (targetScene !== null && refreshBodies.has(targetScene)) return refreshBodies.get(targetScene);
    if (refreshBodies.has(10000040)) return refreshBodies.get(10000040);
    return null;
  };

  const refreshDelayMs = () => Math.max(500, Math.min(15000, Number(autoRefresh.delayMs) || 2000));
  const pickSameSceneRequest = (scene) => {
    if (scene === null || scene === undefined) return null;
    return refreshBodies.get(scene) || null;
  };
  const startSwitchRefresh = (now, target, reason = '') => {
    if (target === null || target === undefined) return false;
    if (now < sceneRequestBackoffUntil) {
      dlog('refresh', `switch refresh deferred: scene request backoff ${sceneRequestBackoffUntil - now}ms left`);
      return false;
    }
    const req = pickEnterRequest(target);
    if (!req) return false;
    autoRefresh.targetScene = target;
    if (req.aux !== null && req.aux !== undefined) auxSceneId = req.aux;
    injectCommand(902, req.body);
    autoRefresh.phase = 'waiting_enter';
    autoRefresh.phaseAt = now;
    autoRefresh.attempts += 1;
    autoRefresh.emptySince = 0;
    autoRefresh.lastError = null;
    dlog('refresh', `start switch enter aux=${auxSceneId} target=${target}${reason ? ' (' + reason + ')' : ''}`, { aux: auxSceneId, target, reason });
    pushEvent('refresh', `refreshing scene ${target}: entering ${auxSceneId}${reason ? ' (' + reason + ')' : ''}`);
    return true;
  };
  // Same-scene full 5001 sync without switching scenes:
  // cmd 5026 (empty body) makes the server send a fresh SelfEnterSceneNotify
  // (5001 SceneAllData) for the current scene. Replaying cmd 902 for the
  // current scene is rejected by the server (903 retcode 582), so resync and
  // rapid 5001 use 5026 instead.
  const SAME_SCENE_SYNC_CMD = 5026;
  const SAME_SCENE_SYNC_BODY = Buffer.alloc(0);
  // Do not burn a scene refresh every few ms when the scene is empty: the
  // server keeps spawning, and hammering 5026 both starves spawns and floods
  // the stream. Wait before asking again.
  const EMPTY_SCENE_WAIT_MS = 7000;
  const startResyncRefresh = (now, target, reason = '') => {
    if (target === null || target === undefined) return false;
    if (!key || !liveInWorld) return false;
    if (now < sceneRequestBackoffUntil) {
      dlog('refresh', `resync refresh deferred: scene request backoff ${sceneRequestBackoffUntil - now}ms left`);
      return false;
    }
    sceneSyncPendingAt = now;
    // Start hiding scene-related s2c packets immediately: 5040/5041/5027 can
    // arrive BEFORE the fresh 5001 and would make the client show loading.
    stealthHide = true;
    stealthHideAt = now;
    injectCommand(SAME_SCENE_SYNC_CMD, SAME_SCENE_SYNC_BODY);
    autoRefresh.targetScene = target;
    autoRefresh.resyncSeq = sceneLoadSeq;
    autoRefresh.phase = 'waiting_resync';
    autoRefresh.phaseAt = now;
    autoRefresh.attempts += 1;
    autoRefresh.emptySince = 0;
    autoRefresh.lastError = null;
    dlog('refresh', `start resync scene=${target} seq=${autoRefresh.resyncSeq} cmd=${SAME_SCENE_SYNC_CMD}${reason ? ' (' + reason + ')' : ''}`, { target, reason, seq: autoRefresh.resyncSeq });
    pushEvent('refresh', `resyncing scene ${target} in place via cmd ${SAME_SCENE_SYNC_CMD}${reason ? ' (' + reason + ')' : ''}`);
    return true;
  };
  const startRefresh = (now, target, requestedMode, allowFallback = true) => {
    const mode = requestedMode === 'switch' || requestedMode === 'resync' ? requestedMode : autoRefresh.mode;
    if (mode === 'resync' && now - autoRefresh.resyncFailedAt > 60000) {
      if (startResyncRefresh(now, target)) return true;
    }
    if (!allowFallback && mode === 'resync') return false;
    return startSwitchRefresh(now, target, mode === 'resync' ? 'resync unavailable, using aux scene' : '');
  };

  const triggerRapidSync = (now) => {
    if (typeof onInject !== 'function') { rapidSync.lastError = 'no injector'; return false; }
    const scene = semantic.sceneId;
    if (scene === null || scene === undefined) {
      if (rapidSync.lastError !== 'no current scene yet') {
        rapidSync.lastError = 'no current scene yet';
        pushEvent('sync', rapidSync.lastError);
      }
      rapidSync.nextAt = now + 1000;
      return false;
    }
    if (!key) {
      if (rapidSync.lastError !== 'no XOR key yet') {
        rapidSync.lastError = 'no XOR key yet';
        pushEvent('sync', rapidSync.lastError);
      }
      rapidSync.nextAt = now + 500;
      return false;
    }
    if (!liveInWorld) {
      if (rapidSync.lastError !== 'waiting for client to enter world') {
        rapidSync.lastError = 'waiting for client to enter world';
        dlog('sync', rapidSync.lastError);
      }
      rapidSync.nextAt = now + 500;
      return false;
    }
    sceneSyncPendingAt = now;
    stealthHide = true;
    stealthHideAt = now;
    injectCommand(SAME_SCENE_SYNC_CMD, SAME_SCENE_SYNC_BODY);
    rapidSync.sent += 1;
    rapidSync.lastAt = now;
    rapidSync.waitingSeq = sceneLoadSeq;
    rapidSync.waitingAt = now;
    rapidSync.nextAt = now + Math.max(0, Number(rapidSync.intervalMs) || 0);
    dlog('sync', `rapid trigger scene=${scene} sent=${rapidSync.sent} waitSeq=${rapidSync.waitingSeq}`, { scene, sent: rapidSync.sent, waitSeq: rapidSync.waitingSeq });
    return true;
  };

  // Aggressive same-scene 5001 loop: wait for the 5001 handshake to finish,
  // then immediately capture every available creature before replaying 902
  // again. This is the fastest safe cadence the client handshake supports.
  const rapidSyncTick = () => {
    const now = Date.now();
    // In-flight tracking runs even when auto rapidSync toggle is OFF so manual triggers finish or time out cleanly.
    if (rapidSync.waitingAt) {
      if (sceneLoadSeq > rapidSync.waitingSeq) {
        rapidSync.completed += 1;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.lastError = null;
        rapidSync.lastRetcode = 0;
        rapidSync.rejectStreak = 0;
        dlog('sync', `rapid round completed (seq=${sceneLoadSeq})`, { completed: rapidSync.completed });
      } else if (now - rapidSync.waitingAt > 3500) {
        rapidSync.failures += 1;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.lastError = 'no fresh 5001 within 3500ms';
        rapidSync.nextAt = now + 1000;
        clearStealth('rapid sync timeout');
        dlog('sync', rapidSync.lastError, { seq: sceneLoadSeq, sent: rapidSync.sent, failures: rapidSync.failures });
        pushEvent('sync', rapidSync.lastError);
        ddecision('rapidSync', 'waiting for 5001 timed out');
        return;
      } else {
        ddecision('rapidSync', 'waiting for fresh 5001', `waitSeq=${rapidSync.waitingSeq} curSeq=${sceneLoadSeq} age=${now - rapidSync.waitingAt}ms`);
        return;
      }
    }
    if (!rapidSync.enabled) { ddecision('rapidSync', 'disabled'); return; }
    if (typeof onInject !== 'function') { rapidSync.lastError = 'no injector'; ddecision('rapidSync', 'no injector'); return; }
    if (lastStellarSeaAt && now - lastStellarSeaAt < STELLAR_RESYNC_HOLD_MS) {
      rapidSync.waitingSeq = 0;
      rapidSync.waitingAt = 0;
      rapidSync.emptySince = 0;
      ddecision('rapidSync', 'stellar departure transition guard');
      return;
    }
    if (autoRefresh.phase !== 'idle') {
      // Rapid sync supersedes any half-finished auto-refresh cycle.
      dlog('sync', `rapid cleared stale refresh phase=${autoRefresh.phase}`);
      autoRefresh.phase = 'idle';
      autoRefresh.emptySince = 0;
      autoRefresh.targetScene = null;
    }
    if (sceneLoadBusy(now)) { ddecision('rapidSync', 'scene loading'); return; }
    if (!liveInWorld) { ddecision('rapidSync', 'waiting for client world load'); return; }
    if (!key) { ddecision('rapidSync', 'no XOR key yet'); return; }
    if (semantic.sceneId === null) { ddecision('rapidSync', 'no current scene yet'); return; }
    if (clientSceneIntentAt && now - clientSceneIntentAt < CLIENT_SCENE_INTENT_MS) {
      ddecision('rapidSync', 'client scene change pending');
      return;
    }
    if (now < rapidSync.nextAt) { ddecision('rapidSync', 'gap wait', `${rapidSync.nextAt - now}ms left`); return; }
    if (autoCapture.enabled) {
      autoCaptureTick();
      if (autoCapture.pending) {
        ddecision('rapidSync', 'blocked by pending capture', `${autoCapture.pending.name || autoCapture.pending.guid}`);
        return;
      }
    }
    const liveCreatures = [...creatures.values()].filter((c) => c.kind !== 'shell'
      && c.x !== null && c.z !== null);
    if (liveCreatures.length === 0) {
      if (!rapidSync.emptySince) {
        rapidSync.emptySince = now;
        dlog('sync', 'scene empty - waiting before next resync', { waitMs: EMPTY_SCENE_WAIT_MS });
        ddecision('rapidSync', 'empty scene wait', `${EMPTY_SCENE_WAIT_MS}ms`);
        return;
      }
      const emptyFor = now - rapidSync.emptySince;
      if (emptyFor < EMPTY_SCENE_WAIT_MS) {
        ddecision('rapidSync', 'empty wait', `${EMPTY_SCENE_WAIT_MS - emptyFor}ms left of ${EMPTY_SCENE_WAIT_MS}ms`);
        return;
      }
      rapidSync.emptySince = 0;
    } else {
      rapidSync.emptySince = 0;
    }
    if (triggerRapidSync(now)) ddecision('rapidSync', 'sent 5026 resync', `sent=${rapidSync.sent}`);
  };

  const autoRefreshTick = () => {
    const now = Date.now();
    if (lastStellarSeaAt && now - lastStellarSeaAt < STELLAR_RESYNC_HOLD_MS) {
      ddecision('autoRefresh', 'stellar departure transition guard');
      return;
    }
    if (now < sceneRequestBackoffUntil) {
      ddecision('autoRefresh', 'scene request backoff', `${sceneRequestBackoffUntil - now}ms left`);
      return;
    }
    if (rapidSync.enabled) {
      if (autoRefresh.phase !== 'idle') {
        dlog('refresh', `auto refresh phase=${autoRefresh.phase} reset because rapid sync is on`);
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.targetScene = null;
      }
      ddecision('autoRefresh', 'rapid sync owns scene');
      return;
    }
    if (typeof onInject !== 'function') { ddecision('autoRefresh', 'no injector'); return; }
    const scene = semantic.sceneId;
    const target = lastCreatureSceneId;

    if (autoRefresh.phase === 'waiting_resync') {
      const tgt = autoRefresh.targetScene;
      if (sceneLoadSeq > autoRefresh.resyncSeq && scene === tgt) {
        if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'waiting_resync: scene loading', `seq=${sceneLoadSeq}`); return; }
        if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'waiting_resync: settle after 5015', `${now - sceneReadyAt}ms`); return; }
        autoRefresh.phase = 'idle';
        autoRefresh.completed += 1;
        autoRefresh.lastAt = now;
        autoRefresh.nextAt = now + 900;
        autoRefresh.lastError = null;
        autoRefresh.emptySince = 0;
        dlog('refresh', `resync complete scene=${scene} seq=${sceneLoadSeq} nextIn=900ms`, { completed: autoRefresh.completed });
        pushEvent('refresh', `scene ${scene} resynced in place`);
        ddecision('autoRefresh', 'resync complete', `scene=${scene}`);
        return;
      }
      if (now - autoRefresh.phaseAt > 7000) {
        autoRefresh.failures += 1;
        autoRefresh.resyncFailedAt = now;
        autoRefresh.lastError = 'same-scene resync timed out';
        dlog('refresh', `waiting_resync timed out after ${now - autoRefresh.phaseAt}ms (seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} scene=${scene}/${tgt}); fallback to switch`, {
          resyncSeq: autoRefresh.resyncSeq, sceneLoadSeq, scene, tgt,
        });
        clearStealth('resync timeout fallback');
        pushEvent('refresh', autoRefresh.lastError);
        if (!startSwitchRefresh(now, tgt, 'resync timed out, fallback')) {
          autoRefresh.phase = 'idle';
          autoRefresh.nextAt = now + 2500;
        }
      } else {
        ddecision('autoRefresh', 'waiting_resync', `seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} scene=${scene}/${tgt} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }
    if (autoRefresh.phase === 'waiting_enter') {
      if (scene !== null && scene !== autoRefresh.targetScene) {
        autoRefresh.phase = 'settle_enter';
        autoRefresh.phaseAt = now;
        dlog('refresh', `entered aux scene ${scene}, returning to ${autoRefresh.targetScene}`);
        pushEvent('refresh', `entered scene ${scene}, returning to ${autoRefresh.targetScene}`);
      } else if (now - autoRefresh.phaseAt > 6000) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 5000;
        autoRefresh.lastError = 'scene refresh enter timed out';
        dlog('refresh', 'waiting_enter timed out', { phaseAt: autoRefresh.phaseAt, target: autoRefresh.targetScene, scene });
        pushEvent('refresh', 'scene refresh enter timed out');
      } else {
        ddecision('autoRefresh', 'waiting_enter', `target=${autoRefresh.targetScene} scene=${scene} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }
    if (autoRefresh.phase === 'settle_enter') {
      if (now - autoRefresh.phaseAt < 600) { ddecision('autoRefresh', 'settle_enter', `${now - autoRefresh.phaseAt}ms/600ms`); return; }
      if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'settle_enter: scene loading'); return; }
      if (sceneReadyAt && now - sceneReadyAt < 500) { ddecision('autoRefresh', 'settle_enter: settle 5015', `${now - sceneReadyAt}ms`); return; }
      const body = pickReturnRequest(autoRefresh.targetScene);
      if (!body) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 5000;
        autoRefresh.lastError = 'no return request for scene ' + autoRefresh.targetScene;
        dlog('refresh', autoRefresh.lastError);
        pushEvent('refresh', autoRefresh.lastError);
        return;
      }
      autoRefresh.resyncSeq = sceneLoadSeq;
      injectCommand(902, body);
      autoRefresh.phase = 'waiting_return';
      autoRefresh.phaseAt = now;
      dlog('refresh', `sent return 902 target=${autoRefresh.targetScene} seq=${autoRefresh.resyncSeq}`, { target: autoRefresh.targetScene, body: Buffer.from(body).toString('hex') });
      pushEvent('refresh', `sent return request to scene ${autoRefresh.targetScene}`);
      return;
    }
    if (autoRefresh.phase === 'waiting_return') {
      if (scene === autoRefresh.targetScene && sceneLoadSeq > autoRefresh.resyncSeq) {
        if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'waiting_return: scene loading'); return; }
        if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'waiting_return: settle after 5015', `${now - sceneReadyAt}ms`); return; }
        autoRefresh.phase = 'idle';
        autoRefresh.completed += 1;
        autoRefresh.lastAt = now;
        autoRefresh.nextAt = now + 900;
        autoRefresh.lastError = null;
        autoRefresh.emptySince = 0;
        dlog('refresh', `switch refresh complete scene=${scene} seq=${sceneLoadSeq}`);
        pushEvent('refresh', `scene ${scene} refreshed`);
        ddecision('autoRefresh', 'switch refresh complete', `scene=${scene}`);
      } else if (now - autoRefresh.phaseAt > 6000) {
        autoRefresh.phase = 'idle';
        autoRefresh.failures += 1;
        autoRefresh.nextAt = now + 2500;
        autoRefresh.lastError = 'scene refresh return timed out';
        dlog('refresh', 'waiting_return timed out', { phaseAt: autoRefresh.phaseAt, target: autoRefresh.targetScene, scene, seq: autoRefresh.resyncSeq, sceneLoadSeq });
        pushEvent('refresh', 'scene refresh return timed out');
      } else {
        ddecision('autoRefresh', 'waiting_return', `target=${autoRefresh.targetScene} scene=${scene} seq=${autoRefresh.resyncSeq}/${sceneLoadSeq} age=${now - autoRefresh.phaseAt}ms`);
      }
      return;
    }

    // idle: only auto-refresh while auto capture is on and every creature is gone
    if (!autoRefresh.enabled) { ddecision('autoRefresh', 'disabled'); autoRefresh.emptySince = 0; return; }
    if (!autoCapture.enabled) { ddecision('autoRefresh', 'auto capture is off'); autoRefresh.emptySince = 0; return; }
    if (sceneLoadBusy(now)) { ddecision('autoRefresh', 'scene loading'); autoRefresh.emptySince = 0; return; }
    if (sceneReadyAt && now - sceneReadyAt < 400) { ddecision('autoRefresh', 'settle 5015', `${now - sceneReadyAt}ms`); autoRefresh.emptySince = 0; return; }
    if (autoCapture.pending || creatures.size > 0) {
      ddecision('autoRefresh', 'creatures remain / capture pending', `creatures=${creatures.size} pending=${!!autoCapture.pending}`);
      autoRefresh.emptySince = 0;
      return;
    }
    if (now < autoRefresh.nextAt) { ddecision('autoRefresh', 'nextAt cooldown', `${autoRefresh.nextAt - now}ms`); return; }
    if (scene === null || target === null) { ddecision('autoRefresh', 'scene/target unknown', `scene=${scene} target=${target}`); autoRefresh.emptySince = 0; return; }
    const delay = refreshDelayMs();

    // already in the small scene (e.g. previous return was dropped): just go back
    if (scene !== target) {
      if (scene !== auxSceneId) { ddecision('autoRefresh', 'in unknown scene', `scene=${scene} target=${target} aux=${auxSceneId}`); autoRefresh.emptySince = 0; return; }
      const body = pickReturnRequest(target);
      if (!body) { ddecision('autoRefresh', 'no return body', `target=${target}`); return; }
      if (!autoRefresh.emptySince) autoRefresh.emptySince = now;
      if (now - autoRefresh.emptySince < delay) { ddecision('autoRefresh', 'in aux scene, empty delay', `${now - autoRefresh.emptySince}ms/${delay}ms`); return; }
      autoRefresh.resyncSeq = sceneLoadSeq;
      injectCommand(902, body);
      autoRefresh.targetScene = target;
      autoRefresh.phase = 'waiting_return';
      autoRefresh.phaseAt = now;
      autoRefresh.attempts += 1;
      autoRefresh.emptySince = 0;
      dlog('refresh', `returning from aux scene ${scene} to ${target}`, { body: Buffer.from(body).toString('hex') });
      pushEvent('refresh', `returning from scene ${scene} to ${target}`);
      return;
    }

    if (!autoRefresh.emptySince) autoRefresh.emptySince = now;
    if (now - autoRefresh.emptySince < delay) { ddecision('autoRefresh', 'empty delay', `${now - autoRefresh.emptySince}ms/${delay}ms`); return; }
    const started = startRefresh(now, target, autoRefresh.mode);
    if (!started) {
      autoRefresh.lastError = 'no scene refresh request learned yet';
      dlog('refresh', autoRefresh.lastError, { mode: autoRefresh.mode, target });
    }
  };

  // CN clients protect their process memory, so the XOR table cannot be read
  // by RVA there. The server delivers the same 4096-byte session key K0 in
  // cmd 102 field 25 under the fixed bootstrap key K1. Try K1 only when the
  // current key cannot frame a message, then switch to K0 once decoded.
  const extractTrafficKey = (fields) => {
    if (!fields || !fields.length) return null;
    const tryEntry = (e) => {
      if (!e || e.w !== 2 || !e.raw || e.raw.length < 5000 || e.raw.length > 6200) return null;
      const text = e.raw.toString('ascii').replace(/\s+/g, '');
      if (!text || !/^[A-Za-z0-9+/=]+$/.test(text)) return null;
      try {
        const buf = Buffer.from(text, 'base64');
        if (buf.length === 4096) return buf;
      } catch { /* ignore */ }
      return null;
    };
    for (const e of pfields(fields, 25)) { const k = tryEntry(e); if (k) return k; }
    for (const e of fields) { if (e.f === 25) continue; const k = tryEntry(e); if (k) return k; }
    return null;
  };
  const maybeLearnTrafficKey = (direction, frame) => {
    if (direction !== 's2c' || !frame || frame.cmdId !== 102) return null;
    let fields = null;
    try { fields = parseDeep(frame.body); } catch { return null; }
    const nextKey = extractTrafficKey(fields);
    if (!nextKey) return null;
    // Manual key lock: user-imported key must not be overwritten by traffic-derived K0.
    if (manualKeyLock) return key;
    if (key && key.equals(nextKey)) { derivedK0 = true; return nextKey; }
    key = nextKey;
    keySource = 'traffic';
    derivedK0 = true;
    log('[decoder] derived session key K0 from cmd 102 field 25 (' + nextKey.length + 'B)');
    pushEvent('key', 'derived session key K0 from server key-delivery message');
    if (typeof options.onKeyDerived === 'function') { try { options.onKeyDerived(nextKey); } catch { /* ignore */ } }
    return nextKey;
  };

  function handle(direction, info) {
    if (direction === 's2c') suppressServerPacket = false;
    if (direction === 'c2s' && info.dst) {
      if (serverHost !== info.dst || serverPort !== info.dport) stateDirty = true;
      serverHost = info.dst;
      serverPort = Number.isInteger(info.dport) ? info.dport : serverPort;
    }
    const stream = streams[direction];
    const peer = streams[direction === 'c2s' ? 's2c' : 'c2s'];
    const messages = stream.feed(info.payload, peer);
    for (const rawMessage of messages) {
      let message = xorKeystream(rawMessage, key);
      let frame = findFrame(message);
      if (!frame && bootstrapKey && (!key || !key.equals(bootstrapKey))) {
        const viaBootstrap = xorKeystream(rawMessage, bootstrapKey);
        const bootFrame = findFrame(viaBootstrap);
        if (bootFrame) { message = viaBootstrap; frame = bootFrame; }
      }
      if (!frame) {
        semantic.opaqueSync += 1;
        counters.opaqueSync = semantic.opaqueSync;
        if (verbose) log(`[decoder] ${direction} opaque ${message.length}B ${message.subarray(0, 24).toString('hex')}`);
        continue;
      }
      maybeLearnTrafficKey(direction, frame);
      counters.gameFrames += 1;
      const cmd = String(frame.cmdId);
      if (direction === 'c2s' && (frame.cmdId === 125 || frame.cmdId === 914 || frame.cmdId === 912 || frame.cmdId === 913)) {
        pitCaptureLog.push({ at: Date.now(), cmdId: frame.cmdId, hex: frame.body.toString('hex') });
        if (pitCaptureLog.length > 40) pitCaptureLog.shift();
      }
      counters.commands[cmd] = (counters.commands[cmd] || 0) + 1;
      try { observeCookPacket(direction, frame); } catch (error) {
        if (debugInfo.enabled) dlog('cook', `observe failed: ${error.message}`, undefined, 'warn');
      }
      try { trackDailyTraffic(direction, frame.cmdId, frame.body); } catch { /* daily state tracking is best-effort */ }
      const isSceneCmd = (frame.cmdId >= 5000 && frame.cmdId < 5100) || frame.cmdId === 902 || frame.cmdId === 903;
      const traceMsg = messageForCmd(frame.cmdId);
      let schemaText = null;
      const isZstdBody = frame.body.length >= 4 && frame.body.subarray(0, 4).toString('ascii') === 'ZSTD';
      if (traceMsg && !isZstdBody && frame.body.length <= 2048) {
        try {
          const dec = decodeSchema(traceMsg, frame.body, { maxArray: 16, maxDepth: 4 });
          if (dec) {
            if (dec.unknown.length) recordProtocolDrift('body', frame.cmdId, traceMsg, dec.unknown);
            if (debugInfo.enabled) schemaText = summarizeSchema(traceMsg, frame.body, { limit: 8, maxArray: 16, maxDepth: 4 });
          }
        } catch { /* schema summary is best-effort diagnostics */ }
      }
      if (debugInfo.enabled && (debugInfo.tracePackets
          || (isSceneCmd && frame.cmdId !== 5001 && frame.cmdId !== 5015 && frame.cmdId !== 5017 && frame.cmdId !== 5018)
          || traceMsg)) {
        // Full-body JSONL capture runs only when tracePackets is on; debug
        // lines below also include schema-traced frames.
          if (debugInfo.tracePackets) {
          try {
            const skipCap = frame.cmdId === 5 || frame.cmdId === 6 || frame.cmdId === 150 || frame.cmdId === 10327 || frame.cmdId === 10328 || frame.cmdId === 4329 || frame.cmdId === 4330;
            const capFile = path.join(HEREDIR, '..', 'packet-capture.jsonl');
            if (packetCaptureSizeBytes < 0) packetCaptureSizeBytes = fs.existsSync(capFile) ? fs.statSync(capFile).size : 0;
            if (!skipCap && packetCaptureSizeBytes < 32 * 1024 * 1024) {
              const lineText = JSON.stringify({ at: Date.now(), dir: direction, cmdId: frame.cmdId, bodyHex: frame.body.toString('hex'), head: decodeHead(frame.head) }) + '\n';
              fs.appendFileSync(capFile, lineText, 'utf8');
              packetCaptureSizeBytes += Buffer.byteLength(lineText);
            }
          } catch { /* capture is best-effort */ }
        }
        const traceFields = decodeMessage(frame.body) || [];
          const pitFullC2s = direction === 'c2s' && (frame.cmdId === 125 || frame.cmdId === 914 || frame.cmdId === 912);
        const cookTraceCmd = frame.cmdId === 3935 || frame.cmdId === 3936
          || (frame.cmdId >= 3931 && frame.cmdId <= 3936)
          || frame.cmdId === 3902 || frame.cmdId === 1631 || frame.cmdId === 1619 || frame.cmdId === 1620;
        dlog('frame', `${direction} cmd=${cmd}${traceMsg ? ' [' + shortMessageName(traceMsg) + ']' : ''} body=${frame.bodyLen}B head=${frame.headLen}B ${schemaText || summarize(traceFields, 10)}`, {
          dir: direction, cmdId: frame.cmdId, bodyLen: frame.bodyLen, message: traceMsg,
          schema: schemaText || undefined,
          body: frame.bodyLen <= ((cookTraceCmd || pitFullC2s) ? 512 : 64) ? frame.body.toString('hex') : undefined,
        });
      }
      // Note: some bodies are not plain protobuf (e.g. cmd 5001 is a "ZSTD"
      // container), so semantic extraction runs even when the cheap summary
      // parser cannot list fields.
      // Suppress scene-related server packets while a stealth resync is in
      // flight -- including empty-body ones that skip applySemantic below.
      if (direction === 's2c' && stealthHide) {
        if (Date.now() - stealthHideAt > 6000) stealthHide = false;
        else if (frame.cmdId !== 5017 && frame.cmdId !== 5018
            && ((frame.cmdId >= 5000 && frame.cmdId < 5100) || frame.cmdId === 903)) {
          suppressServerPacket = true;
        }
      }
      const fields = decodeMessage(frame.body) || [];
      // An empty body is a valid complete protobuf message (all fields at
      // their defaults, e.g. cmd 124/2406 acks), not a decode error. Only
      // count real parse failures as decodeErrors/unhandled commands.
      if (!fields.length && frame.bodyLen > 0 && !SEMANTIC_CMDS.has(frame.cmdId)) {
        counters.decodeErrors += 1;
        counters.unhandledCommands[cmd] = (counters.unhandledCommands[cmd] || 0) + 1;
        continue;
      }
      const head = decodeHead(frame.head);
      if (direction === 'c2s' && head) {
        if (typeof head.clientSequenceId === 'number' && head.clientSequenceId > headState.clientSequenceId) {
          headState.clientSequenceId = head.clientSequenceId;
        }
        if (typeof head.rpcId === 'number' && head.rpcId > headState.rpcId) headState.rpcId = head.rpcId;
      }
      const entry = {
        at: Date.now(),
        dir: direction,
        cmdId: frame.cmdId,
        cmdName: cmdName(frame.cmdId),
        headLen: frame.headLen,
        bodyLen: frame.bodyLen,
        head,
        fields,
        schemaSummary: schemaText || null,
        body: frame.body,
      };
      try { applySemantic(direction, frame); } catch (error) {
        if (verbose) log(`[decoder] semantic ${cmd} failed: ${error.message}`);
      }
      stateDirty = true;
      entry.entities = entities.size;
      entry.creatures = creatures.size;
      recentFrames.push(entry);
      if (recentFrames.length > 200) recentFrames.shift();
      if (verbose) {
        const nm = cmdName(frame.cmdId);
        log(`[decoder] ${direction} ${nm ? nm + ' ' : ''}cmd=${frame.cmdId} body=${frame.bodyLen}B head=${frame.headLen}B ${summarize(fields, 12)}`);
      }
      if (onFrame) { try { onFrame(entry); } catch { /* analysis hook errors ignored */ } }
    }
    syncStats();
  }

  function syncStats() {
    counters.kcpPackets = streams.c2s.stats.packets + streams.s2c.stats.packets;
    counters.kcpMessages = streams.c2s.stats.messages + streams.s2c.stats.messages;
    counters.kcpPending = streams.c2s.stats.pending + streams.s2c.stats.pending;
    counters.kcpResyncs = streams.c2s.stats.resyncs + streams.s2c.stats.resyncs;
    counters.kcpAckSkips = streams.c2s.stats.ackSkips + streams.s2c.stats.ackSkips;
  }

  // ---- auto gather / auto water engine ------------------------------
  // Actions are learned from the real client. 943 (pickup) and 3601 (harvest)
  // are synthesized; 992 (tool interaction) and 1619 (watering can) carry
  // signatures that must be replayed. Every manual use refreshes the learned
  // action, and rejected 992 variants are demoted so another is tried.
  const GATHER_CATEGORIES = new Set(['drop', 'shell', 'plant', 'tree', 'mineral', 'chest', 'mound']);

  const readVarintList = (fields, fieldNo) => {
    const out = [];
    for (const e of pfields(fields, fieldNo)) {
      if (e.w === 0 && e.v !== undefined) { out.push(BigInt(e.v)); continue; }
      if (e.w !== 2 || !e.raw) continue;
      let pos = 0;
      while (pos < e.raw.length) {
        const v = readVarintBig(e.raw, pos);
        if (!v) break;
        pos = v.pos;
        out.push(v.value);
      }
    }
    return out;
  };

  const markGatherTemplateResult = (key, ok) => {
    if (!key) return;
    const category = key.slice(0, key.lastIndexOf(':'));
    const list = autoGather.actions.get(category);
    if (!list) return;
    const tpl = list.find((t) => t.key === key);
    if (!tpl) return;
    if (ok) tpl.wins += 1;
    else tpl.losses += 1;
    tpl.at = Date.now();
    stateDirty = true;
  };

  const learnGatherTemplate = (cmd, body) => {
    try {
      if (!gatherTemplateLearn) return;
      if (cmd === 1619) return;
      const root = parseDeep(body);
      let guids = [];
      if (cmd === 990) {
        guids = readVarintList(root, 1);
      } else {
        const g = varintBigOf(pfield(root, 1));
        if (g !== null) guids.push(g);
      }
      if (!guids.length) return;
      const g0 = guids[0].toString();
      const node = gatherNodes.get(g0);
      let category = node ? node.category : null;
      if (autoGather.learn.category && autoGather.learn.category !== 'water') category = autoGather.learn.category;
      if (!category) {
        if (cmd === 943) category = node?.category === 'shell' ? 'shell' : 'drop';
        else if (cmd === 3601) category = 'plant';
        // A 992 for an untracked entity cannot be classified; ignore it rather
        // than polluting a generic bucket that might be replayed on trees.
      }
      if (!category || !GATHER_CATEGORIES.has(category)) return;

      let sig = { slot: null, tag: null, check: null };
      if (cmd === 992) {
        const slot = numOf(pfield(root, 2));
        const tag = numOf(pfield(root, 3));
        const check = varintBigOf(pfield(root, 5));
        if (slot === null || tag === null || check === null) return;
        sig = { slot, tag, check: check.toString() };
      }
      const sigText = cmd === 992 ? `992|${sig.slot}|${sig.tag}|${sig.check}` : `${cmd}`;
      const key = category + ':' + sigText;
      const list = autoGather.actions.get(category) || [];
      const existing = list.find((t) => t.key === key);
      const hex = body.toString('hex');
      if (existing) {
        existing.bodyHex = hex;
        existing.targetGuid = g0;
        existing.at = Date.now();
        existing.wins = 0;
        existing.losses = 0;
      } else {
        list.unshift({
          key, cmd, category, sig, bodyHex: hex, targetGuid: g0,
          at: Date.now(), wins: 0, losses: 0,
        });
        while (list.length > 8) list.pop();
      }
      autoGather.actions.set(category, list);
      if (cmd === 992) autoGather.verbatim.set(g0, hex);

      const armed = autoGather.learn.category === category;
      if (armed) {
        autoGather.learn.done = category;
        autoGather.learn.category = null;
        autoGather.lastError = null;
      }
      stateDirty = true;
      dlog('gather', `learned ${cmdName(cmd) || cmd} for ${category} (guid ${g0})${armed ? ' [learn run]' : ''}`);
      pushGatherLog({ ok: true, status: 'learned', name: cmdName(cmd) || String(cmd), guid: g0, detail: `${category} action learned` });
    } catch { /* malformed gather request */ }
  };

  // Replace the first varint field `fieldNo` in a raw protobuf body. This is a
  // byte-level splice: every other field (including fixed32/64 values and big
  // u64 guids that lose precision when parsed) is preserved verbatim.
  const substituteVarintField = (bodyHex, fieldNo, valueBig) => {
    const buf = Buffer.from(bodyHex, 'hex');
    const parts = [];
    let pos = 0;
    let done = false;
    while (pos < buf.length) {
      const tag = readVarintBig(buf, pos);
      if (!tag) break;
      const field = Number(tag.value / 8n);
      const wire = Number(tag.value % 8n);
      if (!done && field === fieldNo && wire === 0) {
        const v = readVarintBig(buf, tag.pos);
        if (!v) break;
        parts.push(pbVarint(fieldNo, valueBig));
        pos = v.pos;
        done = true;
        continue;
      }
      parts.push(buf.subarray(pos, tag.pos)); // tag bytes
      if (wire === 0) {
        const v = readVarintBig(buf, tag.pos);
        if (!v) break;
        parts.push(buf.subarray(tag.pos, v.pos));
        pos = v.pos;
      } else if (wire === 5) {
        if (tag.pos + 4 > buf.length) break;
        parts.push(buf.subarray(tag.pos, tag.pos + 4));
        pos = tag.pos + 4;
      } else if (wire === 1) {
        if (tag.pos + 8 > buf.length) break;
        parts.push(buf.subarray(tag.pos, tag.pos + 8));
        pos = tag.pos + 8;
      } else if (wire === 2) {
        const l = readVarintBig(buf, tag.pos);
        if (!l) break;
        const end = l.pos + Number(l.value);
        if (end > buf.length) break;
        parts.push(buf.subarray(tag.pos, end));
        pos = end;
      } else {
        break;
      }
    }
    return Buffer.concat(parts);
  };

  const distanceToNode = (n) => {
    if (n.x === null || n.z === null) return Infinity;
    if (!playerPos || typeof playerPos.x !== 'number') return 0;
    return Math.hypot(n.x - playerPos.x, n.z - playerPos.z);
  };

  const GATHER_RETRY_MS = 6000; // per-node cooldown after one attempt

  const setGatherLearnError = (category) => {
    const hint = {
      tree: 'chop one tree manually in game (or use Learn > Chop tree)',
      mineral: 'mine one deposit manually in game (or use Learn > Mine ore)',
      chest: 'open one chest manually in game (or use Learn > Open chest)',
      plant: 'pick one flower manually in game (or use Learn > Pick flower)',
      mound: 'dig one mound manually in game',
    }[category] || `perform one ${category} gather manually in game`;
    const msg = `no ${category} action learned yet - ${hint}`;
    if (autoGather.lastError !== msg) {
      autoGather.lastError = msg;
      dlog('gather', msg);
    }
  };

  const finishGatherPending = (status) => {
    const pg = autoGather.pending;
    if (!pg) return;
    autoGather.pending = null;
    autoGather.nextAt = Date.now();
    autoGather.lastError = null;
    if (status === 'picked') autoGather.picked += 1;
    else if (status === 'chopped') autoGather.chopped += 1;
    else if (status === 'harvested') autoGather.harvested += 1;
    gatherNodes.delete(pg.guid);
    gatherAttempted.delete(pg.guid);
    stateDirty = true;
    dlog('gather', `${status} ${pg.name || pg.guid} (guid ${pg.guid})`);
    pushGatherLog({ ok: true, status, name: pg.name || ('#' + pg.guid), guid: pg.guid, detail: pg.cmd === 992 ? `${pg.swings} swing(s)` : `cmd ${pg.cmd}` });
  };

  const failGatherPending = (detail, pg = autoGather.pending) => {
    if (!pg) return;
    autoGather.pending = null;
    autoGather.failed += 1;
    autoGather.nextAt = Date.now() + 250 + (autoGather.paceMs || 0);
    dlog('gather', `${detail} on ${pg.name || pg.guid} (guid ${pg.guid})`);
    pushGatherLog({ ok: false, status: 'failed', name: pg.name || ('#' + pg.guid), guid: pg.guid, detail });
  };

  const bestGatherAction = (category) => {
    const list = autoGather.actions.get(category);
    const usable = (list || []).filter((t) => t.losses - t.wins < 3);
    usable.sort((a, b) => (b.wins - b.losses) - (a.wins - a.losses) || b.at - a.at);
    if (category === 'plant') {
      // HarvestPlantReq is synthesizable and has no checkValue, so it is the
      // default. Only switch to a 992 variant once it has actually succeeded.
      const win992 = usable.find((t) => t.cmd === 992 && t.wins > 0);
      const learned3601 = usable.find((t) => t.cmd === 3601);
      if (win992 && (!learned3601 || win992.wins >= learned3601.wins)) return win992;
      return learned3601 || { cmd: 3601, synthesized: true, key: 'plant:3601' };
    }
    const tpl = usable.find((t) => t.cmd === 992 && t.sig) || null;
    return tpl;
  };

  const gatherNodeEligible = (node, now) => {
    if (node.x === null || node.z === null) return false;
    if (now - (gatherAttempted.get(node.guid) || 0) < GATHER_RETRY_MS) return false;
    if (node.category === 'plant' && node.flower && node.flower.harvested === true) return false;
    return true;
  };

  const pickGatherNode = (categories, now) => {
    const range = Number(autoGather.rangeM) || 0;
    let best = null;
    let bestD = Infinity;
    for (const node of gatherNodes.values()) {
      if (!categories.includes(node.category)) continue;
      if (categories.includes('mineral') && isMeteoriteNode(node)) continue;
      if (!gatherNodeEligible(node, now)) continue;
      const d = distanceToNode(node);
      if (d === Infinity) continue;
      if (range > 0 && d > range) continue;
      if (d < bestD) { best = node; bestD = d; }
    }
    return best;
  };

  const actionKeyForBody = (category, bodyHex) => {
    try {
      const root = parseDeep(Buffer.from(bodyHex, 'hex'));
      const slot = numOf(pfield(root, 2));
      const tag = numOf(pfield(root, 3));
      const check = varintBigOf(pfield(root, 5));
      if (slot === null || tag === null || check === null) return null;
      const key = `${category}:992|${slot}|${tag}|${check}`;
      const list = autoGather.actions.get(category) || [];
      return list.some((t) => t.key === key) ? key : null;
    } catch { return null; }
  };

  const sendGatherRequest = (node, cmd, swingPend = null) => {
    if (typeof onInject !== 'function') { autoGather.lastError = 'no injector'; return false; }
    let body = null;
    let templateKey = null;
    if (cmd === 992) {
      const act = bestGatherAction(node.category);
      const verbatimHex = autoGather.verbatim.get(node.guid);
      let source = null;
      if (verbatimHex) {
        source = { bodyHex: verbatimHex, key: null };
        templateKey = actionKeyForBody(node.category, verbatimHex);
      } else if (act) { source = act; templateKey = act.key; }
      if (!source) { setGatherLearnError(node.category); return false; }
      body = substituteVarintField(source.bodyHex, 1, BigInt(node.guid));
      if (playerGuid !== null) body = substituteVarintField(body.toString('hex'), 4, playerGuid);
    } else if (cmd === 943) {
      body = pbVarint(1, BigInt(node.guid));
    } else if (cmd === 3601) {
      if (semantic.sceneId === null) return false;
      body = Buffer.concat([pbVarint(1, BigInt(node.guid)), pbVarint(2, BigInt(semantic.sceneConfigId || 2))]);
      const act = bestGatherAction('plant');
      templateKey = act && act.key ? act.key : 'plant:3601';
    } else {
      return false;
    }
    const r = injectCommand(cmd, body);
    if (!r) return false;
    autoGather.attempts += 1;
    autoGather.lastCategory = node.category;
    gatherAttempted.set(node.guid, Date.now());
    if (swingPend) {
      swingPend.swings += 1;
      swingPend.at = Date.now();
      swingPend.acked = false;
      swingPend.nextSwingAt = 0;
      autoGather.pending = swingPend;
    } else {
      autoGather.pending = {
        cmd, guid: node.guid, category: node.category, name: node.name,
        configId: node.configId, rpcId: r.rpcId, at: Date.now(),
        swings: cmd === 992 ? 1 : 0, acked: false, nextSwingAt: 0, templateKey,
      };
      dlog('gather', `${cmd === 943 ? 'pick up' : cmd === 3601 ? 'harvest' : 'interact with'} ${node.name || node.guid} (${node.category}, guid ${node.guid})`);
    }
    autoGather.nextAt = Date.now() + (cmd === 992 ? Math.max(120, autoGather.swingMs || 280) : 180) + (autoGather.paceMs || 0);
    return true;
  };

  const autoGatherTick = () => {
    if (!autoGather.enabled) { ddecision('autoGather', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoGather', 'refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoGather', 'scene loading'); return; }
    const pg = autoGather.pending;
    if (pg) {
      if (pg.cmd === 992) {
        if (pg.acked) {
          if (pg.swings >= 80) { finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped'); return; }
          if (now >= (pg.nextSwingAt || 0)) {
            const node = gatherNodes.get(pg.guid);
            if (node) sendGatherRequest(node, 992, pg);
            else finishGatherPending(pg.category === 'plant' ? 'harvested' : 'chopped');
          }
          return;
        }
        if (now - pg.at > 1400) failGatherPending('no interaction response', pg);
        return;
      }
      if (now - pg.at > 1000) failGatherPending('no response', pg);
      return;
    }
    if (now < autoGather.nextAt) return;

    // Fair priority: drops first (they expire), then flowers, trees, ores.
    // A category with no learned action falls through instead of stalling.
    const order = [];
    if (autoGather.drops) order.push(['drop']);
    if (autoGather.shells) order.push(['shell']);
    if (autoGather.plants) order.push(['plant']);
    if (autoGather.trees) order.push(['tree']);
    if (autoGather.minerals) order.push(['mineral']);
    if (autoGather.chests) order.push(['chest']);
    for (const cats of order) {
      const node = pickGatherNode(cats, now);
      if (!node) continue;
      const cmd = node.category === 'drop' || node.category === 'shell' ? 943
        : node.category === 'plant' ? 3601
          : 992;
      if (sendGatherRequest(node, cmd)) {
        ddecision('autoGather', 'sent', `${node.category} ${node.name || node.guid}`);
        return;
      }
    }
    ddecision('autoGather', 'no eligible node');
  };

  const WATERING_CAN_CONFIG_IDS = new Set([20012, 20014]);
  const pickWateringCanGuid = () => {
    for (const it of itemBag.values()) {
      if (!it || WATERING_CAN_CONFIG_IDS.has(Number(it.configId)) === false) continue;
      if (!it.guid || it.count <= 0) continue;
      return String(it.guid);
    }
    return null;
  };
  const buildWaterBody = (guids, itemGuid) => {
    const packed = [];
    for (const g of guids) writeVarint(packed, BigInt(g));
    return Buffer.concat([
      pbVarint(1, BigInt(itemGuid)),
      pbVarint(2, 1),
      pbVarint(3, Number(semantic.sceneConfigId) || 2),
      pbMessage(101, [pbBytes(1, Buffer.from(packed))]),
    ]);
  };

  const waterFailUntil = new Map(); // guid -> until (rejected/in-flight, skipped by seek)
  const waterSeekCd = new Map();     // guid -> until (recent teleport target cooldown)

  const waterResetSeek = () => {
    const s = autoWater.seek || (autoWater.seek = { phase: 'idle' });
    s.phase = 'idle'; s.originPos = null; s.serverPos = null; s.stand = null; s.targetGuid = null;
    s.nextAt = 0; s.idleSince = 0; s.lastMoveAt = lastMoveReportAt;
  };

  const waterReportPos = (pos, snapY = true) => {
    if (!playerGuid || !pos) return false;
    let y = Number(pos.y) || 0;
    if (Math.abs(y) < 0.001 && playerPos && Number.isFinite(Number(playerPos.y))) y = Number(playerPos.y);
    if (snapY) { const sy = snapTerrainYAt(pos.x, pos.z); if (sy !== null) y = sy; }
    return !!injectCommand(150, jobPosBody(Number(pos.x), y, Number(pos.z)));
  };

  function waterRestoreOrigin() {
    const s = autoWater.seek;
    const origin = s && s.originPos;
    const wasAway = !!(s && s.phase !== 'idle');
    waterResetSeek();
    if (!wasAway || !origin || !playerGuid) return false;
    const ok = waterReportPos(origin, false);
    if (ok) dlog('water', 'autoWater restored origin (' + Number(origin.x).toFixed(2) + ', ' + Number(origin.z).toFixed(2) + ')');
    return ok;
  }

  const waterNodeEligible = (n, now) => {
    if (!n || n.category !== 'plant' || !n.flower || n.flower.watered !== false) return false;
    if (waterFilterIds.length && !waterFilterIds.includes(Number(n.configId))) return false;
    if (n.x === null || n.x === undefined || n.z === null || n.z === undefined) return false;
    if ((autoWater.wateredGuids.get(n.guid) || 0) + 5000 > now) return false;
    if ((waterFailUntil.get(n.guid) || 0) > now) return false;
    return true;
  };

  const waterDist2d = (n, p) => Math.hypot(Number(n.x) - Number(p.x), Number(n.z) - Number(p.z));

  const waterNodesWithin = (center, radius, now) => {
    if (!center) return [];
    const out = [];
    for (const n of gatherNodes.values()) {
      if (!waterNodeEligible(n, now)) continue;
      const d = waterDist2d(n, center);
      if (d <= radius) out.push({ n, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, Math.max(1, Math.min(6, Number(autoWater.batch) || 6))).map((x) => x.n);
  };

  function waterBeginSeek(target, now) {
    if (!playerPos || playerPos.x === null || playerPos.z === null || !playerGuid) return false;
    const s = autoWater.seek;
    const standoff = 1.8;
    const dx = Number(playerPos.x) - Number(target.x), dz = Number(playerPos.z) - Number(target.z);
    const dLen = Math.hypot(dx, dz) || 1;
    const stand = {
      x: Math.round((Number(target.x) + (dx / dLen) * standoff) * 100) / 100,
      z: Math.round((Number(target.z) + (dz / dLen) * standoff) * 100) / 100,
    };
    const origin = (s && s.originPos) || { x: Number(playerPos.x), y: Number(playerPos.y) || 0, z: Number(playerPos.z) };
    const targetY = Number(target.y);
    const reportPos = Number.isFinite(targetY) ? { x: stand.x, y: targetY, z: stand.z } : { x: stand.x, y: origin.y, z: stand.z };
    if (!waterReportPos(reportPos)) { autoWater.lastError = 'no injector for water teleport'; return false; }
    s.phase = 'settle'; s.originPos = origin; s.stand = stand; s.serverPos = stand;
    s.targetGuid = String(target.guid); s.nextAt = now + 350; s.idleSince = 0; s.lastMoveAt = lastMoveReportAt;
    autoWater.teleports = (autoWater.teleports || 0) + 1;
    autoWater.nextAt = now + 350;
    waterSeekCd.set(String(target.guid), now + 3500);
    dlog('water', 'autoWater seek TP -> guid=' + target.guid + ' stand=(' + stand.x + ', ' + stand.z + ')');
    stateDirty = true;
    return true;
  }

  const sendAutoWaterBatch = (targets, now, itemGuid) => {
    if (!targets.length) return false;
    if (semantic.staminaPoints !== null && semantic.staminaPoints !== undefined && Number(semantic.staminaPoints) <= 0) {
      autoWater.lastError = '体力不足，暂停自动浇水';
      autoWater.nextAt = now + 1000;
      return false;
    }
    const eff = (semantic.staminaPoints !== null && semantic.staminaPoints !== undefined && Number.isFinite(Number(semantic.staminaPoints)))
      ? targets.slice(0, Math.max(1, Math.floor(Number(semantic.staminaPoints)))) : targets;
    const body = buildWaterBody(eff.map((n) => n.guid), itemGuid);
    const r = injectCommand(1619, body);
    if (!r) return false;
    autoWater.attempts += 1;
    autoWater.pending = { guids: eff.map((n) => String(n.guid)), at: now, rpcId: r.rpcId };
    autoWater.nextAt = now + Math.max(200, Number(autoWater.intervalMs) || 350);
    autoWater.lastError = null;
    for (const n of eff) waterFailUntil.set(String(n.guid), now + 4000); // short in-flight guard
    dlog('water', 'watering ' + eff.length + ' flower(s) rpc=' + r.rpcId);
    return true;
  };

  const FLOWER_PICK_TAG = 855605903;        // interact_tag from live single & batch flower pick capture
  const FLOWER_PICK_CHECK = 6148914691236517205n;
  // Standalone auto flower-pick (split out of autoWater; does not require autoWater.enabled and consumes no stamina).
  const flowerPick = {
    enabled: false, teleport: true, skipHybrid: true, rangeM: 120, gatherRangeM: 4, standoffM: 0, intervalMs: 350,
    nextAt: 0, picked: 0, attempts: 0, teleports: 0, failed: 0, lastError: null, emptySince: 0, lastRunFinished: false,
    seek: { phase: 'idle', originPos: null, serverPos: null, stand: null, targetGuid: null, nextAt: 0, idleSince: 0, lastMoveAt: 0 },
  };
  // Standalone tree-shake loop learned from real plum-tree capture (tag 1017968191, slot 31, 125 f11=3, drops via 909).
  const SHAKE_INTERACT_TAG = 1017968191;
  const SHAKE_POS14_OFFSETS = [[-2, 2], [0, 2], [2, 2], [-2, 0], [-2, -2], [0, -2], [2, -2]];
  const SHAKE_POS15_OFFSETS = [[-4, 4], [-2, 4], [0, 4], [-4, 2], [2, 4], [-4, 0], [-4, -2], [-4, -4], [-2, -4], [0, -4], [2, -4]];
  const shakeTree = {
    enabled: false, teleport: true, pickDrops: true, rangeM: 120, gatherRangeM: 4, standoffM: 0, swings: 3, intervalMs: 380, includeEmpty: false,
    nextAt: 0, rounds: 0, swingsSent: 0, picked: 0, teleports: 0, failed: 0, refused: 0, lastRet: null, lastError: null,
    seek: { phase: 'idle', originPos: null, serverPos: null, stand: null, targetGuid: null, nextAt: 0, idleSince: 0, lastMoveAt: 0 },
  };
  const shakeCd = new Map();        // tree guid -> cooldown-until (10s like Photon shake_cd)
  const treeStateObs = new Map();    // passive obs of non-zero EntityData.state/gadget_state on trees
  const shakePendPick = new Map();  // drop guid -> { at } pending 943 ack (944)
  const shakeDropFailUntil = new Map(); // rejected drop guid -> cooldown-until (avoid cross-session retry storms)
  let shakeSession = null;          // per-tree shake session state machine
  const waterPickFailUntil = new Map();      // guid -> until (rejected/timeout flower backoff)
  const waterPickPending = new Map();        // guid -> { at } auto-initiated flowers awaiting 987 confirmation
  let waterPickSession = null;               // mini state machine for one flower pick sequence

  const flowerPickEligible = (n, now) => {
    if (!n || n.category !== 'plant' || !n.flower || n.flower.source !== 'flower') return false;
    if (n.flower.harvested === true) return false;
    if (n.x === null || n.x === undefined || n.z === null || n.z === undefined) return false;
    if (waterPickPending.has(String(n.guid))) return false;
    if ((waterPickFailUntil.get(String(n.guid)) || 0) > now) return false;
    if (flowerPick.skipHybrid !== false) {
      const r = Number((itemInfo(n.configId) || {}).rank) || 0;
      if (r >= 1) return false; // rank 1/2/3 = blue/purple/gold quality hybrid flowers
    }
    return true;
  };

  const flowerPickNear = (center, radius, now) => {
    if (!center) return [];
    const out = [];
    for (const n of gatherNodes.values()) {
      if (!flowerPickEligible(n, now)) continue;
      const dist = waterDist2d(n, center);
      if (dist <= radius) out.push({ n, d: dist });
    }
    out.sort((a, b) => a.d - b.d);
    return out.map((x) => x.n);
  };

  function waterCancelPickSession(sendStop) {
    if (!waterPickSession) return;
    waterPickSession = null;
    if (sendStop && playerGuid && typeof onInject === 'function') injectCommand(994, pbVarint(1, playerGuid));
  }

  function waterStartPick(nearList, now) {
    if (!nearList.length || !playerGuid) return false;
    const anchor = nearList[0];
    // Batch is terrain-limited: only cluster flowers close to the anchor (<=4.5m, dy<=2m), up to 9 per 990.
    const cluster = nearList.filter((n) => {
      if (waterDist2d(n, anchor) > 4.5) return false;
      if (n.y !== null && n.y !== undefined && anchor.y !== null && anchor.y !== undefined && Number.isFinite(Number(n.y)) && Number.isFinite(Number(anchor.y))) {
        if (Math.abs(Number(n.y) - Number(anchor.y)) > 2) return false;
      }
      return true;
    }).slice(0, 9);
    const mode = cluster.length >= 2 ? 'batch' : 'single';
    const targetGuids = mode === 'batch' ? cluster.map((n) => String(n.guid)) : [String(anchor.guid)];
    const r2614 = injectCommand(2614, Buffer.concat([pbVarint(1, BigInt(String(anchor.guid))), pbVarint(2, FLOWER_PICK_TAG)]));
    if (!r2614) return false;
    const b992 = Buffer.concat([
      pbVarint(1, BigInt(String(anchor.guid))), pbVarint(2, 31), pbVarint(3, FLOWER_PICK_TAG),
      pbVarint(4, playerGuid), pbVarint(5, FLOWER_PICK_CHECK),
    ]);
    const r992 = injectCommand(992, b992);
    if (!r992) return false;
    waterPickSession = {
      stage: 'interact', mode, anchorGuid: String(anchor.guid), targetGuids,
      anchorPos: { x: Number(anchor.x), y: Number(anchor.y) || 0, z: Number(anchor.z) }, nextAt: now + 320,
    };
    flowerPick.nextAt = now + 320;
    dlog('water', 'flower pick 2614+992 interact anchor=' + anchor.guid + ' mode=' + mode + ' targets=' + targetGuids.length);
    stateDirty = true;
    return true;
  }

  function waterAdvancePickSession(now) {
    const s = waterPickSession;
    if (!s || now < s.nextAt) return;
    if (s.stage === 'interact') {
      // Only keep targets still eligible now (may have been harvested by manual/other action).
      const list = s.targetGuids.filter((g) => {
        const n = gatherNodes.get(String(g));
        return n ? flowerPickEligible(n, now) : false;
      });
      if (!list.length) { waterPickSession = { stage: 'stop', nextAt: now + 120 }; flowerPick.nextAt = now + 120; return; }
      let sent = false;
      if (s.mode === 'batch') {
        const guids = list.slice(0, 9);
        const packed = [];
        for (const g of guids) writeVarint(packed, BigInt(g));
        const r = injectCommand(990, pbBytes(1, Buffer.from(packed)));
        if (r) { for (const g of guids) waterPickPending.set(g, { at: now }); sent = true; }
      } else {
        const g = list[0];
        const b125 = Buffer.concat([pbVarint(1, playerGuid), pbVarint(3, BigInt(g)), pbVarint(11, 12), pbVarint(12, 1)]);
        const r = injectCommand(125, b125);
        if (r) { waterPickPending.set(g, { at: now }); sent = true; }
      }
      if (!sent) { waterCancelPickSession(true); flowerPick.nextAt = now + 600; return; }
      waterPickSession = { stage: 'stop', nextAt: now + 200 };
      flowerPick.nextAt = now + 200;
      return;
    }
    if (s.stage === 'stop') {
      waterCancelPickSession(false);
      if (playerGuid) injectCommand(994, pbVarint(1, playerGuid));
      flowerPick.nextAt = now + 250;
    }
  }

  // ---- Shared local standoff seek helpers for independent non-stamina modules ----
  const resetSeekOf = (s) => {
    if (!s) return;
    s.phase = 'idle'; s.originPos = null; s.serverPos = null; s.stand = null; s.targetGuid = null;
    s.nextAt = 0; s.idleSince = 0; s.lastMoveAt = lastMoveReportAt;
  };
  const restoreOriginOf = (st, label) => {
    const s = st.seek;
    const origin = s && s.originPos;
    const wasAway = !!(s && s.phase !== 'idle');
    resetSeekOf(s);
    if (!wasAway || !origin || !playerGuid) return false;
    const ok = waterReportPos(origin, false);
    if (ok) dlog('gather', label + ' restored origin (' + Number(origin.x).toFixed(2) + ', ' + Number(origin.z).toFixed(2) + ')');
    return ok;
  };
  const beginSeekOf = (st, target, now, standoffM, label) => {
    if (!playerPos || playerPos.x === null || playerPos.z === null || !playerGuid) return false;
    const s = st.seek;
    const dx = Number(playerPos.x) - Number(target.x), dz = Number(playerPos.z) - Number(target.z);
    const dLen = Math.hypot(dx, dz) || 1;
    const stand = { x: Math.round((Number(target.x) + (dx / dLen) * standoffM) * 100) / 100, z: Math.round((Number(target.z) + (dz / dLen) * standoffM) * 100) / 100 };
    const origin = s.originPos || { x: Number(playerPos.x), y: Number(playerPos.y) || 0, z: Number(playerPos.z) };
    const targetY = Number(target.y);
    const rp = Number.isFinite(targetY) ? { x: stand.x, y: targetY, z: stand.z } : { x: stand.x, y: origin.y, z: stand.z };
    if (!waterReportPos(rp)) { st.lastError = 'no injector for teleport'; return false; }
    s.phase = 'settle'; s.originPos = origin; s.stand = stand; s.serverPos = stand;
    s.targetGuid = String(target.guid); s.nextAt = now + 350; s.idleSince = 0; s.lastMoveAt = lastMoveReportAt;
    st.teleports = (st.teleports || 0) + 1;
    st.nextAt = now + 350;
    waterSeekCd.set(String(target.guid), now + 3500);
    dlog('gather', label + ' seek TP -> guid=' + target.guid + ' stand=(' + stand.x + ', ' + stand.z + ')');
    stateDirty = true;
    return true;
  };

  const flowerPickTick = () => {
    const now = Date.now();
    for (const [g, p] of [...waterPickPending.entries()]) {
      if (now - p.at > 4500) { waterPickPending.delete(g); waterPickFailUntil.set(g, now + 60000); }
    }
    if (!flowerPick.enabled) {
      if (waterPickSession) waterCancelPickSession(true);
      if (flowerPick.seek.phase !== 'idle') restoreOriginOf(flowerPick, 'flowerPick');
      return;
    }
    if (toolJob.active || autoRefresh.phase !== 'idle') return;
    if (autoWater.enabled && autoWater.seek && autoWater.seek.phase !== 'idle') return;
    if (shakeTree.enabled && shakeTree.seek && shakeTree.seek.phase !== 'idle') return;
    const s = flowerPick.seek;
    if (s.phase !== 'idle' && lastMoveReportAt > (s.lastMoveAt || 0)) {
      waterCancelPickSession(false);
      resetSeekOf(s);
    }
    if (sceneLoadBusy(now)) {
      waterCancelPickSession(false);
      if (s.phase !== 'idle') resetSeekOf(s);
      return;
    }
    if (semantic.sceneId === null || !playerPos || playerPos.x === null || playerPos.z === null || !playerGuid || typeof onInject !== 'function') return;
    if (waterPickSession) { waterAdvancePickSession(now); return; }
    const fpOriginRef = s.originPos || playerPos;
    if (waterPickPending.size === 0 && flowerRawRemainingCount(fpOriginRef) === 0) {
      if (!flowerPick.emptySince) { flowerPick.emptySince = now; flowerPick.nextAt = now + 150; return; }
      if (now - flowerPick.emptySince >= 1200) {
        restoreOriginOf(flowerPick, 'flowerPick');
        flowerPick.enabled = false;
        flowerPick.emptySince = 0;
        flowerPick.lastRunFinished = true;
        stateDirty = true;
        dlog('flower-pick', 'flowerPick finished (raw target pool empty) -> auto disabled and restored');
        return;
      }
      flowerPick.nextAt = now + 150;
      return;
    }
    if (flowerPick.emptySince) flowerPick.emptySince = 0;
    if (now < flowerPick.nextAt) return;
    if (s.phase === 'settle' && now >= s.nextAt) { s.phase = 'anchored'; s.targetGuid = null; s.idleSince = 0; }
    const center = s.phase !== 'idle' ? (s.serverPos || playerPos) : playerPos;
    const nearPick = flowerPickNear(center, flowerPick.gatherRangeM, now);
    if (nearPick.length) {
      if (waterStartPick(nearPick, now)) { flowerPick.attempts += 1; flowerPick.lastError = null; }
      else flowerPick.nextAt = now + 800;
      s.idleSince = 0;
      return;
    }
    if (!flowerPick.teleport) { flowerPick.nextAt = now + 400; return; }
    const originRef = s.originPos || playerPos;
    const range = Math.max(1, Number(flowerPick.rangeM) || 120);
    const far = [];
    for (const n of gatherNodes.values()) {
      if (!flowerPickEligible(n, now)) continue;
      if (waterDist2d(n, originRef) > range) continue;
      if ((waterSeekCd.get(String(n.guid)) || 0) > now) continue;
      far.push({ n, d: waterDist2d(n, center) });
    }
    far.sort((a, b) => a.d - b.d);
    if (far.length) { if (!beginSeekOf(flowerPick, far[0].n, now, 0, 'flowerPick')) flowerPick.nextAt = now + 500; return; }
    if (s.phase !== 'idle') {
      if (!s.idleSince) s.idleSince = now;
      if (now - s.idleSince >= 3500) restoreOriginOf(flowerPick, 'flowerPick');
      else flowerPick.nextAt = now + 250;
      return;
    }
    flowerPick.nextAt = now + 400;
  };

  const shakeEligible = (n, now) => {
    if (!n || n.category !== 'tree') return false;
    if (n.x === null || n.x === undefined || n.z === null || n.z === undefined) return false;
    if ((shakeCd.get(String(n.guid)) || 0) > now) return false;
    if (shakeSession && String(shakeSession.guid) === String(n.guid)) return false;
    if (typeof n.shakeDropCount !== 'number' || n.shakeDropCount <= 0) return false;
    if (!(Number(n.shakeFruitTotal) > 0)) return false;
    if (!shakeTree.includeEmpty && !(Number(n.shakeFruitRemain) > 0)) return false;
    return true;
  };
  const shakeNear = (center, radius, now) => {
    if (!center) return [];
    const out = [];
    for (const n of gatherNodes.values()) {
      if (!shakeEligible(n, now)) continue;
      const d = waterDist2d(n, center);
      if (d <= radius) out.push({ n, d });
    }
    out.sort((a, b) => {
      const fa = Number(a.n.shakeFruitRemain) > 0 ? 1 : 0;
      const fb = Number(b.n.shakeFruitRemain) > 0 ? 1 : 0;
      if (fa !== fb) return fb - fa;
      return a.d - b.d;
    });
    return out.map((x) => x.n);
  };
  const buildShakeAttackBody = (targetGuidNum, target) => {
    const parts = [
      pbVarint(1, playerGuid), pbVarint(3, targetGuidNum),
      pbVarint(4, 8), pbVarint(5, 2), pbVarint(6, 8), pbVarint(7, 1), pbVarint(11, 3),
    ];
    const cell = cellForLanding(Number(target.x), Number(target.z));
    const gx = Number(cell[0]) || 0, gz = Number(cell[1]) || 0;
    for (const off of SHAKE_POS14_OFFSETS) parts.push(pbMessage(14, [pbVarint(1, gx + off[0]), pbVarint(2, gz + off[1]), pbVarint(3, 1)]));
    for (const off of SHAKE_POS15_OFFSETS) parts.push(pbMessage(15, [pbVarint(1, gx + off[0]), pbVarint(2, gz + off[1]), pbVarint(3, 1)]));
    return Buffer.concat(parts);
  };
  const sendShakeStop994 = () => {
    if (playerGuid && typeof onInject === 'function') injectCommand(994, pbVarint(1, playerGuid));
  };
  const shakeTreeOnDropNotify = (srcGuid, dropGuids) => {
    if (!shakeSession || srcGuid === null || String(srcGuid) !== String(shakeSession.guid)) return;
    if (!Array.isArray(dropGuids) || !dropGuids.length) return;
    for (const g of dropGuids) {
      const s = String(g);
      if (!shakeSession.drops.includes(s)) shakeSession.drops.push(s);
    }
    shakeSession.gotDrops = (shakeSession.gotDrops || 0) + dropGuids.length;
    shakeSession.lastDropAt = Date.now();
    shakeTree.lastError = null;
  };
  const shakeRejectSession = (ret, guid, srcCmd) => {
    if (!shakeSession) return false;
    if (shakeSession.stage !== 'interact' && shakeSession.stage !== 'swing') return false;
    if (guid !== null && guid !== undefined && String(guid) !== String(shakeSession.guid)) return false;
    const now = Date.now();
    const g = String(shakeSession.guid);
    shakeTree.refused = (shakeTree.refused || 0) + 1;
    shakeTree.lastRet = ret;
    shakeTree.lastError = ret === 179 ? '交互距离超出 retcode=179（已跳过该树 120 秒）' : '摇树被拒 retcode=' + ret;
    shakeCd.set(g, now + 120000);
    if (shakeSession.stage === 'swing') sendShakeStop994();
    shakeSession = null;
    shakeTree.nextAt = now + 350;
    stateDirty = true;
    dlog('gather', 'shake rejected via cmd=' + srcCmd + ' ret=' + ret + ' tree=' + g + ' -> stop and backoff 120s');
    return true;
  };
  const shakeTreeOnPickAck = (ret, guid) => {
    if (guid === null || guid === undefined) return false;
    const key = String(guid);
    if (!shakePendPick.has(key)) return false;
    shakePendPick.delete(key);
    if (Number(ret) === 0) { shakeTree.picked += 1; shakeTree.lastError = null; shakeTree.lastRet = 0; }
    else { shakeTree.failed += 1; shakeDropFailUntil.set(key, Date.now() + 60000); shakeTree.lastRet = Number(ret); shakeTree.lastError = '摇树掉落拾取被拒 retcode=' + Number(ret) + '（该掉落退避60秒）'; }
    shakeTree.nextAt = Math.min(shakeTree.nextAt || Date.now(), Date.now() + 80);
    stateDirty = true;
    return true;
  };
  const shakeNearbyDropGuids = (s) => {
    const out = [];
    const pushIfDrop = (g) => {
      const node = gatherNodes.get(String(g));
      if (!node || node.category !== 'drop' || node.droppedByPlayer || Number(node.type) === 83) return;
      const k = String(g);
      if ((shakeDropFailUntil.get(k) || 0) > Date.now()) return;
      if (!out.includes(k)) out.push(k);
    };
    for (const g of s.drops || []) pushIfDrop(g);
    const nearR = Math.max(6.5, Number(shakeTree.gatherRangeM) || 6.5);
    for (const n of gatherNodes.values()) {
      if (!n || n.category !== 'drop' || n.droppedByPlayer) continue;
      if (n.x === null || n.x === undefined || n.z === null || n.z === undefined) continue;
      let near = false;
      if (s.treePos && Math.hypot(Number(n.x) - Number(s.treePos.x), Number(n.z) - Number(s.treePos.z)) <= 8) near = true;
      if (!near && playerPos && Math.hypot(Number(n.x) - Number(playerPos.x), Number(n.z) - Number(playerPos.z)) <= nearR) near = true;
      if (near) pushIfDrop(n.guid);
    }
    return out;
  };
  const shakeAdvanceSession = (now) => {
    const s = shakeSession;
    if (!s || now < s.nextAt) return;
    if (s.stage === 'interact') {
      s.stage = 'swing'; s.swingIndex = 0; s.nextAt = now; shakeTree.nextAt = now;
      return;
    }
    if (s.stage === 'swing') {
      const liveTree = gatherNodes.get(String(s.guid));
      const liveCount = liveTree && typeof liveTree.shakeDropCount === 'number' ? liveTree.shakeDropCount : null;
      const liveFruitRemain = liveTree && typeof liveTree.shakeFruitRemain === 'number' ? liveTree.shakeFruitRemain : null;
      const cfgTree = { x: s.treePos.x, y: s.treePos.y, z: s.treePos.z };
      injectCommand(2614, Buffer.concat([pbVarint(1, BigInt(String(s.guid))), pbVarint(2, SHAKE_INTERACT_TAG)]));
      injectCommand(125, buildShakeAttackBody(s.guid, cfgTree));
      s.swingIndex += 1;
      shakeTree.swingsSent += 1;
      let countReached = liveCount !== null && liveCount <= 0 && s.swingIndex >= 1;
      if (s.fruitPriority && liveFruitRemain === 0 && s.swingIndex >= 1) countReached = true;
      if (s.swingIndex >= Math.max(1, Number(shakeTree.swings) || 3) || countReached) {
        s.stage = 'stop'; s.nextAt = now + 140;
      } else {
        s.nextAt = now + Math.max(250, Math.min(1200, Number(shakeTree.intervalMs) || 380));
      }
      shakeTree.nextAt = s.nextAt;
      return;
    }
    if (s.stage === 'stop') {
      sendShakeStop994();
      shakeCd.set(String(s.guid), now + 10000);
      shakeTree.rounds += 1;
      if (!s.attempted) s.attempted = [];
      const queue = shakeNearbyDropGuids(s);
      if (shakeTree.pickDrops && queue.length) {
        s.queue = queue; s.stage = 'pick'; s.nextAt = now + 180; shakeTree.nextAt = s.nextAt;
      } else {
        s.queue = []; s.stage = 'drain'; s.drainUntil = now + 1400; s.nextAt = now + 300; shakeTree.nextAt = s.nextAt;
      }
      return;
    }
    if (s.stage === 'pick') {
      while (s.queue.length && !gatherNodes.has(String(s.queue[0]))) s.queue.shift();
      if (shakePendPick.size >= 2) { s.nextAt = now + 150; shakeTree.nextAt = s.nextAt; return; }
      if (!s.queue.length) {
        s.stage = 'drain'; s.drainUntil = now + 1400; s.nextAt = now + 150; shakeTree.nextAt = s.nextAt; return;
      }
      if (!s.attempted) s.attempted = [];
      const g = String(s.queue.shift());
      if (!s.attempted.includes(g)) s.attempted.push(g);
      const r = injectCommand(943, Buffer.concat([pbVarint(1, BigInt(g)), pbVarint(3, playerGuid)]));
      if (r) shakePendPick.set(g, { at: now });
      else { shakeTree.failed += 1; shakeTree.lastError = 'no injector for drop pickup'; }
      s.nextAt = now + 180;
      shakeTree.nextAt = s.nextAt;
      return;
    }
    if (s.stage === 'drain') {
      if (shakeTree.pickDrops && now < s.drainUntil) {
        if (!s.attempted) s.attempted = [];
        const extra = shakeNearbyDropGuids(s).filter((g) => !s.attempted.includes(g) && !s.queue.includes(g));
        if (extra.length) {
          s.queue.push(...extra);
          s.stage = 'pick'; s.nextAt = now + 60; shakeTree.nextAt = s.nextAt; return;
        }
      }
      if (!shakePendPick.size || now > s.drainUntil) {
        shakeSession = null; shakeTree.nextAt = now + 250;
      } else s.nextAt = now + 100;
      shakeTree.nextAt = shakeSession ? shakeSession.nextAt : shakeTree.nextAt;
    }
  };
  const shakeTreeTick = () => {
    const now = Date.now();
    for (const [g, p] of [...shakePendPick.entries()]) if (now - p.at > 3500) shakePendPick.delete(g);
    if (!shakeTree.enabled) {
      if (shakeSession) { if (shakeSession.stage === 'interact' || shakeSession.stage === 'swing') sendShakeStop994(); shakeSession = null; }
      if (shakeTree.seek.phase !== 'idle') restoreOriginOf(shakeTree, 'shakeTree');
      return;
    }
    if (shakeSession) { shakeAdvanceSession(now); return; }
    if (toolJob.active || autoRefresh.phase !== 'idle') return;
    if (waterPickSession) return;
    if (flowerPick.enabled && flowerPick.seek && flowerPick.seek.phase !== 'idle') return;
    if (autoWater.enabled && autoWater.seek && autoWater.seek.phase !== 'idle') return;
    const s = shakeTree.seek;
    if (s.phase !== 'idle' && lastMoveReportAt > (s.lastMoveAt || 0)) { resetSeekOf(s); }
    if (sceneLoadBusy(now)) { if (s.phase !== 'idle') resetSeekOf(s); return; }
    if (semantic.sceneId === null || !playerPos || playerPos.x === null || playerPos.z === null || !playerGuid || typeof onInject !== 'function') return;
    if (now < shakeTree.nextAt) return;
    if (s.phase === 'settle' && now >= s.nextAt) { s.phase = 'anchored'; s.targetGuid = null; s.idleSince = 0; }
    const center = s.phase !== 'idle' ? (s.serverPos || playerPos) : playerPos;
    const nearTrees = shakeNear(center, shakeTree.gatherRangeM, now);
    if (nearTrees.length) {
      const t = nearTrees[0];
      shakeSession = {
        stage: 'interact', guid: String(t.guid), treePos: { x: Number(t.x), y: Number(t.y) || 0, z: Number(t.z) },
        swingIndex: 0, drops: [], gotDrops: 0, nextAt: now + 320, queue: [], attempted: [], fruitPriority: Number(t.shakeFruitRemain) > 0,
      };
      shakeTree.nextAt = now + 320;
      const ok2614 = injectCommand(2614, Buffer.concat([pbVarint(1, BigInt(String(t.guid))), pbVarint(2, SHAKE_INTERACT_TAG)]));
      const b992 = Buffer.concat([
        pbVarint(1, BigInt(String(t.guid))), pbVarint(2, 31), pbVarint(3, SHAKE_INTERACT_TAG),
        pbVarint(4, playerGuid), pbVarint(5, 6148914691236517205n),
      ]);
      const ok992 = injectCommand(992, b992);
      if (!ok2614 || !ok992) { shakeSession = null; shakeTree.lastError = 'no injector for shake interact'; shakeTree.nextAt = now + 800; return; }
      shakeTree.lastError = null;
      dlog('gather', 'shake tree start guid=' + t.guid + ' tag=' + SHAKE_INTERACT_TAG + ' swingsTarget=' + shakeTree.swings);
      return;
    }
    if (!shakeTree.teleport) { shakeTree.nextAt = now + 400; return; }
    const originRef = s.originPos || playerPos;
    const range = Math.max(1, Number(shakeTree.rangeM) || 120);
    const far = [];
    for (const n of gatherNodes.values()) {
      if (!shakeEligible(n, now)) continue;
      if (waterDist2d(n, originRef) > range) continue;
      if ((waterSeekCd.get(String(n.guid)) || 0) > now) continue;
      far.push({ n, d: waterDist2d(n, center) });
    }
    far.sort((a, b) => {
      const fa = Number(a.n.shakeFruitRemain) > 0 ? 1 : 0;
      const fb = Number(b.n.shakeFruitRemain) > 0 ? 1 : 0;
      if (fa !== fb) return fb - fa;
      return a.d - b.d;
    });
    if (far.length) { if (!beginSeekOf(shakeTree, far[0].n, now, 0, 'shakeTree')) shakeTree.nextAt = now + 500; return; }
    if (s.phase !== 'idle') {
      if (!s.idleSince) s.idleSince = now;
      if (now - s.idleSince >= 3500) restoreOriginOf(shakeTree, 'shakeTree');
      else shakeTree.nextAt = now + 250;
      return;
    }
    shakeTree.nextAt = now + 400;
  };

  const flowerRawRemainingCount = (center) => {
    const ref = center || playerPos;
    const range = Math.max(1, Number(flowerPick.rangeM) || 120);
    let n = 0;
    for (const x of gatherNodes.values()) {
      if (!x || x.category !== 'plant' || !x.flower || x.flower.source !== 'flower') continue;
      if (x.flower.harvested === true) continue;
      if (x.x === null || x.x === undefined || x.z === null || x.z === undefined) continue;
      if (flowerPick.skipHybrid !== false) {
        const r = Number((itemInfo(x.configId) || {}).rank) || 0;
        if (r >= 1) continue;
      }
      if (ref && waterDist2d(x, ref) <= range) n += 1;
    }
    return n;
  };
  const flowerPickView = () => {
    let nearCandidates = 0;
    const now = Date.now();
    for (const n of gatherNodes.values()) if (flowerPickEligible(n, now) && playerPos && waterDist2d(n, playerPos) <= (flowerPick.rangeM || 120)) nearCandidates += 1;
    return {
      enabled: flowerPick.enabled, lastRunFinished: flowerPick.lastRunFinished === true, teleport: flowerPick.teleport !== false, skipHybrid: flowerPick.skipHybrid !== false,
      rangeM: flowerPick.rangeM, gatherRangeM: flowerPick.gatherRangeM, intervalMs: flowerPick.intervalMs,
      candidates: nearCandidates, rawRemaining: flowerRawRemainingCount(playerPos), picked: flowerPick.picked || 0, attempts: flowerPick.attempts || 0, teleports: flowerPick.teleports || 0,
      failed: flowerPick.failed || 0, seekPhase: flowerPick.seek ? flowerPick.seek.phase : 'idle', lastError: flowerPick.lastError || null,
    };
  };
  const shakeTreeView = () => {
    const now = Date.now();
    const center = shakeTree.seek && shakeTree.seek.originPos ? shakeTree.seek.originPos : playerPos;
    const range = Number(shakeTree.rangeM) || 120;
    let candidates = 0, readyCount = 0, fruitBearing = 0, ecoTreeCount = 0, slotTrees = 0;
    for (const n of gatherNodes.values()) {
      if (!n || n.category !== 'tree' || n.x === null || n.x === undefined || n.z === null || n.z === undefined) continue;
      if (typeof n.shakeDropCount !== 'number' || n.shakeDropCount <= 0) continue;
      if (!center || waterDist2d(n, center) > range) continue;
      if (n.digCostEcology === true) ecoTreeCount += 1;
      if (Number(n.shakeFruitRemain) > 0) fruitBearing += 1;
      if (!(Number(n.shakeFruitTotal) > 0)) continue;
      slotTrees += 1;
      if (shakeTree.includeEmpty || Number(n.shakeFruitRemain) > 0) candidates += 1;
      if (shakeEligible(n, now)) readyCount += 1;
    }
    return {
      enabled: shakeTree.enabled, teleport: shakeTree.teleport !== false, pickDrops: shakeTree.pickDrops !== false,
      includeEmpty: shakeTree.includeEmpty === true, slotTrees,
      rangeM: shakeTree.rangeM, gatherRangeM: shakeTree.gatherRangeM, swings: shakeTree.swings, intervalMs: shakeTree.intervalMs,
      candidates, readyCount, fruitBearing, ecoTreeCount, treeStateObs: [...treeStateObs.values()].sort((a, b) => b.lastAt - a.lastAt).slice(0, 20), rounds: shakeTree.rounds || 0,
      swingsSent: shakeTree.swingsSent || 0, picked: shakeTree.picked || 0, teleports: shakeTree.teleports || 0,
      failed: shakeTree.failed || 0, refused: shakeTree.refused || 0, lastRet: shakeTree.lastRet === undefined ? null : shakeTree.lastRet, seekPhase: shakeTree.seek ? shakeTree.seek.phase : 'idle', active: !!shakeSession, lastError: shakeTree.lastError || null,
    };
  };

  const autoWaterTick = () => {
    const now = Date.now();
    if (!autoWater.enabled) {
      if (autoWater.seek && autoWater.seek.phase !== 'idle') waterRestoreOrigin();
      return;
    }
    if (autoWater.pending) {
      if (now - autoWater.pending.at > 1600) {
        for (const g of autoWater.pending.guids || []) waterFailUntil.set(String(g), now + 10000);
        autoWater.failed += 1; autoWater.pending = null; autoWater.nextAt = now + 500;
        autoWater.lastError = 'no watering response'; stateDirty = true;
      }
      return;
    }
    if (toolJob.active || autoRefresh.phase !== 'idle') {
      if (autoWater.seek && autoWater.seek.phase !== 'idle') waterRestoreOrigin();
      return;
    }
    if (autoWater.seek && autoWater.seek.phase !== 'idle' && lastMoveReportAt > (autoWater.seek.lastMoveAt || 0)) {
      waterCancelPickSession(false);
      waterResetSeek();
    }
    if (sceneLoadBusy(now)) {
      waterCancelPickSession(false);
      if (autoWater.seek && autoWater.seek.phase !== 'idle') waterResetSeek();
      return;
    }
    if (semantic.sceneId === null || !playerPos || playerPos.x === null || playerPos.z === null || !playerGuid || typeof onInject !== 'function') return;
    if (now < autoWater.nextAt) return;
    if (!autoWater.coldSyncedAt || now - autoWater.coldSyncedAt >= 60000) {
      let anyPlant = false;
      for (const n of gatherNodes.values()) { if (n.category === 'plant') { anyPlant = true; break; } }
      if (!anyPlant) {
        autoWater.coldSyncedAt = now;
        dlog('water', 'no plant nodes cached yet; triggering 5026 resync to fetch fresh entity list');
        if (startResyncRefresh(now, semantic.sceneId, 'autoWater plant list cold sync')) return;
      }
    }
    const s = autoWater.seek;
    if (s.phase === 'settle' && now >= s.nextAt) { s.phase = 'anchored'; s.targetGuid = null; s.idleSince = 0; }
    const center = s.phase !== 'idle' ? (s.serverPos || playerPos) : playerPos;
    const gatherR = Number(autoWater.gatherRangeM) || 4.5;
    const itemGuid = pickWateringCanGuid();
    const nearWater = itemGuid ? waterNodesWithin(center, gatherR, now) : [];
    if (nearWater.length) {
      if (!itemGuid) { autoWater.lastError = 'no watering can in bag (configId 20012/20014)'; } else { sendAutoWaterBatch(nearWater, now, itemGuid); }
      s.idleSince = 0;
      return;
    }
    if (!autoWater.teleport) {
      autoWater.nextAt = now + 400;
      ddecision('autoWater', 'no water targets in local radius');
      return;
    }
    const originRef = s.originPos || playerPos;
    const range = Math.max(1, Number(autoWater.rangeM) || 120);
    const farMap = new Map();
    for (const n of gatherNodes.values()) {
      if (!waterNodeEligible(n, now)) continue;
      if (waterDist2d(n, originRef) > range) continue;
      if ((waterSeekCd.get(String(n.guid)) || 0) > now) continue;
      farMap.set(String(n.guid), n);
    }
    const far = [...farMap.values()].map((n) => ({ n, d: waterDist2d(n, center) })).sort((a, b) => a.d - b.d);
    if (far.length) { if (!waterBeginSeek(far[0].n, now)) autoWater.nextAt = now + 500; return; }
    if (s.phase !== 'idle') {
      if (!s.idleSince) s.idleSince = now;
      if (now - s.idleSince >= 3500) waterRestoreOrigin();
      else autoWater.nextAt = now + 250;
      return;
    }
    autoWater.nextAt = now + 400;
    ddecision('autoWater', 'no water targets in search range');
  };
  const tpFloatVal = (e) => {
    if (!e) return null;
    if (e.f32 !== undefined) return Number(e.f32);
    if (e.d !== undefined) return Number(e.d);
    const n = numOf(e, null);
    if (n === null) return null;
    return Number(n);
  };
  const tpReadVec3 = (msgFields, fieldNo) => {
    if (!msgFields) return null;
    const e = pfield(msgFields, fieldNo);
    if (!e || !e.m) return null;
    const x = tpFloatVal(pfield(e.m, 1)), y = tpFloatVal(pfield(e.m, 2)), z = tpFloatVal(pfield(e.m, 3));
    if (x === null || z === null) return null;
    return { x, y: y === null ? 0 : y, z };
  };
  const extractTaskStepTargets = (stepFields) => {
    const npcIds = [], posList = [], npcSeen = new Set(), posSeen = new Set();
    const pushNpc = (v) => { const n = Number(v) || 0; if (n > 0 && !npcSeen.has(n)) { npcSeen.add(n); npcIds.push(n); } };
    const pushPos = (p, sceneId) => {
      if (!p) return;
      const key = p.x.toFixed(2) + ',' + p.z.toFixed(2);
      if (posSeen.has(key)) return;
      posSeen.add(key); posList.push({ x: p.x, y: p.y || 0, z: p.z, sceneId: Number(sceneId) || 0 });
    };
    if (!stepFields) return { npcIds, positions: posList };
    for (const f of stepFields) {
      if ((f.f === 4 || f.f === 5) && f.m) pushNpc(numOf(pfield(f.m, 1), 0));
    }
    const walk = (fields) => {
      if (!Array.isArray(fields)) return;
      const c1003 = pfield(fields, 1003);
      if (c1003 && c1003.m) { pushNpc(numOf(pfield(c1003.m, 1), 0)); pushPos(tpReadVec3(c1003.m, 3), numOf(pfield(c1003.m, 2), 0)); }
      const c1004 = pfield(fields, 1004);
      if (c1004 && c1004.m) { pushNpc(numOf(pfield(c1004.m, 1), 0)); pushNpc(numOf(pfield(c1004.m, 3), 0)); }
      const c1007 = pfield(fields, 1007);
      if (c1007 && c1007.m) pushNpc(numOf(pfield(c1007.m, 2), 0));
      for (const tagNo of [1005, 1006]) {
        const cp = pfield(fields, tagNo);
        if (cp && cp.m) pushPos(tpReadVec3(cp.m, 2), numOf(pfield(cp.m, 1), 0));
      }
      for (const f of fields) if (f.w === 2 && f.m) walk(f.m);
    };
    walk(stepFields);
    return { npcIds, positions: posList };
  };
  const upsertTaskTargetsFromNode = (taskFields) => {
    if (!taskFields) return;
    const id = Number(numOf(pfield(taskFields, 1), 0)) || 0;
    if (!id) return;
    const step = pfield(taskFields, 3);
    const extracted = step && step.m ? extractTaskStepTargets(step.m) : { npcIds: [], positions: [] };
    const prev = taskTargets.get(id);
    const npcIds = extracted.npcIds.length ? extracted.npcIds : (prev ? prev.npcIds : []);
    const positions = extracted.positions.length ? extracted.positions : (prev ? prev.positions : []);
    taskTargets.set(id, { taskId: id, npcIds, positions, at: Date.now() });
    if (taskTargets.size > 600) { const oldest = taskTargets.keys().next().value; if (oldest !== undefined) taskTargets.delete(oldest); }
  };
  const noteTrackingInfoFields = (m, defaultTrackType = null) => {
    if (!m) return;
    const id = Number(numOf(pfield(m, 1), 0)) || 0;
    const isTracking = (numOf(pfield(m, 2), 0) || 0) !== 0;
    const sourceType = Number(numOf(pfield(m, 4), 0)) || 0;
    let trackType = Number(numOf(pfield(m, 5), 0)) || 0;
    if (defaultTrackType !== null && !pfield(m, 5)) trackType = defaultTrackType;
    const lg = varintBigOf(pfield(m, 6));
    trackingMap.set(trackType + ':' + id + ':' + sourceType, { id, isTracking, sourceType, trackType, longId: lg !== null ? String(lg) : null, at: Date.now(), seq: ++trackingSeq });
    if (trackingMap.size > 80) { const oldest = trackingMap.keys().next().value; if (oldest !== undefined) trackingMap.delete(oldest); }
  };
  const activeQuestTracking = () => {
    const all = [...trackingMap.values()].filter((t) => t.isTracking && t.id > 0);
    if (!all.length) return null;
    const prefer = all.filter((t) => t.trackType === curTrackType);
    const pool = prefer.length ? prefer : all;
    pool.sort((a, b) => (b.seq || 0) - (a.seq || 0));
    return pool[0];
  };
  const sceneTargetsForConfig = (configId) => {
    const out = [];
    const seen = new Set();
    const pushItem = (guid, x, y, z, nameFallback) => {
      const g = String(guid);
      if (seen.has(g) || x === null || z === null || x === undefined || z === undefined) return;
      seen.add(g);
      out.push({ id: g, guid: g, configId: Number(configId), nameZh: nameFallback || nameZhOf(Number(configId)) || ('目标 #' + configId), x: Number(x), y: Number(y) || 0, z: Number(z) });
    };
    for (const n of radarNpcNodes.values()) {
      if (Number(n.configId) !== Number(configId)) continue;
      let x = n.x, y = n.y, z = n.z;
      const ent = entities.get(n.guid);
      if (ent && typeof ent.x === 'number' && typeof ent.z === 'number') { x = ent.x; y = ent.y; z = ent.z; }
      pushItem(n.guid, x, y, z, npcNameZhOf(Number(n.configId)) || 'NPC');
    }
    for (const n of gatherNodes.values()) { if (Number(n.configId) === Number(configId)) pushItem(n.guid, n.x, n.y, n.z, n.name); }
    for (const c of creatures.values()) { if (Number(c.configId) === Number(configId)) pushItem(c.guid, c.x, c.y, c.z, c.name); }
    return out;
  };
  const distToPlayerXZ = (x, z) => {
    if (!playerPos || x === null || z === null || x === undefined || z === undefined) return null;
    return Math.round(Math.hypot(Number(x) - Number(playerPos.x), Number(z) - Number(playerPos.z)) * 10) / 10;
  };
  const listNpcTpTargets = () => {
    const out = [];
    for (const n of radarNpcNodes.values()) {
      let x = n.x, y = n.y, z = n.z;
      const ent = entities.get(n.guid);
      if (ent && typeof ent.x === 'number' && typeof ent.z === 'number') { x = ent.x; y = ent.y; z = ent.z; }
      if (x === null || z === null || x === undefined || z === undefined) continue;
      out.push({ id: String(n.guid), guid: String(n.guid), configId: Number(n.configId) || 0, label: npcNameZhOf(Number(n.configId)) || ('NPC·' + (n.configId || '')), x: Number(x), y: Number(y) || 0, z: Number(z), sceneId: semantic.sceneId, distance: distToPlayerXZ(x, z) });
    }
    out.sort((a, b) => (a.distance === null ? 1e9 : a.distance) - (b.distance === null ? 1e9 : b.distance));
    return out;
  };
  const listPlayerTpTargets = () => {
    const now = Date.now(), out = [];
    for (const p of otherPlayers.values()) {
      if (playerUid !== null && String(p.uid) === String(playerUid)) continue;
      if (!p.sticky && now - p.lastSeen > 30000) continue;
      const ent = p.entityId !== null && p.entityId !== undefined ? entities.get(String(p.entityId)) : null;
      if (!ent || typeof ent.x !== 'number' || typeof ent.z !== 'number') continue;
      out.push({ id: String(p.uid), uid: String(p.uid), label: p.name || ('玩家 ' + p.uid), x: ent.x, y: typeof ent.y === 'number' ? ent.y : 0, z: ent.z, sceneId: semantic.sceneId, distance: distToPlayerXZ(ent.x, ent.z) });
    }
    out.sort((a, b) => (a.distance === null ? 1e9 : a.distance) - (b.distance === null ? 1e9 : b.distance));
    return out;
  };
const saveState = () => {
    if (!STATE_FILE) return;
    stateDirty = false;
    lastStateSave = Date.now();
    try {
      const data = {
        at: lastStateSave,
        playerUid, playerName,
        playerGuid: playerGuid !== null ? playerGuid.toString() : null,
        playerPos,
        sceneId: semantic.sceneId,
        sceneConfigId: semantic.sceneConfigId,
        sceneEntities,
        creatures: [...creatures.values()],
        attackTemplate: attackTemplate ? attackTemplate.map((e) => ({ f: e.f, raw: e.raw.toString('hex') })) : null,
        dailyStateCache: {
          codex: [...dailyCodexCache.entries()].map(([sub, lv]) => [sub, [...lv.entries()]]),
          express: dailyExpressCache ? { level: dailyExpressCache.level, claimed: [...dailyExpressCache.claimed] } : null,
          chefLevel: dailyChefLevelCache || 0,
        },
        toolSwingTemplates: learnedSwingTemplates,
        toolBatch990: toolJob.batch990 !== false,
        attackTemplateAt,
        eatCmd,
        eatTemplate: eatTemplate ? eatTemplate.toString('hex') : null,
        autoEatFood: autoEat.food,
        bagOwnerUid: playerUid,
        bagItems: [...itemBag.values()].filter((it) => it && it.count > 0).map((it) => ({
          guid: it.guid, configId: it.configId, count: it.count, at: it.at,
          uid: it.uid ?? playerUid,
          colorVariantId: it.colorVariantId || 0,
          starLevel: it.starLevel || 0,
          sellPrice: it.sellPrice === undefined ? null : it.sellPrice,
          isTakeOn: it.isTakeOn === true,
        })),
        quickFoodSlots: [...quickFoodSlots].map(([idx, slot]) => [idx, slot.guid, slot.at]),
        savedTpPoints: savedTpPoints.map((p) => ({ ...p })),
        collectGroups: { stamina: { ...collectGroups.stamina }, noStamina: { ...collectGroups.noStamina } },
        meteoritePitsCache: [...meteoritePits.values()].slice(0, 200),
        meteoritePitsSceneId,
        gatherTemplateLearn,
        chopFilterIds: [...chopFilterIds], waterFilterIds: [...waterFilterIds],
        tpTaskCache: [...taskTargets.values()].slice(-400),
        npcNodeCache: [...radarNpcNodes.values()].slice(0, 200).map((n) => ({ guid: n.guid, configId: n.configId, x: n.x, y: n.y, z: n.z })),
        tpTrackingCache: { curTrackType, entries: [...trackingMap.values()].slice(-40) },
        autoSellNpcConfigId: autoSell.learnedNpcConfigId,
        autoSellNpcsSceneId: sellNpcsSceneId,
        autoSellNpcs: [...sellNpcs].map(([id, prices]) => [id, [...prices]]),
        autoSellPeriodicEnabled: autoSellPeriodic.enabled,
        autoSellPeriodicHours: autoSellPeriodic.hours,
        autoSellPeriodicNextAt: autoSellPeriodic.nextAt,
        autoSellPeriodicLastRunAt: autoSellPeriodic.lastRunAt,
        autoSellPeriodicLastError: autoSellPeriodic.lastError,
        autoCaptureEnabled: autoCapture.enabled,
        autoCaptureIntervalMs: autoCapture.intervalMs,
        autoCaptureSkipCommon: autoCapture.skipCommon === true,
        autoEatEnabled: autoEat.enabled,
        autoEatThreshold: autoEat.threshold,
        autoEatUseGoldFood: autoEat.useGoldFood === true,
        autoEatUseEdibleIngredients: autoEat.useEdibleIngredients === true,
        autoEatFixedMode: autoEat.fixedMode === true,
        autoEatFixedConfigId: autoEat.fixedConfigId || null,
        autoCookEnabled: autoCook.enabled,
        autoCookIntervalMs: autoCook.intervalMs,
        autoCook: {
          cmd: autoCook.cmd,
          responseCmd: autoCook.responseCmd,
          mode: autoCook.mode,
          wireStyle: autoCook.wireStyle,
          recipeId: autoCook.recipeId,
          selectedRecipeId: autoCook.selectedRecipeId,
          stoveGuid: autoCook.stoveGuid,
          sceneId: autoCook.sceneId,
          stovePos: autoCook.stovePos,
          isFreeMode: autoCook.isFreeMode,
          hadFreeModeField: autoCook.hadFreeModeField,
          groups: autoCook.groups,
          ingredients: autoCook.ingredients,
          outputConfigId: autoCook.outputConfigId,
          outputCount: autoCook.outputCount,
          templateHex: autoCook.templateHex,
          learnedAt: autoCook.learnedAt,
          learnedFrom: autoCook.learnedFrom,
          lastResult: autoCook.lastResult,
          keepRareSpecies: autoCook.keepRareSpecies,
          keepStar3: autoCook.keepStar3,
          keepConfigIds: autoCook.keepConfigIds,
        },
        autoRefreshEnabled: autoRefresh.enabled,
        autoRefreshMode: autoRefresh.mode,
        autoRefreshDelayMs: autoRefresh.delayMs,
        rapidSyncEnabled: rapidSync.enabled,
        rapidSyncIntervalMs: rapidSync.intervalMs,
        debugEnabled: debugInfo.enabled,
        debugTracePackets: debugInfo.tracePackets,
        lastCreatureSceneId,
        auxSceneId,
        refreshBodies: [...refreshBodies].map(([id, body]) => [id, body.toString('hex')]),
        fastTravel: [...fastTravel.points.values()].map((p) => ({
          pointId: p.pointId, pointGuid: p.pointGuid, label: p.label,
          sceneId: p.sceneId, count: p.count, lastAt: p.lastAt, bodyHex: p.bodyHex,
        })),
        mushroomGather: {
          enabled: mushroomGather.enabled,
          includeMushrooms: mushroomGather.includeMushrooms,
          includeWeeds: mushroomGather.includeWeeds,
          teleport: mushroomGather.teleport,
                    batch990: mushroomGather.batch990 !== false,
          rangeM: mushroomGather.rangeM,
          standoffM: mushroomGather.standoffM,
        },
        multiGuard: { enabled: multiGuard.enabled, radiusM: multiGuard.radiusM },
        lootPickup: {
          enabled: lootPickup.enabled,
          teleport: lootPickup.teleport,
          ignoreDropped: lootPickup.ignoreDropped,
          rangeM: lootPickup.rangeM,
          gatherRangeM: lootPickup.gatherRangeM,
          filterText: lootPickup.filterText,
          batch990: lootPickup.batch990 !== false,
        },
        shellGather: {
          enabled: shellGather.enabled,
          includeShells: shellGather.includeShells,
          includeCorals: shellGather.includeCorals,
          teleport: shellGather.teleport,
          catchSea: shellGather.catchSea,
          rangeM: shellGather.rangeM,
          standoffM: shellGather.standoffM,
        },
        snowdriftGather: {
          enabled: snowdriftGather.enabled,
          teleport: snowdriftGather.teleport,
          rangeM: snowdriftGather.rangeM,
          standoffM: snowdriftGather.standoffM,
          gatherRangeM: snowdriftGather.gatherRangeM,
        },
        autoGather: {
          enabled: autoGather.enabled,
          drops: autoGather.drops,
          shells: autoGather.shells,
          trees: autoGather.trees,
          plants: autoGather.plants,
          minerals: autoGather.minerals,
          chests: autoGather.chests,
          rangeM: autoGather.rangeM,
          swingMs: autoGather.swingMs,
          paceMs: autoGather.paceMs,
          picked: autoGather.picked,
          chopped: autoGather.chopped,
          harvested: autoGather.harvested,
          failed: autoGather.failed,
          attempts: autoGather.attempts,
          actions: [...autoGather.actions.entries()].map(([category, list]) => ({
            category,
            list: list.map((t) => ({
              key: t.key, cmd: t.cmd, sig: t.sig, bodyHex: t.bodyHex,
              targetGuid: t.targetGuid, at: t.at, wins: t.wins, losses: t.losses,
            })),
          })),
          verbatim: [...autoGather.verbatim.entries()],
        },
        autoWater: {
          enabled: autoWater.enabled,
          rangeM: autoWater.rangeM,
          gatherRangeM: autoWater.gatherRangeM,
          teleport: autoWater.teleport,
          teleports: autoWater.teleports || 0,
          batch: autoWater.batch,
          intervalMs: autoWater.intervalMs,
          itemGuid: autoWater.itemGuid,
          itemNum: autoWater.itemNum,
          itemF3: autoWater.itemF3,
          learnedAt: autoWater.learnedAt,
          pickEnabled: autoWater.pickEnabled === true,
          pickSkipHybrid: autoWater.pickSkipHybrid !== false,
          pickedFlowers: autoWater.pickedFlowers || 0,
          watered: autoWater.watered,
          failed: autoWater.failed,
        },
        autoCaptureGovernor: {
          governorMs: autoCapture.governorMs,
          depth: autoCapture.depth,
          priority: autoCapture.priority,
          skipShiny: autoCapture.skipShiny,
          onlyShiny: autoCapture.onlyShiny,
          autoToolMatch: autoCapture.autoToolMatch,
          autoEquipTool: autoCapture.autoEquipTool,
        },
        captureLog: captureLog.slice(-100),
        bagProtectedConfigIds: [...bagProtectedCfgIds],
        bagProtectedGuids: [...bagProtectedGuids],
        captureCollection: {
          totalCaught: collection.totalCaught,
          shinyCount: collection.shinyCount,
          fishKingCount: collection.fishKingCount,
          species: [...collection.species],
        },
        headState: { ...headState },
      };
      fs.writeFileSync(STATE_FILE, JSON.stringify(data));
    } catch { /* cache is best-effort */ }
  };

  let savedToolBatch990 = null;
  const loadState = () => {
    if (!STATE_FILE) return;
    try {
      const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (!data || typeof data !== 'object') return;
      if (data.at && Date.now() - data.at > 12 * 60 * 60 * 1000) return;
      if (typeof data.playerUid === 'number') { playerUid = data.playerUid; counters.playerUid = data.playerUid; }
      if (typeof data.playerName === 'string') { playerName = data.playerName; counters.playerName = data.playerName; }
      if (typeof data.playerGuid === 'string' && /^\d+$/.test(data.playerGuid)) playerGuid = BigInt(data.playerGuid);
      if (data.playerPos && typeof data.playerPos.x === 'number' && typeof data.playerPos.z === 'number') playerPos = data.playerPos;
      if (typeof data.toolBatch990 === 'boolean') savedToolBatch990 = data.toolBatch990;
      if (Number.isFinite(data.sceneId)) { semantic.sceneId = data.sceneId; counters.sceneId = data.sceneId; }
      if (Number.isFinite(data.sceneConfigId)) semantic.sceneConfigId = data.sceneConfigId;
      if (Number.isFinite(data.sceneEntities)) sceneEntities = data.sceneEntities;
      // Saved creatures are intentionally NOT restored: entity guids from a
      // previous connection session no longer exist on the server (ghost
      // targets that time out forever). The fresh 5001/5018 on reconnect
      // repopulates the live creature set. attackTemplate / eatTemplate /
      // cook knowledge / bag items are stable and safe to restore.
      if (Array.isArray(data.attackTemplate) && data.attackTemplate.length) {
        const restored = data.attackTemplate
          .filter((e) => e && Number.isFinite(e.f) && typeof e.raw === 'string')
          .map((e) => ({ f: e.f, raw: Buffer.from(e.raw, 'hex') }));
        if (isValidCaptureTemplate(restored)) {
          attackTemplate = restored;
          attackTemplateAt = Number(data.attackTemplateAt) || Date.now();
        } else {
          attackTemplate = null;
          attackTemplateAt = 0;
          log('[decoder] ignored invalid saved attack template (missing posInList/playGUID)');
        }
      }
      if (Array.isArray(data.toolSwingTemplates)) {
        for (const t of data.toolSwingTemplates) {
          if (!t || (t.kind !== 'chop' && t.kind !== 'mine') || !Number.isFinite(t.f2) || !Array.isArray(t.f14Offsets)) continue;
          const clean = learnedSwingTemplates.findIndex((x) => x.kind === t.kind && x.f2 === t.f2 && x.isShovel === !!t.isShovel);
          if (clean >= 0) learnedSwingTemplates[clean] = { ...t, isShovel: !!t.isShovel };
          else learnedSwingTemplates.push({ ...t, isShovel: !!t.isShovel });
        }
      }
      if (data.dailyStateCache && typeof data.dailyStateCache === 'object') {
        const dc = data.dailyStateCache;
        if (Array.isArray(dc.codex) && dc.codex.length) {
          dailyCodexCache.clear();
          for (const pair of dc.codex) {
            if (Array.isArray(pair) && Array.isArray(pair[1])) dailyCodexCache.set(Number(pair[0]), new Map(pair[1]));
          }
        }
        if (dc.express && Number.isFinite(Number(dc.express.level))) {
          dailyExpressCache = { level: Number(dc.express.level), claimed: new Set(Array.isArray(dc.express.claimed) ? dc.express.claimed : []), at: Date.now() };
        }
        if (Number.isFinite(Number(dc.chefLevel))) dailyChefLevelCache = Number(dc.chefLevel) || 0;
      }
      if (Array.isArray(data.savedTpPoints)) {
        savedTpPoints = data.savedTpPoints.filter((p) => p && p.id && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.z))).slice(0, 100).map((p) => ({
          id: String(p.id), label: String(p.label || '点位').slice(0, 40), x: Number(p.x), y: Number(p.y) || 0, z: Number(p.z),
          sceneId: Number.isFinite(Number(p.sceneId)) ? Number(p.sceneId) : null, sceneConfigId: Number.isFinite(Number(p.sceneConfigId)) ? Number(p.sceneConfigId) : null, createdAt: Number(p.createdAt) || 0,
        }));
      }
      if (Array.isArray(data.tpTaskCache)) {
        taskTargets.clear();
        for (const t of data.tpTaskCache) {
          if (t && Number(t.taskId) > 0) taskTargets.set(Number(t.taskId), { taskId: Number(t.taskId), npcIds: Array.isArray(t.npcIds) ? t.npcIds.map(Number).filter(Boolean) : [], positions: Array.isArray(t.positions) ? t.positions.filter((x) => x && Number.isFinite(Number(x.x)) && Number.isFinite(Number(x.z))) : [], at: Number(t.at) || Date.now() });
        }
      }
      if (data.tpTrackingCache && Array.isArray(data.tpTrackingCache.entries)) {
        trackingMap.clear();
        for (const e of data.tpTrackingCache.entries) { if (e && e.id) trackingMap.set(e.trackType + ':' + e.id + ':' + e.sourceType, { ...e, seq: ++trackingSeq }); }
        curTrackType = Number(data.tpTrackingCache.curTrackType) || curTrackType;
      }
      if (Array.isArray(data.npcNodeCache) && radarNpcNodes.size === 0) {
        for (const n of data.npcNodeCache) {
          if (n && n.guid && Number(n.configId) > 0) radarNpcNodes.set(String(n.guid), { guid: String(n.guid), configId: Number(n.configId), x: Number.isFinite(Number(n.x)) ? Number(n.x) : null, y: Number(n.y) || 0, z: Number.isFinite(Number(n.z)) ? Number(n.z) : null, lastSeen: Date.now() });
        }
      }
      if (data.collectGroups && typeof data.collectGroups === 'object') {
        for (const gk of ['stamina', 'noStamina']) {
          const src = data.collectGroups[gk];
          if (!src || typeof src !== 'object') continue;
          if (Number.isFinite(Number(src.rangeM))) collectGroups[gk].rangeM = Number(src.rangeM);
          if (Number.isFinite(Number(src.gatherRangeM))) { let gv = Number(src.gatherRangeM); if (gv === 6.5) gv = 4; collectGroups[gk].gatherRangeM = gv; }
          if (typeof src.batch990 === 'boolean') collectGroups[gk].batch990 = src.batch990;
          if (typeof src.teleport === 'boolean') collectGroups[gk].teleport = src.teleport;
        }
      }
      if (typeof data.gatherTemplateLearn === 'boolean') gatherTemplateLearn = data.gatherTemplateLearn;
      if (Array.isArray(data.meteoritePitsCache)) {
        meteoritePits.clear();
        for (const p of data.meteoritePitsCache.slice(0, 200)) {
          if (p && p.guid != null && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.z))) meteoritePits.set(String(p.guid), { guid: String(p.guid), x: Number(p.x), y: Number(p.y) || 0, z: Number(p.z), sceneId: p.sceneId !== undefined ? p.sceneId : null });
        }
        if (data.meteoritePitsSceneId !== undefined && data.meteoritePitsSceneId !== null) meteoritePitsSceneId = Number(data.meteoritePitsSceneId);
      }
      if (Array.isArray(data.chopFilterIds)) chopFilterIds = data.chopFilterIds.map(Number).filter((x) => Number.isFinite(x) && x > 0).slice(0, 200);
      if (Array.isArray(data.waterFilterIds)) waterFilterIds = data.waterFilterIds.map(Number).filter((x) => Number.isFinite(x) && x > 0).slice(0, 200);
      if (Number.isInteger(data.eatCmd)) eatCmd = data.eatCmd;
      if (typeof data.eatTemplate === 'string' && data.eatTemplate.length >= 2) eatTemplate = Buffer.from(data.eatTemplate, 'hex');
      if (data.autoEatFood && typeof data.autoEatFood === 'object') autoEat.food = data.autoEatFood;
      if (Array.isArray(data.bagItems)) {
        const ownerUid = Number(data.bagOwnerUid);
        const ownerMismatch = Number.isFinite(ownerUid) && ownerUid > 0 && playerUid !== null && ownerUid !== Number(playerUid);
        if (!ownerMismatch) {
          let bagRows = data.bagItems.filter((it) => it && typeof it.guid === 'string' && Number.isFinite(Number(it.configId)));
          // Legacy cache (no bagOwnerUid / per-item uid): if two accounts got
          // mixed into the saved bag, tools exist in duplicate stacks spaced
          // far apart in time. Keep only items belonging to the newest
          // account (from the newest tool stack onward).
          const legacy = !(Number.isFinite(ownerUid) && ownerUid > 0)
            && bagRows.some((it) => it.uid === undefined || it.uid === null);
          if (legacy) {
            const toolCfg = new Set([20001, 20003, 20004, 20005, 20006, 20012, 20014, 20015, 21500, 21501, 21502, 21503, 21504, 21505, 21506]);
            const toolsByCfg = new Map();
            for (const it of bagRows) {
              const cfg = Number(it.configId);
              if (!toolCfg.has(cfg)) continue;
              const at = Number(it.at) || 0;
              if (!toolsByCfg.has(cfg)) toolsByCfg.set(cfg, []);
              toolsByCfg.get(cfg).push({ guid: it.guid, at });
            }
            const newToolAts = [];
            for (const rows of toolsByCfg.values()) {
              if (rows.length < 2) continue;
              rows.sort((a, b) => b.at - a.at);
              const newest = rows[0].at;
              const oldest = rows[rows.length - 1].at;
              if (newest - oldest > 30 * 60 * 1000) newToolAts.push(newest);
            }
            if (newToolAts.length) {
              const cutoff = Math.min(...newToolAts) - 60 * 1000;
              const before = bagRows.length;
              bagRows = bagRows.filter((it) => (Number(it.at) || 0) >= cutoff);
              dlog('session', `legacy bag cache: dropped ${before - bagRows.length} stale item(s) from previous account`, {
                before, after: bagRows.length, cutoff,
              }, 'warn');
            }
          }
          for (const it of bagRows) {
            if (it.uid !== undefined && it.uid !== null && playerUid !== null && Number(it.uid) !== Number(playerUid)) continue;
            const count = Number(it.count) || 0;
            if (count > 0) {
              const sp = it.sellPrice === null || it.sellPrice === undefined ? null : Number(it.sellPrice);
              itemBag.set(it.guid, {
                guid: it.guid,
                configId: Number(it.configId),
                count,
                at: Number(it.at) || 0,
                uid: (it.uid !== undefined && it.uid !== null) ? Number(it.uid) : playerUid,
                colorVariantId: Number(it.colorVariantId) || 0,
                starLevel: Number(it.starLevel) || 0,
                sellPrice: Number.isFinite(sp) ? sp : null,
                isTakeOn: it.isTakeOn === true,
              });
            }
          }
        }
      }
      if (Number.isFinite(Number(data.autoSellNpcConfigId)) && Number(data.autoSellNpcConfigId) > 0) {
        autoSell.learnedNpcConfigId = Math.floor(Number(data.autoSellNpcConfigId));
      }
      if (typeof data.autoSellPeriodicEnabled === 'boolean') autoSellPeriodic.enabled = data.autoSellPeriodicEnabled;
      if (Number.isFinite(Number(data.autoSellPeriodicHours))) {
        autoSellPeriodic.hours = Math.max(1, Math.min(10, Math.round(Number(data.autoSellPeriodicHours))));
      }
      if (Number.isFinite(Number(data.autoSellPeriodicNextAt)) && Number(data.autoSellPeriodicNextAt) > 0) {
        autoSellPeriodic.nextAt = Number(data.autoSellPeriodicNextAt);
      }
      if (Number.isFinite(Number(data.autoSellPeriodicLastRunAt)) && Number(data.autoSellPeriodicLastRunAt) > 0) {
        autoSellPeriodic.lastRunAt = Number(data.autoSellPeriodicLastRunAt);
      }
      if (typeof data.autoSellPeriodicLastError === 'string') autoSellPeriodic.lastError = data.autoSellPeriodicLastError;
      if (autoSellPeriodic.enabled && !autoSellPeriodic.nextAt) {
        autoSellPeriodic.nextAt = Date.now() + autoSellPeriodicDelay();
      }
      if (Number.isFinite(Number(data.autoSellNpcsSceneId)) && semantic.sceneId !== null
          && Number(data.autoSellNpcsSceneId) === Number(semantic.sceneId) && Array.isArray(data.autoSellNpcs)) {
        for (const entry of data.autoSellNpcs) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const npcId = Number(entry[0]);
          if (!Number.isFinite(npcId)) continue;
          const prices = new Map();
          for (const pair of (Array.isArray(entry[1]) ? entry[1] : [])) {
            if (!Array.isArray(pair) || pair.length < 1) continue;
            const cfg = Number(pair[0]);
            if (Number.isFinite(cfg)) prices.set(cfg, Number(pair[1]) || 0);
          }
          sellNpcs.set(npcId, prices);
          sellNpcsSceneId = semantic.sceneId;
        }
      }
      if (Array.isArray(data.quickFoodSlots)) {
        for (const slot of data.quickFoodSlots) {
          if (!Array.isArray(slot) || slot.length < 2) continue;
          const idx = Number(slot[0]);
          const guid = String(slot[1] || '');
          if (Number.isFinite(idx) && /^\d+$/.test(guid)) {
            quickFoodSlots.set(idx, { guid, at: Number(slot[2]) || 0 });
          }
        }
      }
      if (data.autoCaptureEnabled === true) autoCapture.enabled = true;
      // G.9 legacy migration: released key autoCaptureSkipOneStar skipped rarity 1
      // (normal quality), which is exactly skipCommon. Explicit new key wins.
      if (typeof data.autoCaptureSkipCommon === 'boolean') autoCapture.skipCommon = data.autoCaptureSkipCommon;
      else if (typeof data.autoCaptureSkipOneStar === 'boolean') autoCapture.skipCommon = data.autoCaptureSkipOneStar;
      if (Number.isFinite(data.autoCaptureIntervalMs)) {
        const loadedInterval = Math.round(data.autoCaptureIntervalMs);
        // Migrate the old 250 ms floor to the new fastest default.
        autoCapture.intervalMs = Math.max(50, Math.min(15000, loadedInterval === 250 ? 50 : loadedInterval));
      }
      if (data.autoEatEnabled === true) autoEat.enabled = true;
      if (Number.isFinite(Number(data.autoEatThreshold))) autoEat.threshold = Math.max(0, Math.min(50, Number(data.autoEatThreshold)));
      if (typeof data.autoEatUseGoldFood === 'boolean') autoEat.useGoldFood = data.autoEatUseGoldFood;
      if (typeof data.autoEatUseEdibleIngredients === 'boolean') autoEat.useEdibleIngredients = data.autoEatUseEdibleIngredients;
      if (typeof data.autoEatFixedMode === 'boolean') autoEat.fixedMode = data.autoEatFixedMode;
      if (Number.isInteger(Number(data.autoEatFixedConfigId)) && Number(data.autoEatFixedConfigId) > 0) autoEat.fixedConfigId = Number(data.autoEatFixedConfigId);
      if (data.autoCookEnabled === true) autoCook.enabled = true;
      if (Number.isFinite(Number(data.autoCookIntervalMs))) {
        autoCook.intervalMs = Math.max(200, Math.min(15000, Math.round(Number(data.autoCookIntervalMs))));
      }
      if (data.autoCook && typeof data.autoCook === 'object') {
        const c = data.autoCook;
        if (Number.isInteger(c.cmd) && c.cmd > 0 && c.cmd <= 65535) autoCook.cmd = c.cmd;
        if (Number.isInteger(c.responseCmd) && c.responseCmd > 0 && c.responseCmd <= 65535) autoCook.responseCmd = c.responseCmd;
        if (Number.isInteger(c.recipeId) && c.recipeId > 0) autoCook.recipeId = c.recipeId;
        if (Number.isInteger(c.selectedRecipeId) && c.selectedRecipeId > 0) autoCook.selectedRecipeId = c.selectedRecipeId;
        if (typeof c.stoveGuid === 'string' && /^\d+$/.test(c.stoveGuid) && /^[1-9]/.test(c.stoveGuid)) autoCook.stoveGuid = c.stoveGuid;
        if (Number.isInteger(c.sceneId) && c.sceneId > 0) autoCook.sceneId = c.sceneId;
        if (c.stovePos && typeof c.stovePos === 'object'
            && Number.isFinite(Number(c.stovePos.x)) && Number.isFinite(Number(c.stovePos.z))) {
          autoCook.stovePos = { x: Number(c.stovePos.x), y: Number(c.stovePos.y) || 0, z: Number(c.stovePos.z) };
        }
        autoCook.keepRareSpecies = c.keepRareSpecies === true;
        autoCook.keepStar3 = c.keepStar3 === true;
        if (Array.isArray(c.keepConfigIds)) autoCook.keepConfigIds = c.keepConfigIds.map(Number).filter((n) => Number.isFinite(n) && n > 0);
        autoCook.isFreeMode = c.isFreeMode === true;
        autoCook.hadFreeModeField = c.hadFreeModeField === true;
        autoCook.mode = c.mode === 'single' ? 'single' : 'batch';
        autoCook.wireStyle = c.wireStyle === 'direct' ? 'direct' : (autoCook.mode === 'single' ? 'flat' : 'grouped');
        if (Number.isInteger(c.outputConfigId) && c.outputConfigId > 0) autoCook.outputConfigId = c.outputConfigId;
        if (Number.isFinite(Number(c.outputCount))) autoCook.outputCount = Math.max(0, Math.floor(Number(c.outputCount)));
        if (typeof c.templateHex === 'string' && /^[0-9a-f]+$/i.test(c.templateHex)) autoCook.templateHex = c.templateHex;
        if (Number.isFinite(Number(c.learnedAt))) autoCook.learnedAt = Number(c.learnedAt) || 0;
        if (typeof c.learnedFrom === 'string') autoCook.learnedFrom = c.learnedFrom;
        if (c.lastResult && typeof c.lastResult === 'object') autoCook.lastResult = c.lastResult;
        const cleanIng = (ing) => {
          if (!ing || typeof ing.guid !== 'string' || !/^\d+$/.test(ing.guid)) return null;
          const count = Math.floor(Number(ing.count));
          if (!Number.isFinite(count) || count <= 0) return null;
          const cfg = ing.configId === null || ing.configId === undefined ? null : Number(ing.configId);
          return { guid: ing.guid, count, configId: Number.isFinite(cfg) ? cfg : null };
        };
        if (Array.isArray(c.groups) && c.groups.length) {
          autoCook.groups = [];
          for (const g of c.groups) {
            if (!Array.isArray(g)) continue;
            const clean = g.map(cleanIng).filter(Boolean);
            if (clean.length) autoCook.groups.push(clean);
          }
          autoCook.ingredients = autoCook.groups.flat();
        } else if (Array.isArray(c.ingredients)) {
          autoCook.ingredients = c.ingredients.map(cleanIng).filter(Boolean);
          if (!c.mode && autoCook.ingredients.length) autoCook.mode = 'single';
          autoCook.groups = autoCook.ingredients.length ? [autoCook.ingredients] : [];
        } else {
          autoCook.ingredients = [];
          autoCook.groups = [];
        }
        if (autoCook.cmd === null || autoCook.recipeId === null
            || autoCook.stoveGuid === null || !autoCook.ingredients.length) {
          autoCook.cmd = null;
          autoCook.recipeId = null;
          autoCook.stoveGuid = null;
          autoCook.ingredients = [];
          autoCook.groups = [];
          autoCook.outputConfigId = null;
          autoCook.outputCount = 0;
        }
      }
      // Cooked meal config is authoritative for auto-eat too.
      if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
        if (!autoEat.food || Number(autoEat.food.configId) !== Number(autoCook.outputConfigId)) {
          autoEat.food = { ...(autoEat.food || {}), guid: null, configId: Number(autoCook.outputConfigId) };
        }
      }
      if (data.autoRefreshEnabled === false) autoRefresh.enabled = false;
      if (data.autoRefreshMode === 'resync' || data.autoRefreshMode === 'switch') {
        // Default to no-loading-screen same-scene resync on startup; the
        // 10030 round-trip switch mode is still selectable in the UI for the
        // current session, but a stale persisted "switch" must not cause
        // loading screens after a restart.
        autoRefresh.mode = 'resync';
      }
      if (Number.isFinite(Number(data.autoRefreshDelayMs))) {
        autoRefresh.delayMs = Math.max(500, Math.min(15000, Math.round(Number(data.autoRefreshDelayMs))));
      }
      // Same-scene 5026 resync is the fastest way to discover new creatures
      // without a loading screen/switch, so it is active whenever auto capture
      // is on. It supersedes the slower auto-refresh cycle below.
      if (data.rapidSyncEnabled === true || autoCapture.enabled) rapidSync.enabled = true;
      if (Number.isFinite(Number(data.rapidSyncIntervalMs))) {
        rapidSync.intervalMs = Math.max(0, Math.min(5000, Math.round(Number(data.rapidSyncIntervalMs))));
      }
      if (data.debugEnabled === true) debugInfo.enabled = true;
      if (data.debugTracePackets === true) debugInfo.tracePackets = true;
      if (rapidSync.enabled) {
        // Rapid sync owns the scene; don't leave a stale auto-refresh phase.
        autoRefresh.enabled = false;
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.targetScene = null;
      }
      if (Array.isArray(data.refreshBodies)) {
        for (const entry of data.refreshBodies) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const sceneId = Number(entry[0]);
          const hex = String(entry[1] || '');
          if (Number.isFinite(sceneId) && /^[0-9a-f]+$/i.test(hex)) {
            refreshBodies.set(sceneId, Buffer.from(hex, 'hex'));
          }
        }
      }
      if (Array.isArray(data.fastTravel)) {
        for (const p of data.fastTravel) {
          if (!p || !Number.isFinite(Number(p.pointId)) || typeof p.bodyHex !== 'string') continue;
          if (!/^[0-9a-f]+$/i.test(p.bodyHex)) continue;
          const key = Number(p.pointId);
          const rec = fastTravel.points.get(key) || {
            pointId: key, pointGuid: null, label: '', sceneId: null, count: 0, lastAt: 0,
            bodyHex: p.bodyHex,
          };
          if (p.pointGuid !== undefined && p.pointGuid !== null) rec.pointGuid = String(p.pointGuid);
          if (typeof p.label === 'string') rec.label = p.label.slice(0, 40);
          if (p.sceneId !== null && p.sceneId !== undefined && Number.isFinite(Number(p.sceneId))) rec.sceneId = Number(p.sceneId);
          rec.count = Math.max(rec.count, Number(p.count) || 0);
          rec.lastAt = Math.max(rec.lastAt, Number(p.lastAt) || 0);
          rec.bodyHex = p.bodyHex;
          fastTravel.points.set(key, rec);
        }
      }
      if (data.mushroomGather && typeof data.mushroomGather === 'object') {
          const mg = data.mushroomGather;
          if (typeof mg.enabled === 'boolean') mushroomGather.enabled = mg.enabled;
          if (typeof mg.includeMushrooms === 'boolean') mushroomGather.includeMushrooms = mg.includeMushrooms;
          if (typeof mg.includeWeeds === 'boolean') mushroomGather.includeWeeds = mg.includeWeeds;
          if (typeof mg.teleport === 'boolean') mushroomGather.teleport = mg.teleport;
              if (typeof mg.batch990 === 'boolean') mushroomGather.batch990 = mg.batch990;
          if (Number.isFinite(Number(mg.rangeM))) mushroomGather.rangeM = Math.max(1, Math.min(500, Number(mg.rangeM)));
          if (Number.isFinite(Number(mg.standoffM))) mushroomGather.standoffM = Math.max(0.8, Math.min(4, Number(mg.standoffM)));
        }
if (data.lootPickup && typeof data.lootPickup === 'object') {
          const lp = data.lootPickup;
          if (typeof lp.enabled === 'boolean') lootPickup.enabled = lp.enabled;
          if (typeof lp.teleport === 'boolean') lootPickup.teleport = lp.teleport;
          if (typeof lp.ignoreDropped === 'boolean') lootPickup.ignoreDropped = lp.ignoreDropped;
          if (Number.isFinite(Number(lp.rangeM))) lootPickup.rangeM = Math.max(1, Math.min(500, Number(lp.rangeM)));
          if (Number.isFinite(Number(lp.gatherRangeM))) lootPickup.gatherRangeM = Math.max(2, Math.min(15, Number(lp.gatherRangeM)));
          if (typeof lp.filterText === 'string') lootPickup.filterText = lp.filterText.slice(0, 200);
          if (typeof lp.batch990 === 'boolean') lootPickup.batch990 = lp.batch990;
        }
        if (data.multiGuard && typeof data.multiGuard === 'object') {
          if (typeof data.multiGuard.enabled === 'boolean') multiGuard.enabled = data.multiGuard.enabled;
          if (Number.isFinite(Number(data.multiGuard.radiusM))) multiGuard.radiusM = Math.max(0, Math.min(200, Number(data.multiGuard.radiusM)));
        }
        if (data.shellGather && typeof data.shellGather === 'object') {
          const sg = data.shellGather;
          if (typeof sg.enabled === 'boolean') shellGather.enabled = sg.enabled;
          if (typeof sg.includeShells === 'boolean') shellGather.includeShells = sg.includeShells;
          if (typeof sg.includeCorals === 'boolean') shellGather.includeCorals = sg.includeCorals;
          if (typeof sg.teleport === 'boolean') shellGather.teleport = sg.teleport;
          if (typeof sg.catchSea === 'boolean') shellGather.catchSea = sg.catchSea;
          if (Number.isFinite(Number(sg.rangeM))) shellGather.rangeM = Math.max(1, Math.min(500, Number(sg.rangeM)));
          if (Number.isFinite(Number(sg.standoffM))) shellGather.standoffM = Math.max(0.8, Math.min(4, Number(sg.standoffM)));
        }
        if (data.snowdriftGather && typeof data.snowdriftGather === 'object') {
          const sd = data.snowdriftGather;
          if (typeof sd.enabled === 'boolean') snowdriftGather.enabled = sd.enabled;
          if (typeof sd.teleport === 'boolean') snowdriftGather.teleport = sd.teleport;
          if (Number.isFinite(Number(sd.rangeM))) snowdriftGather.rangeM = Math.max(1, Math.min(500, Number(sd.rangeM)));
          if (Number.isFinite(Number(sd.standoffM))) snowdriftGather.standoffM = Math.max(0.8, Math.min(4, Number(sd.standoffM)));
          if (Number.isFinite(Number(sd.gatherRangeM))) snowdriftGather.gatherRangeM = Math.max(2, Math.min(15, Number(sd.gatherRangeM)));
        }
        if (data.autoGather && typeof data.autoGather === 'object') {
        const g = data.autoGather;
        if (typeof g.enabled === 'boolean') autoGather.enabled = g.enabled;
        for (const k of ['drops', 'shells', 'trees', 'plants', 'minerals', 'chests']) {
          if (typeof g[k] === 'boolean') autoGather[k] = g[k];
        }
        if (Number.isFinite(Number(g.rangeM))) autoGather.rangeM = Math.max(0, Math.min(500, Number(g.rangeM)));
        if (Number.isFinite(Number(g.swingMs))) autoGather.swingMs = Math.max(120, Math.min(2000, Number(g.swingMs)));
        if (Number.isFinite(Number(g.paceMs))) autoGather.paceMs = Math.max(0, Math.min(1500, Number(g.paceMs)));
        for (const k of ['picked', 'chopped', 'harvested', 'failed', 'attempts']) {
          if (Number.isFinite(Number(g[k]))) autoGather[k] = Number(g[k]);
        }
        const addAction = (category, t) => {
          if (!category || !Number.isFinite(Number(t.cmd)) || typeof t.bodyHex !== 'string') return;
          if (!/^[0-9a-f]+$/i.test(t.bodyHex)) return;
          const cmd = Number(t.cmd);
          let sig = t.sig && typeof t.sig === 'object' ? {
            slot: Number(t.sig.slot), tag: Number(t.sig.tag), check: String(t.sig.check),
          } : null;
          if (cmd === 992 && !sig) {
            const parsed = parseDeep(Buffer.from(t.bodyHex, 'hex'));
            const slot = numOf(pfield(parsed, 2));
            const tag = numOf(pfield(parsed, 3));
            const check = varintBigOf(pfield(parsed, 5));
            if (slot === null || tag === null || check === null) return;
            sig = { slot, tag, check: check.toString() };
          }
          const key = category + ':' + (cmd === 992 ? `992|${sig.slot}|${sig.tag}|${sig.check}` : String(cmd));
          const list = autoGather.actions.get(category) || [];
          if (!list.some((x) => x.key === key)) {
            list.push({
              key, cmd, category, sig, bodyHex: t.bodyHex,
              targetGuid: t.targetGuid != null ? String(t.targetGuid) : null,
              at: Number(t.at) || 0, wins: Number(t.wins) || 0, losses: Number(t.losses) || 0,
            });
            autoGather.actions.set(category, list);
          }
        };
        if (Array.isArray(g.actions)) {
          for (const grp of g.actions) {
            if (!grp || !Array.isArray(grp.list)) continue;
            for (const t of grp.list) addAction(grp.category, t);
          }
        }
        if (Array.isArray(g.templates)) { // migration from v2 state
          // v2 only actually replayed 992 for trees/ores/chests. Its "plant"
          // and "drop" 992 templates were accidental (often watering-can
          // interactions), so do not promote them to harvest actions.
          for (const t of g.templates) {
            if (!t) continue;
            const category = t.category || 'unknown';
            if (category === 'plant' || category === 'drop' || category === 'shell') continue;
            addAction(category, t);
          }
        }
        if (Array.isArray(g.verbatim)) {
          for (const [guid, hex] of g.verbatim) {
            if (guid != null && typeof hex === 'string' && /^[0-9a-f]+$/i.test(hex)) {
              autoGather.verbatim.set(String(guid), hex);
            }
          }
        }
      }
      if (data.autoWater && typeof data.autoWater === 'object') {
        const w = data.autoWater;
        if (typeof w.enabled === 'boolean') autoWater.enabled = w.enabled;
        if (Number.isFinite(Number(w.rangeM))) autoWater.rangeM = Math.max(1, Math.min(300, Number(w.rangeM)));
        if (Number.isFinite(Number(w.gatherRangeM))) autoWater.gatherRangeM = Math.max(1.5, Math.min(8, Number(w.gatherRangeM)));
        if (typeof w.teleport === 'boolean') autoWater.teleport = w.teleport;
        if (Number.isFinite(Number(w.teleports))) autoWater.teleports = Number(w.teleports) || 0;
        if (Number.isFinite(Number(w.batch))) autoWater.batch = Math.max(1, Math.min(6, Number(w.batch)));
        if (Number.isFinite(Number(w.intervalMs))) autoWater.intervalMs = Math.max(120, Math.min(5000, Number(w.intervalMs)));
        if (typeof w.itemGuid === 'string' && /^\d+$/.test(w.itemGuid)) autoWater.itemGuid = w.itemGuid;
        if (Number.isFinite(Number(w.itemNum))) autoWater.itemNum = Number(w.itemNum);
        if (Number.isFinite(Number(w.itemF3))) autoWater.itemF3 = Number(w.itemF3);
        if (autoWater.itemF3 === undefined) autoWater.itemF3 = 2;
        if (Number.isFinite(Number(w.learnedAt))) autoWater.learnedAt = Number(w.learnedAt);
        if (Number.isFinite(Number(w.watered))) autoWater.watered = Number(w.watered);
        if (typeof w.pickEnabled === 'boolean') autoWater.pickEnabled = w.pickEnabled;
        if (typeof w.pickSkipHybrid === 'boolean') autoWater.pickSkipHybrid = w.pickSkipHybrid;
        if (Number.isFinite(Number(w.pickedFlowers))) autoWater.pickedFlowers = Number(w.pickedFlowers) || 0;
        if (Number.isFinite(Number(w.failed))) autoWater.failed = Number(w.failed);
      }
      if (data.autoCaptureGovernor && typeof data.autoCaptureGovernor === 'object') {
        const gv = data.autoCaptureGovernor;
        // 起始间隔固定从初始 0ms 起步（不恢复上次会话遗留的退避间隔，用户手动设置仍可生效）。
        autoCapture.governorMs = 0;
        if (Number.isFinite(Number(gv.depth))) autoCapture.depth = Math.max(1, Math.min(autoCapture.maxDepth, Number(gv.depth)));
        if (['nearest', 'fishking', 'shiny', 'rarest', 'unseen'].includes(gv.priority)) autoCapture.priority = gv.priority;
        if (typeof gv.skipShiny === 'boolean') autoCapture.skipShiny = gv.skipShiny;
        if (typeof gv.onlyShiny === 'boolean') autoCapture.onlyShiny = gv.onlyShiny;
        if (typeof gv.autoToolMatch === 'boolean') autoCapture.autoToolMatch = gv.autoToolMatch;
        if (typeof gv.autoEquipTool === 'boolean') autoCapture.autoEquipTool = gv.autoEquipTool;
      }
      if (Array.isArray(data.bagProtectedConfigIds)) {
        for (const v of data.bagProtectedConfigIds.slice(0, 2000)) { const n = Number(v); if (Number.isInteger(n) && n > 0) bagProtectedCfgIds.add(n); }
      }
      if (Array.isArray(data.bagProtectedGuids)) {
        for (const v of data.bagProtectedGuids.slice(0, 2000)) { const s = String(v); if (/^\d+$/.test(s) && s !== '0') bagProtectedGuids.add(s); }
      }
      if (Array.isArray(data.captureLog)) {
        for (const r of data.captureLog.slice(-100)) {
          if (!r || typeof r !== 'object' || !Number.isFinite(Number(r.at))) continue;
          const clean = Object.assign({}, r);
          clean.at = Number(clean.at);
          captureLog.push(clean);
        }
        while (captureLog.length > 100) captureLog.shift();
      }
      if (data.captureCollection && typeof data.captureCollection === 'object') {
        const cc = data.captureCollection;
        if (Number.isFinite(Number(cc.totalCaught))) collection.totalCaught = Math.max(0, Math.floor(Number(cc.totalCaught)));
        if (Number.isFinite(Number(cc.shinyCount))) collection.shinyCount = Math.max(0, Math.floor(Number(cc.shinyCount)));
        if (Number.isFinite(Number(cc.fishKingCount))) collection.fishKingCount = Math.max(0, Math.floor(Number(cc.fishKingCount)));
        if (Array.isArray(cc.species)) {
          for (const key of cc.species) {
            if (key !== null && key !== undefined && String(key).length <= 32) collection.species.add(String(key));
          }
        }
      }
      if (Number.isFinite(data.auxSceneId)) auxSceneId = data.auxSceneId;
      if (Number.isFinite(data.lastCreatureSceneId)) lastCreatureSceneId = data.lastCreatureSceneId;
      else if (Number.isFinite(semantic.sceneId) && (sceneEntities > 500 || creatures.size > 0)) {
        lastCreatureSceneId = semantic.sceneId;
      }
      // Repair corrupted refresh bodies: two scene ids must not share the same
      // cmd 902 enter body. Older builds could pair a stale real 902 body with
      // a hidden resync 5001, which made switch-refresh send the current
      // scene's body (server rejects with 903 retcode 582).
      let repairedCache = false;
      const byBodyHex = new Map();
      for (const [id, body] of [...refreshBodies.entries()]) {
        const hex = body.toString('hex');
        if (!byBodyHex.has(hex)) byBodyHex.set(hex, []);
        byBodyHex.get(hex).push(id);
      }
      for (const ids of byBodyHex.values()) {
        if (ids.length <= 1) continue;
        let keep = ids[0];
        if (semantic.sceneId !== null && ids.includes(Number(semantic.sceneId))) keep = Number(semantic.sceneId);
        else if (lastCreatureSceneId !== null && ids.includes(lastCreatureSceneId)) keep = lastCreatureSceneId;
        else if (ids.includes(10030)) keep = 10030;
        for (const id of ids) if (id !== keep) { refreshBodies.delete(id); repairedCache = true; }
      }
      const targetBody = lastCreatureSceneId !== null ? refreshBodies.get(lastCreatureSceneId) : null;
      const targetHex = targetBody ? targetBody.toString('hex') : null;
      const auxBody = refreshBodies.get(auxSceneId);
      if (auxSceneId === lastCreatureSceneId || !auxBody || (targetHex !== null && auxBody.toString('hex') === targetHex)) {
        const candidate = [...refreshBodies.entries()].find(([id, body]) => id !== lastCreatureSceneId
          && (targetHex === null || body.toString('hex') !== targetHex));
        if (candidate && candidate[0] !== auxSceneId) { auxSceneId = candidate[0]; repairedCache = true; }
      }
      if (repairedCache) {
        stateDirty = true;
        pushEvent('refresh', `repaired scene refresh cache: target=${lastCreatureSceneId} aux=${auxSceneId} scenes=${[...refreshBodies.keys()].join(',')}`);
      }
      if (data.headState && Number.isFinite(data.headState.rpcId)) {
        headState = {
          clientSequenceId: Number(data.headState.clientSequenceId) || 0,
          rpcId: Number(data.headState.rpcId) || 0,
        };
      }
    } catch { /* first run / corrupt cache */ }
  };
  loadState();
  // Auto gather / auto water are not part of the dashboard anymore. Keep the
  // engines dormant regardless of what an older state-cache.json saved.
  autoGather.enabled = false;
  autoGather.pending = null;
  autoWater.enabled = false;
  autoWater.pending = null;
  // Auto scene refresh is only hidden in the dashboard: its saved enabled
  // state and functionality stay intact.
  const seedFile = path.join(HEREDIR, '..', 'bag-seed.json');
  if (itemBag.size === 0) {
    try {
      const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
      const arr = Array.isArray(seed) ? seed : (Array.isArray(seed?.items) ? seed.items : []);
      for (const it of arr) {
        if (!it || typeof it.guid !== 'string' || !Number.isFinite(Number(it.configId))) continue;
        const count = Number(it.count) || 1;
        itemBag.set(it.guid, {
          guid: it.guid,
          configId: Number(it.configId),
          count,
          at: Number(it.at) || Date.now(),
        });
      }
    } catch { /* optional */ }
  }

  // ---- protocol tool jobs: full-map tree chop & ore mining -----------------
  // Ported from yoko008/petit-pro work/net/{chop,mining,posync}.py + console
  // chop_ops/mining_ops: 0x0096 stand report, 0x007d axe/pickaxe/shovel,
  // 0x038d drop + 0x03af pickup, 0x1399/5017 removal, 0x1398/5016 updates.
  // ---- Tool jobs: tree chop / ore mining (protocol-only) -------------------
  // Design follows Photon (xLua) verified behaviour where applicable:
  //   * default local-range selection around the REAL player position (no
  //     cross-map position spoofing; Manhattan <= rangeM, default 6.8m within
  //     the server's ~7.6m Manhattan tree-chop range threshold);
  //   * swing templates learned from real manual cmd 125 tool swings (f2/f16
  //     differ by client/tool version on CN; built-in default measured live:
  //     f2=1960, f16=2333, 4xf14 + 21xf15 cells), plus optional position-report
  //     teleport (0x0096) kept as an explicit opt-in switch;
  //   * job acks/evidence isolated from autoCapture and star events.
  const TOOL_AXE = 796;
  const TOOL_SHOVEL = 5628;
  const ORE_CONFIG_IDS = new Set(Array.from({ length: 11 }, (_, i) => 39000 + i));
  const float32LE = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(Number(v) || 0, 0); return b; };
  const cellForLanding = (x, z) => {
    // Exact inverse of plane101 cell-center world mapping: ToPos cell = floor(x/0.3 + sceneGridOrigin.x).
    return [Math.floor(Number(x) / 0.3 + sceneGridOrigin.x), Math.floor(Number(z) / 0.3 + sceneGridOrigin.z), 1];
  };
  const manhattanFrom = (node, p) => (node && p && node.x !== null && node.z !== null && p.x !== null && p.z !== null)
    ? Math.abs(Number(node.x) - Number(p.x)) + Math.abs(Number(node.z) - Number(p.z)) : Infinity;

  function isToolSwing125(parsed) {
    if (!Array.isArray(parsed) || !parsed.length) return false;
    let hasSpan = false, hasF16 = false;
    for (const e of parsed) {
      if (!e) continue;
      if (e.f === 4) hasSpan = true;
      if (e.f === 16) hasF16 = true;
    }
    return hasSpan || hasF16;
  }

  function makeBuiltinChopTemplate() {
    // Captured live CN client manual tree swing: f2=1960, f16=2333, 4 f14 + 21 f15 cells on a 5x5 step-2 grid.
    const primaryKeys = new Set(['0,0', '2,0', '-2,0', '0,2']);
    const f14Offsets = [], f15Offsets = [];
    for (const dz of [-4, -2, 0, 2, 4]) {
      for (const dx of [-4, -2, 0, 2, 4]) {
        (primaryKeys.has(dx + ',' + dz) ? f14Offsets : f15Offsets).push([dx, dz, 1]);
      }
    }
    return { kind: 'chop', isShovel: false, f2: 1960, f4: 8, f5: 2, f6: 8, f7: 2, f11: 1, f16: 2333, f14Offsets, f15Offsets, learnedAt: 0, builtin: true };
  }
  const builtinChopTemplate = makeBuiltinChopTemplate();

  function learnToolSwingTemplate(rawChunks) {
    try {
      const body = Buffer.concat(rawChunks.map((e) => Buffer.from(e.raw)));
      const root = parseDeep(body);
      const f2 = numOf(pfield(root, 2));
      const targetId = numOf(pfield(root, 3));
      if (f2 === null || f2 === undefined) return;
      const node = targetId !== null && targetId !== undefined ? gatherNodes.get(String(targetId)) : null;
      let kind = 'chop';
      if (node && node.category === 'mineral') kind = 'mine';
      else {
        const existing = learnedSwingTemplates.find((t) => t.f2 === f2);
        if (existing) kind = existing.kind;
      }
      const isShovel = !!(node && isShovelOre(node));
      const c14raw = [], c15raw = [];
      for (const e of pfields(root, 14)) {
        if (e.m) { const gx = numOf(pfield(e.m, 1)), gz = numOf(pfield(e.m, 2)); if (gx != null && gz != null) c14raw.push([gx, gz, numOf(pfield(e.m, 3), 1) || 1]); }
      }
      for (const e of pfields(root, 15)) {
        if (e.m) { const gx = numOf(pfield(e.m, 1)), gz = numOf(pfield(e.m, 2)); if (gx != null && gz != null) c15raw.push([gx, gz, numOf(pfield(e.m, 3), 1) || 1]); }
      }
      const all = [...c14raw, ...c15raw];
      const cg = all.length ? Math.round(all.reduce((sum, c) => sum + c[0], 0) / all.length) : 0;
      const cz = all.length ? Math.round(all.reduce((sum, c) => sum + c[1], 0) / all.length) : 0;
      const f14Offsets = c14raw.length ? c14raw.map((c) => [c[0] - cg, c[1] - cz, c[2]]) : [[0, 0, 1]];
      const f15Offsets = c15raw.map((c) => [c[0] - cg, c[1] - cz, c[2]]);
      const tpl = {
        kind, isShovel, f2,
        f4: numOf(pfield(root, 4)), f5: numOf(pfield(root, 5)), f6: numOf(pfield(root, 6)), f7: numOf(pfield(root, 7)),
        f11: numOf(pfield(root, 11)), f16: numOf(pfield(root, 16)),
        f14Offsets, f15Offsets, learnedAt: Date.now(), builtin: false,
      };
      const idx = learnedSwingTemplates.findIndex((t) => t.kind === kind && t.f2 === f2 && t.isShovel === isShovel);
      if (idx >= 0) learnedSwingTemplates[idx] = tpl; else learnedSwingTemplates.push(tpl);
      if (learnedSwingTemplates.length > 16) learnedSwingTemplates.splice(0, learnedSwingTemplates.length - 16);
      stateDirty = true;
      dlog('gather', 'learned ' + kind + ' swing template f2=' + f2 + ' cells=' + f14Offsets.length + '/' + f15Offsets.length + ' (target category=' + (node ? node.category : '?') + ')');
    } catch (err) {
      dlog('gather', 'failed to learn tool swing template: ' + (err && err.message));
    }
  }

  const pickSwingTemplate = () => builtinChopTemplate;

  const buildTemplateSwingBody = (tpl, target, anchor) => {
    const pg = playerGuid !== null ? playerGuid : 0n;
    const parts = [pbVarint(1, pg), pbVarint(2, tpl.f2), pbVarint(3, BigInt(String(target.guid)))];
    if (tpl.f4 != null) parts.push(pbVarint(4, tpl.f4));
    if (tpl.f5 != null) parts.push(pbVarint(5, tpl.f5));
    if (tpl.f6 != null) parts.push(pbVarint(6, tpl.f6));
    if (tpl.f7 != null) parts.push(pbVarint(7, tpl.f7));
    if (tpl.f11 != null) parts.push(pbVarint(11, tpl.f11));
    const center = cellForLanding(anchor.x, anchor.z);
    const cellMsg = (off) => pbMessage(14, [pbVarint(1, center[0] + off[0]), pbVarint(2, center[1] + off[1]), pbVarint(3, off[2] || 1)]);
    for (const off of (tpl.f14Offsets && tpl.f14Offsets.length ? tpl.f14Offsets : [[0, 0, 1]])) {
      parts.push(pbMessage(14, [pbVarint(1, center[0] + off[0]), pbVarint(2, center[1] + off[1]), pbVarint(3, off[2] || 1)]));
    }
    for (const off of (tpl.f15Offsets || [])) {
      parts.push(pbMessage(15, [pbVarint(1, center[0] + off[0]), pbVarint(2, center[1] + off[1]), pbVarint(3, off[2] || 1)]));
    }
    if (tpl.f16 != null) parts.push(pbVarint(16, tpl.f16));
    return parts;
  };

  const jobPosBody = (x, y, z) => {
    const [gx, gz] = cellForLanding(x, z);
    const sceneMapId = Number(semantic.sceneConfigId) > 0 ? Number(semantic.sceneConfigId) : 2;
    const f6 = Buffer.concat([
      Buffer.from([0x0d]), float32LE(x),
      Buffer.from([0x15]), float32LE(y),
      Buffer.from([0x1d]), float32LE(z),
      pbVarint(4, 13369),
    ]);
    return Buffer.concat([
      pbMessage(2, [pbVarint(1, gx), pbVarint(2, gz)]),
      pbVarint(3, playerGuid),
      pbBytes(6, f6),
      pbVarint(10, sceneMapId),
      pbVarint(12, 1),
    ]);
  };
  const jobAttackBody = (target, cells, tool, style = 'extended') => {
    if (style === 'dig') {
      return Buffer.concat([
        pbVarint(1, playerGuid), pbVarint(2, tool), pbVarint(3, target.guid),
        pbVarint(11, 1),
        pbMessage(14, [pbVarint(1, 889), pbVarint(2, 441), pbVarint(3, 1)]),
      ]);
    }
    const parts = [
      pbVarint(1, playerGuid), pbVarint(2, tool), pbVarint(3, target.guid),
      pbVarint(4, 8), pbVarint(5, 2), pbVarint(6, 8), pbVarint(7, 2), pbVarint(11, 1),
    ];
    for (let i = 0; i < cells.length; i += 1) {
      const c = cells[i];
      parts.push(pbMessage(i === 0 ? 14 : 15, [pbVarint(1, c[0]), pbVarint(2, c[1]), pbVarint(3, c[2] || 1)]));
    }
    parts.push(pbVarint(16, 2013));
    return Buffer.concat(parts);
  };

  const isShovelOre = (target) => Number(target && target.configId) === 39009 || /陨星|meteor/i.test(String(target && target.name || ''));
  const METEORITE_MOUND_CONFIG_ID = 10202;
  const isMeteoriteNode = (n) => !!(n && n.category === 'mound' && Number(n.configId) === METEORITE_MOUND_CONFIG_ID);
  const isOreNode = (n) => n && n.category === 'mineral' && ORE_CONFIG_IDS.has(Number(n.configId)) && !isShovelOre(n);
  const liveJobNodes = (kind) => {
    const out = [];
    for (const n of gatherNodes.values()) {
      if (kind === 'chop' ? n.category !== 'tree' : !isOreNode(n)) continue;
      if (n.x === null || n.z === null) continue;
      out.push(n);
    }
    const pp = playerPos;
    out.sort((a, b) => manhattanFrom(a, pp) - manhattanFrom(b, pp) || String(a.guid).localeCompare(String(b.guid)));
    return out;
  };
  const inRangeJobNodes = (kind, rangeM) => {
    if (!playerPos) return [];
    return liveJobNodes(kind).filter((n) => manhattanFrom(n, playerPos) <= rangeM);
  };
  const newToolStats = () => ({
    trees: 0, ores: 0, hits: 0, drops: 0, picks: 0, gains: 0, refused: 0, teleports: 0, skippedFar: 0, skippedUnavailable: 0,
  });
  const toolLastRuns = { chop: null, mine: null };
  const toolJob = {
    active: false, kind: null, phase: 'idle', targets: [], index: 0, target: null,
    rangeM: 120, gatherRangeM: 4, standoffM: 2.0, settleMs: 350, teleport: true, stands: [], standIndex: 0, stand: null,
    maxHits: 4, hitsThisTarget: 0, swing: null, pick: null, lastPickAt: 0, onlyMeteorite: false,
    batch990: true, batch990Sent: 0, batchPend: new Map(),
    knownDrops: new Set(), countedDrops: new Set(), cooldowns: new Map(),
    realPos: null, serverPos: null, stats: newToolStats(), startedAt: 0, nextAt: 0,
    lastSwingAt: 0, swingGapMs: 900, collectUntil: 0, targetGone: false, digFallback: false,
    refuseStreak: 0, reason: null, lastError: null, lastRet: null,
  };
  if (savedToolBatch990 !== null) { toolJob.batch990 = savedToolBatch990; savedToolBatch990 = null; }
  const standCandidatesFor = (target, fromPos, offset = 1.8) => {
    const tx = Number(target.x), tz = Number(target.z);
    const fx = fromPos ? Number(fromPos.x) : tx, fz = fromPos ? Number(fromPos.z) : tz;
    const dx = fx - tx, dz = fz - tz;
    const base = (Math.abs(dx) + Math.abs(dz)) > 1e-6 ? Math.atan2(dz, dx) : 0;
    const out = [];
    for (const deg of [0, 60, -60, 120, -120, 180]) {
      const a = base + deg * Math.PI / 180;
      out.push({ x: Math.round((tx + Math.cos(a) * offset) * 100) / 100, z: Math.round((tz + Math.sin(a) * offset) * 100) / 100 });
    }
    return out;
  };
  const jobTeleport = (pos, yOverride = null, useTerrainY = true) => {
    if (!playerGuid || !pos) return false;
    let y = playerPos && Number.isFinite(Number(playerPos.y)) ? Number(playerPos.y) : 0;
    if (yOverride !== null && Number.isFinite(Number(yOverride))) y = Number(yOverride);
    if (useTerrainY) { const sy = snapTerrainYAt(pos.x, pos.z); if (sy !== null) y = sy; }
    const r = injectCommand(150, jobPosBody(pos.x, y, pos.z));
    if (!r) return false;
    toolJob.serverPos = { x: pos.x, z: pos.z };
    return true;
  };
  const jobDropCandidates = () => {
    const t = toolJob.target;
    if (!t || !playerPos) return [];
    const out = [];
    for (const n of gatherNodes.values()) {
      if (n.category !== 'drop' || toolJob.knownDrops.has(String(n.guid)) || (toolJob.batchPend && toolJob.batchPend.has(String(n.guid)))) continue;
      const bySource = n.sourceGuid !== null && n.sourceGuid !== undefined && String(n.sourceGuid) === String(t.guid);
      const nearTarget = n.x !== null && n.z !== null && Math.hypot(n.x - t.x, n.z - t.z) <= 5.0;
      const nearPlayer = n.x !== null && n.z !== null && n.addedAt >= toolJob.startedAt - 1000
        && Math.hypot(n.x - playerPos.x, n.z - playerPos.z) <= 4.0;
      if (!bySource && !nearTarget && !nearPlayer) continue;
      if (!toolJob.countedDrops.has(String(n.guid))) {
        toolJob.countedDrops.add(String(n.guid));
        toolJob.stats.drops += 1;
      }
      out.push(n);
    }
    out.sort((a, b) => Math.hypot(a.x - playerPos.x, a.z - playerPos.z) - Math.hypot(b.x - playerPos.x, b.z - playerPos.z));
    return out;
  };
  const jobSendPickup = (node) => {
    if (!playerGuid || !node) return false;
    const now = Date.now();
    if (now - (toolJob.lastPickAt || 0) < 350) return false;
    const body = Buffer.concat([pbVarint(1, BigInt(node.guid)), pbVarint(3, playerGuid)]);
    const r = injectCommand(943, body);
    if (!r) return false;
    toolJob.lastPickAt = now;
    toolJob.pick = { guid: String(node.guid), at: now };
    dlog('gather', 'job pickup drop ' + node.guid);
    return true;
  };
  const jobSendBatch990 = (nodes, now) => {
    if (!playerGuid || !nodes || !nodes.length) return false;
    if (now - (toolJob.lastPickAt || 0) < 350) return false;
    const slice = nodes.slice(0, 6);
    const packed = [];
    for (const n of slice) writeVarint(packed, BigInt(String(n.guid)));
    const r = injectCommand(990, pbBytes(1, Buffer.from(packed)));
    if (!r) return false;
    for (const n of slice) {
      const key = String(n.guid);
      toolJob.batchPend.set(key, { at: now });
      batch990Owners.set(key, 'toolJob');
    }
    toolJob.lastPickAt = now;
    toolJob.batch990Sent += 1;
    dlog('gather', 'job batch990 pickup drops=' + slice.length);
    return true;
  };
  const jobFinish = (reason) => {
    if (!toolJob.active) return;
    const kind = toolJob.kind;
    if (toolJob.teleport && playerPos && playerPos.x !== null && playerPos.z !== null && playerGuid) {
      const ry = Number.isFinite(Number(playerPos.y)) ? Number(playerPos.y) : 0;
      if (injectCommand(150, jobPosBody(playerPos.x, ry, playerPos.z))) {
        dlog('gather', 'restored server position to real player pos (' + playerPos.x.toFixed(2) + ', ' + playerPos.z.toFixed(2) + ')');
      }
    }
    const stats = { ...(toolJob.stats || newToolStats()) };
    if (reason === 'done' || reason === 'cancelled') toolJob.lastError = null;
    const rec = { kind, at: Date.now(), reason: reason || 'done', rangeM: toolJob.rangeM, lastError: toolJob.lastError, stats, startedAt: toolJob.startedAt, elapsedMs: Date.now() - toolJob.startedAt, planned: toolJob.targets.length };
    toolLastRuns[kind] = rec;
    toolJob.active = false;
    toolJob.phase = 'done';
    toolJob.reason = reason || 'done';
    toolJob.swing = null;
    toolJob.pick = null;
    if (toolJob.batchPend) { for (const g of toolJob.batchPend.keys()) batch990Owners.delete(g); toolJob.batchPend.clear(); }
    dlog('gather', 'job ' + kind + ' finished: ' + rec.reason + ' ' + JSON.stringify(stats));
    pushEvent('gather', (kind === 'chop' ? 'tree chop' : 'mining') + ' finished: ' + rec.reason + ' (hits ' + stats.hits + ', picks ' + stats.picks + ')');
    stateDirty = true;
  };
  const advanceToolTarget = (now) => {
    toolJob.index = toolJob.doneGuids ? toolJob.doneGuids.size : toolJob.index + 1;
    toolJob.target = null;
    toolJob.swing = null;
    toolJob.targetGone = false;
    toolJob.refuseStreak = 0;
    toolJob.digFallback = false;
    toolJob.phase = 'next';
    toolJob.nextAt = (now || Date.now()) + 60;
  };
  const startToolJob = (kind, opts = {}) => {
    if (toolJob.active) return { ok: false, error: '已有砍树/挖矿任务正在运行' };
    if (meteoriteDig.active) return { ok: false, error: '自动挖陨星矿任务正在运行' };
    if (!playerGuid || !playerPos || playerPos.x === null || playerPos.z === null) return { ok: false, error: '尚无玩家坐标，请先进入游戏世界' };
    const rangeM = Number.isFinite(Number(opts.rangeM)) ? Math.max(5, Math.min(500, Number(opts.rangeM))) : (Number(collectGroups.stamina.rangeM) || 120); // seek_radius (group default)
    const gatherRangeM = Number.isFinite(Number(opts.gatherRangeM)) ? Math.max(1, Math.min(30, Number(opts.gatherRangeM))) : (Number(collectGroups.stamina.gatherRangeM) || 4); // gather_range (group default)
    const settleMs = Number.isFinite(Number(opts.settleMs)) ? Math.max(100, Math.min(2000, Math.round(Number(opts.settleMs)))) : 350; // seek_settle_ms
    const standoffM = Number.isFinite(Number(opts.standoffM)) ? Math.max(0.8, Math.min(4, Number(opts.standoffM))) : 2.0; // standoff
    let teleport = collectGroups.stamina.teleport !== false;
    if (typeof opts.teleport === 'boolean') teleport = opts.teleport;
    let pool = teleport
      ? liveJobNodes(kind).filter((n) => Math.hypot(Number(n.x) - Number(playerPos.x), Number(n.z) - Number(playerPos.z)) <= rangeM)
      : inRangeJobNodes(kind, gatherRangeM);
    if (kind === 'chop' && chopFilterIds.length) pool = pool.filter((n) => chopFilterIds.includes(Number(n.configId)));
    if (!pool.length) {
      return { ok: false, error: (teleport ? '搜索半径 ' : '附近范围 ') + (teleport ? rangeM : gatherRangeM) + 'm 内没有' + (kind === 'chop' ? '可砍的树' : '可挖的矿点') + '（当前场景共发现 ' + liveJobNodes(kind).length + ' 个）' };
    }
    const maxTargets = Number.isFinite(Number(opts.maxTargets)) ? Math.max(0, Math.min(10000, Math.floor(Number(opts.maxTargets)))) : 0;
    let maxHits = kind === 'chop' ? 4 : 6;
    if (Number.isFinite(Number(opts.maxHits))) maxHits = Math.max(1, Math.min(30, Math.floor(Number(opts.maxHits))));
    const targets = (maxTargets > 0 ? pool.slice(0, maxTargets) : pool).map((n) => ({ guid: String(n.guid), configId: n.configId, name: n.name || '', x: n.x, z: n.z, category: n.category }));
    toolJob.active = true;
    toolJob.kind = kind;
    toolJob.phase = 'next';
    toolJob.targets = targets;
    toolJob.index = 0;
    toolJob.doneGuids = new Set();
    toolJob.target = null;
    toolJob.rangeM = rangeM;
    toolJob.gatherRangeM = gatherRangeM;
    toolJob.settleMs = settleMs;
    toolJob.standoffM = standoffM;
    toolJob.teleport = teleport;
    toolJob.onlyMeteorite = false;
    toolJob.stands = [];
    toolJob.standIndex = 0;
    toolJob.stand = null;
    toolJob.maxHits = maxHits;
    toolJob.hitsThisTarget = 0;
    toolJob.swing = null;
    toolJob.pick = null;
    if (toolJob.batchPend) { for (const g of toolJob.batchPend.keys()) batch990Owners.delete(g); toolJob.batchPend.clear(); }
    toolJob.lastPickAt = 0;
    toolJob.cooldowns = new Map();
    toolJob.stats = newToolStats();
    toolJob.swingGapMs = kind === 'chop' ? 900 : 800;
    toolJob.startedAt = Date.now();
    toolJob.nextAt = Date.now() + 50;
    toolJob.lastSwingAt = 0;
    toolJob.collectUntil = 0;
    toolJob.targetGone = false;
    toolJob.digFallback = false;
    toolJob.refuseStreak = 0;
    toolJob.reason = null;
    toolJob.lastError = null;
    toolJob.lastRet = null;
    toolJob.realPos = { x: playerPos.x, z: playerPos.z };
    toolJob.serverPos = { x: playerPos.x, z: playerPos.z };
    toolJob.knownDrops = new Set([...gatherNodes.values()].filter((n) => n.category === 'drop').map((n) => String(n.guid)));
    toolJob.countedDrops = new Set();
    dlog('gather', 'job ' + kind + ' started: ' + targets.length + ' in-range target(s) (rangeM=' + rangeM + ' teleport=' + teleport + '), maxHits=' + maxHits);
    pushEvent('gather', (kind === 'chop' ? 'tree chop' : 'mining') + ' started: ' + targets.length + ' target(s)');
    stateDirty = true;
    return { ok: true, state: toolJobState(kind) };
  };
  const stopToolJob = (kind) => {
    if (!toolJob.active || (kind && toolJob.kind !== kind)) return { ok: false, error: '没有正在运行的对应任务' };
    jobFinish('cancelled');
    return { ok: true };
  };
  function toolJobOnAck(ret, objGuid, rpcId = null) {
    if (!toolJob.active || !toolJob.swing) return false;
    const sw = toolJob.swing;
    let matched = false;
    if (rpcId !== null && rpcId !== undefined && sw.rpcId !== null && Number(rpcId) === Number(sw.rpcId)) matched = true;
    else if (objGuid !== null && objGuid !== undefined && String(objGuid) === String(sw.guid)) matched = true;
    else if ((rpcId === null || rpcId === undefined) && (objGuid === null || objGuid === undefined)) matched = true;
    if (!matched) return false;
    if (sw.ack === null || sw.ack === undefined) { sw.ack = ret; sw.ackAt = Date.now(); }
    return true;
  }
  function toolJobOnPickup(ret, guid) {
    if (!toolJob.active || !toolJob.pick) return false;
    const p = toolJob.pick;
    if (guid !== null && guid !== undefined && String(guid) !== String(p.guid)) return false;
    if (ret === 0) {
      toolJob.stats.picks += 1;
      gatherNodes.delete(String(p.guid));
      toolJob.knownDrops.add(String(p.guid));
      dlog('gather', 'job picked drop ' + p.guid);
    } else {
      toolJob.knownDrops.add(String(p.guid));
      toolJob.pick.refused = ret;
    }
    toolJob.pick = null;
    return true;
  }
  function toolJobOnDropNotify(srcGuid) {
    if (!toolJob.active || !toolJob.swing || srcGuid === null || srcGuid === undefined) return;
    if (String(srcGuid) === String(toolJob.swing.guid)) toolJob.swing.evidence = true;
  }
  function toolJobOnStamina() {
    if (toolJob.active && toolJob.swing) toolJob.swing.evidence = true;
  }
  function toolJobOnEntityUpdate(guid) {
    if (toolJob.active && toolJob.swing && String(guid) === String(toolJob.swing.guid)) toolJob.swing.evidence = true;
  }
  function toolJobOnEntityRemove(body) {
    if (!toolJob.active) return;
    try {
      const root = parseDeep(body);
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          const guid = v.value.toString();
          if (toolJob.target && guid === String(toolJob.target.guid)) toolJob.targetGone = true;
          if (toolJob.swing && guid === String(toolJob.swing.guid)) { toolJob.targetGone = true; toolJob.swing.evidence = true; }
          if (toolJob.pick && guid === String(toolJob.pick.guid)) {
            toolJob.stats.picks += 1;
            toolJob.knownDrops.add(guid);
            toolJob.pick = null;
          }
          if (toolJob.batchPend && toolJob.batchPend.has(guid)) {
            toolJob.batchPend.delete(guid);
            batch990Owners.delete(guid);
            toolJob.stats.picks += 1;
            toolJob.knownDrops.add(guid);
            gatherNodes.delete(guid);
          }
        }
      }
    } catch { /* ignore */ }
  }

  const toolJobTick = () => {
    if (!toolJob.active) return;
    const now = Date.now();
    if (sceneLoadBusy(now)) return;
    if (playerPos && playerPos.x !== null && playerPos.z !== null) {
      toolJob.realPos = { x: playerPos.x, z: playerPos.z };
    }
    if (toolJob.pick) {
      if (now - toolJob.pick.at > 1200) {
        toolJob.knownDrops.add(String(toolJob.pick.guid));
        toolJob.pick = null;
      }
    }
    if (toolJob.batchPend && toolJob.batchPend.size) {
      for (const [g, bp] of toolJob.batchPend.entries()) {
        if (now - bp.at > 1400) { toolJob.batchPend.delete(g); batch990Owners.delete(g); toolJob.knownDrops.add(g); }
      }
    }
    if (toolJob.phase === 'next') {
      if (!toolJob.doneGuids) toolJob.doneGuids = new Set();
      const refPos = toolJob.teleport ? (toolJob.serverPos || playerPos) : playerPos;
      const eligible = [];
      for (const t of toolJob.targets) {
        const guid = String(t.guid);
        if (toolJob.doneGuids.has(guid)) continue;
        const live = gatherNodes.get(guid);
        const cd = toolJob.cooldowns.get(guid) || 0;
        if (!live || live.x === null || live.z === null || cd > now) { toolJob.doneGuids.add(guid); continue; }
        const needSeek = toolJob.teleport && manhattanFrom(live, refPos) > toolJob.gatherRangeM;
        if (!toolJob.teleport && manhattanFrom(live, playerPos) > toolJob.gatherRangeM + 0.5) {
          toolJob.stats.skippedFar += 1;
          toolJob.cooldowns.set(guid, now + 8000);
          toolJob.doneGuids.add(guid);
          continue;
        }
        if ((toolJob.cooldowns.get('seek:' + guid) || 0) > now && needSeek) { toolJob.doneGuids.add(guid); continue; }
        eligible.push({ t, live, needSeek });
      }
      if (!eligible.length) {
        jobFinish('done');
        return;
      }
      // Photon auto_seek local-nearest chaining: choose unprocessed target nearest to current stand.
      eligible.sort((a, b) => {
        const da = Math.hypot(Number(a.live.x) - Number(refPos.x), Number(a.live.z) - Number(refPos.z));
        const db = Math.hypot(Number(b.live.x) - Number(refPos.x), Number(b.live.z) - Number(refPos.z));
        if (Math.abs(da - db) > 1e-6) return da - db;
        return String(a.t.guid).localeCompare(String(b.t.guid));
      });
      const chosen = eligible[0];
      const t = chosen.t;
      const live = chosen.live;
      const needSeek = chosen.needSeek;
      const guid = String(t.guid);
      toolJob.doneGuids.add(guid);
      toolJob.index = toolJob.doneGuids.size;
      toolJob.target = { ...t, x: live.x, z: live.z, name: live.name || t.name };
      const dx = Number(refPos.x) - Number(live.x), dz = Number(refPos.z) - Number(live.z);
      const dLen = Math.hypot(dx, dz) || 1;
      const stand = {
        x: Math.round((Number(live.x) + (dx / dLen) * toolJob.standoffM) * 100) / 100,
        z: Math.round((Number(live.z) + (dz / dLen) * toolJob.standoffM) * 100) / 100,
      };
      toolJob.stands = [stand, ...standCandidatesFor(toolJob.target, refPos, toolJob.standoffM)];
      toolJob.standIndex = 0;
      toolJob.hitsThisTarget = 0;
      toolJob.targetGone = false;
      toolJob.digFallback = false;
      toolJob.refuseStreak = 0;
      if (needSeek) {
        toolJob.stand = stand;
        let baseY = playerPos && Number(playerPos.y) ? Number(playerPos.y) : 0;
        if (live.y !== null && live.y !== undefined && Number.isFinite(Number(live.y)) && Math.abs(Number(live.y)) > 0.001) baseY = Number(live.y);
        if (jobTeleport(stand, baseY + 0.25)) {
          toolJob.stats.teleports += 1;
          toolJob.cooldowns.set('seek:' + guid, now + 4000); // Photon seek_cd = 4s
          dlog('gather', 'auto_seek instant TP -> ' + (t.name || t.guid) + ' stand=(' + stand.x.toFixed(2) + ', ' + stand.z.toFixed(2) + ')');
        }
        toolJob.nextAt = now + toolJob.settleMs; // seek_settle_ms settle before acting
        toolJob.phase = 'swing';
        stateDirty = true;
        return;
      }
      // Already within gather_range: harvest in place without teleport (Photon gather_range=6.5)
      toolJob.stand = refPos ? { x: Number(refPos.x), z: Number(refPos.z) } : { x: Number(playerPos.x), z: Number(playerPos.z) };
      toolJob.nextAt = now + 100;
      toolJob.phase = 'swing';
      stateDirty = true;
      return;
    }
    if (toolJob.phase === 'swing') {
      if (now < toolJob.nextAt || now - (toolJob.lastSwingAt || 0) < toolJob.swingGapMs) return;
      const t = toolJob.target;
      if (!t) { advanceToolTarget(now); return; }
      if (!gatherNodes.has(String(t.guid))) { toolJob.targetGone = true; toolJob.phase = 'collect'; toolJob.collectUntil = now + 1200; return; }
      if (toolJob.hitsThisTarget >= toolJob.maxHits) { toolJob.phase = 'collect'; toolJob.collectUntil = now + 2600; return; }
      const anchor = (toolJob.teleport && toolJob.stand) ? toolJob.stand : { x: Number(playerPos.x), z: Number(playerPos.z) };
      const tpl = pickSwingTemplate(toolJob.kind, t);
      let legacyTool = TOOL_AXE;
      if (toolJob.kind === 'mine' && isShovelOre(t)) legacyTool = TOOL_SHOVEL;
      const style = (!tpl && legacyTool === TOOL_SHOVEL && toolJob.digFallback) ? 'dig' : 'extended';
      let body, f2Used;
      if (tpl) {
        body = Buffer.concat(buildTemplateSwingBody(tpl, t, anchor));
        f2Used = tpl.f2;
      } else {
        const cells = [cellForLanding(anchor.x, anchor.z), cellForLanding(anchor.x + 0.6, anchor.z), cellForLanding(anchor.x, anchor.z + 0.6)];
        body = jobAttackBody(t, cells, legacyTool, style);
        f2Used = legacyTool;
      }
      const r = injectCommand(125, body);
      if (!r) { toolJob.lastError = 'no injector'; jobFinish('no-injector'); return; }
      toolJob.lastSwingAt = now;
      toolJob.swing = { guid: String(t.guid), rpcId: r.rpcId, at: now, style, tool: f2Used, usedTemplate: !!tpl, ack: null, ackAt: 0, evidence: false };
      toolJob.phase = 'wait';
      let swingModeLabel = ' (legacy)';
      if (tpl) swingModeLabel = tpl.builtin ? ' (builtin)' : ' (learned)';
      dlog('gather', 'job ' + toolJob.kind + ' swing ' + (t.name || t.guid) + ' f2=' + f2Used + swingModeLabel + ' rpc=' + r.rpcId);
      return;
    }
    if (toolJob.phase === 'wait') {
      const sw = toolJob.swing;
      if (!sw) { toolJob.phase = 'swing'; toolJob.nextAt = now; return; }
      const timedOut = now - sw.at > 1800;
      if (sw.ack === null && !timedOut) {
        if (!(toolJob.targetGone && sw.evidence && now - sw.at > 250)) return;
      }
      const ret = sw.ack;
      const evidence = !!sw.evidence;
      const guid = String(toolJob.target ? toolJob.target.guid : sw.guid);
      if (toolJob.kind === 'mine' && sw.tool === TOOL_SHOVEL && sw.style === 'extended' && !sw.usedTemplate
          && (ret !== 0 || timedOut) && !(evidence && (ret === 0 || ret === null || ret === 49502))) {
        toolJob.digFallback = true;
        toolJob.swing = null;
        toolJob.phase = 'swing';
        toolJob.nextAt = now + 450;
        return;
      }
      if (ret === 145) {
        if (semantic.staminaPoints === null || semantic.staminaPoints > 0) { semantic.staminaPoints = 0; semantic.staminaSource = 'packet'; }
        toolJob.lastError = '力气耗尽（retcode 145）';
        toolJob.lastRet = 145;
        jobFinish('no-stamina');
        return;
      }
      const accepted = ret === 0 || evidence === true;
      if (accepted) {
        toolJob.stats.hits += 1;
        toolJob.hitsThisTarget += 1;
        toolJob.refuseStreak = 0;
        toolJob.lastRet = ret;
        toolJob.lastError = null;
        toolJob.swing = null;
        toolJob.cooldowns.set(guid, now + (toolJob.kind === 'chop' ? 850 : 400));
        if (toolJob.targetGone || !gatherNodes.has(guid) || toolJob.hitsThisTarget >= toolJob.maxHits) {
          toolJob.phase = 'collect';
          toolJob.collectUntil = now + (toolJob.kind === 'chop' ? 2600 : 1800);
        } else {
          toolJob.phase = 'swing';
          toolJob.nextAt = now + toolJob.swingGapMs;
        }
        stateDirty = true;
        return;
      }
      // Explicit refusals / unconfirmed swings
      toolJob.stats.refused += 1;
      toolJob.refuseStreak += 1;
      toolJob.lastRet = ret;
      toolJob.swing = null;
      if (ret === 179) {
        toolJob.stats.skippedFar += 1;
        toolJob.lastError = toolJob.teleport ? '上报站位后仍超距（ret 179），尝试下一个站位/目标' : '目标超出服务端范围（ret 179），已跳过；请靠近目标或减小范围';
        if (toolJob.teleport && toolJob.standIndex < toolJob.stands.length - 1) {
          toolJob.standIndex += 1;
          toolJob.stand = toolJob.stands[toolJob.standIndex];
          if (jobTeleport(toolJob.stand)) toolJob.stats.teleports += 1;
          toolJob.phase = 'swing';
          toolJob.nextAt = now + 600;
        } else {
          toolJob.cooldowns.set(guid, now + 15000);
          advanceToolTarget(now);
        }
        stateDirty = true;
        return;
      }
      if (ret === -1 || ret === 169) {
        // -1: tree already chopped out; 169: target currently not choppable.
        toolJob.stats.skippedUnavailable += 1;
        toolJob.lastError = null;
        toolJob.cooldowns.set(guid, now + (ret === -1 ? 60 * 60000 : 10 * 60000));
        advanceToolTarget(now);
        stateDirty = true;
        return;
      }
      if (ret === 49502) {
        // Companion code without state evidence: back off without writing skip cache.
        toolJob.lastError = '挥击未确认（49502 无状态证据），退避后重试';
        toolJob.nextAt = now + 1500;
        if (toolJob.refuseStreak >= 3) { toolJob.cooldowns.set(guid, now + 20000); advanceToolTarget(now); }
        else toolJob.phase = 'swing';
        stateDirty = true;
        return;
      }
      toolJob.lastError = ret === null ? '挥击超时未确认' : '挥击被拒（retcode ' + ret + '）';
      toolJob.nextAt = now + 1200;
      if (toolJob.refuseStreak >= 3) { toolJob.cooldowns.set(guid, now + 30000); advanceToolTarget(now); }
      else toolJob.phase = 'swing';
      stateDirty = true;
      return;
    }
    if (toolJob.phase === 'collect') {
      const drops = jobDropCandidates();
      const batchBusy = toolJob.batchPend && toolJob.batchPend.size > 0;
      if (!toolJob.pick && !batchBusy && drops.length) {
        if (toolJob.batch990 !== false ? jobSendBatch990(drops, now) : jobSendPickup(drops[0])) return;
      }
      if (now >= toolJob.collectUntil && !toolJob.pick && !batchBusy) {
        toolJob.stats[toolJob.kind === 'chop' ? 'trees' : 'ores'] += 1;
        advanceToolTarget(now);
        stateDirty = true;
      }
      return;
    }
  };
  const toolJobState = (kind) => {
    const active = toolJob.active && toolJob.kind === kind;
    const live = liveJobNodes(kind);
    const last = toolLastRuns[kind];
    let rangeM = 120;
    if (active) rangeM = toolJob.rangeM;
    else if (last && last.rangeM) rangeM = last.rangeM;
    let gatherRangeM = 4;
    if (active && Number.isFinite(Number(toolJob.gatherRangeM))) gatherRangeM = toolJob.gatherRangeM;
    let teleportOn = toolJob.teleport !== false;
    if (active) teleportOn = toolJob.teleport;
    const px = playerPos ? playerPos.x : 0;
    const pz = playerPos ? playerPos.z : 0;
    const inSeek = live.filter((n) => Math.hypot(n.x - px, n.z - pz) <= rangeM).length;
    const inGather = inRangeJobNodes(kind, gatherRangeM).length;
    let inRange = inGather;
    if (teleportOn) inRange = inSeek;
    let base = newToolStats();
    if (active) base = { ...toolJob.stats };
    else if (last) base = { ...last.stats };
    const tpl = pickSwingTemplate(kind, {});
    let lastErr = null;
    if (active) lastErr = toolJob.lastError;
    else if (last && last.reason !== 'done') lastErr = last.lastError || null;
    const defaultMaxHits = kind === 'chop' ? 4 : 6;
    let maxHits = defaultMaxHits;
    if (active) maxHits = toolJob.maxHits;
    const onlyMeteorite = false;
    let meteoriteLive = 0;
    if (kind === 'mine') {
      for (const n of gatherNodes.values()) if (isMeteoriteNode(n)) meteoriteLive += 1;
    }
    let planned = 0;
    if (active) planned = toolJob.targets.length;
    else if (last) planned = last.planned;
    let targetView = null;
    if (active && toolJob.target) {
      let targetTool = TOOL_AXE;
      if (kind === 'mine' && isShovelOre(toolJob.target)) targetTool = TOOL_SHOVEL;
      targetView = { guid: toolJob.target.guid, name: toolJob.target.name, nameZh: nameZhOf(toolJob.target.configId) || null, configId: toolJob.target.configId, tool: targetTool };
    }
    const common = {
      active,
      batch990: toolJob.batch990 !== false,
      batch990Sent: toolJob.batch990Sent || 0,
      phase: active ? toolJob.phase : null,
      rangeM,
      maxHits,
      gatherRangeM,
      onlyMeteorite,
      meteoriteLive,
      inGather,
      inSeek,
      settleMs: active ? toolJob.settleMs : 350,
      standoffM: active ? toolJob.standoffM : 2.0,
      teleport: teleportOn,
      inRange,
      templateF2: tpl ? tpl.f2 : null,
      templateLearned: !!(tpl && !tpl.builtin),
      learnedSwings: learnedSwingTemplates.map((t) => ({ kind: t.kind, f2: t.f2, isShovel: t.isShovel, learnedAt: t.learnedAt })),
      target: targetView,
      targetsTotal: planned,
      planned,
      lastError: lastErr,
      lastRun: last,
      ...base,
    };
    if (kind === 'chop') {
      common.treesLive = live.length;
      return common;
    }
    common.oresLive = live.length;
    common.ores = live.map((n) => ({ guid: n.guid, name: n.name, nameZh: nameZhOf(n.configId) || null, configId: n.configId, x: n.x, z: n.z, tool: isShovelOre(n) ? TOOL_SHOVEL : TOOL_AXE, toolLabel: isShovelOre(n) ? 'Shovel' : 'Axe/Pickaxe' }));
    common.gains = common.gains || 0;
    return common;
  };

  // ---- Independent Meteorite Ore digging (cmd 914 SceneDigPitReq -> 915 SceneDigPitRsp) ----
  // Live CN capture 2027-01-01 08:03:28: client sends
  //   914 { scene_id=2, target_guid=61645, location=LocationData{plane(101){x,z,layer}}, from_guid=playerGuid }
  // -> 915 empty (retcode 0), 5017 removes the ore, 5018 creates 10201 Pit, 1631 gives 2x 30136 Meteorite Ore.
  // This is separate from ordinary pickaxe/axe mining (39000-39008/39010) and does not consume stamina.
  const meteoriteStats = () => ({ ores: 0, digs: 0, teleports: 0, skippedFar: 0, refused: 0, timeouts: 0, pitsFilled: 0, fillFailed: 0 });
  const meteoriteFillCd = new Map();  // pit guid -> cooldown-until (avoid re-fill loop)
  const trackMeteoritePitEntity = (m) => {
    if (!m) return;
    if (numOf(pfield(m, 3), 0) !== 10201) return;
    const g = varintBigOf(pfield(m, 1));
    if (g === null) return;
    const key = String(g);
    const prev = meteoritePits.get(key);
    const pos = readLocation(pfield(m, 4));
    let x = pos ? pos.x : null, y = pos ? pos.y : 0, z = pos ? pos.z : null;
    if ((x === null || x === undefined) && prev) x = prev.x;
    if ((z === null || z === undefined) && prev) z = prev.z;
    meteoritePits.set(key, { guid: key, x, y, z, sceneId: semantic.sceneId });
    stateDirty = true;
    if (!prev && meteoriteDig.phase === 'fill' && meteoriteDig.pend && key !== String(meteoriteDig.pend.guid)) {
      const pp = meteoriteDig.pend;
      if (pp.fillX !== undefined && pp.fillZ !== undefined && x !== null && z !== null && x !== undefined && z !== undefined) {
        if (Math.hypot(Number(x) - Number(pp.fillX), Number(z) - Number(pp.fillZ)) <= 3) pp.respawned = true;
      }
    }
  };
  const meteoriteDig = {
    active: false, phase: 'idle', targets: [], doneGuids: new Set(), target: null,
    rangeM: 120, gatherRangeM: 4, standoffM: 1.8, settleMs: 350, teleport: true, maxTargets: 0, fillPit: false,
    stats: meteoriteStats(), realPos: null, serverPos: null, pend: null,
    nextAt: 0, startedAt: 0, lastRun: null, lastError: null, lastRet: null,
  };
  const liveMeteoriteNodes = () => {
    const out = [];
    for (const n of gatherNodes.values()) {
      if (!isMeteoriteNode(n) || n.x === null || n.z === null) continue;
      out.push(n);
    }
    out.sort((a, b) => manhattanFrom(a, playerPos) - manhattanFrom(b, playerPos) || String(a.guid).localeCompare(String(b.guid)));
    return out;
  };
  const meteoriteBuildDigBody = (targetGuid, x, z) => {
    const sceneId = Number(semantic.sceneConfigId);
    if (!Number.isFinite(sceneId) || sceneId <= 0) return null;
    const cell = cellForLanding(Number(x), Number(z));
    const plane = pbMessage(101, [pbVarint(1, cell[0]), pbVarint(2, cell[1]), pbVarint(3, cell[2] || 1)]);
    return Buffer.concat([
      pbVarint(1, sceneId),
      pbVarint(2, BigInt(targetGuid)),
      pbMessage(3, [plane]),
      pbVarint(5, playerGuid),
    ]);
  };
  const meteoriteReportPos = (pos, snapY = true) => {
    if (!playerGuid || !pos) return false;
    let y = playerPos && Number.isFinite(Number(playerPos.y)) ? Number(playerPos.y) : 0;
    if (snapY) { const sy = snapTerrainYAt(pos.x, pos.z); if (sy !== null) y = sy; }
    const r = injectCommand(150, jobPosBody(Number(pos.x), y, Number(pos.z)));
    if (r) meteoriteDig.serverPos = { x: Number(pos.x), z: Number(pos.z) };
    return !!r;
  };
  const meteoriteFinish = (reason) => {
    if (!meteoriteDig.active) return;
    if (meteoriteDig.teleport && playerGuid && playerPos && playerPos.x !== null && playerPos.z !== null) {
      const ry = Number.isFinite(Number(playerPos.y)) ? Number(playerPos.y) : 0;
      if (injectCommand(150, jobPosBody(playerPos.x, ry, playerPos.z))) {
        dlog('gather', 'meteorite dig restored real player pos (' + Number(playerPos.x).toFixed(2) + ', ' + Number(playerPos.z).toFixed(2) + ')');
      }
    }
    const stats = { ...meteoriteDig.stats };
    if ((reason === 'done' || reason === 'cancelled') && meteoriteDig.stats.refused === 0) meteoriteDig.lastError = null;
    const rec = {
      kind: 'meteorite', at: Date.now(), reason: reason || 'done', rangeM: meteoriteDig.rangeM,
      lastError: meteoriteDig.lastError, stats, startedAt: meteoriteDig.startedAt,
      elapsedMs: Date.now() - meteoriteDig.startedAt, planned: meteoriteDig.targets.length,
    };
    meteoriteDig.lastRun = rec;
    meteoriteDig.active = false;
    meteoriteDig.phase = 'idle';
    meteoriteDig.target = null;
    meteoriteDig.pend = null;
    dlog('gather', 'meteorite dig finished: ' + rec.reason + ' ' + JSON.stringify(stats));
    pushEvent('gather', 'meteorite dig finished: ' + rec.reason + ' (ores ' + stats.ores + ')');
    stateDirty = true;
  };
  const meteoriteState = () => {
    const live = liveMeteoriteNodes();
    const pitsArr = [];
    for (const pt of meteoritePits.values()) {
      if (!pt || pt.x === null || pt.x === undefined || pt.z === null || pt.z === undefined) continue;
      pitsArr.push({ guid: String(pt.guid), configId: 10201, nameZh: '土坑', x: Number(Number(pt.x).toFixed(2)), y: Number(pt.y) || 0, z: Number(Number(pt.z).toFixed(2)), distance: playerPos ? Math.hypot(Number(pt.x) - Number(playerPos.x), Number(pt.z) - Number(playerPos.z)) : null });
    }
    pitsArr.sort((a, b) => (a.distance === null ? 1e9 : a.distance) - (b.distance === null ? 1e9 : b.distance));
    const active = meteoriteDig.active;
    const last = meteoriteDig.lastRun;
    let target = null;
    if (active && meteoriteDig.target) {
      const t = meteoriteDig.target;
      target = { guid: String(t.guid), configId: t.configId, name: t.name, nameZh: nameZhOf(t.configId) || null };
    }
    const px = playerPos ? Number(playerPos.x) : 0;
    const pz = playerPos ? Number(playerPos.z) : 0;
    let rangeM = 120;
    if (active) rangeM = meteoriteDig.rangeM;
    else if (last && last.rangeM) rangeM = last.rangeM;
    let gatherRangeM = 4;
    if (active) gatherRangeM = meteoriteDig.gatherRangeM;
    const inSeek = live.filter((n) => Math.hypot(Number(n.x) - px, Number(n.z) - pz) <= rangeM).length;
    const inGather = live.filter((n) => Math.hypot(Number(n.x) - px, Number(n.z) - pz) <= gatherRangeM).length;
    let stats = meteoriteStats();
    if (active) stats = { ...meteoriteDig.stats };
    else if (last) stats = { ...last.stats };
    let lastError = null;
    if (active) lastError = meteoriteDig.lastError;
    else if (last) lastError = last.lastError || null;
    return {
      active,
      pitsLive: pitsArr.length,
      pits: pitsArr,
      phase: active ? meteoriteDig.phase : null,
      rangeM,
      gatherRangeM,
      standoffM: active ? meteoriteDig.standoffM : 1.8,
      settleMs: active ? meteoriteDig.settleMs : 350,
      teleport: active ? meteoriteDig.teleport : true,
      fillPit: meteoriteDig.fillPit === true,
      pitsFilled: stats.pitsFilled || 0,
      fillFailed: stats.fillFailed || 0,
      target,
      targetsTotal: active ? meteoriteDig.targets.length : (last ? last.planned : 0),
      planned: active ? meteoriteDig.targets.length : (last ? last.planned : 0),
      inSeek,
      inGather,
      inRange: meteoriteDig.teleport ? inSeek : inGather,
      meteoritesLive: live.length,
      ...stats,
      lastRun: last,
      lastError,
      lastRet: meteoriteDig.lastRet,
    };
  };
  const startMeteoriteDig = (opts = {}) => {
    if (meteoriteDig.active) return { ok: false, error: '自动挖陨星矿任务正在运行' };
    if (toolJob.active) return { ok: false, error: '已有砍树/挖矿任务正在运行' };
    if (!playerGuid || !playerPos || playerPos.x === null || playerPos.z === null) return { ok: false, error: '尚无玩家坐标，请先进入游戏世界' };
    const rangeM = Number.isFinite(Number(opts.rangeM)) ? Math.max(5, Math.min(500, Number(opts.rangeM))) : 120;
    const gatherRangeM = Number.isFinite(Number(opts.gatherRangeM)) ? Math.max(1, Math.min(30, Number(opts.gatherRangeM))) : 4;
    const standoffM = Number.isFinite(Number(opts.standoffM)) ? Math.max(0.8, Math.min(4, Number(opts.standoffM))) : 1.8;
    const settleMs = Number.isFinite(Number(opts.settleMs)) ? Math.max(100, Math.min(2000, Math.round(Number(opts.settleMs)))) : 350;
    const teleport = opts.teleport !== false;
    const maxTargets = Number.isFinite(Number(opts.maxTargets)) ? Math.max(0, Math.min(10000, Math.floor(Number(opts.maxTargets)))) : 0;
    const allLive = liveMeteoriteNodes();
    let pool = allLive.filter((n) => {
      const d = Math.hypot(Number(n.x) - Number(playerPos.x), Number(n.z) - Number(playerPos.z));
      return d <= (teleport ? rangeM : gatherRangeM);
    });
    if (!pool.length) {
      return { ok: false, error: '搜索范围 ' + (teleport ? rangeM : gatherRangeM) + 'm 内没有陨星矿土包 (10202)（当前场景共 ' + allLive.length + ' 处）' };
    }
    if (maxTargets > 0) pool = pool.slice(0, maxTargets);
    meteoriteDig.targets = pool.map((n) => ({ guid: String(n.guid), configId: n.configId, name: n.name || '', x: n.x, z: n.z }));
    meteoriteDig.doneGuids = new Set();
    meteoriteDig.target = null;
    meteoriteDig.pend = null;
    meteoriteDig.rangeM = rangeM;
    meteoriteDig.gatherRangeM = gatherRangeM;
    meteoriteDig.standoffM = standoffM;
    meteoriteDig.settleMs = settleMs;
    meteoriteDig.teleport = teleport;
    if (typeof opts.fillPit === 'boolean') meteoriteDig.fillPit = opts.fillPit;
    meteoriteDig.maxTargets = maxTargets;
    meteoriteDig.stats = meteoriteStats();
    meteoriteDig.active = true;
    meteoriteDig.phase = 'next';
    meteoriteDig.startedAt = Date.now();
    meteoriteDig.nextAt = Date.now() + 50;
    meteoriteDig.lastError = null;
    meteoriteDig.lastRet = null;
    meteoriteDig.realPos = { x: playerPos.x, z: playerPos.z };
    meteoriteDig.serverPos = { x: playerPos.x, z: playerPos.z };
    dlog('gather', 'meteorite dig started: ' + pool.length + ' in-range target(s) (rangeM=' + rangeM + ' teleport=' + teleport + ')');
    pushEvent('gather', 'meteorite dig started: ' + pool.length + ' target(s)');
    stateDirty = true;
    return { ok: true, state: meteoriteState() };
  };
  const stopMeteoriteDig = () => {
    if (!meteoriteDig.active) return { ok: false, error: '没有正在运行的陨星矿任务' };
    meteoriteFinish('cancelled');
    return { ok: true };
  };
  function meteoriteOnAck(ret) {
    if (!meteoriteDig.active || !meteoriteDig.pend) return false;
    if (meteoriteDig.pend.ret === null) meteoriteDig.pend.ret = ret;
    meteoriteDig.pend.ackAt = Date.now();
    return true;
  }
  function meteoriteOnEntityRemove(body) {
    if (!meteoriteDig.active || !meteoriteDig.pend) return;
    try {
      const root = parseDeep(body);
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          if (String(v.value) === String(meteoriteDig.pend.guid)) meteoriteDig.pend.gone = true;
        }
      }
    } catch { /* malformed 5017 */ }
  }
  // Exact 22-cell shovel footprint decoded from live manual 125 packet (236B) that flattened pit guid=71029:
  // only fields f1=playerGuid, f3=ObjGUID, f11=AttackType(1) plus f14/f15 Pos lists (no f2/f4..f7/f16).
  const SHOVEL_FILL_F14_OFFSETS = [[0,0,1],[2,0,1],[0,2,1],[4,0,1],[0,4,1],[4,2,1],[2,4,1],[4,4,1]];
  const SHOVEL_FILL_F15_OFFSETS = [[-2,-2,1],[0,-2,1],[-2,0,1],[2,-2,1],[2,2,1],[-2,4,1],[-2,6,1],[6,0,1],[0,6,1],[6,2,1],[2,6,1],[6,4,1],[4,6,1],[6,6,1]];
  const buildShovelFillBody = (targetGuid, x, z) => {
    if (!playerGuid) return null;
    const cell = cellForLanding(Number(x), Number(z));
    const gx = Number(cell[0]) || 0, gz = Number(cell[1]) || 0;
    const parts = [pbVarint(1, playerGuid), pbVarint(3, BigInt(targetGuid)), pbVarint(11, 1)];
    for (const off of SHOVEL_FILL_F14_OFFSETS) parts.push(pbMessage(14, [pbVarint(1, gx + off[0]), pbVarint(2, gz + off[1]), pbVarint(3, off[2] || 1)]));
    for (const off of SHOVEL_FILL_F15_OFFSETS) parts.push(pbMessage(15, [pbVarint(1, gx + off[0]), pbVarint(2, gz + off[1]), pbVarint(3, off[2] || 1)]));
    return Buffer.concat(parts);
  };

  const meteoriteTryStartFillNear = (cx, cz, maxDist, now) => {
    if (!meteoriteDig.fillPit || !Number.isFinite(Number(cx)) || !Number.isFinite(Number(cz))) return false;
    let best = null, bd = Infinity;
    for (const p of meteoritePits.values()) {
      if (p.x === null || p.z === null || p.x === undefined || p.z === undefined) continue;
      if ((meteoriteFillCd.get(String(p.guid)) || 0) > now) continue;
      const dist = Math.hypot(Number(p.x) - Number(cx), Number(p.z) - Number(cz));
      if (dist <= maxDist && dist < bd) { bd = dist; best = p; }
    }
    if (!best) return false;
    const body = buildShovelFillBody(best.guid, best.x, best.z);
    if (!body) return false;
    const r = injectCommand(125, body);
    if (!r) return false;
    meteoriteDig.pend = { guid: String(best.guid), at: now, rpcId: r.rpcId === undefined ? null : r.rpcId, ret: null, ackAt: 0, gone: false, fillX: Number(best.x), fillZ: Number(best.z), respawned: false };
    meteoriteDig.phase = 'fill';
    meteoriteDig.nextAt = now;
    dlog('gather', 'meteorite fill-pit exact 125 shovel footprint pitGuid=' + best.guid + ' near=(' + cx.toFixed(2) + ', ' + cz.toFixed(2) + ')');
    stateDirty = true;
    return true;
  };

  const meteoriteTick = () => {
    if (!meteoriteDig.active) return;
    const now = Date.now();
    if (sceneLoadBusy(now)) return;
    if (playerPos && playerPos.x !== null && playerPos.z !== null) {
      meteoriteDig.realPos = { x: playerPos.x, z: playerPos.z };
    }
    if (meteoriteDig.phase === 'next') {
      const refPos = meteoriteDig.teleport ? (meteoriteDig.serverPos || playerPos) : playerPos;
      if (!refPos) return;
      const eligible = [];
      for (const t of meteoriteDig.targets) {
        const guid = String(t.guid);
        if (meteoriteDig.doneGuids.has(guid)) continue;
        const live = gatherNodes.get(guid);
        if (!live || live.x === null || live.z === null) { meteoriteDig.doneGuids.add(guid); continue; }
        eligible.push({ t, live });
      }
      if (!eligible.length) { meteoriteFinish('done'); return; }
      eligible.sort((a, b) => {
        const da = Math.hypot(Number(a.live.x) - Number(refPos.x), Number(a.live.z) - Number(refPos.z));
        const db = Math.hypot(Number(b.live.x) - Number(refPos.x), Number(b.live.z) - Number(refPos.z));
        if (Math.abs(da - db) > 1e-6) return da - db;
        return String(a.t.guid).localeCompare(String(b.t.guid));
      });
      const chosen = eligible[0];
      const guid = String(chosen.t.guid);
      meteoriteDig.doneGuids.add(guid);
      meteoriteDig.target = { ...chosen.t, x: chosen.live.x, z: chosen.live.z, name: chosen.live.name || chosen.t.name };
      const live = chosen.live;
      const dx = Number(refPos.x) - Number(live.x), dz = Number(refPos.z) - Number(live.z);
      const dLen = Math.hypot(dx, dz) || 1;
      const stand = {
        x: Math.round((Number(live.x) + (dx / dLen) * meteoriteDig.standoffM) * 100) / 100,
        z: Math.round((Number(live.z) + (dz / dLen) * meteoriteDig.standoffM) * 100) / 100,
      };
      const dist = Math.hypot(Number(live.x) - Number(playerPos.x), Number(live.z) - Number(playerPos.z));
      if (meteoriteDig.teleport && dist > meteoriteDig.gatherRangeM) {
        if (!meteoriteReportPos(stand)) {
          meteoriteDig.lastError = 'no injector for meteorite teleport';
          meteoriteFinish('no-injector');
          return;
        }
        meteoriteDig.stats.teleports += 1;
        meteoriteDig.phase = 'settle';
        meteoriteDig.nextAt = now + meteoriteDig.settleMs;
        dlog('gather', 'meteorite auto_seek TP -> ' + (live.name || 'Meteorite Ore') + ' stand=(' + stand.x.toFixed(2) + ', ' + stand.z.toFixed(2) + ')');
        return;
      }
      meteoriteDig.phase = 'dig';
      meteoriteDig.nextAt = now + 100;
      return;
    }
    if (meteoriteDig.phase === 'settle') {
      if (now < meteoriteDig.nextAt) return;
      meteoriteDig.phase = 'dig';
      meteoriteDig.nextAt = now;
      return;
    }
    if (meteoriteDig.phase === 'dig') {
      if (now < meteoriteDig.nextAt) return;
      const t = meteoriteDig.target;
      if (!t || !gatherNodes.has(String(t.guid))) {
        meteoriteDig.target = null;
        meteoriteDig.phase = 'next';
        meteoriteDig.nextAt = now + 60;
        return;
      }
      const body = meteoriteBuildDigBody(t.guid, t.x, t.z);
      if (!body) {
        meteoriteDig.lastError = '场景 id 未知，无法发送挖陨星矿请求';
        meteoriteFinish('no-scene');
        return;
      }
      const r = injectCommand(914, body);
      if (!r) {
        meteoriteDig.lastError = 'no injector for meteorite dig';
        meteoriteFinish('no-injector');
        return;
      }
      meteoriteDig.pend = { guid: String(t.guid), at: now, rpcId: r.rpcId === undefined ? null : r.rpcId, ret: null, ackAt: 0, gone: false };
      meteoriteDig.phase = 'wait';
      dlog('gather', 'meteorite dig 914 guid=' + t.guid + ' scene=' + semantic.sceneConfigId + ' rpc=' + r.rpcId);
      return;
    }
    if (meteoriteDig.phase === 'wait') {
      const p = meteoriteDig.pend;
      if (!p) {
        meteoriteDig.phase = 'next';
        meteoriteDig.nextAt = now + 60;
        return;
      }
      const elapsed = now - p.at;
      const gotAck = p.ret !== null && p.ret !== undefined;
      if (!gotAck && !(p.gone && elapsed >= 350) && elapsed < 1800) return;
      let ok = false;
      if (gotAck) ok = p.ret === 0;
      else if (p.gone) ok = true;
      meteoriteDig.pend = null;
      if (ok) {
        meteoriteDig.stats.ores += 1;
        meteoriteDig.stats.digs += 1;
        meteoriteDig.lastRet = 0;
        meteoriteDig.lastError = null;
        gatherNodes.delete(String(p.guid));
        dlog('gather', 'meteorite dig success guid=' + p.guid + ' total=' + meteoriteDig.stats.ores);
      } else if (gotAck && p.ret === 145) {
        if (semantic.staminaPoints === null || semantic.staminaPoints > 0) semantic.staminaPoints = 0;
        semantic.staminaSource = 'packet';
        meteoriteDig.stats.refused += 1;
        meteoriteDig.lastRet = 145;
        meteoriteDig.lastError = '力气耗尽（retcode 145）';
        meteoriteFinish('no-stamina');
        return;
      } else {
        meteoriteDig.stats.refused += 1;
        if (!gotAck) meteoriteDig.stats.timeouts += 1;
        meteoriteDig.lastRet = gotAck ? p.ret : null;
        meteoriteDig.lastError = gotAck ? ('挖陨星矿被拒（retcode ' + p.ret + '）') : '挖陨星矿超时（未收到 915/5017）';
        dlog('gather', 'meteorite dig failed guid=' + p.guid + ' ret=' + (gotAck ? String(p.ret) : 'timeout'));
      }
      if (ok && meteoriteDig.fillPit && meteoriteDig.target && meteoriteTryStartFillNear(Number(meteoriteDig.target.x), Number(meteoriteDig.target.z), 5, now)) {
        return;
      }
      meteoriteDig.target = null;
      meteoriteDig.phase = 'next';
      meteoriteDig.nextAt = now + 160;
      stateDirty = true;
    }
    if (meteoriteDig.phase === 'fill') {
      const p = meteoriteDig.pend;
      if (!p) { meteoriteDig.phase = 'next'; meteoriteDig.nextAt = now + 80; return; }
      const elapsed = now - p.at;
      const gotAck = p.ret !== null && p.ret !== undefined;
      if (!gotAck && !(p.gone && elapsed >= 120) && elapsed < 1800) return;
      if (gotAck && !p.gone && elapsed < 200 && elapsed < 1800) return;
      let ok = false;
      if (gotAck) ok = p.ret === 0;
      else if (p.gone) ok = true;
      let pitStillThere = false;
      for (const q of meteoritePits.values()) {
        if (q.x === null || q.z === null || q.x === undefined || q.z === undefined) continue;
        if (Math.hypot(Number(q.x) - Number(p.fillX), Number(q.z) - Number(p.fillZ)) <= 3) { pitStillThere = true; break; }
      }
      if (p.respawned || pitStillThere) ok = false;
      meteoriteDig.pend = null;
      if (ok) {
        meteoriteDig.stats.pitsFilled = (meteoriteDig.stats.pitsFilled || 0) + 1;
        meteoriteDig.lastRet = 0;
        meteoriteDig.lastError = null;
        dlog('gather', 'meteorite fill-pit confirmed removed (shovel 125) pitGuid=' + p.guid + ' filled=' + meteoriteDig.stats.pitsFilled);
      } else {
        meteoriteDig.stats.fillFailed = (meteoriteDig.stats.fillFailed || 0) + 1;
        meteoriteFillCd.set(String(p.guid), now + 60000);
        meteoriteDig.lastRet = gotAck ? p.ret : null;
        dlog('gather', 'meteorite fill-pit NOT flattened (pit still present or respawned) pitGuid=' + p.guid + ' respawned=' + String(p.respawned) + ' stillThere=' + String(pitStillThere), undefined, 'warn');
      }
      stateDirty = true;
    }
  };

  // ---- Daily rewards: Photon-style multi-source daily claim ------------
  // Verified live on CN client (2026-12-31): Rsp retcode is field 1 (0 omitted).
  // Built-in state/parameter-verified modules: lomi, mail, express, codex, market, chef.
  // Remaining modules learn real request bodies passively from manual user clicks
  // (injected packets do not pass through handle('c2s'), so there is no self-learning).
  const dailyRspLog = [];
  let dailyRspSeq = 0;
  let dailyMailSeq = 0;
  const dailyRspTracked = new Set([2953, 2903, 1710, 10218, 10210, 9215, 1239, 1243, 1237, 3938, 11454, 11462, 11466, 11469, 11471, 11606, 9856, 11164, 8704, 10006]);
  const dailyMailMap = new Map();
  const dailyMailCooldown = new Map();
  let dailySeasonIds = [];
  let activeDailyRun = null;
  const dailyRun = { running: false, startedAt: 0, finishedAt: 0, results: {} };
  const dailyRspWaiters = new Set();

  function readPackedVarintNums(root, fieldNum) {
    const out = [];
    for (const e of pfields(root, fieldNum)) {
      if (e.w === 0 && e.v !== undefined) out.push(Number(e.v));
      else if (e.raw && e.w === 2) {
        const b = Buffer.from(e.raw);
        let pos = 0;
        while (pos < b.length) { const r = readVarintBig(b, pos); if (!r) break; out.push(Number(r.value)); pos = r.pos; }
      }
    }
    return out;
  }
  function parseCodexBlock(m) {
    if (!m || !Array.isArray(m)) return null;
    const sub = pfield(m, 1);
    if (!sub || sub.w !== 0) return null;
    const levels = new Map();
    for (const e of pfields(m, 2)) {
      if (!e.m) continue;
      const lv = numOf(pfield(e.m, 1), -1);
      if (typeof lv !== 'number' || lv < 0) continue;
      levels.set(lv, (numOf(pfield(e.m, 4), 0) || 0) !== 0);
    }
    if (!levels.size) return null;
    return { subType: Number(sub.v), levels };
  }
  function upsertDailyMailRecord(m, nowMs) {
    if (!m || !Array.isArray(m)) return;
    const idF = pfield(m, 1), atF = pfield(m, 6);
    if (!idF || idF.w !== 0 || !atF || !atF.m) return;
    const idBig = varintBigOf(idF);
    if (idBig === null || idBig === undefined) return;
    const items = pfields(atF.m, 2);
    const idStr = idBig.toString();
    dailyMailMap.set(idStr, { idStr, idBig, attachCount: items.length || 1, seq: ++dailyMailSeq, at: nowMs });
  }
  function trackDailyTraffic(direction, cmdId, body) {
    if (direction !== 's2c') return;
    const nowMs = Date.now();
    if (dailyRspTracked.has(Number(cmdId))) {
      let root = [];
      try { root = parseDeep(body); } catch { root = []; }
      dailyRspSeq += 1;
      dailyRspLog.push({ seq: dailyRspSeq, at: nowMs, cmdId: Number(cmdId), ret: numOf(pfield(root, 1), 0) || 0, root, rewardFields: pfields(root, 3).length });
      if (dailyRspLog.length > 80) dailyRspLog.splice(0, dailyRspLog.length - 80);
      const entry = dailyRspLog[dailyRspLog.length - 1];
      for (const waiter of [...dailyRspWaiters]) {
        try { waiter(entry); } catch (err) { log('[decoder] daily rsp waiter failed: ' + (err && err.message)); }
      }
    }
    try {
      if (cmdId === 9212 || cmdId === 9213) {
        const root = parseDeep(body);
        if (cmdId === 9212) {
          dailyCodexCache.clear();
          for (const f of pfields(root, 1)) { const b = parseCodexBlock(f.m); if (b) dailyCodexCache.set(b.subType, b.levels); }
        } else {
          const single = parseCodexBlock(root);
          if (single) { dailyCodexCache.set(single.subType, single.levels); }
          else for (const f of pfields(root, 1)) { const b = parseCodexBlock(f.m); if (b) dailyCodexCache.set(b.subType, b.levels); }
        }
      } else if (cmdId === 10210) {
        const root = parseDeep(body);
        const lv = numOf(pfield(root, 6), 0) || 0;
        dailyExpressCache = { level: lv, claimed: new Set(readPackedVarintNums(root, 7)), at: nowMs };
      } else if (cmdId === 3934) {
        const root = parseDeep(body);
        const outer = pfield(root, 1);
        if (outer && outer.m) dailyChefLevelCache = numOf(pfield(outer.m, 1), 0) || 0;
      } else if (cmdId === 1701) {
        // handled on c2s side; nothing on s2c
      } else if (cmdId === 1703 || cmdId === 1702) {
        const root = parseDeep(body);
        for (const f of pfields(root, 2)) { if (f.m) upsertDailyMailRecord(f.m, nowMs); }
      } else if (cmdId === 1704) {
        const root = parseDeep(body);
        const f1 = pfield(root, 1); if (f1 && f1.m) upsertDailyMailRecord(f1.m, nowMs);
      } else if (cmdId === 1706) {
        // Mail deleted: drop all cached ids conservatively (refreshed on next fetch).
        dailyMailMap.clear();
      } else if (cmdId === 11162 || cmdId === 11165) {
        const root = parseDeep(body);
        const ids = new Set(dailySeasonIds);
        for (const f of pfields(root, 2)) {
          if (!f.m) continue;
          const id = numOf(pfield(f.m, 1), 0) || 0;
          if (id > 0) ids.add(id);
        }
        dailySeasonIds = [...ids];
      }
    } catch { /* ignore malformed daily state */ }
  }
  function waitDailyRsp(rspCmd, afterSeq, timeoutMs, run) {
    // Fast path: already recorded response from the current run.
    const existing = dailyRspLog.find((e) => e.cmdId === rspCmd && e.seq > afterSeq);
    if (existing) return Promise.resolve(existing);
    if (run && run.stop) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const cancels = run && run.cancels ? run.cancels : null;
      const cleanup = () => {
        clearTimeout(timer);
        dailyRspWaiters.delete(onRsp);
        if (cancels) cancels.delete(cancelNow);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const onRsp = (e) => {
        if (e.cmdId === rspCmd && e.seq > afterSeq) finish(e);
      };
      const cancelNow = () => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);
      dailyRspWaiters.add(onRsp);
      if (cancels) cancels.add(cancelNow);
    });
  }
  const dailySleep = (ms, run) => {
    if (run && run.stop) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const cancels = run && run.cancels ? run.cancels : null;
      const cleanup = () => { clearTimeout(timer); if (cancels) cancels.delete(cancelNow); };
      const cancelNow = () => { if (settled) return; settled = true; cleanup(); resolve(); };
      const timer = setTimeout(() => { if (settled) return; settled = true; cleanup(); resolve(); }, ms);
      if (cancels) cancels.add(cancelNow);
    });
  };
  function sendDaily(cmdId, bodyBuf) {
    if (!api || typeof api.injectRaw !== 'function') return null;
    return api.injectRaw(cmdId, bodyBuf, { noRpcId: true });
  }

  async function runDailyLomi(run) {
    let ok = 0, lastRet = null;
    for (let i = 0; i < 30 && !run.stop; i += 1) {
      const s0 = dailyRspSeq;
      if (!sendDaily(2952, Buffer.alloc(0))) return { ok, note: '无注入通道' };
      const r = await waitDailyRsp(2953, s0, 1600, run);
      if (!r) return { ok, note: ok ? ('新领 ' + ok + ' 轮，后续响应超时') : '领取请求超时' };
      if (r.ret !== 0) { lastRet = r.ret; break; }
      ok += 1;
      await dailySleep(350, run);
    }
    const retLabel = lastRet === null ? '-' : lastRet;
    const noteText = ok ? ('新领 ' + ok + ' 轮足迹奖励') : ('暂无可领圈数（回码 ' + retLabel + '）');
    return { ok, note: noteText };
  }

  async function runDailyMail(run) {
    const seqStart = dailyMailSeq;
    sendDaily(1701, Buffer.alloc(0));
    await dailySleep(1100, run);
    const nowMs = Date.now();
    const list = [...dailyMailMap.values()].filter((m) => m.seq > seqStart && m.attachCount > 0 && (dailyMailCooldown.get(m.idStr) || 0) <= nowMs);
    if (!list.length) return { ok: 0, note: '飞件箱暂无待领附件（可能已全部领取）' };
    const capped = list.slice(0, 50);
    let okMails = 0, batches = 0;
    for (let i = 0; i < capped.length && !run.stop; i += 10) {
      const batch = capped.slice(i, i + 10);
      const packed = [];
      for (const m of batch) writeVarint(packed, m.idBig);
      const s0 = dailyRspSeq;
      sendDaily(1709, pbBytes(1, Buffer.from(packed)));
      const r = await waitDailyRsp(1710, s0, 2000, run);
      batches += 1;
      for (const m of batch) dailyMailCooldown.set(m.idStr, Date.now() + 10 * 60 * 1000);
      if (r && r.ret === 0) {
        okMails += batch.length;
        for (const m of batch) dailyMailMap.delete(m.idStr);
      }
      await dailySleep(450, run);
    }
    return { ok: okMails, note: '已处理 ' + batches + ' 批飞件附件，领取 ' + okMails + '/' + capped.length + ' 个飞件' };
  }

  async function runDailyExpress(run) {
    const s0 = dailyRspSeq;
    if (!sendDaily(10209, Buffer.alloc(0))) return { ok: 0, note: '无注入通道' };
    const r0 = await waitDailyRsp(10210, s0, 2000, run);
    if (!r0) return { ok: 0, note: '获取星订单数据超时' };
    const lv = numOf(pfield(r0.root, 6), 0) || 0;
    const claimed = new Set(readPackedVarintNums(r0.root, 7));
    if (lv < 2) return { ok: 0, note: '配送能力等级 ' + lv + '，暂无 2 级以上的奖励' };
    const targets = [];
    for (let l = 2; l <= Math.min(lv, 40); l += 1) if (!claimed.has(l)) targets.push(l);
    if (!targets.length) return { ok: 0, note: '配送能力等级 ' + lv + '，奖励均已领取' };
    let ok = 0;
    for (const l of targets) {
      if (run.stop) break;
      const s = dailyRspSeq;
      sendDaily(10217, pbVarint(1, l));
      const r = await waitDailyRsp(10218, s, 1500, run);
      if (r && r.ret === 0) { ok += 1; claimed.add(l); }
      await dailySleep(350, run);
    }
    return { ok, note: '配送能力等级 ' + lv + '：新领 ' + ok + '/' + targets.length + ' 项' };
  }

  async function runDailyCodex(run) {
    const cands = [];
    for (const [subType, levels] of dailyCodexCache.entries()) {
      for (const [lvl, taken] of levels.entries()) if (!taken) cands.push({ subType, lvl });
    }
    if (!cands.length) {
      return { ok: 0, note: dailyCodexCache.size ? '暂无可领收藏奖励' : '未收到万象收藏状态（请先打开一次万象收藏页）' };
    }
    cands.sort((a, b) => a.subType - b.subType || a.lvl - b.lvl);
    const capped = cands.slice(0, 80);
    let ok = 0;
    for (const c of capped) {
      if (run.stop) break;
      const s = dailyRspSeq;
      sendDaily(9214, Buffer.concat([pbVarint(1, c.subType), pbVarint(2, c.lvl)]));
      const r = await waitDailyRsp(9215, s, 1500, run);
      if (r && r.ret === 0) {
        ok += 1;
        const lvMap = dailyCodexCache.get(c.subType);
        if (lvMap) lvMap.set(c.lvl, true);
      }
      await dailySleep(350, run);
    }
    return { ok, note: '新领 ' + ok + '/' + capped.length + ' 项收藏奖励' };
  }

  async function runDailyMarket(run) {
    const parts = [];
    const s1 = dailyRspSeq;
    sendDaily(1238, Buffer.alloc(0));
    const r1 = await waitDailyRsp(1239, s1, 1500, run);
    const ok1 = r1 && r1.ret === 0 ? 1 : 0;
    const r1Text = r1 ? String(r1.ret) : '超时';
    parts.push('每日交游' + (ok1 ? '已领' : '不可领(' + r1Text + ')'));
    await dailySleep(450, run);
    if (!run.stop) {
      const s2 = dailyRspSeq;
      sendDaily(1242, Buffer.alloc(0));
      const r2 = await waitDailyRsp(1243, s2, 1500, run);
      const ok2 = r2 && r2.ret === 0 ? 1 : 0;
      const r2Text = r2 ? String(r2.ret) : '超时';
      parts.push('落地签到' + (ok2 ? '已领' : '不可领(' + r2Text + ')'));
      return { ok: ok1 + ok2, note: parts.join(' · ') };
    }
    return { ok: ok1, note: parts.join(' · ') };
  }

  async function runDailyChef(run) {
    const lv = dailyChefLevelCache || 0;
    if (lv < 1) return { ok: 0, note: '未收到烹饪能力状态' };
    const maxL = Math.min(lv, 20);
    let ok = 0, tried = 0;
    for (let l = 1; l <= maxL && !run.stop; l += 1) {
      const s = dailyRspSeq;
      sendDaily(3937, pbVarint(1, l));
      const r = await waitDailyRsp(3938, s, 1500, run);
      tried += 1;
      if (r && r.ret === 0) ok += 1;
      await dailySleep(400, run);
    }
    return { ok, note: '烹饪能力等级 ' + lv + '：新领 ' + ok + '/' + tried + ' 级（其余为已领/未达成）' };
  }

  const dailyActivityCache = new Map(); // activityId -> { id, components: [...] }
  const dailyStallCache = new Map(); // guid -> { slots: [{ itemConfigId, state, totalPrice }] }
  const dailyPlanetTreeGuids = new Set();
  function noteStallEntity(m) {
    if (!m || !Array.isArray(m)) return;
    const guid = varintBigOf(pfield(m, 1));
    if (guid === null || guid === undefined) return;
    const key = guid.toString();
    const info = pfield(m, 504);
    if (!info || !info.m) return;
    const slots = [];
    const list = pfield(info.m, 1);
    if (list && list.m) for (const s of list.m) {
      if (!s.m) continue;
      slots.push({
        itemConfigId: numOf(pfield(s.m, 1), 0) || 0,
        state: numOf(pfield(s.m, 7), 0) || 0,
        totalPrice: numOf(pfield(s.m, 3), 0) || 0,
      });
    }
    dailyStallCache.set(key, { slots });
  }
  function notePlanetTreeEntity(m) {
    if (!m || !Array.isArray(m)) return;
    const cfg = numOf(pfield(m, 3), 0) || 0;
    if (cfg < 20055 || cfg > 20074) return;
    const guid = varintBigOf(pfield(m, 1));
    if (guid === null || guid === undefined) return;
    dailyPlanetTreeGuids.add(guid.toString());
  }
  function parseActivityCenterNotify(body, replace) {
    try {
      const root = parseDeep(body);
      if (replace) dailyActivityCache.clear();
      for (const f of pfields(root, 1)) {
        if (!f.m) continue;
        const id = numOf(pfield(f.m, 1), 0) || 0;
        if (id <= 0) continue;
        const rec = { id, components: [] };
        const comps = pfield(f.m, 9);
        if (comps && comps.m) {
          for (const c of comps.m) {
            if (!c.m) continue;
            const componentType = numOf(pfield(c.m, 1), 0) || 0;
            const componentId = numOf(pfield(c.m, 2), 0) || 0;
            const entry = { componentType, componentId };
            const signIn = pfield(c.m, 3);
            if (signIn && signIn.m) {
              entry.signIn = { slots: [] };
              const slots = pfield(signIn.m, 3);
              if (slots && slots.m) for (const s of slots.m) {
                if (!s.m) continue;
                entry.signIn.slots.push({ day: numOf(pfield(s.m, 1), 0) || 0, state: numOf(pfield(s.m, 2), 0) || 0 });
              }
            }
            const tracker = pfield(c.m, 4);
            if (tracker && tracker.m) {
              entry.tracker = [];
              const list = pfield(tracker.m, 1);
              if (list && list.m) for (const r of list.m) {
                if (!r.m) continue;
                entry.tracker.push({
                  configId: numOf(pfield(r.m, 1), 0) || 0,
                  trackerId: numOf(pfield(r.m, 2), 0) || 0,
                  currentProgress: numOf(pfield(r.m, 4), 0) || 0,
                  targetProgress: numOf(pfield(r.m, 5), 0) || 0,
                  isTaken: (numOf(pfield(r.m, 7), 0) || 0) !== 0,
                });
              }
            }
            const cal = pfield(c.m, 5);
            if (cal && cal.m) {
              entry.calendar = { slots: [], cumulative: [] };
              const slots = pfield(cal.m, 3);
              if (slots && slots.m) for (const s of slots.m) {
                if (!s.m) continue;
                entry.calendar.slots.push({ day: numOf(pfield(s.m, 1), 0) || 0, state: numOf(pfield(s.m, 2), 0) || 0 });
              }
              const cum = pfield(cal.m, 7);
              if (cum && cum.m) for (const s of cum.m) {
                if (!s.m) continue;
                entry.calendar.cumulative.push({ days: numOf(pfield(s.m, 1), 0) || 0, state: numOf(pfield(s.m, 2), 0) || 0 });
              }
            }
            rec.components.push(entry);
          }
        }
        dailyActivityCache.set(id, rec);
      }
      stateDirty = true;
    } catch { /* malformed activity center notify */ }
  }
  const DAILY_SOURCE_ORDER = ['act', 'lomi', 'market', 'chef', 'hab', 'wheel', 'codex', 'mail', 'season', 'tree', 'express', 'stall'];

  async function runDailyHab(run) {
    let ok = 0, tried = 0;
    for (let lvl = 1; lvl <= 20 && !run.stop; lvl += 1) {
      const s = dailyRspSeq;
      sendDaily(11605, pbVarint(1, lvl));
      const r = await waitDailyRsp(11606, s, 1500, run);
      tried += 1;
      if (r && r.ret === 0) ok += 1;
      await dailySleep(350, run);
    }
    return { ok, note: '星球建设等级奖励：新领 ' + ok + '/' + tried + ' 级（其余为已领/未达成）' };
  }
  async function runDailyWheel(run) {
    if (!playerUid) return { ok: 0, note: '未获取到玩家 UID' };
    const s = dailyRspSeq;
    sendDaily(9855, pbVarint(1, playerUid));
    const r = await waitDailyRsp(9856, s, 1500, run);
    const ok = r && r.ret === 0 ? 1 : 0;
    return { ok, note: ok ? '好运转盘奖励已领' : '好运转盘暂无可领（' + (r ? 'ret ' + r.ret : '超时') + '）' };
  }
  async function runDailySeason(run) {
    if (!dailySeasonIds.length) return { ok: 0, note: '未收到当前赛季任务列表（请先打开一次赛季任务页）' };
    const ids = dailySeasonIds.slice(0, 20);
    let ok = 0;
    for (const tid of ids) {
      if (run.stop) break;
      const s = dailyRspSeq;
      sendDaily(11163, pbVarint(1, tid));
      const r = await waitDailyRsp(11164, s, 1500, run);
      if (r && r.ret === 0) ok += 1;
      await dailySleep(350, run);
    }
    return { ok, note: '赛季任务奖励：新领 ' + ok + '/' + ids.length + ' 项' };
  }
  async function runDailyAct(run) {
    if (!dailyActivityCache.size) return { ok: 0, note: '未收到活动中心数据（请先打开一次活动中心页）' };
    let ok = 0, attempts = 0;
    for (const rec of dailyActivityCache.values()) {
      for (const comp of rec.components) {
        if (run.stop) break;
        if (comp.signIn && Array.isArray(comp.signIn.slots)) {
          for (const slot of comp.signIn.slots) {
            if (run.stop) break;
            if (slot.state !== 0) continue; // SIGN_IN_SLOT_NOT_SIGNED
            const s = dailyRspSeq;
            sendDaily(11453, Buffer.concat([pbVarint(1, rec.id), pbVarint(2, slot.day), pbVarint(3, comp.componentId)]));
            const r = await waitDailyRsp(11454, s, 1500, run);
            attempts += 1;
            if (r && r.ret === 0) ok += 1;
            await dailySleep(350, run);
          }
        }
        if (run.stop) break;
        if (comp.tracker && Array.isArray(comp.tracker)) {
          for (const entry of comp.tracker) {
            if (run.stop) break;
            if (entry.isTaken) continue;
            if (!(Number(entry.currentProgress) >= Number(entry.targetProgress) && Number(entry.targetProgress) > 0)) continue;
            const s = dailyRspSeq;
            sendDaily(11461, pbVarint(1, entry.configId));
            const r = await waitDailyRsp(11462, s, 1500, run);
            attempts += 1;
            if (r && r.ret === 0) ok += 1;
            await dailySleep(350, run);
          }
        }
        if (run.stop) break;
        if (comp.calendar && Array.isArray(comp.calendar.cumulative)) {
          for (const slot of comp.calendar.cumulative) {
            if (run.stop) break;
            if (slot.state !== 1) continue; // CAL_SIGN_IN_CUM_UNLOCKED
            const s = dailyRspSeq;
            sendDaily(11468, Buffer.concat([pbVarint(1, rec.id), pbVarint(2, comp.componentId), pbVarint(3, slot.days)]));
            const r = await waitDailyRsp(11469, s, 1500, run);
            attempts += 1;
            if (r && r.ret === 0) ok += 1;
            await dailySleep(350, run);
          }
        }
      }
    }
    return { ok, note: '活动中心：尝试 ' + attempts + ' 项，新领 ' + ok + ' 项' };
  }
  async function runDailyStall(run) {
    if (!dailyStallCache.size) return { ok: 0, note: '未发现摊位实体（需要靠近摊位）' };
    let ok = 0, attempts = 0;
    for (const [guid, rec] of dailyStallCache.entries()) {
      if (run.stop) break;
      const slots = rec.slots || [];
      for (let i = 0; i < slots.length; i += 1) {
        if (run.stop) break;
        const slot = slots[i];
        if (slot.state !== 2) continue; // STALL_SLOT_STATE_WAIT_FOR_MONEY_COLLECTING
        const s = dailyRspSeq;
        sendDaily(10005, Buffer.concat([pbVarint(1, i + 1), pbVarint(2, BigInt(guid))]));
        const r = await waitDailyRsp(10006, s, 1500, run);
        attempts += 1;
        if (r && r.ret === 0) ok += 1;
        await dailySleep(350, run);
      }
    }
    return { ok, note: '摊位收款：尝试 ' + attempts + ' 个，成功 ' + ok + ' 个' };
  }
  async function runDailyTree(run) {
    if (!dailyPlanetTreeGuids.size) return { ok: 0, note: '未发现星球树实体（需要靠近星球树）' };
    if (!semantic.sceneConfigId || !playerUid) return { ok: 0, note: '场景/玩家信息未知' };
    const sceneIndex = pbMessage(1, [pbVarint(1, Number(semantic.sceneConfigId) || 2), pbVarint(2, 1), pbVarint(3, playerUid)]);
    let ok = 0, attempts = 0;
    for (const guid of dailyPlanetTreeGuids) {
      if (run.stop) break;
      for (let idx = 0; idx < 3; idx += 1) {
        if (run.stop) break;
        const s = dailyRspSeq;
        sendDaily(8703, Buffer.concat([sceneIndex, pbVarint(2, BigInt(guid)), pbVarint(3, idx)]));
        const r = await waitDailyRsp(8704, s, 1500, run);
        attempts += 1;
        if (r && r.ret === 0) ok += 1;
        await dailySleep(350, run);
      }
    }
    return { ok, note: '星球树条件奖励：尝试 ' + attempts + ' 项，成功 ' + ok + ' 项' };
  }
  const DAILY_BUILTIN = {
    act: runDailyAct,
    lomi: runDailyLomi,
    mail: runDailyMail,
    express: runDailyExpress,
    codex: runDailyCodex,
    market: runDailyMarket,
    chef: runDailyChef,
    hab: runDailyHab,
    wheel: runDailyWheel,
    season: runDailySeason,
    tree: runDailyTree,
    stall: runDailyStall,
  };
  const DAILY_LABELS_ZH = {
    act: '活动中心', lomi: '络米足迹', market: '星空街市', chef: '烹饪能力等级', hab: '星球建设', wheel: '好运转盘',
    codex: '万象收藏', mail: '飞件箱', season: '赛季每日任务', tree: '星球树', express: '星订单', stall: '摊位收款',
  };
  async function executeDailyClaim(keys) {
    if (dailyRun.running) return;
    dailyRun.running = true;
    dailyRun.stop = false;
    dailyRun.results = {};
    dailyRun.startedAt = Date.now();
    dailyRun.finishedAt = 0;
    const run = { stop: false, cancels: new Set() };
    activeDailyRun = run;
    try {
      const ordered = DAILY_SOURCE_ORDER.filter((k) => keys.includes(k));
      for (const key of ordered) {
        if (run.stop) { dailyRun.results[key] = { ok: 0, status: 'skip', note: '已取消' }; continue; }
        dailyRun.results[key] = { ok: 0, status: 'running', note: '正在领取...' };
        stateDirty = true;
        try {
          const fn = DAILY_BUILTIN[key];
          const out = await fn(run);
          dailyRun.results[key] = { ok: out.ok || 0, status: run.stop ? 'skip' : 'done', note: out.note || '' };
        } catch (err) {
          dailyRun.results[key] = { ok: 0, status: 'error', note: '出错：' + (err && err.message ? err.message : String(err)) };
        }
        stateDirty = true;
        if (ordered.indexOf(key) < ordered.length - 1 && !run.stop) await dailySleep(1200, run); // Photon module gap
      }
    } finally {
      for (const cancel of [...run.cancels]) { try { cancel(); } catch { /* ignore */ } }
      run.cancels.clear();
      if (activeDailyRun === run) activeDailyRun = null;
      dailyRun.running = false;
      dailyRun.finishedAt = Date.now();
      stateDirty = true;
    }
  }
  function startDailyClaim(opts = {}) {
    if (dailyRun.running) return { ok: false, error: '每日领取正在运行中', state: api.getDailyClaimState() };
    // Optional sources contract: omitted means the 6 built-in modules; an array
    // must contain only known source keys (unknown entries are rejected, not dropped).
    let keys;
    if (opts.sources === undefined) keys = Object.keys(DAILY_BUILTIN);
    else if (!Array.isArray(opts.sources)) return { ok: false, error: 'sources 必须是字符串数组', state: api.getDailyClaimState() };
    else {
      const unknown = opts.sources.filter((k) => typeof k !== 'string' || !DAILY_SOURCE_ORDER.includes(k));
      if (unknown.length) return { ok: false, error: '未知的领取来源：' + unknown.map((x) => String(x)).join(', '), state: api.getDailyClaimState() };
      keys = [...new Set(opts.sources)];
    }
    if (!keys.length) return { ok: false, error: '请至少勾选一个领取来源', state: api.getDailyClaimState() };
    executeDailyClaim(keys).catch(() => { dailyRun.running = false; });
    return { ok: true, state: api.getDailyClaimState() };
  }
  function stopDailyClaim() {
    if (activeDailyRun) {
      activeDailyRun.stop = true;
      for (const cancel of [...activeDailyRun.cancels]) { try { cancel(); } catch { /* ignore */ } }
      activeDailyRun.cancels.clear();
    }
    return api.getDailyClaimState();
  }
  // Shared mutable handle so stopDailyClaim always flips the active run object.

  // ---- Star events: 飞流星 (insect catch) / 漂流星 (pickup) ----------------
  // Pacing & per-target exponential backoff follow yoko008/Photon catch_star & loot_on.
  const starEvent = {
    catchShootingStar: false, pickDriftingStar: false, catchRangeM: 120, rangeM: 120,
    pickTeleport: true,       // auto-seek teleport for drifting-star pickup (default on when enabled)
    pickRangeM: 4,            // direct pickup radius around current reported position
    standoffM: 2,             // stand this far from star on arrival
    settleMs: 400,            // settle wait after position report before sending 943
    idleRestoreMs: 4000,      // restore real position after 4s with no remaining star targets
    teleports: 0,
    seek: { phase: 'idle', targetGuid: null, stand: null, originPos: null, serverPos: null, nextAt: 0, idleSince: 0, lastMoveAt: 0 },
    attempts: 0, caught: 0, picked: 0, refused: 0,
    pendCatch: new Map(), pendPick: new Map(), backOff: new Map(),
    nextCatchAt: 0, nextPickAt: 0, lastError: null,
  };
  const starBuildCatchBody = (guid) => Buffer.concat([
    pbVarint(1, playerGuid || 0), pbVarint(2, 236), pbVarint(3, guid), pbVarint(11, 1),
    pbMessage(14, [pbVarint(1, 889), pbVarint(2, 441), pbVarint(3, 1)]),
  ]);
  const starLiveNodes = (category) => [...gatherNodes.values()].filter((n) => n.category === category);
  const starAllowed = (guid, now) => {
    const g = String(guid);
    const b = starEvent.backOff.get(g);
    if (b && b.until > now) return false;
    if (starEvent.pendCatch.has(g) || starEvent.pendPick.has(g)) return false;
    return true;
  };
  const starNoteTried = (guid, baseSec) => {
    const g = String(guid);
    const prev = starEvent.backOff.get(g) || { n: 0 };
    const n = Math.min(12, (prev.n || 0) + 1);
    const w = Math.min(30.0, baseSec * Math.pow(2, n - 1));
    starEvent.backOff.set(g, { n, until: Date.now() + Math.round(w * 1000) });
  };
  function starEventOnCatchAck(ret, objGuid) {
    if (!starEvent.pendCatch.size) return false;
    let key = objGuid !== null && objGuid !== undefined ? String(objGuid) : null;
    if (key && !starEvent.pendCatch.has(key)) return false;
    if (!key) key = starEvent.pendCatch.keys().next().value;
    starEvent.pendCatch.delete(key);
    const now = Date.now();
    if (ret === 0) {
      starEvent.caught += 1;
      gatherNodes.delete(key);
      starEvent.backOff.set(key, { n: 1, until: now + 3000 });
      dlog('capture', 'flying star caught guid=' + key);
    } else if (ret === 145) {
      starEvent.catchShootingStar = false;
      starEvent.lastError = 'stamina is 0 (retcode 145) - flying-star catch disabled';
      starEvent.refused += 1;
    } else {
      starEvent.refused += 1;
      const b = starEvent.backOff.get(key) || { n: 1 };
      starEvent.backOff.set(key, { n: b.n, until: Math.max(b.until || 0, now + 4000) });
      starEvent.lastError = 'flying-star catch rejected retcode ' + ret;
      dlog('capture', starEvent.lastError);
    }
    return true;
  }
  function starEventOnPickAck(ret, guid) {
    if (!starEvent.pendPick.size) return false;
    let key = guid !== null && guid !== undefined ? String(guid) : null;
    if (key && !starEvent.pendPick.has(key)) return false;
    if (!key) key = starEvent.pendPick.keys().next().value;
    starEvent.pendPick.delete(key);
    const now = Date.now();
    if (ret === 0) {
      starEvent.picked += 1;
      gatherNodes.delete(key);
      starEvent.backOff.set(key, { n: 1, until: now + 3000 });
      dlog('gather', 'drifting star picked guid=' + key);
    } else {
      starEvent.refused += 1;
      const b = starEvent.backOff.get(key) || { n: 1 };
      starEvent.backOff.set(key, { n: b.n, until: Math.max(b.until || 0, now + 4000) });
      starEvent.lastError = 'drifting-star pickup rejected retcode ' + ret;
    }
    return true;
  }
  function starEventOnRemoveBody(body) {
    if (!starEvent.pendCatch.size && !starEvent.pendPick.size) return;
    try {
      const root = parseDeep(body);
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          const guid = v.value.toString();
          const now = Date.now();
          if (starEvent.pendCatch.delete(guid)) {
            starEvent.caught += 1;
            starEvent.backOff.set(guid, { n: 1, until: now + 3000 });
          }
          if (starEvent.pendPick.delete(guid)) {
            starEvent.picked += 1;
            starEvent.backOff.set(guid, { n: 1, until: now + 3000 });
          }
        }
      }
    } catch { /* ignore */ }
  }
  function starByDistanceTo(list, pos) {
    return list.slice().sort((a, b) => {
      const da = Math.hypot(Number(a.x) - Number(pos.x), Number(a.z) - Number(pos.z));
      const db = Math.hypot(Number(b.x) - Number(pos.x), Number(b.z) - Number(pos.z));
      return da - db;
    });
  }

  // ---- Shell & coral beachcombing + optional pliers sea-catch (Photon Tag 48) ---
  // Shell/coral entities (42014-42016 贝壳, 42017-42018 珊瑚枝, type 22) are ALWAYS
  // collected by PICKUP (cmd 943, f1=target f3=playerGuid).
  // Optional "赶海钳模式" (catchSea) additionally hunts the coastal creatures
  // (shore kind / entityType 26, config 43xxx: crabs/shrimp/urchins/lobsters...) that
  // spawn around the shore after gathering: cmd 125 f2=520 (pliers) via the verified
  // petit-pro build_catch layout. 125 catches and 943 pickups share one seek state
  // machine and one pending map; cmd field distinguishes which stat gets credited.

  function shellGatherTargetType(configId) {
    const id = Number(configId);
    if (CORAL_BRANCH_IDS.has(id)) return 'coral';
    if (SHELL_GATHER_IDS.has(id)) return 'shell';
    return null;
  }

  function shellGatherSeaNodes(now) {
    const out = [];
    if (!shellGather.catchSea) return out;
    if (semantic.staminaPoints !== null && semantic.staminaPoints <= 0) return out;
    for (const c of creatures.values()) {
      if (c.kind !== 'shore' && Number(c.type) !== 26) continue;
      if (c.x === null || c.x === undefined || c.z === null || c.z === undefined) continue;
      out.push({
        guid: String(c.guid),
        configId: c.configId,
        name: c.nameZh || c.name || String(c.configId),
        x: c.x, y: c.y, z: c.z,
        action: 'sea',
      });
    }
    return out;
  }

  function shellGatherNodes() {
    const out = [];
    for (const n of gatherNodes.values()) {
      const t = shellGatherTargetType(n.configId);
      if (!t) continue;
      if (n.droppedByPlayer) continue;
      if (t === 'shell' && !shellGather.includeShells) continue;
      if (t === 'coral' && !shellGather.includeCorals) continue;
      if (n.x === null || n.z === null) continue;
      out.push({
        guid: String(n.guid),
        configId: n.configId,
        name: n.name,
        x: n.x, y: n.y, z: n.z,
        action: 'pick',
      });
    }
    return out;
  }

  function shellGatherResetSeek() {
    const s = shellGather.seek;
    s.phase = 'idle';
    s.targetGuid = null;
    s.stand = null;
    s.originPos = null;
    s.serverPos = null;
    s.nextAt = 0;
    s.idleSince = 0;
    s.lastMoveAt = lastMoveReportAt;
  }

  function shellGatherResetForScene() {
    shellGatherResetSeek();
    shellGather.pendPick.clear();
    shellGather.backOff.clear();
    shellGather.seekCd.clear();
    shellGather.nextAt = 0;
  }

  function shellGatherReportPos(pos, snapY = true) {
    if (!playerGuid || !pos) return false;
    let y = Number(pos.y) || 0;
    if (Math.abs(y) < 0.001 && playerPos && Number.isFinite(Number(playerPos.y))) y = Number(playerPos.y);
    if (snapY) { const sy = snapTerrainYAt(pos.x, pos.z); if (sy !== null) y = sy; }
    const r = injectCommand(150, jobPosBody(Number(pos.x), y, Number(pos.z)));
    return !!r;
  }

  function shellGatherRestoreOrigin() {
    const origin = shellGather.seek.originPos;
    const wasAway = shellGather.seek.phase !== 'idle';
    shellGatherResetSeek();
    if (!wasAway || !origin || !playerGuid) return false;
    const ok = shellGatherReportPos(origin, false);
    if (ok) dlog('gather', 'shell/coral gather restored real player pos (' + Number(origin.x).toFixed(2) + ', ' + Number(origin.z).toFixed(2) + ')');
    return ok;
  }

  function shellGatherNoteBackOff(guid, baseMs, now) {
    const key = String(guid);
    const prev = shellGather.backOff.get(key);
    const n = prev && prev.until + 2000 > now ? prev.n + 1 : 1;
    const wait = Math.min(30000, baseMs * Math.pow(2, n - 1));
    shellGather.backOff.set(key, { n, until: now + wait });
  }

  function shellGatherAllowed(guid, now) {
    const key = String(guid);
    if (shellGather.pendPick.has(key)) return false;
    const b = shellGather.backOff.get(key);
    if (b && b.until > now) return false;
    return true;
  }

  function shellGatherBuildPliersBody(targetGuid) {
    const aux = Buffer.concat([pbVarint(1, 889), pbVarint(2, 441), pbVarint(3, 1)]);
    return Buffer.concat([
      pbVarint(1, playerGuid),
      pbVarint(2, 520),
      pbVarint(3, BigInt(targetGuid)),
      pbVarint(11, 1),
      pbBytes(14, aux),
    ]);
  }

  function shellGatherSendOne(cand, now) {
    if (!playerGuid) return false;
    const key = String(cand.guid);
    const cmd = cand.action === 'sea' ? 125 : 943;
    const body = cmd === 125
      ? shellGatherBuildPliersBody(key)
      : Buffer.concat([pbVarint(1, BigInt(key)), pbVarint(3, playerGuid)]);
    const r = injectCommand(cmd, body);
    if (!r) { shellGather.lastError = 'no injector for shell/coral gather'; return false; }
    shellGather.pendPick.set(key, { at: now, cmd, rpcId: r.rpcId === undefined ? null : r.rpcId, confirmed: false });
    shellGatherNoteBackOff(key, 1400, now);
    shellGather.attempts += 1;
    if (cmd === 125) {
      shellGather.seaAttempts += 1;
      dlog('gather', 'sea creature pliers 125 tool=520 guid=' + key);
    } else {
      dlog('gather', 'shell/coral pickup 943 guid=' + key);
    }
    return true;
  }

  function shellGatherBeginSeek(target, now) {
    if (!playerPos || playerPos.x === null || playerPos.z === null || !playerGuid) return false;
    const dx = Number(playerPos.x) - Number(target.x), dz = Number(playerPos.z) - Number(target.z);
    const dLen = Math.hypot(dx, dz) || 1;
    const stand = {
      x: Math.round((Number(target.x) + (dx / dLen) * shellGather.standoffM) * 100) / 100,
      z: Math.round((Number(target.z) + (dz / dLen) * shellGather.standoffM) * 100) / 100,
    };
    let origin = shellGather.seek.originPos;
    if (!origin || shellGather.seek.phase === 'idle') {
      origin = { x: Number(playerPos.x), y: Number(playerPos.y) || 0, z: Number(playerPos.z) };
    }
    const targetY = Number(target.y);
    const reportTarget = Number.isFinite(targetY) ? { x: stand.x, y: targetY, z: stand.z } : { x: stand.x, y: origin.y, z: stand.z };
    if (!shellGatherReportPos(reportTarget)) { shellGather.lastError = 'no injector for shell/coral teleport'; return false; }
    const seek = shellGather.seek;
    seek.phase = 'settle';
    seek.originPos = origin;
    seek.stand = stand;
    seek.serverPos = stand;
    seek.targetGuid = String(target.guid);
    seek.nextAt = now + shellGather.settleMs;
    seek.idleSince = 0;
    seek.lastMoveAt = lastMoveReportAt;
    shellGather.teleports += 1;
    shellGather.nextAt = now + shellGather.settleMs;
    shellGather.seekCd.set(String(target.guid), now + 4000);
    dlog('gather', 'shell/coral auto_seek TP -> guid=' + target.guid + ' stand=(' + stand.x + ', ' + stand.z + ')');
    return true;
  }

  function shellGatherSendBatch(list, now) {
    // Shells/coral spawn with minimum spacing: always pick up individually via 943 (sea via 125 in SendOne).
    let sent = 0;
    for (const n of list) {
      if (sent >= shellGather.batchMax) break;
      if (shellGatherSendOne(n, now)) sent += 1;
    }
    if (sent > 0) shellGather.nextAt = now + shellGather.intervalMs;
    else shellGather.nextAt = now + 250;
  }

  function shellGatherStep(now, range) {
    const seek = shellGather.seek;
    const cands = shellGatherNodes().concat(shellGatherSeaNodes(now)).filter((n) => shellGatherAllowed(n.guid, now));
    const byDistTo = (pos) => (a, b) => {
      const d = Math.hypot(Number(a.x) - pos.x, Number(a.z) - pos.z) - Math.hypot(Number(b.x) - pos.x, Number(b.z) - pos.z);
      if (Math.abs(d) > 1e-6) return d;
      // Tie-break: mobile sea creatures before static shells at equal distance.
      if (a.action !== b.action) return a.action === 'sea' ? -1 : 1;
      return String(a.guid).localeCompare(String(b.guid));
    };
    const rp = { x: Number(playerPos.x), z: Number(playerPos.z) };
    const dist2d = (n, p) => Math.hypot(Number(n.x) - Number(p.x), Number(n.z) - Number(p.z));

    if (!shellGather.teleport) {
      const near = cands.filter((n) => dist2d(n, rp) <= shellGather.gatherRangeM).sort(byDistTo(rp));
      shellGatherSendBatch(near, now);
      return;
    }

    if (seek.phase === 'settle' && now >= seek.nextAt) {
      seek.phase = 'anchored';
      seek.targetGuid = null;
      seek.idleSince = 0;
    }
    if (seek.phase === 'anchored') {
      const sp = seek.serverPos || rp;
      const near = cands.filter((n) => dist2d(n, sp) <= shellGather.gatherRangeM).sort(byDistTo(sp));
      if (near.length) {
        shellGatherSendBatch(near, now);
        seek.idleSince = 0;
        return;
      }
      const far = cands.filter((n) => {
        if (dist2d(n, rp) > range) return false;
        return (shellGather.seekCd.get(String(n.guid)) || 0) <= now;
      });
      if (far.length) {
        far.sort(byDistTo(sp));
        shellGatherBeginSeek(far[0], now);
        return;
      }
      if (!seek.idleSince) seek.idleSince = now;
      if (now - seek.idleSince >= shellGather.idleRestoreMs) shellGatherRestoreOrigin();
      shellGather.nextAt = now + 250;
      return;
    }

    const nearReal = cands.filter((n) => dist2d(n, rp) <= shellGather.gatherRangeM).sort(byDistTo(rp));
    if (nearReal.length) {
      shellGatherSendBatch(nearReal, now);
      return;
    }
    const farReal = cands.filter((n) => {
      if (dist2d(n, rp) > range) return false;
      return (shellGather.seekCd.get(String(n.guid)) || 0) <= now;
    });
    if (farReal.length) {
      farReal.sort(byDistTo(rp));
      shellGatherBeginSeek(farReal[0], now);
      return;
    }
    shellGather.nextAt = now + 300;
  }

  function shellGatherOnPickAck(ret, guid) {
    let key = guid !== null && guid !== undefined ? String(guid) : null;
    if (key) {
      const entry = shellGather.pendPick.get(key);
      if (!entry || entry.cmd !== 943) return false;
    } else {
      for (const [k, e] of shellGather.pendPick.entries()) {
        if (e.cmd === 943) { key = k; break; }
      }
      if (!key) return false;
    }
    const prevEntry = shellGather.pendPick.get(key);
    shellGather.pendPick.delete(key);
    const now = Date.now();
    if (prevEntry && prevEntry.confirmed) {
      gatherNodes.delete(key);
      shellGather.backOff.set(key, { n: 1, until: now + 3000 });
      return true;
    }
    shellGather.lastRet = ret;
    if (ret === 0) {
      shellGather.picked += 1;
      shellGather.lastError = null;
      gatherNodes.delete(key);
      shellGather.backOff.set(key, { n: 1, until: now + 3000 });
    } else {
      shellGather.refused += 1;
      shellGatherNoteBackOff(key, 1800, now);
      shellGather.lastError = '贝壳/珊瑚拾取被拒（retcode ' + ret + '）';
    }
    stateDirty = true;
    return true;
  }

  function shellGatherOnAttackAck(ret, objGuid, rpcId) {
    if (!shellGather.pendPick.size) return false;
    let key = null;
    if (objGuid !== null && objGuid !== undefined) {
      // Explicit target guid always wins; never fall back to another in-flight target.
      const cand = String(objGuid);
      const e = shellGather.pendPick.get(cand);
      if (!e || e.cmd !== 125) return false;
      key = cand;
    } else if (rpcId !== null && rpcId !== undefined) {
      for (const [k, e] of shellGather.pendPick.entries()) {
        if (e.cmd === 125 && e.rpcId !== null && Number(e.rpcId) === Number(rpcId)) { key = k; break; }
      }
    }
    if (!key) return false;
    const prevEntry = shellGather.pendPick.get(key);
    shellGather.pendPick.delete(key);
    const now = Date.now();
    shellGather.lastRet = ret;
    if (prevEntry && prevEntry.confirmed) {
      if (ret !== 145) shellGather.lastError = null;
    } else if (ret === 145) {
      if (semantic.staminaPoints === null || semantic.staminaPoints > 0) semantic.staminaPoints = 0;
      semantic.staminaSource = 'packet';
      shellGather.refused += 1;
      shellGather.lastError = '赶海钳力气耗尽（145），抓海岸生物已暂停；贝壳/珊瑚拾取继续';
      shellGather.backOff.set(key, { n: 1, until: now + 8000 });
    } else if (ret === 0) {
      shellGather.seaCaught += 1;
      shellGather.lastError = null;
      shellGather.backOff.set(key, { n: 1, until: now + 1500 });
    } else {
      shellGather.refused += 1;
      shellGatherNoteBackOff(key, 2000, now);
      shellGather.lastError = '海岸生物抓取被拒（retcode ' + ret + '）';
    }
    stateDirty = true;
    return true;
  }

  function shellGatherOnRemoveBody(body) {
    if (!shellGather.pendPick.size && !shellGather.backOff.size) return;
    try {
      const root = parseDeep(body);
      const now = Date.now();
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          const guid = v.value.toString();
          const p = shellGather.pendPick.get(guid);
          if (p && !p.confirmed) {
            p.confirmed = true;
            p.at = now;
            if (p.cmd === 125) shellGather.seaCaught += 1;
            else { shellGather.picked += 1; gatherNodes.delete(guid); }
            shellGather.lastRet = 0;
            shellGather.lastError = null;
          }
          shellGather.backOff.set(guid, { n: 1, until: now + (p ? 2000 : 15000) });
        }
      }
      stateDirty = true;
    } catch { /* malformed 5017 */ }
  }

  const shellGatherTick = () => {
    const now = Date.now();
    for (const [g, p] of shellGather.pendPick) {
      const limitMs = p.confirmed ? 1500 : 1800;
      if (now - p.at > limitMs) {
        shellGather.pendPick.delete(g);
        if (!p.confirmed) {
          shellGather.timeouts += 1;
          shellGatherNoteBackOff(g, 2500, now);
        }
      }
    }
    for (const [g, b] of shellGather.backOff) if (b.until < now - 60000) shellGather.backOff.delete(g);
    if (shellGather.seek.phase !== 'idle' && lastMoveReportAt > (shellGather.seek.lastMoveAt || 0)) shellGatherResetSeek();
    if (sceneLoadBusy(now)) {
      shellGatherResetSeek();
      return;
    }
    if (!shellGather.enabled || toolJob.active || autoRefresh.phase !== 'idle') {
      if (shellGather.seek.phase !== 'idle') shellGatherRestoreOrigin();
      return;
    }
    if (!playerGuid || typeof onInject !== 'function') return;
    if (!playerPos || playerPos.x === null || playerPos.z === null) return;
    if (now < shellGather.nextAt) return;
    if (lootPickup.seek.phase !== 'idle') return;
    const range = Number(shellGather.rangeM) > 0 ? Number(shellGather.rangeM) : 120;
    shellGatherStep(now, range);
  };

  const shellGatherState = () => {
    let shellsLive = 0, coralsLive = 0, seaLive = 0;
    for (const n of gatherNodes.values()) {
      if (n.droppedByPlayer) continue;
      const t = shellGatherTargetType(n.configId);
      if (t === 'shell') shellsLive += 1;
      if (t === 'coral') coralsLive += 1;
    }
    for (const c of creatures.values()) {
      if (c.kind === 'shore' || Number(c.type) === 26) seaLive += 1;
    }
    const seek = shellGather.seek;
    let target = null;
    if (seek.targetGuid !== null) {
      const n = gatherNodes.get(seek.targetGuid) || creatures.get(seek.targetGuid);
      target = { guid: seek.targetGuid, configId: n ? n.configId : null, name: n ? (n.nameZh || n.name) : null };
    }
    const seaPaused = shellGather.catchSea && semantic.staminaPoints !== null && semantic.staminaPoints <= 0;
    return {
      enabled: shellGather.enabled,
      includeShells: shellGather.includeShells,
      includeCorals: shellGather.includeCorals,
      teleport: shellGather.teleport,
      catchSea: shellGather.catchSea,
      seaPaused,
      seaLive,
      rangeM: shellGather.rangeM,
      standoffM: shellGather.standoffM,
      gatherRangeM: shellGather.gatherRangeM,
      settleMs: shellGather.settleMs,
      teleports: shellGather.teleports,
      attempts: shellGather.attempts,
      picked: shellGather.picked,
      seaAttempts: shellGather.seaAttempts,
      seaCaught: shellGather.seaCaught,
      refused: shellGather.refused,
      timeouts: shellGather.timeouts,
      inFlightPick: shellGather.pendPick.size,
      seekPhase: seek.phase,
      teleported: seek.phase !== 'idle',
      shellsLive, coralsLive,
      target,
      lastError: shellGather.lastError,
      lastRet: shellGather.lastRet,
    };
  };

  const setShellGather = (opts = {}) => {
    if (typeof opts.enabled === 'boolean') shellGather.enabled = opts.enabled;
    if (typeof opts.includeShells === 'boolean') shellGather.includeShells = opts.includeShells;
    if (typeof opts.includeCorals === 'boolean') shellGather.includeCorals = opts.includeCorals;
    if (typeof opts.teleport === 'boolean') shellGather.teleport = opts.teleport;
    if (typeof opts.catchSea === 'boolean') shellGather.catchSea = opts.catchSea;
    if (Number.isFinite(Number(opts.rangeM))) shellGather.rangeM = Math.max(1, Math.min(500, Number(opts.rangeM)));
    if (Number.isFinite(Number(opts.standoffM))) shellGather.standoffM = Math.max(0.8, Math.min(4, Number(opts.standoffM)));
    if (Number.isFinite(Number(opts.gatherRangeM))) shellGather.gatherRangeM = Math.max(2, Math.min(10, Number(opts.gatherRangeM)));
    if (Number.isFinite(Number(opts.settleMs))) shellGather.settleMs = Math.max(100, Math.min(2000, Math.round(Number(opts.settleMs))));
    shellGather.nextAt = 0;
    if (!shellGather.enabled || !shellGather.teleport) shellGatherRestoreOrigin();
    if (shellGather.enabled) shellGather.lastError = null;
    stateDirty = true;
    return shellGatherState();
  };

  // ---- Seasonal snowdrift sweep (cmd 4325 / 4326) ----
  function snowdriftNodes() {
    const out = [];
    for (const n of gatherNodes.values()) {
      if (!SNOWDRIFT_CONFIG_IDS.has(Number(n.configId))) continue;
      if (n.x === null || n.z === null) continue;
      out.push({
        guid: String(n.guid),
        configId: n.configId,
        name: n.name,
        x: n.x, y: n.y, z: n.z,
      });
    }
    return out;
  }

  function snowdriftResetSeek() {
    const s = snowdriftGather.seek;
    s.phase = 'idle';
    s.targetGuid = null;
    s.stand = null;
    s.originPos = null;
    s.serverPos = null;
    s.nextAt = 0;
    s.idleSince = 0;
    s.lastMoveAt = lastMoveReportAt;
  }

  function snowdriftGatherResetForScene() {
    snowdriftResetSeek();
    snowdriftGather.pend.clear();
    snowdriftGather.backOff.clear();
    snowdriftGather.seekCd.clear();
    snowdriftGather.nextAt = 0;
  }

  function snowdriftReportPos(pos, snapY = true) {
    if (!playerGuid || !pos) return false;
    let y = Number(pos.y) || 0;
    if (Math.abs(y) < 0.001 && playerPos && Number.isFinite(Number(playerPos.y))) y = Number(playerPos.y);
    if (snapY) { const sy = snapTerrainYAt(pos.x, pos.z); if (sy !== null) y = sy; }
    const r = injectCommand(150, jobPosBody(Number(pos.x), y, Number(pos.z)));
    return !!r;
  }

  function snowdriftRestoreOrigin() {
    const origin = snowdriftGather.seek.originPos;
    const wasAway = snowdriftGather.seek.phase !== 'idle';
    snowdriftResetSeek();
    if (!wasAway || !origin || !playerGuid) return false;
    const ok = snowdriftReportPos(origin, false);
    if (ok) dlog('gather', 'snowdrift sweep restored real player pos (' + Number(origin.x).toFixed(2) + ', ' + Number(origin.z).toFixed(2) + ')');
    return ok;
  }

  function snowdriftNoteBackOff(guid, baseMs, now) {
    const key = String(guid);
    const prev = snowdriftGather.backOff.get(key);
    const n = prev && prev.until + 2000 > now ? prev.n + 1 : 1;
    const wait = Math.min(30000, baseMs * Math.pow(2, n - 1));
    snowdriftGather.backOff.set(key, { n, until: now + wait });
  }

  function snowdriftAllowed(guid, now) {
    const key = String(guid);
    if (snowdriftGather.pend.has(key)) return false;
    const b = snowdriftGather.backOff.get(key);
    if (b && b.until > now) return false;
    return true;
  }

  function snowdriftSendOne(cand, now) {
    if (!playerGuid) return false;
    const key = String(cand.guid);
    // WeatherActivitySnowdriftInteractReq: uint64 snowdrift_guid = 1.
    const body = pbVarint(1, BigInt(key));
    const r = injectCommand(4325, body);
    if (!r) { snowdriftGather.lastError = 'no injector for snowdrift sweep'; return false; }
    snowdriftGather.pend.set(key, { at: now, rpcId: r.rpcId === undefined ? null : r.rpcId, confirmed: false });
    snowdriftNoteBackOff(key, 1500, now);
    snowdriftGather.attempts += 1;
    dlog('gather', 'snowdrift interact 4325 guid=' + key);
    return true;
  }

  function snowdriftBeginSeek(target, now) {
    if (!playerPos || playerPos.x === null || playerPos.z === null || !playerGuid) return false;
    const dx = Number(playerPos.x) - Number(target.x), dz = Number(playerPos.z) - Number(target.z);
    const dLen = Math.hypot(dx, dz) || 1;
    const stand = {
      x: Math.round((Number(target.x) + (dx / dLen) * snowdriftGather.standoffM) * 100) / 100,
      z: Math.round((Number(target.z) + (dz / dLen) * snowdriftGather.standoffM) * 100) / 100,
    };
    let origin = snowdriftGather.seek.originPos;
    if (!origin || snowdriftGather.seek.phase === 'idle') {
      origin = { x: Number(playerPos.x), y: Number(playerPos.y) || 0, z: Number(playerPos.z) };
    }
    const targetY = Number(target.y);
    const reportTarget = Number.isFinite(targetY) ? { x: stand.x, y: targetY, z: stand.z } : { x: stand.x, y: origin.y, z: stand.z };
    if (!snowdriftReportPos(reportTarget)) { snowdriftGather.lastError = 'no injector for snowdrift teleport'; return false; }
    const seek = snowdriftGather.seek;
    seek.phase = 'settle';
    seek.originPos = origin;
    seek.stand = stand;
    seek.serverPos = stand;
    seek.targetGuid = String(target.guid);
    seek.nextAt = now + snowdriftGather.settleMs;
    seek.idleSince = 0;
    seek.lastMoveAt = lastMoveReportAt;
    snowdriftGather.teleports += 1;
    snowdriftGather.nextAt = now + snowdriftGather.settleMs;
    snowdriftGather.seekCd.set(String(target.guid), now + 4000);
    dlog('gather', 'snowdrift auto_seek TP -> guid=' + target.guid + ' stand=(' + stand.x + ', ' + stand.z + ')');
    return true;
  }

  function snowdriftStep(now, range) {
    const seek = snowdriftGather.seek;
    const cands = snowdriftNodes().filter((n) => snowdriftAllowed(n.guid, now));
    const byDistTo = (pos) => (a, b) => Math.hypot(Number(a.x) - pos.x, Number(a.z) - pos.z) - Math.hypot(Number(b.x) - pos.x, Number(b.z) - pos.z);
    const rp = { x: Number(playerPos.x), z: Number(playerPos.z) };
    const dist2d = (n, p) => Math.hypot(Number(n.x) - Number(p.x), Number(n.z) - Number(p.z));
    const send = (cand) => {
      if (snowdriftSendOne(cand, now)) snowdriftGather.nextAt = now + snowdriftGather.intervalMs;
      else snowdriftGather.nextAt = now + 500;
    };

    if (!snowdriftGather.teleport) {
      const near = cands.filter((n) => dist2d(n, rp) <= snowdriftGather.gatherRangeM).sort(byDistTo(rp));
      if (near.length) send(near[0]);
      else snowdriftGather.nextAt = now + 300;
      return;
    }

    if (seek.phase === 'settle' && now >= seek.nextAt) {
      seek.phase = 'anchored';
      seek.targetGuid = null;
      seek.idleSince = 0;
    }
    if (seek.phase === 'anchored') {
      const sp = seek.serverPos || rp;
      const near = cands.filter((n) => dist2d(n, sp) <= snowdriftGather.gatherRangeM).sort(byDistTo(sp));
      if (near.length) {
        send(near[0]);
        seek.idleSince = 0;
        return;
      }
      const far = cands.filter((n) => {
        if (dist2d(n, rp) > range) return false;
        return (snowdriftGather.seekCd.get(String(n.guid)) || 0) <= now;
      });
      if (far.length) {
        far.sort(byDistTo(sp));
        snowdriftBeginSeek(far[0], now);
        return;
      }
      if (!seek.idleSince) seek.idleSince = now;
      if (now - seek.idleSince >= snowdriftGather.idleRestoreMs) snowdriftRestoreOrigin();
      snowdriftGather.nextAt = now + 250;
      return;
    }

    const nearReal = cands.filter((n) => dist2d(n, rp) <= snowdriftGather.gatherRangeM).sort(byDistTo(rp));
    if (nearReal.length) {
      send(nearReal[0]);
      return;
    }
    const farReal = cands.filter((n) => {
      if (dist2d(n, rp) > range) return false;
      return (snowdriftGather.seekCd.get(String(n.guid)) || 0) <= now;
    });
    if (farReal.length) {
      farReal.sort(byDistTo(rp));
      snowdriftBeginSeek(farReal[0], now);
      return;
    }
    snowdriftGather.nextAt = now + 300;
  }

  function snowdriftAccumulateRewards(rewards) {
    const list = [];
    for (const rw of (Array.isArray(rewards) ? rewards : [])) {
      if (!rw) continue;
      const cid = Number(rw.configId);
      const cnt = Number(rw.count);
      if (!Number.isFinite(cid) || cid <= 0 || !Number.isFinite(cnt) || cnt <= 0) continue;
      list.push({ configId: cid, count: cnt });
      snowdriftGather.rewardTotals[cid] = (snowdriftGather.rewardTotals[cid] || 0) + cnt;
      if (cid === SNOW_CRYSTAL_CONFIG_ID) snowdriftGather.crystals += cnt;
    }
    if (list.length) snowdriftGather.lastRewards = list;
  }

  function snowdriftOnInteractAck(ret, guid, rewards) {
    let key = guid !== null && guid !== undefined ? String(guid) : null;
    if (key) {
      if (!snowdriftGather.pend.has(key)) return false;
    } else {
      for (const k of snowdriftGather.pend.keys()) { key = k; break; }
      if (!key) return false;
    }
    const prev = snowdriftGather.pend.get(key);
    snowdriftGather.pend.delete(key);
    const now = Date.now();
    snowdriftGather.lastRet = ret;
    if (ret === 0) {
      if (!prev.confirmed) {
        snowdriftGather.swept += 1;
        gatherNodes.delete(key);
        snowdriftGather.backOff.set(key, { n: 1, until: now + 3000 });
      }
      snowdriftGather.lastError = null;
      snowdriftAccumulateRewards(rewards);
    } else {
      if (!prev.confirmed) snowdriftGather.refused += 1;
      snowdriftNoteBackOff(key, 2000, now);
      snowdriftGather.lastError = '雪堆交互被拒（retcode ' + ret + '）';
    }
    stateDirty = true;
    return true;
  }

  function snowdriftOnRemoveBody(body) {
    if (!snowdriftGather.pend.size && !snowdriftGather.backOff.size) return;
    try {
      const root = parseDeep(body);
      const now = Date.now();
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          const guid = v.value.toString();
          const p = snowdriftGather.pend.get(guid);
          if (p && !p.confirmed) {
            p.confirmed = true;
            p.at = now;
            snowdriftGather.swept += 1;
            snowdriftGather.lastRet = 0;
            snowdriftGather.lastError = null;
            gatherNodes.delete(guid);
          }
          snowdriftGather.backOff.set(guid, { n: 1, until: now + (p ? 2000 : 15000) });
        }
      }
      stateDirty = true;
    } catch { /* malformed 5017 */ }
  }

  const snowdriftTick = () => {
    const now = Date.now();
    for (const [g, p] of snowdriftGather.pend) {
      const limitMs = p.confirmed ? 1500 : 1800;
      if (now - p.at > limitMs) {
        snowdriftGather.pend.delete(g);
        if (!p.confirmed) {
          snowdriftGather.timeouts += 1;
          snowdriftNoteBackOff(g, 2500, now);
        }
      }
    }
    for (const [g, b] of snowdriftGather.backOff) if (b.until < now - 60000) snowdriftGather.backOff.delete(g);
    if (snowdriftGather.seek.phase !== 'idle' && lastMoveReportAt > (snowdriftGather.seek.lastMoveAt || 0)) snowdriftResetSeek();
    if (sceneLoadBusy(now)) {
      snowdriftResetSeek();
      return;
    }
    if (!snowdriftGather.enabled || toolJob.active || autoRefresh.phase !== 'idle') {
      if (snowdriftGather.seek.phase !== 'idle') snowdriftRestoreOrigin();
      return;
    }
    if (!playerGuid || typeof onInject !== 'function') return;
    if (!playerPos || playerPos.x === null || playerPos.z === null) return;
    if (now < snowdriftGather.nextAt) return;
    if (shellGather.seek.phase !== 'idle' || mushroomGather.seek.phase !== 'idle' || lootPickup.seek.phase !== 'idle') return;
    if (starEvent.seek && starEvent.seek.phase !== 'idle') return;
    const range = Number(snowdriftGather.rangeM) > 0 ? Number(snowdriftGather.rangeM) : 120;
    snowdriftStep(now, range);
  };

  const snowdriftGatherState = () => {
    const live = snowdriftNodes();
    const seek = snowdriftGather.seek;
    let target = null;
    if (seek.targetGuid !== null) {
      const n = gatherNodes.get(seek.targetGuid);
      target = { guid: seek.targetGuid, configId: n ? n.configId : null, name: n ? n.name : null };
    }
    return {
      enabled: snowdriftGather.enabled,
      teleport: snowdriftGather.teleport,
      rangeM: snowdriftGather.rangeM,
      standoffM: snowdriftGather.standoffM,
      gatherRangeM: snowdriftGather.gatherRangeM,
      settleMs: snowdriftGather.settleMs,
      teleports: snowdriftGather.teleports,
      attempts: snowdriftGather.attempts,
      swept: snowdriftGather.swept,
      refused: snowdriftGather.refused,
      timeouts: snowdriftGather.timeouts,
      inFlight: snowdriftGather.pend.size,
      seekPhase: seek.phase,
      teleported: seek.phase !== 'idle',
      snowdriftsLive: live.length,
      crystals: snowdriftGather.crystals,
      rewardTotals: { ...snowdriftGather.rewardTotals },
      lastRewards: snowdriftGather.lastRewards.slice(),
      target,
      lastError: snowdriftGather.lastError,
      lastRet: snowdriftGather.lastRet,
    };
  };

  const setSnowdriftGather = (opts = {}) => {
    if (typeof opts.enabled === 'boolean') snowdriftGather.enabled = opts.enabled;
    if (typeof opts.teleport === 'boolean') snowdriftGather.teleport = opts.teleport;
    if (Number.isFinite(Number(opts.rangeM))) snowdriftGather.rangeM = Math.max(1, Math.min(500, Number(opts.rangeM)));
    if (Number.isFinite(Number(opts.standoffM))) snowdriftGather.standoffM = Math.max(0.8, Math.min(4, Number(opts.standoffM)));
    if (Number.isFinite(Number(opts.gatherRangeM))) snowdriftGather.gatherRangeM = Math.max(2, Math.min(15, Number(opts.gatherRangeM)));
    if (Number.isFinite(Number(opts.settleMs))) snowdriftGather.settleMs = Math.max(100, Math.min(2000, Math.round(Number(opts.settleMs))));
    snowdriftGather.nextAt = 0;
    if (!snowdriftGather.enabled || !snowdriftGather.teleport) snowdriftRestoreOrigin();
    if (snowdriftGather.enabled) snowdriftGather.lastError = null;
    stateDirty = true;
    return snowdriftGatherState();
  };
  // ---- Mushroom (type 69) + weed (type 3) gather via client 992 -> 943 sequence -
  // Mushroom world entities: 50130 香菇 / 50131 金针菇 / 50132 平菇 / 50138 杏鲍菇 /
  // 50139 鸡枞菌 (entityType 69) and weed plants 杂草 50000 / 杂草株 50107-50110 /
  // 普通杂草 50111-50124 / 50263-50266 (entityType 3 only, no ground item drops).
  // Weeds cost 0 stamina (verified live 11:11:06 on guid 45033 -> item 50000 59->60).
  // 竹笋 30268 来自砍/摇竹子，不纳入目标。
  // Replicates the live CN client sequence captured at 10:33:33 on guid 45109:
  //   cmd 992 { f1=target, f2=31, f3=964550612, f4=playerGuid, f5=6148914691236517205 }
  //   then ~300ms later cmd 943 { f1=target, f3=playerGuid }; server confirms via 5017
  //   removal + 1631 bag item gain (50131) ~40ms later (944 is not reliably sent).

  function mushroomBuild943Body(targetGuid) {
    return Buffer.concat([pbVarint(1, BigInt(targetGuid)), pbVarint(3, playerGuid)]);
  }

  function mushroomGatherNodes() {
    const out = [];
    for (const n of gatherNodes.values()) {
      if (n.droppedByPlayer) continue;
      if (n.x === null || n.z === null) continue;
      const cfg = Number(n.configId);
      if (mushroomGather.includeMushrooms && MUSHROOM_GATHER_IDS.has(cfg)) { out.push(n); continue; }
      if (mushroomGather.includeWeeds && Number(n.type) === 3 && WEED_GATHER_IDS.has(cfg)) out.push(n);
    }
    return out;
  }

  function mushroomResetSeek() {
    const s = mushroomGather.seek;
    s.phase = 'idle';
    s.targetGuid = null;
    s.stand = null;
    s.originPos = null;
    s.serverPos = null;
    s.nextAt = 0;
    s.idleSince = 0;
    s.lastMoveAt = lastMoveReportAt;
  }

  function mushroomGatherResetForScene() {
    mushroomResetSeek();
    mushroomGather.pend.clear();
    mushroomGather.backOff.clear();
    mushroomGather.seekCd.clear();
    mushroomGather.nextAt = 0;
  }

  function mushroomReportPos(pos, snapY = true) {
    if (!playerGuid || !pos) return false;
    let y = Number(pos.y) || 0;
    if (Math.abs(y) < 0.001 && playerPos && Number.isFinite(Number(playerPos.y))) y = Number(playerPos.y);
    if (snapY) { const sy = snapTerrainYAt(pos.x, pos.z); if (sy !== null) y = sy; }
    const r = injectCommand(150, jobPosBody(Number(pos.x), y, Number(pos.z)));
    return !!r;
  }

  function mushroomRestoreOrigin() {
    const origin = mushroomGather.seek.originPos;
    const wasAway = mushroomGather.seek.phase !== 'idle';
    mushroomResetSeek();
    if (!wasAway || !origin || !playerGuid) return false;
    const ok = mushroomReportPos(origin, false);
    if (ok) dlog('gather', 'mushroom gather restored real player pos (' + Number(origin.x).toFixed(2) + ', ' + Number(origin.z).toFixed(2) + ')');
    return ok;
  }

  function mushroomNoteBackOff(guid, baseMs, now) {
    const key = String(guid);
    const prev = mushroomGather.backOff.get(key);
    const n = prev && prev.until + 2000 > now ? prev.n + 1 : 1;
    const wait = Math.min(30000, baseMs * Math.pow(2, n - 1));
    mushroomGather.backOff.set(key, { n, until: now + wait });
  }

  function mushroomAllowed(guid, now) {
    const key = String(guid);
    if (mushroomGather.pend.has(key)) return false;
    const b = mushroomGather.backOff.get(key);
    if (b && b.until > now) return false;
    return true;
  }

  function mushroomSendOne(node, now) {
    if (!playerGuid) return false;
    const key = String(node.guid);
    const r = injectCommand(943, mushroomBuild943Body(key));
    if (!r) { mushroomGather.lastError = 'no injector for mushroom gather'; return false; }
    mushroomGather.pend.set(key, { stage: '943', at: now, confirmed: false, configId: node.configId });
    mushroomGather.attempts += 1;
    mushroomNoteBackOff(key, 1400, now);
    dlog('gather', 'mushroom 943 pickup guid=' + key);
    return true;
  }

  function mushroomSendBatch(list, now) {
    if (mushroomGather.batch990) {
      const keys = list.slice(0, 6).map((n) => String(n.guid));
      for (const key of keys) mushroomNoteBackOff(key, 1400, now);
      if (mushroomSendBatch990Guids(keys, now)) { mushroomGather.nextAt = now + mushroomGather.intervalMs; return; }
    }
    let sent = 0;
    for (const n of list) {
      if (sent >= mushroomGather.batchMax) break;
      if (mushroomSendOne(n, now)) sent += 1;
    }
    if (sent > 0) mushroomGather.nextAt = now + mushroomGather.intervalMs;
    else mushroomGather.nextAt = now + 250;
  }

  function mushroomBeginSeek(target, now) {
    if (!playerPos || playerPos.x === null || playerPos.z === null || !playerGuid) return false;
    const dx = Number(playerPos.x) - Number(target.x), dz = Number(playerPos.z) - Number(target.z);
    const dLen = Math.hypot(dx, dz) || 1;
    const stand = {
      x: Math.round((Number(target.x) + (dx / dLen) * mushroomGather.standoffM) * 100) / 100,
      z: Math.round((Number(target.z) + (dz / dLen) * mushroomGather.standoffM) * 100) / 100,
    };
    let origin = mushroomGather.seek.originPos;
    if (!origin || mushroomGather.seek.phase === 'idle') {
      origin = { x: Number(playerPos.x), y: Number(playerPos.y) || 0, z: Number(playerPos.z) };
    }
    const targetY = Number(target.y);
    const reportTarget = Number.isFinite(targetY) ? { x: stand.x, y: targetY, z: stand.z } : { x: stand.x, y: origin.y, z: stand.z };
    if (!mushroomReportPos(reportTarget)) { mushroomGather.lastError = 'no injector for mushroom teleport'; return false; }
    const seek = mushroomGather.seek;
    seek.phase = 'settle';
    seek.originPos = origin;
    seek.stand = stand;
    seek.serverPos = stand;
    seek.targetGuid = String(target.guid);
    seek.nextAt = now + mushroomGather.settleMs;
    seek.idleSince = 0;
    seek.lastMoveAt = lastMoveReportAt;
    mushroomGather.teleports += 1;
    mushroomGather.nextAt = now + mushroomGather.settleMs;
    mushroomGather.seekCd.set(String(target.guid), now + 4000);
    dlog('gather', 'mushroom auto_seek TP -> guid=' + target.guid + ' stand=(' + stand.x + ', ' + stand.z + ')');
    return true;
  }

  function mushroomSendBatch990Guids(guids, now) {
    const slice = guids.map(String).slice(0, 6);
    if (!slice.length) return false;
    const packed = [];
    for (const g of slice) writeVarint(packed, BigInt(g));
    const r = injectCommand(990, pbBytes(1, Buffer.from(packed)));
    if (!r) return false;
    for (const key of slice) {
      const p = mushroomGather.pend.get(key) || { stage: '943', confirmed: false };
      if (p.configId === undefined || p.configId === null) { const gn = gatherNodes.get(String(key)); if (gn) p.configId = gn.configId; }
      p.stage = '943'; p.at = now; p.confirmed = false;
      mushroomGather.pend.set(key, p);
      batch990Owners.set(key, 'mushroom');
    }
    mushroomGather.attempts += slice.length;
    mushroomGather.batch990Sent = (mushroomGather.batch990Sent || 0) + 1;
    dlog('gather', 'mushroom batch990 guids=' + slice.length);
    return true;
  }

  function mushroomAdvancePend(now) {
    for (const [key, p] of mushroomGather.pend.entries()) {
      if (p.stage !== '943') continue;
      const limitMs = p.confirmed ? 2500 : 2000;
      if (now - p.at > limitMs) {
        mushroomGather.pend.delete(key);
        if (!p.confirmed) {
          mushroomGather.timeouts += 1;
          mushroomNoteBackOff(key, 2500, now);
        }
      }
    }
  }

  function mushroomStep(now, range) {
    const seek = mushroomGather.seek;
    const rawPool = mushroomGatherNodes();
    if (rawPool.length === 0 && mushroomGather.pend.size === 0) {
      if (!mushroomGather.emptySince) { mushroomGather.emptySince = now; mushroomGather.nextAt = now + 150; return; }
      if (now - mushroomGather.emptySince >= 1200) {
        mushroomRestoreOrigin();
        mushroomGather.enabled = false;
        mushroomGather.emptySince = 0;
        mushroomGather.lastRunFinished = true;
        stateDirty = true;
        pushGatherLog({ ok: true, status: 'harvested', name: '蘑菇与杂草', detail: '本轮目标采完，已自动关闭并回原位' });
        dlog('gather', 'mushroom gather finished (target pool empty) -> auto disabled');
        return;
      }
      mushroomGather.nextAt = now + 150;
      return;
    }
    if (mushroomGather.emptySince) mushroomGather.emptySince = 0;
    const cands = mushroomGatherNodes().filter((n) => mushroomAllowed(n.guid, now));
    const byDistTo = (pos) => (a, b) => Math.hypot(Number(a.x) - pos.x, Number(a.z) - pos.z) - Math.hypot(Number(b.x) - pos.x, Number(b.z) - pos.z);
    const rp = { x: Number(playerPos.x), z: Number(playerPos.z) };
    const dist2d = (n, p) => Math.hypot(Number(n.x) - Number(p.x), Number(n.z) - Number(p.z));

    if (!mushroomGather.teleport) {
      const near = cands.filter((n) => dist2d(n, rp) <= mushroomGather.gatherRangeM).sort(byDistTo(rp));
      mushroomSendBatch(near, now);
      return;
    }

    if (seek.phase === 'settle' && now >= seek.nextAt) {
      seek.phase = 'anchored';
      seek.targetGuid = null;
      seek.idleSince = 0;
    }
    if (seek.phase === 'anchored') {
      const sp = seek.serverPos || rp;
      const near = cands.filter((n) => dist2d(n, sp) <= mushroomGather.gatherRangeM).sort(byDistTo(sp));
      if (near.length) {
        mushroomSendBatch(near, now);
        seek.idleSince = 0;
        return;
      }
      const far = cands.filter((n) => {
        if (dist2d(n, rp) > range) return false;
        return (mushroomGather.seekCd.get(String(n.guid)) || 0) <= now;
      });
      if (far.length) {
        // Chain by nearest-to-current-stand (local sweep) instead of jumping back across real origin.
        far.sort(byDistTo(sp));
        mushroomBeginSeek(far[0], now);
        return;
      }
      if (!seek.idleSince) seek.idleSince = now;
      if (now - seek.idleSince >= mushroomGather.idleRestoreMs) mushroomRestoreOrigin();
      mushroomGather.nextAt = now + 250;
      return;
    }

    const nearReal = cands.filter((n) => dist2d(n, rp) <= mushroomGather.gatherRangeM).sort(byDistTo(rp));
    if (nearReal.length) {
      mushroomSendBatch(nearReal, now);
      return;
    }
    const farReal = cands.filter((n) => {
      if (dist2d(n, rp) > range) return false;
      return (mushroomGather.seekCd.get(String(n.guid)) || 0) <= now;
    });
    if (farReal.length) {
      farReal.sort(byDistTo(rp));
      mushroomBeginSeek(farReal[0], now);
      return;
    }
    mushroomGather.nextAt = now + 300;
  }

  function mushroomCreditConfirmed(p) {
    if (MUSHROOM_GATHER_IDS.has(Number(p.configId))) mushroomGather.mushroomPicked += 1;
    else mushroomGather.weedPicked += 1;
    mushroomGather.lastRet = 0;
    mushroomGather.lastError = null;
  }

  function mushroomGatherOnPickAck(ret, guid) {
    if (!mushroomGather.pend.size) return false;
    let key = guid !== null && guid !== undefined ? String(guid) : null;
    if (key) {
      const entry = mushroomGather.pend.get(key);
      if (!entry || entry.stage !== '943') return false;
    } else {
      for (const [k, e] of mushroomGather.pend.entries()) {
        if (e.stage === '943') { key = k; break; }
      }
      if (!key) return false;
    }
    const prevEntry = mushroomGather.pend.get(key);
    mushroomGather.pend.delete(key);
    const now = Date.now();
    if (prevEntry && prevEntry.confirmed) {
      mushroomGather.backOff.set(key, { n: 1, until: now + 3000 });
      return true;
    }
    mushroomGather.lastRet = ret;
    if (ret === 0) {
      mushroomCreditConfirmed(prevEntry || {});
      gatherNodes.delete(key);
      mushroomGather.backOff.set(key, { n: 1, until: now + 3000 });
    } else {
      mushroomGather.refused += 1;
      mushroomNoteBackOff(key, 1800, now);
      mushroomGather.lastError = '蘑菇/杂草拾取被拒（retcode ' + ret + '）';
    }
    stateDirty = true;
    return true;
  }

  function mushroomGatherOnRemoveBody(body) {
    if (!mushroomGather.pend.size && !mushroomGather.backOff.size) return;
    try {
      const root = parseDeep(body);
      const now = Date.now();
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          const guid = v.value.toString();
          const p = mushroomGather.pend.get(guid);
          if (p && !p.confirmed) {
            p.confirmed = true;
            p.at = now;
            mushroomCreditConfirmed(p);
          }
          mushroomGather.backOff.set(guid, { n: 1, until: now + (p ? 5000 : 15000) });
        }
      }
      stateDirty = true;
    } catch { /* malformed 5017 */ }
  }

  const mushroomGatherTick = () => {
    const now = Date.now();
    mushroomAdvancePend(now);
    for (const [g, b] of mushroomGather.backOff) if (b.until < now - 60000) mushroomGather.backOff.delete(g);
    if (mushroomGather.seek.phase !== 'idle' && lastMoveReportAt > (mushroomGather.seek.lastMoveAt || 0)) mushroomResetSeek();
    if (sceneLoadBusy(now)) {
      mushroomResetSeek();
      return;
    }
    if (!mushroomGather.enabled || toolJob.active || autoRefresh.phase !== 'idle') {
      if (mushroomGather.seek.phase !== 'idle') mushroomRestoreOrigin();
      return;
    }
    // Yield position-reporting teleports while shell/coral seek holds an anchor.
    if (shellGather.seek.phase !== 'idle') return;
    if (!playerGuid || typeof onInject !== 'function') return;
    if (!playerPos || playerPos.x === null || playerPos.z === null) return;
    if (now < mushroomGather.nextAt) return;
    if (lootPickup.seek.phase !== 'idle') return;
    const range = Number(mushroomGather.rangeM) > 0 ? Number(mushroomGather.rangeM) : 120;
    mushroomStep(now, range);
  };

  const mushroomGatherState = () => {
    let mushroomsLive = 0, weedsLive = 0;
    for (const n of gatherNodes.values()) {
      if (n.droppedByPlayer) continue;
      const cfg = Number(n.configId);
      if (MUSHROOM_GATHER_IDS.has(cfg)) mushroomsLive += 1;
      if (Number(n.type) === 3 && WEED_GATHER_IDS.has(cfg)) weedsLive += 1;
    }
    const seek = mushroomGather.seek;
    let target = null;
    if (seek.targetGuid !== null) {
      const n = gatherNodes.get(seek.targetGuid);
      target = { guid: seek.targetGuid, configId: n ? n.configId : null, name: n ? n.name : null };
    }
    return {
      enabled: mushroomGather.enabled,
      lastRunFinished: mushroomGather.lastRunFinished === true,
      includeMushrooms: mushroomGather.includeMushrooms,
      includeWeeds: mushroomGather.includeWeeds,
      teleport: mushroomGather.teleport,
            batch990: mushroomGather.batch990 !== false,
      batch990Sent: mushroomGather.batch990Sent || 0,
      rangeM: mushroomGather.rangeM,
      standoffM: mushroomGather.standoffM,
      gatherRangeM: mushroomGather.gatherRangeM,
      settleMs: mushroomGather.settleMs,
      interactDelayMs: mushroomGather.interactDelayMs,
      teleports: mushroomGather.teleports,
      attempts: mushroomGather.attempts,
      mushroomPicked: mushroomGather.mushroomPicked,
      weedPicked: mushroomGather.weedPicked,
      picked: mushroomGather.mushroomPicked + mushroomGather.weedPicked,
      refused: mushroomGather.refused,
      timeouts: mushroomGather.timeouts,
      inFlightPick: mushroomGather.pend.size,
      seekPhase: seek.phase,
      teleported: seek.phase !== 'idle',
      mushroomsLive, weedsLive,
      target,
      lastError: mushroomGather.lastError,
      lastRet: mushroomGather.lastRet,
    };
  };

  const setMushroomGather = (opts = {}) => {
    if (typeof opts.enabled === 'boolean') {
      if (opts.enabled && !mushroomGather.enabled) { mushroomGather.emptySince = 0; mushroomGather.lastRunFinished = false; }
      mushroomGather.enabled = opts.enabled;
    }
    if (typeof opts.includeMushrooms === 'boolean') mushroomGather.includeMushrooms = opts.includeMushrooms;
    if (typeof opts.includeWeeds === 'boolean') mushroomGather.includeWeeds = opts.includeWeeds;
    if (typeof opts.teleport === 'boolean') mushroomGather.teleport = opts.teleport;
    if (typeof opts.batch990 === 'boolean') mushroomGather.batch990 = opts.batch990;
    if (Number.isFinite(Number(opts.rangeM))) mushroomGather.rangeM = Math.max(1, Math.min(500, Number(opts.rangeM)));
    if (Number.isFinite(Number(opts.standoffM))) mushroomGather.standoffM = Math.max(0.8, Math.min(4, Number(opts.standoffM)));
    if (Number.isFinite(Number(opts.gatherRangeM))) mushroomGather.gatherRangeM = Math.max(2, Math.min(10, Number(opts.gatherRangeM)));
    if (Number.isFinite(Number(opts.settleMs))) mushroomGather.settleMs = Math.max(100, Math.min(2000, Math.round(Number(opts.settleMs))));
    mushroomGather.nextAt = 0;
    if (!mushroomGather.enabled || !mushroomGather.teleport) mushroomRestoreOrigin();
    if (mushroomGather.enabled) mushroomGather.lastError = null;
    stateDirty = true;
    return mushroomGatherState();
  };
  // ---- Global drop / loot pickup loop modeled on Photon loot_on + auto_seek ----
  // Photon runs loot independently of chopping: every 0.30s pick up to 3 nearest
  // drops in loot_range (6.5m) via 943 with per-target 1.3s exponential backoff
  // (no serial single-pick lock), while auto_seek seeks Drop at standoff 1.4m.

  function lootMatchFilter(n) {
    const q = String(lootPickup.filterText || '').trim().toLowerCase();
    if (!q) return true;
    const hay = ((nameZhOf(n.configId) || '') + ' ' + (n.name || '')).toLowerCase();
    const parts = q.split(/[,，;；\s]+/).filter((s) => s.length > 0);
    for (const w of parts) if (hay.includes(w)) return true;
    return false;
  }

  function lootCandidates(now) {
    const out = [];
    for (const n of gatherNodes.values()) {
      if (n.category !== 'drop' && n.category !== 'bag-drop') continue;
      if ((n.droppedByPlayer || n.category === 'bag-drop') && lootPickup.ignoreDropped) continue;
      if (n.x === null || n.x === undefined || n.z === null || n.z === undefined) continue;
      if (toolJob.active && toolJob.pick && String(toolJob.pick.guid) === String(n.guid)) continue;
      if (!lootAllowed(n.guid, now)) continue;
      if (!lootMatchFilter(n)) continue;
      out.push(n);
    }
    return out;
  }

  function lootResetSeek() {
    const s = lootPickup.seek;
    s.phase = 'idle';
    s.targetGuid = null;
    s.stand = null;
    s.originPos = null;
    s.serverPos = null;
    s.nextAt = 0;
    s.idleSince = 0;
    s.lastMoveAt = lastMoveReportAt;
  }

  function lootPickupResetForScene() {
    lootResetSeek();
    lootPickup.pend.clear();
    lootPickup.backOff.clear();
    lootPickup.seekCd.clear();
    lootPickup.nextAt = 0;
  }

  function lootReportPos(pos, snapY = true) {
    if (!playerGuid || !pos) return false;
    let y = Number(pos.y) || 0;
    if (Math.abs(y) < 0.001 && playerPos && Number.isFinite(Number(playerPos.y))) y = Number(playerPos.y);
    if (snapY) { const sy = snapTerrainYAt(pos.x, pos.z); if (sy !== null) y = sy; }
    const r = injectCommand(150, jobPosBody(Number(pos.x), y, Number(pos.z)));
    return !!r;
  }

  function lootRestoreOrigin() {
    const origin = lootPickup.seek.originPos;
    const wasAway = lootPickup.seek.phase !== 'idle';
    lootResetSeek();
    if (!wasAway || !origin || !playerGuid) return false;
    const ok = lootReportPos(origin, false);
    if (ok) dlog('gather', 'loot pickup restored real player pos (' + Number(origin.x).toFixed(2) + ', ' + Number(origin.z).toFixed(2) + ')');
    return ok;
  }

  function lootNoteBackOff(guid, baseMs, now) {
    const key = String(guid);
    const prev = lootPickup.backOff.get(key);
    const n = prev && prev.until + 2000 > now ? prev.n + 1 : 1;
    const wait = Math.min(30000, baseMs * Math.pow(2, n - 1));
    lootPickup.backOff.set(key, { n, until: now + wait });
  }

  function lootAllowed(guid, now) {
    const key = String(guid);
    if (lootPickup.pend.has(key)) return false;
    const b = lootPickup.backOff.get(key);
    if (b && b.until > now) return false;
    return true;
  }

  function lootSendOne(node, now) {
    if (!playerGuid) return false;
    const key = String(node.guid);
    const body = Buffer.concat([pbVarint(1, BigInt(key)), pbVarint(3, playerGuid)]);
    const r = injectCommand(943, body);
    if (!r) { lootPickup.lastError = 'no injector for loot pickup'; return false; }
    lootPickup.pend.set(key, { at: now, confirmed: false });
    lootNoteBackOff(key, 1300, now);
    lootPickup.attempts += 1;
    dlog('gather', 'loot 943 pickup guid=' + key + ' item=' + node.configId);
    return true;
  }

  function lootSendBatch990(list, now) {
    const slice = list.slice(0, 6);
    if (!slice.length) return false;
    const packed = [];
    for (const n of slice) writeVarint(packed, BigInt(String(n.guid)));
    const r = injectCommand(990, pbBytes(1, Buffer.from(packed)));
    if (!r) return false;
    for (const n of slice) {
      const key = String(n.guid);
      lootPickup.pend.set(key, { at: now, confirmed: false, cmd: 990 });
      lootNoteBackOff(key, 1300, now);
      batch990Owners.set(key, 'loot');
    }
    lootPickup.attempts += slice.length;
    lootPickup.batch990Sent = (lootPickup.batch990Sent || 0) + 1;
    dlog('gather', 'loot batch990 count=' + slice.length);
    return slice.length;
  }

  function lootSendBatch(list, now) {
    if (lootPickup.batch990 && list.length) {
      const s = lootSendBatch990(list, now);
      if (s > 0) { lootPickup.nextAt = now + lootPickup.intervalMs; return; }
    }
    let sent = 0;
    for (const n of list) {
      if (sent >= lootPickup.batchMax) break;
      if (lootSendOne(n, now)) sent += 1;
    }
    if (sent > 0) lootPickup.nextAt = now + lootPickup.intervalMs;
    else lootPickup.nextAt = now + 250;
  }

  function lootBeginSeek(target, now) {
    if (!playerPos || playerPos.x === null || playerPos.z === null || !playerGuid) return false;
    const dx = Number(playerPos.x) - Number(target.x), dz = Number(playerPos.z) - Number(target.z);
    const dLen = Math.hypot(dx, dz) || 1;
    const stand = {
      x: Math.round((Number(target.x) + (dx / dLen) * lootPickup.standoffM) * 100) / 100,
      z: Math.round((Number(target.z) + (dz / dLen) * lootPickup.standoffM) * 100) / 100,
    };
    let origin = lootPickup.seek.originPos;
    if (!origin || lootPickup.seek.phase === 'idle') {
      origin = { x: Number(playerPos.x), y: Number(playerPos.y) || 0, z: Number(playerPos.z) };
    }
    const targetY = Number(target.y);
    const reportTarget = Number.isFinite(targetY) ? { x: stand.x, y: targetY, z: stand.z } : { x: stand.x, y: origin.y, z: stand.z };
    if (!lootReportPos(reportTarget)) { lootPickup.lastError = 'no injector for loot teleport'; return false; }
    const seek = lootPickup.seek;
    seek.phase = 'settle';
    seek.originPos = origin;
    seek.stand = stand;
    seek.serverPos = stand;
    seek.targetGuid = String(target.guid);
    seek.nextAt = now + lootPickup.settleMs;
    seek.idleSince = 0;
    seek.lastMoveAt = lastMoveReportAt;
    lootPickup.teleports += 1;
    lootPickup.nextAt = now + lootPickup.settleMs;
    lootPickup.seekCd.set(String(target.guid), now + 4000);
    dlog('gather', 'loot auto_seek TP -> guid=' + target.guid + ' stand=(' + stand.x + ', ' + stand.z + ')');
    return true;
  }

  function lootInPlaceNear(refPos, now) {
    const rp = { x: Number(refPos.x), z: Number(refPos.z) };
    const near = lootCandidates(now).filter((n) => Math.hypot(Number(n.x) - rp.x, Number(n.z) - rp.z) <= lootPickup.gatherRangeM);
    near.sort((a, b) => Math.hypot(Number(a.x) - rp.x, Number(a.z) - rp.z) - Math.hypot(Number(b.x) - rp.x, Number(b.z) - rp.z));
    lootSendBatch(near, now);
  }

  function lootStep(now, range) {
    const seek = lootPickup.seek;
    const rp = { x: Number(playerPos.x), z: Number(playerPos.z) };
    const dist2d = (n, p) => Math.hypot(Number(n.x) - Number(p.x), Number(n.z) - Number(p.z));
    const cands = lootCandidates(now).filter((n) => dist2d(n, rp) <= range);
    const byDistTo = (pos) => (a, b) => Math.hypot(Number(a.x) - pos.x, Number(a.z) - pos.z) - Math.hypot(Number(b.x) - pos.x, Number(b.z) - pos.z);

    if (!lootPickup.teleport) {
      const near = cands.filter((n) => dist2d(n, rp) <= lootPickup.gatherRangeM).sort(byDistTo(rp));
      lootSendBatch(near, now);
      return;
    }
    if (seek.phase === 'settle' && now >= seek.nextAt) {
      seek.phase = 'anchored';
      seek.targetGuid = null;
      seek.idleSince = 0;
    }
    if (seek.phase === 'anchored') {
      const sp = seek.serverPos || rp;
      const near = cands.filter((n) => dist2d(n, sp) <= lootPickup.gatherRangeM).sort(byDistTo(sp));
      if (near.length) {
        lootSendBatch(near, now);
        seek.idleSince = 0;
        return;
      }
      const far = cands.filter((n) => (lootPickup.seekCd.get(String(n.guid)) || 0) <= now);
      if (far.length) {
        far.sort(byDistTo(sp));
        lootBeginSeek(far[0], now);
        return;
      }
      if (!seek.idleSince) seek.idleSince = now;
      if (now - seek.idleSince >= lootPickup.idleRestoreMs) lootRestoreOrigin();
      lootPickup.nextAt = now + 250;
      return;
    }
    const nearReal = cands.filter((n) => dist2d(n, rp) <= lootPickup.gatherRangeM).sort(byDistTo(rp));
    if (nearReal.length) {
      lootSendBatch(nearReal, now);
      return;
    }
    const farReal = cands.filter((n) => (lootPickup.seekCd.get(String(n.guid)) || 0) <= now);
    if (farReal.length) {
      farReal.sort(byDistTo(rp));
      lootBeginSeek(farReal[0], now);
      return;
    }
    lootPickup.nextAt = now + 300;
  }

  function lootPickupOnPickAck(ret, guid) {
    if (!lootPickup.pend.size) return false;
    let key = guid !== null && guid !== undefined ? String(guid) : null;
    if (key && !lootPickup.pend.has(key)) return false;
    if (!key) key = lootPickup.pend.keys().next().value;
    const prev = lootPickup.pend.get(key);
    lootPickup.pend.delete(key);
    const now = Date.now();
    if (prev && prev.confirmed) {
      gatherNodes.delete(key);
      lootPickup.backOff.set(key, { n: 1, until: now + 3000 });
      return true;
    }
    lootPickup.lastRet = ret;
    if (ret === 0) {
      lootPickup.picked += 1;
      lootPickup.lastError = null;
      gatherNodes.delete(key);
      lootPickup.backOff.set(key, { n: 1, until: now + 2000 });
    } else {
      lootPickup.refused += 1;
      lootNoteBackOff(key, 1500, now);
      lootPickup.lastError = '掉落拾取被拒（retcode ' + ret + '）';
    }
    stateDirty = true;
    return true;
  }

  function lootPickupOnRemoveBody(body) {
    if (!lootPickup.pend.size && !lootPickup.backOff.size) return;
    try {
      const root = parseDeep(body);
      const now = Date.now();
      for (const field of pfields(root, 1)) {
        if (!field.raw || !field.raw.length) continue;
        let pos = 0;
        while (pos < field.raw.length) {
          const v = readVarintBig(field.raw, pos);
          if (!v) break;
          pos = v.pos;
          const guid = v.value.toString();
          const p = lootPickup.pend.get(guid);
          if (p && !p.confirmed) {
            p.confirmed = true;
            p.at = now;
            lootPickup.picked += 1;
            lootPickup.lastRet = 0;
            lootPickup.lastError = null;
          }
          lootPickup.backOff.set(guid, { n: 1, until: now + (p ? 2000 : 15000) });
        }
      }
      stateDirty = true;
    } catch { /* malformed 5017 */ }
  }

  const lootPickupTick = () => {
    const now = Date.now();
    for (const [g, p] of lootPickup.pend) {
      const limitMs = p.confirmed ? 1500 : 1800;
      if (now - p.at > limitMs) {
        lootPickup.pend.delete(g);
        if (!p.confirmed) {
          lootPickup.timeouts += 1;
          lootNoteBackOff(g, 2500, now);
        }
      }
    }
    for (const [g, b] of lootPickup.backOff) if (b.until < now - 60000) lootPickup.backOff.delete(g);
    if (!playerGuid || typeof onInject !== 'function') return;
    if (!playerPos || playerPos.x === null || playerPos.z === null) return;
    if (toolJob.active) {
      if (lootPickup.seek.phase !== 'idle') lootResetSeek();
      if (lootPickup.enabled && now >= lootPickup.nextAt && autoRefresh.phase === 'idle' && !sceneLoadBusy(now)) {
        lootInPlaceNear(toolJob.serverPos || playerPos, now);
      }
      return;
    }
    if (lootPickup.seek.phase !== 'idle' && lastMoveReportAt > (lootPickup.seek.lastMoveAt || 0)) lootResetSeek();
    if (sceneLoadBusy(now)) {
      lootResetSeek();
      return;
    }
    if (!lootPickup.enabled || autoRefresh.phase !== 'idle') {
      if (lootPickup.seek.phase !== 'idle') lootRestoreOrigin();
      return;
    }
    if (shellGather.seek.phase !== 'idle' || mushroomGather.seek.phase !== 'idle') {
      if (lootPickup.seek.phase !== 'idle') lootResetSeek();
      if (now >= lootPickup.nextAt) lootInPlaceNear(playerPos, now);
      return;
    }
    if (now < lootPickup.nextAt) return;
    const range = Number(lootPickup.rangeM) > 0 ? Number(lootPickup.rangeM) : 120;
    lootStep(now, range);
  };

  const lootPickupState = () => {
    const nowForLive = Date.now();
    let dropsLive = 0;
    for (const n of lootCandidates(nowForLive)) if (distanceToNode(n) <= (lootPickup.rangeM || 120)) dropsLive += 1;
    const seek = lootPickup.seek;
    let target = null;
    if (seek.targetGuid !== null) {
      const n = gatherNodes.get(seek.targetGuid);
      target = { guid: seek.targetGuid, configId: n ? n.configId : null, name: n ? n.name : null };
    }
    return {
      enabled: lootPickup.enabled,
      teleport: lootPickup.teleport,
      ignoreDropped: lootPickup.ignoreDropped,
      rangeM: lootPickup.rangeM,
      gatherRangeM: lootPickup.gatherRangeM,
      standoffM: lootPickup.standoffM,
      intervalMs: lootPickup.intervalMs,
      batchMax: lootPickup.batchMax,
      batch990: lootPickup.batch990 !== false,
      batch990Sent: lootPickup.batch990Sent || 0,
      filterText: lootPickup.filterText,
      teleports: lootPickup.teleports,
      attempts: lootPickup.attempts,
      picked: lootPickup.picked,
      refused: lootPickup.refused,
      timeouts: lootPickup.timeouts,
      inFlightPick: lootPickup.pend.size,
      seekPhase: seek.phase,
      teleported: seek.phase !== 'idle',
      dropsLive,
      target,
      lastError: lootPickup.lastError,
      lastRet: lootPickup.lastRet,
    };
  };

  const setLootPickup = (opts = {}) => {
    if (typeof opts.enabled === 'boolean') lootPickup.enabled = opts.enabled;
    if (typeof opts.teleport === 'boolean') lootPickup.teleport = opts.teleport;
    if (typeof opts.ignoreDropped === 'boolean') lootPickup.ignoreDropped = opts.ignoreDropped;
    if (typeof opts.batch990 === 'boolean') lootPickup.batch990 = opts.batch990;
    if (typeof opts.filterText === 'string') lootPickup.filterText = opts.filterText.slice(0, 200);
    if (Number.isFinite(Number(opts.rangeM))) lootPickup.rangeM = Math.max(1, Math.min(500, Number(opts.rangeM)));
    if (Number.isFinite(Number(opts.gatherRangeM))) lootPickup.gatherRangeM = Math.max(2, Math.min(15, Number(opts.gatherRangeM)));
    if (Number.isFinite(Number(opts.settleMs))) lootPickup.settleMs = Math.max(100, Math.min(2000, Math.round(Number(opts.settleMs))));
    lootPickup.nextAt = 0;
    if (!lootPickup.enabled || !lootPickup.teleport) lootRestoreOrigin();
    if (lootPickup.enabled) lootPickup.lastError = null;
    stateDirty = true;
    return lootPickupState();
  };
  // ---- Multiplayer guard: auto-disable all automation when others join island ---
  // Inspired by Photon pause_nearby_player (fy) with 全岛 default radiusM=0. Pure
  // network detection via 8967 bindings / 5004 enter / 10337 action uids and 5005 leave.

  function multiGuardList(now) {
    const out = [];
    for (const p of otherPlayers.values()) {
      if (!p.sticky && now - p.lastSeen > 30000) continue;
      if (playerUid !== null && Number(p.uid) === Number(playerUid)) continue;
      let dist = null;
      const ent = p.entityId !== null && p.entityId !== undefined ? entities.get(String(p.entityId)) : null;
      const ex = ent ? ent.x : null, ez = ent ? ent.z : null;
      if (typeof ex === 'number' && typeof ez === 'number' && playerPos && typeof playerPos.x === 'number') {
        dist = Math.round(Math.hypot(ex - playerPos.x, ez - playerPos.z) * 10) / 10;
      }
      if (multiGuard.radiusM > 0) {
        if (dist === null || dist > multiGuard.radiusM) continue;
      }
      out.push({ uid: String(p.uid), name: p.name || null, distance: dist });
    }
    out.sort((a, b) => String(a.uid).localeCompare(String(b.uid)));
    return out;
  }

  function multiGuardSig(list) {
    return list.map((p) => String(p.uid)).sort().join(',');
  }

  function multiGuardTouchPlayer(uidVal, nameVal, entityIdStr, immediate, sticky) {
    if (uidVal === null || uidVal === undefined) return;
    if (playerUid !== null && Number(uidVal) === Number(playerUid)) return;
    const key = String(uidVal);
    const prev = otherPlayers.get(key);
    const isNew = !prev;
    otherPlayers.set(key, {
      uid: key,
      name: nameVal || (prev ? prev.name : '') || '',
      lastSeen: Date.now(),
      entityId: entityIdStr || (prev ? prev.entityId : null) || null,
      sticky: sticky === true || (prev ? prev.sticky === true : false),
    });
    if (isNew) dlog('guard', 'other player detected uid=' + key + (nameVal ? ' name=' + nameVal : ''));
    if (multiGuard.enabled && (isNew || immediate)) multiGuardEvaluate(Date.now());
  }

  function multiGuardSetFlags(targetTrue, labels, prevOut) {
    const pairs = [
      ['autoCapture', '自动捕捉', (v) => { autoCapture.enabled = v; }, autoCapture.enabled],
      ['autoGather', '自动采集', (v) => { autoGather.enabled = v; }, autoGather.enabled],
      ['autoWater', '自动浇水', (v) => { autoWater.enabled = v; }, autoWater.enabled],
      ['autoEat', '自动进食', (v) => { autoEat.enabled = v; }, autoEat.enabled],
      ['autoCook', '自动烹饪', (v) => { autoCook.enabled = v; }, autoCook.enabled],
      ['autoSellPeriodic', '定时出售', (v) => { autoSellPeriodic.enabled = v; }, autoSellPeriodic.enabled],
      ['autoRefresh', '自动刷新场景', (v) => { autoRefresh.enabled = v; }, autoRefresh.enabled],
      ['starCatch', '捕捉飞流星', (v) => { starEvent.catchShootingStar = v; }, starEvent.catchShootingStar],
      ['starPick', '拾取漂流星', (v) => { starEvent.pickDriftingStar = v; }, starEvent.pickDriftingStar],
      ['shell', '贝壳与珊瑚采集', (v) => { shellGather.enabled = v; }, shellGather.enabled],
      ['snowdrift', '雪堆扫除', (v) => { snowdriftGather.enabled = v; }, snowdriftGather.enabled],
      ['mushroom', '蘑菇与杂草采集', (v) => { mushroomGather.enabled = v; }, mushroomGather.enabled],
      ['loot', '杂项掉落拾取', (v) => { lootPickup.enabled = v; }, lootPickup.enabled],
      ['flowerPick', '自动摘花', (v) => { flowerPick.enabled = v; }, flowerPick.enabled],
      ['shakeTree', '自动摇树', (v) => { shakeTree.enabled = v; }, shakeTree.enabled],
    ];
    for (const [key, label, setter, curVal] of pairs) {
      if (prevOut && typeof curVal === 'boolean') prevOut[key] = curVal;
      setter(targetTrue === null ? curVal : targetTrue);
      if (targetTrue === false && curVal === true) labels.push(label);
    }
  }

  function multiGuardTrip(list) {
    const now = Date.now();
    const prev = {};
    const labels = [];
    multiGuardSetFlags(false, labels, prev);
    // Positions: stop chop/mine job (restores job pos), restore all seek anchors.
    if (toolJob.active) {
      prev.toolJobWasActive = true;
      labels.unshift(toolJob.kind === 'mine' ? '自动挖矿任务(已中止)' : '自动砍树任务(已中止)');
      jobFinish('multiplayer-guard');
    }
    if (meteoriteDig.active) {
      prev.meteoriteWasActive = true;
      labels.unshift('自动挖陨星矿任务(已中止)');
      meteoriteFinish('multiplayer-guard');
    }
    starRestoreOrigin();
    shellGatherRestoreOrigin();
    snowdriftRestoreOrigin();
    mushroomRestoreOrigin();
    lootRestoreOrigin();
    autoGather.pending = null;
    multiGuard.prevFlags = prev;
    multiGuard.stoppedLabels = labels;
    multiGuard.tripped = true;
    multiGuard.trippedAt = now;
    multiGuard.lastTriggerAt = now;
    multiGuard.triggerCount += 1;
    multiGuard.overrideSig = '';
    stateDirty = true;
    pushEvent('guard', '多人同岛保护触发：检测到 ' + list.length + ' 名其他玩家，已关闭全部自动化');
    dlog('guard', 'multi-guard tripped: players=' + list.map((p) => p.uid).join(',') + ' disabled=' + labels.join('/'), undefined, 'warn');
  }

  function multiGuardEvaluate(now) {
    multiGuard.nextScanAt = now + 500;
    for (const [k, p] of otherPlayers) if (!p.sticky && now - p.lastSeen > 30000) otherPlayers.delete(k);
    const list = multiGuardList(now);
    const sig = multiGuardSig(list);
    if (list.length === 0) {
      multiGuard.overrideSig = '';
      return;
    }
    if (multiGuard.enabled && !multiGuard.tripped && multiGuard.overrideSig !== sig) {
      multiGuardTrip(list);
    }
  }

  const multiGuardTick = () => {
    const now = Date.now();
    if (now < multiGuard.nextScanAt) return;
    multiGuardEvaluate(now);
  };

  const multiGuardState = () => {
    const now = Date.now();
    const list = multiGuardList(now).filter((p) => otherPlayers.has(String(p.uid)));
    const count = list.length;
    let prevCount = 0;
    if (multiGuard.prevFlags) for (const k of Object.keys(multiGuard.prevFlags)) if (multiGuard.prevFlags[k] === true) prevCount += 1;
    return {
      enabled: multiGuard.enabled,
      radiusM: multiGuard.radiusM,
      tripped: multiGuard.tripped,
      trippedAt: multiGuard.trippedAt,
      lastTriggerAt: multiGuard.lastTriggerAt,
      triggerCount: multiGuard.triggerCount,
      otherPlayersCount: count,
      players: list.slice(0, 5),
      overrideActive: !multiGuard.tripped && multiGuard.overrideSig !== '' && count > 0,
      stoppedLabels: multiGuard.stoppedLabels.slice(),
      canRestorePrev: !!multiGuard.prevFlags && prevCount > 0,
    };
  };

  const setMultiGuard = (opts = {}) => {
    if (opts.stopNow === true) {
      multiGuardTrip(multiGuardList(Date.now()));
      return { ok: true, state: multiGuardState() };
    }
    if (opts.enabled === false) {
      multiGuard.enabled = false;
      multiGuard.overrideSig = '';
    }
    if (opts.enabled === true) {
      multiGuard.enabled = true;
      multiGuard.overrideSig = '';
      multiGuardEvaluate(Date.now());
    }
    if (Number.isFinite(Number(opts.radiusM))) {
      multiGuard.radiusM = Math.max(0, Math.min(200, Number(opts.radiusM)));
    }
    if (opts.resume === true) {
      if (opts.confirmRisk !== true) {
        return { ok: false, needRiskConfirm: true, error: '再开启自动化前必须确认多人同岛风险' };
      }
      const list = multiGuardList(Date.now());
      multiGuard.tripped = false;
      multiGuard.overrideSig = multiGuardSig(list);
      const restorePrev = opts.restorePrev !== false;
      if (restorePrev && multiGuard.prevFlags) {
        const pf = multiGuard.prevFlags;
        autoCapture.enabled = pf.autoCapture === true;
        autoGather.enabled = pf.autoGather === true;
        autoWater.enabled = pf.autoWater === true;
        autoEat.enabled = pf.autoEat === true;
        autoCook.enabled = pf.autoCook === true;
        autoSellPeriodic.enabled = pf.autoSellPeriodic === true;
        autoRefresh.enabled = pf.autoRefresh === true;
        starEvent.catchShootingStar = pf.starCatch === true;
        starEvent.pickDriftingStar = pf.starPick === true;
        shellGather.enabled = pf.shell === true;
        snowdriftGather.enabled = pf.snowdrift === true;
        mushroomGather.enabled = pf.mushroom === true;
        lootPickup.enabled = pf.loot === true;
        flowerPick.enabled = pf.flowerPick === true;
        shakeTree.enabled = pf.shakeTree === true;
      }
      multiGuard.prevFlags = null;
      stateDirty = true;
      return { ok: true, state: multiGuardState() };
    }
    stateDirty = true;
    return { ok: true, state: multiGuardState() };
  };
  function starResetSeek() {
    starEvent.seek.phase = 'idle';
    starEvent.seek.targetGuid = null;
    starEvent.seek.stand = null;
    starEvent.seek.originPos = null;
    starEvent.seek.serverPos = null;
    starEvent.seek.nextAt = 0;
    starEvent.seek.idleSince = 0;
    starEvent.seek.lastMoveAt = lastMoveReportAt;
  }

  function starReportPos(pos, snapY = true) {
    if (!playerGuid || !pos) return false;
    let y = 0;
    if (playerPos && Number.isFinite(Number(playerPos.y))) y = Number(playerPos.y);
    if (snapY) { const sy = snapTerrainYAt(pos.x, pos.z); if (sy !== null) y = sy; }
    const r = injectCommand(150, jobPosBody(pos.x, y, pos.z));
    return !!r;
  }

  function starRestoreOrigin() {
    const origin = starEvent.seek.originPos;
    const wasAway = starEvent.seek.phase !== 'idle';
    starResetSeek();
    if (!wasAway || !origin || !playerGuid) return false;
    const ok = starReportPos(origin, false);
    if (ok) {
      const x = Number(origin.x), z = Number(origin.z);
      dlog('gather', 'star pickup restored real player pos (' + x.toFixed(2) + ', ' + z.toFixed(2) + ')');
    }
    return ok;
  }

  function starPickOne(node, now) {
    if (!playerGuid) return false;
    const body = Buffer.concat([pbVarint(1, BigInt(node.guid)), pbVarint(3, playerGuid)]);
    const r = injectCommand(943, body);
    if (!r) { starEvent.lastError = 'no injector for star pickup'; return false; }
    starEvent.pendPick.set(String(node.guid), now);
    starNoteTried(node.guid, 1.3);
    starEvent.nextPickAt = now + 300;
    dlog('gather', 'sent drifting-star pickup guid=' + node.guid);
    return true;
  }

  function starBeginSeek(target, now) {
    if (!playerPos || playerPos.x === null || playerPos.z === null || !playerGuid) return false;
    const dx = Number(playerPos.x) - Number(target.x), dz = Number(playerPos.z) - Number(target.z);
    const dLen = Math.hypot(dx, dz) || 1;
    const stand = {
      x: Math.round((Number(target.x) + (dx / dLen) * starEvent.standoffM) * 100) / 100,
      z: Math.round((Number(target.z) + (dz / dLen) * starEvent.standoffM) * 100) / 100,
    };
    let origin = starEvent.seek.originPos;
    if (!origin || starEvent.seek.phase === 'idle') {
      origin = { x: Number(playerPos.x), y: Number(playerPos.y) || 0, z: Number(playerPos.z) };
    }
    if (!starReportPos(stand)) { starEvent.lastError = 'no injector for star teleport'; return false; }
    starEvent.seek.phase = 'settle';
    starEvent.seek.originPos = origin;
    starEvent.seek.stand = stand;
    starEvent.seek.serverPos = stand;
    starEvent.seek.targetGuid = String(target.guid);
    starEvent.seek.nextAt = now + starEvent.settleMs;
    starEvent.seek.idleSince = 0;
    starEvent.seek.lastMoveAt = lastMoveReportAt;
    starEvent.teleports += 1;
    starEvent.nextPickAt = Math.max(starEvent.nextPickAt, now + starEvent.settleMs);
    dlog('gather', 'star drift auto-seek TP -> guid=' + target.guid + ' stand=(' + stand.x + ', ' + stand.z + ')');
    return true;
  }

  // Pickup state machine (opt-in via pickDriftingStar; pickTeleport defaults on):
  // idle -> pick nearby (<= pickRangeM) or TP to far star stand -> settle -> pick one per 300ms
  // -> chain next star within range of real playerPos -> restore origin after idleRestoreMs.
  // Manual client PlayMoveReq after TP cancels anchor without restoring stale origin.
  function starDriftPickupStep(now, range) {
    const seek = starEvent.seek;
    if (!playerGuid) return;
    if (!starEvent.pickTeleport) {
      const cands = starLiveNodes('drifting-star')
        .filter((n) => starAllowed(n.guid, now) && n.x !== null && n.z !== null
          && (!playerPos || Math.hypot(Number(n.x) - Number(playerPos.x), Number(n.z) - Number(playerPos.z)) <= range))
        .sort((a, b) => distanceToCreature(a) - distanceToCreature(b)).slice(0, 3);
      for (const t of cands) starPickOne(t, now);
      return;
    }
    if (!playerPos || playerPos.x === null || playerPos.z === null) return;

    if (seek.phase === 'settle') {
      if (now < seek.nextAt) return;
      const target = seek.targetGuid !== null ? gatherNodes.get(seek.targetGuid) : null;
      seek.phase = 'anchored';
      seek.targetGuid = null;
      if (target && starAllowed(target.guid, now) && target.x !== null && target.z !== null) {
        const d = Math.hypot(Number(target.x) - Number(seek.serverPos.x), Number(target.z) - Number(seek.serverPos.z));
        if (d <= starEvent.pickRangeM + 0.5) { starPickOne(target, now); return; }
      }
    }

    if (seek.phase === 'anchored') {
      const near = starLiveNodes('drifting-star').filter((n) => starAllowed(n.guid, now) && n.x !== null && n.z !== null
        && Math.hypot(Number(n.x) - Number(seek.serverPos.x), Number(n.z) - Number(seek.serverPos.z)) <= starEvent.pickRangeM);
      if (near.length) {
        starPickOne(starByDistanceTo(near, seek.serverPos)[0], now);
        seek.idleSince = 0;
        return;
      }
      const far = starLiveNodes('drifting-star').filter((n) => starAllowed(n.guid, now) && n.x !== null && n.z !== null
        && Math.hypot(Number(n.x) - Number(playerPos.x), Number(n.z) - Number(playerPos.z)) <= range);
      if (far.length) { starBeginSeek(starByDistanceTo(far, seek.serverPos || playerPos)[0], now); return; }
      if (!seek.idleSince) { seek.idleSince = now; return; }
      if (now - seek.idleSince >= starEvent.idleRestoreMs) starRestoreOrigin();
      return;
    }

    const nearReal = starLiveNodes('drifting-star').filter((n) => starAllowed(n.guid, now) && n.x !== null && n.z !== null
      && Math.hypot(Number(n.x) - Number(playerPos.x), Number(n.z) - Number(playerPos.z)) <= starEvent.pickRangeM);
    if (nearReal.length) { starPickOne(starByDistanceTo(nearReal, playerPos)[0], now); return; }
    const far = starLiveNodes('drifting-star').filter((n) => starAllowed(n.guid, now) && n.x !== null && n.z !== null
      && Math.hypot(Number(n.x) - Number(playerPos.x), Number(n.z) - Number(playerPos.z)) <= range);
    if (far.length) starBeginSeek(starByDistanceTo(far, playerPos)[0], now);
  }

  const starEventTick = () => {
    const now = Date.now();
    for (const [g, at] of starEvent.pendCatch) if (now - at > 1800) starEvent.pendCatch.delete(g);
    for (const [g, at] of starEvent.pendPick) if (now - at > 1800) starEvent.pendPick.delete(g);
    for (const [g, b] of starEvent.backOff) if (b.until < now - 60000) starEvent.backOff.delete(g);

    // Real client movement after our teleport: player took control, drop anchor without restoring stale origin.
    if (starEvent.seek.phase !== 'idle' && lastMoveReportAt > (starEvent.seek.lastMoveAt || 0)) starResetSeek();
    if (sceneLoadBusy(now)) {
      // Scene loading relocates the player anyway; drop seek state without injecting 150.
      starResetSeek();
      return;
    }
    // Pause drifting-star pickup while chop/mining job owns movement; restore star origin once.
    if (!starEvent.pickDriftingStar || toolJob.active || meteoriteDig.active || !starEvent.pickTeleport) {
      if (starEvent.seek.phase !== 'idle') starRestoreOrigin();
    }
    if (typeof onInject !== 'function') return;

    const catchRange = Number(starEvent.catchRangeM) > 0 ? Number(starEvent.catchRangeM) : 120;
    const pickRange = Number(starEvent.rangeM) > 0 ? Number(starEvent.rangeM) : 120;
    const inRange = (n, range) => {
      if (playerPos && n.x !== null && n.z !== null) return Math.hypot(n.x - playerPos.x, n.z - playerPos.z) <= range;
      return true;
    };
    const sorted = (cat, range) => starLiveNodes(cat).filter((n) => starAllowed(n.guid, now) && inRange(n, range)).sort((a, b) => distanceToCreature(a) - distanceToCreature(b));
    if (starEvent.catchShootingStar && now >= starEvent.nextCatchAt && playerGuid !== null) {
      starEvent.nextCatchAt = now + 450;
      for (const t of sorted('shooting-star', catchRange).slice(0, 2)) {
        const r = injectCommand(125, starBuildCatchBody(t.guid));
        if (r) {
          starEvent.attempts += 1;
          starEvent.pendCatch.set(String(t.guid), now);
          starNoteTried(t.guid, 1.4);
          dlog('capture', 'sent flying-star catch guid=' + t.guid + ' tool=236');
        }
      }
    }
    if (starEvent.pickDriftingStar && !toolJob.active && !meteoriteDig.active && now >= starEvent.nextPickAt) {
      starDriftPickupStep(now, pickRange);
    }
  };
  const starEventState = () => ({
    catchShootingStar: starEvent.catchShootingStar,
    pickDriftingStar: starEvent.pickDriftingStar,
    catchRangeM: starEvent.catchRangeM,
    rangeM: starEvent.rangeM,
    pickTeleport: starEvent.pickTeleport === true,
    pickRangeM: starEvent.pickRangeM,
    teleports: starEvent.teleports || 0,
    seekPhase: starEvent.seek.phase,
    teleported: starEvent.seek.phase !== 'idle',
    attempts: starEvent.attempts, caught: starEvent.caught, picked: starEvent.picked, refused: starEvent.refused,
    inFlightCatch: starEvent.pendCatch.size, inFlightPick: starEvent.pendPick.size,
    lastError: starEvent.lastError,
    flyingStarsLive: starLiveNodes('shooting-star').length,
    driftingStarsLive: starLiveNodes('drifting-star').length,
    hasInsectTemplate: !!insectAttackTemplate,
  });
  const setStarEvents = ({ catchShootingStar, pickDriftingStar, catchRangeM, rangeM, pickTeleport, pickRangeM } = {}) => {
    if (typeof catchShootingStar === 'boolean') starEvent.catchShootingStar = catchShootingStar;
    if (typeof pickDriftingStar === 'boolean') starEvent.pickDriftingStar = pickDriftingStar;
    if (typeof pickTeleport === 'boolean') starEvent.pickTeleport = pickTeleport;
    if (Number.isFinite(Number(catchRangeM))) starEvent.catchRangeM = Math.max(1, Math.min(500, Number(catchRangeM)));
    if (Number.isFinite(Number(rangeM))) starEvent.rangeM = Math.max(1, Math.min(500, Number(rangeM)));
    if (Number.isFinite(Number(pickRangeM))) starEvent.pickRangeM = Math.max(2, Math.min(15, Number(pickRangeM)));
    starEvent.nextCatchAt = 0; starEvent.nextPickAt = 0;
    if (!starEvent.pickDriftingStar || !starEvent.pickTeleport) starRestoreOrigin();
    if (starEvent.catchShootingStar || starEvent.pickDriftingStar) starEvent.lastError = null;
    return starEventState();
  };

  // ---- Unified collect-group settings (Photon defaults: seek_radius 120m, gather_range/loot_range 6.5m) ----
  const applyCollectGroupToModules = () => {
    const st = collectGroups.stamina, ns = collectGroups.noStamina;
    toolJob.rangeM = st.rangeM; toolJob.gatherRangeM = st.gatherRangeM; toolJob.batch990 = st.batch990; toolJob.teleport = st.teleport;
    autoWater.rangeM = st.rangeM; autoWater.gatherRangeM = st.gatherRangeM; autoWater.teleport = st.teleport;
    flowerPick.rangeM = ns.rangeM; flowerPick.gatherRangeM = ns.gatherRangeM; flowerPick.teleport = ns.teleport;
    shakeTree.rangeM = ns.rangeM; shakeTree.gatherRangeM = ns.gatherRangeM; shakeTree.teleport = ns.teleport;
    meteoriteDig.rangeM = ns.rangeM; meteoriteDig.gatherRangeM = ns.gatherRangeM; meteoriteDig.teleport = ns.teleport;
    shellGather.rangeM = ns.rangeM; shellGather.gatherRangeM = ns.gatherRangeM; shellGather.teleport = ns.teleport;
    mushroomGather.rangeM = ns.rangeM; mushroomGather.gatherRangeM = ns.gatherRangeM; mushroomGather.batch990 = ns.batch990; mushroomGather.teleport = ns.teleport;
    lootPickup.rangeM = ns.rangeM; lootPickup.gatherRangeM = ns.gatherRangeM; lootPickup.batch990 = ns.batch990; lootPickup.teleport = ns.teleport;
    starEvent.pickTeleport = ns.teleport;
    // 自动瞬移功能统一 0m 站距：直接落在目标点，不再额外偏置（固定 0，不可被缓存或配置覆盖）。
    flowerPick.standoffM = 0; shakeTree.standoffM = 0;
    shellGather.standoffM = 0; mushroomGather.standoffM = 0; lootPickup.standoffM = 0;
    starEvent.standoffM = 0;
    starEvent.rangeM = ns.rangeM;
    const starNear = Number(ns.gatherRangeM);
    if (starNear >= 2 && starNear <= 15) starEvent.pickRangeM = starNear;
  };
  const collectGroupsView = () => ({
    stamina: { ...collectGroups.stamina },
    noStamina: { ...collectGroups.noStamina },
  });
  const setCollectGroupState = (group, opts = {}) => {
    let g = null;
    if (group === 'noStamina') g = 'noStamina';
    if (group === 'stamina') g = 'stamina';
    if (!g) return { ok: false, error: 'group 必须是 stamina 或 noStamina' };
    const target = collectGroups[g];
    if (Number.isFinite(Number(opts.rangeM))) target.rangeM = Math.max(5, Math.min(500, Number(opts.rangeM)));
    if (Number.isFinite(Number(opts.gatherRangeM))) target.gatherRangeM = Math.max(1, Math.min(30, Number(opts.gatherRangeM)));
    if (typeof opts.batch990 === 'boolean') target.batch990 = opts.batch990;
    if (typeof opts.teleport === 'boolean') target.teleport = opts.teleport;
    applyCollectGroupToModules();
    if (opts.teleport === false) {
      waterRestoreOrigin(); restoreOriginOf(flowerPick, 'flowerPick'); restoreOriginOf(shakeTree, 'shakeTree');
      starRestoreOrigin();
    }
    stateDirty = true;
    return { ok: true, collectGroups: collectGroupsView() };
  };
  const collectFilterView = () => {
    const treeMap = new Map(), flowerMap = new Map();
    for (const n of gatherNodes.values()) {
      if (n.category === 'tree' && Number(n.configId) > 0) {
        const cid = Number(n.configId);
        if (!treeMap.has(cid)) treeMap.set(cid, { configId: cid, nameZh: nameZhOf(cid) || ('树种 #' + cid), count: 0 });
        treeMap.get(cid).count += 1;
      }
      if (n.category === 'plant' && n.flower && n.flower.source === 'flower' && Number(n.configId) > 0) {
        const cid = Number(n.configId);
        if (!flowerMap.has(cid)) flowerMap.set(cid, { configId: cid, nameZh: nameZhOf(cid) || ('花株 #' + cid), count: 0 });
        flowerMap.get(cid).count += 1;
      }
    }
    for (const cid of chopFilterIds) if (!treeMap.has(cid)) treeMap.set(cid, { configId: cid, nameZh: nameZhOf(cid) || ('树种 #' + cid), count: 0 });
    for (const cid of waterFilterIds) if (!flowerMap.has(cid)) flowerMap.set(cid, { configId: cid, nameZh: nameZhOf(cid) || ('花株 #' + cid), count: 0 });
    const byCountName = (a, b) => (b.count - a.count) || a.nameZh.localeCompare(b.nameZh, 'zh');
    return {
      chopSelected: [...chopFilterIds],
      waterSelected: [...waterFilterIds],
      treeOptions: [...treeMap.values()].sort(byCountName),
      flowerOptions: [...flowerMap.values()].sort(byCountName),
    };
  };
  const setSpeciesFilterState = (kind, configIds) => {
    const clean = Array.isArray(configIds) ? configIds.map(Number).filter((x) => Number.isFinite(x) && x > 0).map(Math.floor).slice(0, 200) : [];
    const uniq = [...new Set(clean)];
    if (kind === 'tree') chopFilterIds = uniq;
    else if (kind === 'flower') waterFilterIds = uniq;
    else return { ok: false, error: 'kind 必须是 tree 或 flower' };
    stateDirty = true;
    return { ok: true, collectFilter: collectFilterView() };
  };
  applyCollectGroupToModules();

  const autoTimer = setInterval(() => {
    try {
      if (stealthHide && Date.now() - stealthHideAt > 6000) {
        dlog('sync', `stealth watchdog cleared hidden state after ${Date.now() - stealthHideAt}ms`, { phase: autoRefresh.phase, rapid: rapidSync.enabled });
        clearStealth('watchdog timeout');
      }
    } catch { /* ignore */ }
    try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
    try { autoGatherTick(); } catch (error) { autoGather.lastError = error.message; }
    try { toolJobTick(); } catch (error) { if (toolJob.active) toolJob.lastError = error.message; }
    try { meteoriteTick(); } catch (error) { if (meteoriteDig.active) meteoriteDig.lastError = error.message; }
    try { starEventTick(); } catch (error) { starEvent.lastError = error.message; }
    try { shellGatherTick(); } catch (error) { shellGather.lastError = error.message; }
    try { snowdriftTick(); } catch (error) { snowdriftGather.lastError = error.message; }
    try { mushroomGatherTick(); } catch (error) { mushroomGather.lastError = error.message; }
    try { lootPickupTick(); } catch (error) { lootPickup.lastError = error.message; }
    try { multiGuardTick(); } catch (error) { multiGuard.lastError = error.message; }
    try { autoWaterTick(); } catch (error) { autoWater.lastError = error.message; }
    try { flowerPickTick(); } catch (error) { flowerPick.lastError = error.message; }
    try { shakeTreeTick(); } catch (error) { shakeTree.lastError = error.message; }
    try { autoEatTick(); } catch (error) { autoEat.lastError = error.message; }
    try { autoCookTick(); } catch (error) { autoCook.lastError = error.message; }
    try { autoSellTick(); } catch (error) { autoSell.lastError = error.message; }
    try { autoSellPeriodicTick(); } catch (error) { autoSellPeriodic.lastError = error.message; }
    try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
    try { autoRefreshTick(); } catch (error) { autoRefresh.lastError = error.message; }
    if (stateDirty && Date.now() - lastStateSave > 1500) saveState();
  }, 10);
  autoTimer.unref?.();

  const radarTpState = { origin: null, target: null, lastAt: 0, lastError: null, lastSentAt: -1e9 };
  let s2cTeleportHook = null; // when set (Route B), teleport sends s2c 904 to game client instead of c2s 150
  const api = {
    onClientPacket(info) { handle('c2s', info); },
    onServerPacket(info) { handle('s2c', info); },
    snapshot() {
      syncStats();
      Object.assign(counters, semantic);
      semantic.creatures = creatures.size;
      counters.creatures = creatures.size;
      counters.sceneEntities = sceneEntities;
      if (playerUid !== null) counters.playerUid = playerUid;
      if (playerName !== null) counters.playerName = playerName;
      if (playerGuid !== null) counters.playerGuid = playerGuid.toString();
      counters.entities = entities.size;
      counters.staminaPoints = semantic.staminaPoints;
      counters.staminaLimit = semantic.staminaLimit;
      counters.staminaSource = semantic.staminaSource;
      const rg = resolveCurrentRegion();
      counters.region = rg.label;
      counters.regionId = rg.id;
      counters.regionTimeZone = rg.timeZone || '';
      counters.server = serverHost ? `${serverHost}:${serverPort ?? ''}` : null;
      counters.derivedK0 = derivedK0;
      counters.keySource = keySource;
      counters.keyLength = key ? key.length : 0;
      counters.evidenceWriteErrors = evidenceWriteErrors;
      counters.manualKeyLock = manualKeyLock;
      counters.hasBootstrapKey = !!bootstrapKey;
      counters.bagFull = bagFullSnapshot;
      const { flows, ...rest } = counters; // relay owns `flows`
      return rest;
    },
    get recentFrames() { return recentFrames; },
    get entities() { return entities; },
    get creatures() { return creatures; },
    get events() { return eventLog; },
    get autoCaptureState() {
      let currentTarget = null;
      if (autoCapture.pending && autoCapture.currentTarget) {
        currentTarget = { ...autoCapture.currentTarget, nameZh: nameZhOf(autoCapture.currentTarget.configId) || autoCapture.currentTarget.nameZh || null };
      }
      return {
        enabled: autoCapture.enabled,
        skipCommon: autoCapture.skipCommon === true,
        skipOneStar: autoCapture.skipCommon === true, // legacy alias of skipCommon
        intervalMs: autoCapture.intervalMs,
        paceMs: autoCapture.paceMs || 0,
        governorMs: autoCapture.governorMs,
        minGapMs: autoCapture.minGapMs,
        maxGapMs: autoCapture.maxGapMs,
        depth: autoCapture.depth,
        maxDepth: autoCapture.maxDepth,
        priority: autoCapture.priority || 'nearest',
        skipShiny: autoCapture.skipShiny === true,
        onlyShiny: autoCapture.onlyShiny === true,
        autoToolMatch: autoCapture.autoToolMatch !== false,
        autoEquipTool: autoCapture.autoEquipTool === true,
        configLimit: autoCapture.configLimit,
        effectiveDepth: effectiveDepthOf(autoCapture),
        backoffMs: Math.max(0, autoCapture.nextAt - Date.now()),
        governBackoffMs: cmdBackoffLeft(125, Date.now()),
        inFlight: autoCapture.pendings.size,
        rateLimited: autoCapture.rateLimited,
        captured: autoCapture.captured,
        failed: autoCapture.failed,
        attempts: autoCapture.attempts,
        currentTarget,
        lastError: autoCapture.lastError,
        hasTemplate: !!attackTemplate,
        rateGovernor: rateGovernorView(),
      };
    },
    get autoEatState() {
      const foodCfg = autoEat.food && autoEat.food.configId !== undefined && autoEat.food.configId !== null
        ? Number(autoEat.food.configId) : null;
      // Pure preview of the exact next item the eat loop will pick (does NOT touch autoEat.food learned state).
      const nextFood = pickFoodCandidate(Date.now());
      let nextFoodCfg = null;
      if (nextFood && nextFood.configId !== undefined && nextFood.configId !== null) {
        nextFoodCfg = Number(nextFood.configId);
      } else if (nextFood) {
        const bagIt = itemBag.get(String(nextFood.guid));
        if (bagIt && bagIt.configId !== undefined && bagIt.configId !== null) nextFoodCfg = Number(bagIt.configId);
      }
      const foods = foodsInBag();
      let knownFoods = foods.length;
      let preferredFoods = 0;
      if (foodCfg !== null) {
        for (const it of foods) if (Number(it.configId) === foodCfg) preferredFoods += 1;
      }
      return {
        enabled: autoEat.enabled,
        threshold: autoEat.threshold,
        useGoldFood: autoEat.useGoldFood === true,
        useEdibleIngredients: autoEat.useEdibleIngredients === true,
        fixedMode: autoEat.fixedMode === true,
        fixedConfigId: autoEat.fixedConfigId !== undefined ? autoEat.fixedConfigId : null,
        bagFoodOptions: bagFoodOptionsList(),
        failCount: autoEat.failCount || 0,
        offUntil: autoEat.offUntil || 0,
        fed: autoEat.fed,
        attempts: autoEat.attempts,
        food: autoEat.food,
        foodInfo: foodInfo(foodCfg),
        nextFood,
        nextFoodInfo: nextFoodCfg !== null ? foodInfo(nextFoodCfg) : null,
        nextFoodSource: nextFood && nextFood.source ? String(nextFood.source) : '',
        lastError: autoEat.lastError,
        staminaPoints: semantic.staminaPoints,
        staminaLimit: semantic.staminaLimit,
        staminaSource: semantic.staminaSource,
        hasTemplate: eatCmd !== null,
        eatCmd,
        knownFoods,
        preferredFoods,
        hasQuickFood: (() => { const slot0 = quickFoodSlots.get(0); return !!(slot0 && slot0.guid); })(),
        bagItems: itemBag.size,
        quickFoodSlots: quickFoodSlots.size,
        backoffMs: Math.max(cmdBackoffLeft(1619, Date.now()), cmdBackoffLeft(3932, Date.now())),
        sceneId: semantic.sceneId,
        hasQuickBarTemplate: !!quickBarTemplate,
        eatTemplateF3: parseDeep(eatTemplate || Buffer.alloc(0))
          .filter((e) => e.f === 3 && e.w === 0)
          .map((e) => numOf(e))
          .filter((v) => v !== null && v !== undefined),
        rateGovernor: rateGovernorView(),
      };
    },
    get autoCookState() {
      const learned = autoCook.cmd !== null && autoCook.recipeId !== null
        && autoCook.stoveGuid !== null && autoCook.ingredients.length > 0;
      const targetFoodConfigId = autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined
        ? Number(autoCook.outputConfigId)
        : null;
      // Direct 3935 fields (selectedRecipeId is the only input the direct loop uses; legacy template fields kept for compat).
      let selDishCfg = null;
      let selName = null;
      let selApplianceZh = null;
      if (autoCook.selectedRecipeId !== null && autoCook.selectedRecipeId !== undefined) {
        const selOff = findOfficialCookRecipe({ recipeId: Number(autoCook.selectedRecipeId) });
        if (selOff) {
          if (selOff.dishId) selDishCfg = Number(selOff.dishId);
          selName = selOff.name || null;
          selApplianceZh = selOff.appliance ? applianceLabel(selOff.appliance) : null;
        }
      }
      let directLastInfo = null;
      if (cookAnywhere.last) {
        directLastInfo = foodInfo(cookAnywhere.last.resultFoodConfigId || cookAnywhere.last.foodConfigId) || null;
      }
      const availByCfg = new Map();
      for (const it of itemBag.values()) {
        if (!it || it.count <= 0 || bagItemIsProtected(it)) continue;
        const c = Number(it.configId);
        availByCfg.set(c, (availByCfg.get(c) || 0) + it.count);
      }
      const needByCfg = new Map();
      const groupsForNeed = autoCook.groups.length ? autoCook.groups : (autoCook.ingredients.length ? [autoCook.ingredients] : []);
      for (const group of groupsForNeed) {
        for (const ing of group) {
          const c = ing.configId !== null && ing.configId !== undefined ? Number(ing.configId) : null;
          if (c === null) continue;
          needByCfg.set(c, (needByCfg.get(c) || 0) + Math.max(1, Math.floor(Number(ing.count) || 1)));
        }
      }
      const missingIngredients = [];
      for (const [c, need] of needByCfg) {
        const have = availByCfg.get(c) || 0;
        if (have < need) {
          const info = ingredientInfo(c);
          missingIngredients.push({ configId: c, name: info ? info.name : String(c), nameZh: (info && info.nameZh) || nameZhOf(c) || null, need, have });
        }
      }
      return {
        enabled: autoCook.enabled,
        intervalMs: autoCook.intervalMs,
        selectedRecipeId: autoCook.selectedRecipeId,
        selectedRecipeName: selName,
        selectedDishConfigId: selDishCfg,
        selectedDishInfo: selDishCfg !== null ? foodInfo(selDishCfg) : null,
        selectedDishBagCount: selDishCfg !== null ? cookFoodInBag(selDishCfg) : 0,
        selectedApplianceZh: selApplianceZh,
        sceneStoveFound: !!findCookStoveGuid(),
        directPending: !!cookAnywhere.pending,
        directPendingMs: cookAnywhere.pending ? Math.max(0, Date.now() - cookAnywhere.pending.at) : 0,
        directLast: cookAnywhere.last || null,
        directLastInfo,
        learnedRecipes: learnedCookRecipeList(),
        attempts: autoCook.attempts,
        completed: autoCook.completed,
        failures: autoCook.failures,
        learned,
        mode: autoCook.mode,
        wireStyle: autoCook.wireStyle,
        cmd: autoCook.cmd,
        responseCmd: autoCook.responseCmd,
        recipeId: autoCook.recipeId,
        recipeInfo: foodInfo(autoCook.recipeId),
        stoveGuid: autoCook.stoveGuid,
        sceneId: autoCook.sceneId,
        currentSceneId: semantic.sceneId,
        stovePos: autoCook.stovePos,
        stoveDistance: (() => {
          if (!autoCook.stovePos || !playerPos || typeof playerPos.x !== 'number' || typeof playerPos.z !== 'number') return null;
          const dx = playerPos.x - autoCook.stovePos.x;
          const dz = playerPos.z - autoCook.stovePos.z;
          return Math.round(Math.sqrt(dx * dx + dz * dz) * 10) / 10;
        })(),
        isFreeMode: autoCook.isFreeMode,
        groups: autoCook.groups.map((g) => g.map((ing) => ({ ...ing }))),
        portionCount: autoCook.groups.length,
        ingredients: autoCook.ingredients.map((ing) => ({ ...ing })),
        ingredientCount: autoCook.ingredients.length,
        outputConfigId: autoCook.outputConfigId,
        outputCount: autoCook.outputCount,
        targetFoodConfigId,
        mealInfo: foodInfo(targetFoodConfigId),
        bagFoodCount: cookFoodInBag(targetFoodConfigId),
        learnedAt: autoCook.learnedAt,
        learnedFrom: autoCook.learnedFrom,
        pending: !!autoCook.pending,
        pendingMs: autoCook.pending ? Math.max(0, Date.now() - autoCook.pendingAt) : 0,
        lastError: autoCook.lastError,
        lastResultAt: autoCook.lastResultAt,
        lastResponseAt: autoCook.lastResponseAt,
        lastRetcode: autoCook.lastRetcode,
        lastResult: autoCook.lastResult,
        recipeData: autoCook.recipeId !== null ? (cookRecipes.get(Number(autoCook.recipeId)) || null) : null,
        recipeCount: cookRecipes.size,
        missingIngredients,
        backoffMs: Math.max(cmdBackoffLeft(autoCook.cmd, Date.now()), cmdBackoffLeft(3935, Date.now()), cmdBackoffLeft(3926, Date.now())),
        bagItems: itemBag.size,
        bagFull: bagFullSnapshot,
        keepRareSpecies: autoCook.keepRareSpecies === true,
        keepStar3: autoCook.keepStar3 === true,
        keepConfigIds: [...(autoCook.keepConfigIds || [])],
        rateGovernor: rateGovernorView(),
      };
    },
    get cookAnywhereState() {
      const now = Date.now();
      const p = cookAnywhere.pending;
      if (p && p.until && now > p.until) {
        cookAnywhere.pending = null;
        cookAnywhere.lastError = 'cook result timeout';
        cookAnywhere.last = {
          ok: false,
          recipeId: p.recipeId,
          foodConfigId: p.foodConfigId,
          quantity: p.quantity,
          detail: 'cook result timeout',
          at: now,
        };
        stateDirty = true;
      }
      const pend = cookAnywhere.pending;
      const last = cookAnywhere.last;
      return {
        pending: !!pend,
        pendingMs: pend ? now - pend.at : 0,
        pendingInfo: pend ? {
          recipeId: pend.recipeId,
          foodConfigId: pend.foodConfigId,
          foodInfo: foodInfo(pend.foodConfigId),
          quantity: pend.quantity,
          stoveGuid: pend.stoveGuid,
        } : null,
        attempts: cookAnywhere.attempts,
        completed: cookAnywhere.completed,
        last,
        lastFoodInfo: last ? foodInfo(last.resultFoodConfigId ?? last.foodConfigId) : null,
        maxCookable: cookAnywhere.maxCookable,
        lastError: cookAnywhere.lastError,
        hasStove: !!findCookStoveGuid(),
        stoveCount: cookStoves.size,
        learnedStoveGuid: autoCook.stoveGuid,
        autoUnstuck: {
          scheduled: !!autoUnstuckTimer,
          scheduledInMs: autoUnstuckTimer ? Math.max(0, autoUnstuck.scheduledAt - now) : 0,
          pending: autoUnstuck.pending,
          attempts: autoUnstuck.attempts,
          completed: autoUnstuck.completed,
          ok: autoUnstuck.ok,
          lastRetcode: autoUnstuck.lastRetcode,
          lastAt: autoUnstuck.lastAt,
          reason: autoUnstuck.reason,
          delayMs: AUTO_UNSTUCK_DELAY_MS,
          lastError: autoUnstuck.lastError,
        },
      };
    },
    cookAnywhere: (opts) => sendCookAnywhere(opts),
    getBagItems: () => [...itemBag.values()].map((it) => ({ ...it })),
    get terrainCacheState() { return terrainCache.info(); },
    getTerrainCacheInfo() { return terrainCache.info(); },
    getRadarBasemap() {
      if (typeof terrainCache.basemap === 'function') return terrainCache.basemap();
      return { key: null, scene: null, mapId: null, bounds: null, nav: [], layers: [] };
    },
    setBagItemLock(opts = {}) {
      if (typeof opts.lock !== 'boolean') return { ok: false, error: 'lock 必须是布尔值' };
      let cfg = null, guid = null;
      if (opts.configId !== undefined && opts.configId !== null && opts.configId !== '') {
        const n = Number(opts.configId);
        if (!Number.isInteger(n) || n <= 0) return { ok: false, error: 'configId 必须是正整数' };
        cfg = n;
      }
      if (opts.guid !== undefined && opts.guid !== null && String(opts.guid).trim() !== '') {
        const s = String(opts.guid).trim();
        if (!/^\d+$/.test(s) || s === '0') return { ok: false, error: 'guid 必须是数字字符串' };
        guid = s;
      }
      if (cfg === null && guid === null) return { ok: false, error: 'configId 与 guid 至少提供一个' };
      if (opts.lock) {
        if (cfg !== null) bagProtectedCfgIds.add(cfg);
        if (guid !== null) bagProtectedGuids.add(guid);
      } else {
        if (cfg !== null) bagProtectedCfgIds.delete(cfg);
        if (guid !== null) bagProtectedGuids.delete(guid);
      }
      stateDirty = true;
      saveState();
      return { ok: true, protection: api.getBagProtection() };
    },
    getBagProtection() {
      return {
        configIds: [...bagProtectedCfgIds].sort((a, b) => a - b),
        guids: [...bagProtectedGuids].sort(),
        bagItems: [...itemBag.values()].slice(0, 300).map((it) => ({
          guid: String(it.guid),
          configId: Number(it.configId),
          name: nameZhOf(it.configId) || String(it.configId),
          count: Number(it.count) || 0,
          shiny: bagItemIsShiny(it),
          lockedByList: bagItemIsLocalLocked(it),
        })),
      };
    },
    getDailyStats: (date) => dailyStats.summary(date),
    getDailyStatsSummary: () => dailyStats.summary(),
    getCookRecipes: () => officialRecipeList(),
    previewCookPlan(opts = {}) {
      const recipe = findOfficialCookRecipe({ recipeId: opts.recipeId, foodConfigId: opts.foodConfigId });
      if (!recipe) return { ok: false, error: '该配方暂无官方槽位表' };
      const q = opts.quantity ? Number(opts.quantity) : 1;
      const keepOpts = {};
      if (typeof opts.keepRareSpecies === 'boolean') keepOpts.keepRareSpecies = opts.keepRareSpecies;
      if (typeof opts.keepStar3 === 'boolean') keepOpts.keepStar3 = opts.keepStar3;
      if (Array.isArray(opts.keepConfigIds)) keepOpts.keepConfigIds = opts.keepConfigIds.map(Number).filter(Number.isFinite);
      const plan = pickCookFlowSelection(recipe, Math.max(1, Math.min(5, q || 1)), keepOpts);
      return {
        ok: true, recipeId: recipe.id, dishId: recipe.dishId, name: recipe.name,
        appliance: recipe.appliance, applianceZh: applianceLabel(recipe.appliance),
        slotLabels: recipe.slots.map((s) => s.label),
        maxCookable: plan.ok ? plan.maxCookable : (plan.maxCookable || 0),
        canCookRequested: plan.ok,
        portionsAvailable: plan.ok ? plan.groups.length : 0,
        message: plan.ok ? null : plan.error,
      };
    },
    get autoSellState() {
      const now = Date.now();
      const p = autoSell.pending;
      if (p && p.until && now > p.until) {
        // Timeout is finalized by autoSellTick; surface it immediately here.
        autoSell.pending = null;
        const cur = autoSell.current;
        autoSell.failedItems += 1;
        autoSell.consecutiveFailures += 1;
        const nm = cur ? cur.name : sellItemName(p.configId);
        autoSell.lastError = `sell response timeout (${nm})`;
        autoSell.last = { ok: false, guid: p.guid, configId: p.configId, name: nm, count: p.count, detail: autoSell.lastError, at: now };
        autoSell.current = null;
        if (autoSell.consecutiveFailures >= 3) finishAutoSell(false, `stopped after ${autoSell.consecutiveFailures} failures: ${autoSell.lastError}`);
        else autoSell.nextAt = now + autoSell.delayMs;
        stateDirty = true;
      }
      const cur = autoSell.current;
      const last = autoSell.last;
      let curPrice = null;
      if (cur && cur.price !== undefined && cur.price !== null) curPrice = cur.price;
      return {
        running: autoSell.running,
        pending: !!autoSell.pending,
        pendingMs: autoSell.pending ? now - autoSell.pending.at : 0,
        current: cur ? {
          guid: cur.guid,
          configId: cur.configId,
          name: cur.name,
          nameZh: nameZhOf(cur.configId) || null,
          total: cur.total,
          sold: cur.sold,
          remaining: Math.max(0, cur.remaining),
          npcConfigId: cur.npcConfigId,
          price: curPrice,
          priceSource: cur.priceSource || null,
          estimatedGold: cur.estimatedGold || 0,
        } : null,
        queueLength: autoSell.queue.length,
        batchSize: autoSell.batchSize,
        delayMs: autoSell.delayMs,
        attempts: autoSell.attempts,
        batches: autoSell.batches,
        soldUnits: autoSell.soldUnits,
        totalUnits: autoSell.totalUnits,
        estimatedGold: autoSell.estimatedGold,
        earnedGold: autoSell.earnedGold,
        totalEstimatedGold: autoSell.queue.reduce((sum, i) => sum + (i.estimatedGold || 0), 0)
          + (cur ? ((cur.remaining || 0) * (Number(cur.price) || 0)) : 0),
        backoffMs: Math.max(cmdBackoffLeft(178, Date.now()), Math.max(0, autoSell.nextAt - now)),
        priceSource: sellNpcs.size > 0 ? 'shop-allowlist' : 'item-fallback',
        completedItems: autoSell.completedItems,
        failedItems: autoSell.failedItems,
        skippedUnsellable: autoSell.skippedUnsellable,
        rejectedItems: autoSell.rejectedItems,
        periodicEnabled: autoSellPeriodic.enabled,
        periodicHours: autoSellPeriodic.hours,
        periodicNextAt: autoSellPeriodic.nextAt,
        periodicNextInMs: autoSellPeriodic.enabled && autoSellPeriodic.nextAt ? Math.max(0, autoSellPeriodic.nextAt - now) : 0,
        periodicLastRunAt: autoSellPeriodic.lastRunAt,
        periodicLastError: autoSellPeriodic.lastError,
        learnedNpcConfigId: autoSell.learnedNpcConfigId,
        learnedNpcName: autoSell.learnedNpcConfigId ? sellNpcLabel(autoSell.learnedNpcConfigId) : null,
        learnedNpcNameZh: autoSell.learnedNpcConfigId ? nameZhOf(autoSell.learnedNpcConfigId) : null,
        sceneNpcs: [...sellNpcs.entries()].map(([npcId, prices]) => ({
          npcConfigId: npcId,
          name: sellNpcLabel(npcId),
          nameZh: nameZhOf(npcId) || null,
          itemCount: prices ? prices.size : 0,
        })),
        hasNpc: sellNpcs.size > 0 || (autoSell.learnedNpcConfigId !== null && autoSell.learnedNpcConfigId !== undefined),
        last: last ? { ...last, nameZh: nameZhOf(last.configId) || last.nameZh || null } : null,
        lastDetail: last ? (last.detail || last.name || null) : null,
        lastError: autoSell.lastError,
        lastAt: autoSell.lastAt,
        bagItems: itemBag.size,
      };
    },
    autoSellAll: () => startAutoSellAll(),
    setAutoSellPeriodic: (opts) => setAutoSellPeriodic(opts || {}),
    get autoRefreshState() {
      const target = lastCreatureSceneId;
      const enter = target !== null ? pickEnterRequest(target) : null;
      return {
        enabled: autoRefresh.enabled,
        mode: autoRefresh.mode,
        delayMs: autoRefresh.delayMs,
        phase: autoRefresh.phase,
        attempts: autoRefresh.attempts,
        completed: autoRefresh.completed,
        failures: autoRefresh.failures,
        lastError: autoRefresh.lastError,
        lastAt: autoRefresh.lastAt,
        targetScene: target,
        auxScene: auxSceneId,
        hasEnter: !!enter,
        hasReturn: !!pickReturnRequest(target),
        hasResync: semantic.sceneId !== null && semantic.sceneId !== undefined,
        syncCmd: SAME_SCENE_SYNC_CMD,
      };
    },
    get rapidSyncState() {
      const scene = semantic.sceneId;
      return {
        enabled: rapidSync.enabled,
        intervalMs: rapidSync.intervalMs,
        sent: rapidSync.sent,
        completed: rapidSync.completed,
        failures: rapidSync.failures,
        lastRetcode: rapidSync.lastRetcode !== undefined ? rapidSync.lastRetcode : null,
        waiting: !!rapidSync.waitingAt,
        lastAt: rapidSync.lastAt,
        lastError: rapidSync.lastError,
        sceneId: scene,
        hasSameScene: scene !== null && scene !== undefined,
        syncCmd: SAME_SCENE_SYNC_CMD,
      };
    },
    get debugState() {
      return {
        enabled: debugInfo.enabled,
        tracePackets: debugInfo.tracePackets,
        seq: debugInfo.seq,
        logs: debugInfo.logs,
        pitCapture: pitCaptureLog.slice(),
        dropped: debugInfo.dropped,
        maxLogs: debugInfo.maxLogs,
        decisions: debugInfo.decisions,
        diagnostics: sceneDiagnostics(),
        protocolDrift: [...protocolDrift.values()].sort((a, b) => b.at - a.at).slice(0, 20),
        shadow: { ...shadowStats },
        rateGovernor: rateGovernorView(),
        injectionSchemaWarnings: counters.injectionSchemaWarnings || 0,
      };
    },
    setDebug({ enabled, tracePackets, clear } = {}) {
      if (typeof enabled === 'boolean') {
        const changed = debugInfo.enabled !== enabled;
        debugInfo.enabled = enabled;
        if (changed) {
          if (enabled) dlog('debug', 'debug mode enabled');
          // Keep recorded logs/decisions when turning debug mode OFF; only
          // the explicit Clear logs action wipes them.
          else if (DEBUG_LOG_FILE) {
            try { fs.appendFileSync(DEBUG_LOG_FILE, new Date().toISOString() + ' --- debug mode off; logs retained ---\n', 'utf8'); } catch { /* debug log write is best-effort */ }
          }
        }
      }
      if (typeof tracePackets === 'boolean') debugInfo.tracePackets = tracePackets;
      if (clear === true) {
        debugInfo.logs.length = 0;
        debugInfo.dropped = 0;
        debugInfo.seq = 0;
        protocolDrift.clear();
        shadowStats.checks = 0;
        shadowStats.mismatches = 0;
        shadowStats.lastMismatch = null;
        if (DEBUG_LOG_FILE) { try { fs.writeFileSync(DEBUG_LOG_FILE, '', 'utf8'); } catch { /* ignore */ } }
      }
      stateDirty = true;
      return api.debugState;
    },
    clearDebugLogs() {
      debugInfo.logs.length = 0;
      debugInfo.dropped = 0;
      protocolDrift.clear();
      shadowStats.checks = 0;
      shadowStats.mismatches = 0;
      shadowStats.lastMismatch = null;
      if (DEBUG_LOG_FILE) { try { fs.writeFileSync(DEBUG_LOG_FILE, '', 'utf8'); } catch { /* ignore */ } }
      return api.debugState;
    },
    onRelayEvent(msg, data) {
      dlog('relay', msg, data);
    },
    setRapidSync({ enabled, intervalMs } = {}) {
      if (typeof enabled === 'boolean') rapidSync.enabled = enabled;
      if (intervalMs !== undefined && Number.isFinite(Number(intervalMs))) {
        rapidSync.intervalMs = Math.max(0, Math.min(5000, Math.round(Number(intervalMs))));
      }
      if (rapidSync.enabled) {
        rapidSync.nextAt = 0;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
        rapidSync.emptySince = 0;
        rapidSync.lastError = null;
        // Mutually exclusive with auto refresh; cancel any stuck phase so
        // rapid sync is never blocked by an old waiting_enter state.
        autoRefresh.enabled = false;
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
        autoRefresh.targetScene = null;
        pushEvent('sync', 'rapid 5001 sync enabled');
      } else {
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
      }
      stateDirty = true;
      return api.rapidSyncState;
    },
    triggerRapidSyncNow() {
      if (typeof onInject !== 'function') return { ...api.rapidSyncState, error: 'no injector' };
      if (sceneLoadBusy()) return { ...api.rapidSyncState, error: 'scene is still loading' };
      if (autoRefresh.phase !== 'idle') return { ...api.rapidSyncState, error: 'scene refresh busy' };
      rapidSync.waitingSeq = 0;
      rapidSync.waitingAt = 0;
      rapidSync.nextAt = 0;
      const ok = triggerRapidSync(Date.now());
      return { ...api.rapidSyncState, error: ok ? null : rapidSync.lastError };
    },
    setStarEvents,
    get starEventsState() { return starEventState(); },
    setShellGather,
    get shellGatherState() { return shellGatherState(); },
    setSnowdriftGather,
    get snowdriftGatherState() { return snowdriftGatherState(); },
    setToolJobBatch990({ batch990 } = {}) {
      if (typeof batch990 === 'boolean') { toolJob.batch990 = batch990; stateDirty = true; }
      return { batch990: toolJob.batch990 !== false, batch990Sent: toolJob.batch990Sent || 0 };
    },
    setMushroomGather,
    get mushroomGatherState() { return mushroomGatherState(); },
    setLootPickup,
    get lootPickupState() { return lootPickupState(); },
    setMultiGuard,
    get multiGuardState() { return multiGuardState(); },
    startDailyClaim: (opts) => startDailyClaim(opts || {}),
    stopDailyClaim: () => stopDailyClaim(),
    getDailyClaimState: () => {
      const sources = DAILY_SOURCE_ORDER.map((k) => ({
        key: k, label: DAILY_LABELS_ZH[k] || k, builtin: !!DAILY_BUILTIN[k], ready: !!DAILY_BUILTIN[k],
        result: dailyRun.results[k] || null,
      }));
      const currentKey = Object.keys(dailyRun.results).find((k) => dailyRun.results[k] && dailyRun.results[k].status === 'running') || '';
      return {
        running: dailyRun.running,
        current: currentKey,
        currentLabel: DAILY_LABELS_ZH[currentKey] || '',
        startedAt: dailyRun.startedAt,
        finishedAt: dailyRun.finishedAt,
        sources,
        stateSummary: {
          codexSubTypes: dailyCodexCache.size,
          chefLevel: dailyChefLevelCache || null,
          expressLevel: dailyExpressCache ? dailyExpressCache.level : null,
          mailCached: dailyMailMap.size,
          seasonTrackers: dailySeasonIds.length,
        },
      };
    },
    startChopJob: (opts) => startToolJob('chop', opts || {}),
    stopChopJob: () => stopToolJob('chop'),
    startMiningJob: (opts) => startToolJob('mine', opts || {}),
    stopMiningJob: () => stopToolJob('mine'),
    startMeteoriteDig: (opts) => startMeteoriteDig(opts || {}),
    setMeteoriteFillPit(v) { meteoriteDig.fillPit = v === true; stateDirty = true; return meteoriteState(); },
    stopMeteoriteDig: () => stopMeteoriteDig(),
    get autoChopState() { return toolJobState('chop'); },
    get autoMiningState() { return toolJobState('mine'); },
    get autoMeteoriteState() { return meteoriteState(); },
    setAutoCapture({ enabled, intervalMs, governorMs, depth, skipCommon, skipOneStar, priority, skipShiny, onlyShiny, autoToolMatch, autoEquipTool } = {}) {
      if (typeof enabled === 'boolean') autoCapture.enabled = enabled;
      if (typeof skipShiny === 'boolean') { autoCapture.skipShiny = skipShiny; stateDirty = true; }
      if (typeof onlyShiny === 'boolean') { autoCapture.onlyShiny = onlyShiny; stateDirty = true; }
      if (typeof autoToolMatch === 'boolean') { autoCapture.autoToolMatch = autoToolMatch; stateDirty = true; }
      if (typeof autoEquipTool === 'boolean') { autoCapture.autoEquipTool = autoEquipTool; stateDirty = true; }
      if (typeof skipCommon === 'boolean') { autoCapture.skipCommon = skipCommon; stateDirty = true; }
      else if (typeof skipOneStar === 'boolean') { autoCapture.skipCommon = skipOneStar; stateDirty = true; }
      if (Number.isFinite(Number(intervalMs))) {
        autoCapture.intervalMs = Math.max(10, Math.min(15000, Math.round(Number(intervalMs))));
      }
      if (Number.isFinite(Number(governorMs))) {
        autoCapture.governorMs = Math.max(0, Math.min(autoCapture.maxGapMs, Math.round(Number(governorMs))));
      }
      if (Number.isFinite(Number(depth))) {
        autoCapture.depth = Math.max(1, Math.min(autoCapture.maxDepth, Math.round(Number(depth))));
      }
      if (typeof priority === 'string' && ['nearest', 'fishking', 'shiny', 'rarest', 'unseen'].includes(priority)) {
        autoCapture.priority = priority;
        stateDirty = true;
      }
      if (autoCapture.enabled) { autoCapture.nextAt = 0; autoCapture.lastError = null; }
      return api.autoCaptureState;
    },
    setAutoCapturePriority(priority) {
      return api.setAutoCapture({ priority });
    },
    getCollectionSummary() {
      return {
        totalCaught: collection.totalCaught,
        shinyCount: collection.shinyCount,
        fishKingCount: collection.fishKingCount,
        bestRarity: bestSpeciesRarityOf(collection.species),
        speciesCount: collection.species.size,
        species: [...collection.species],
      };
    },
    getProtocolDrift() {
      return [...protocolDrift.values()].sort((a, b) => b.at - a.at);
    },
    getRateGovernor() {
      return rateGovernorView();
    },
    /**
     * Decode a protocol body for diagnostics (hex/base64/Buffer). Never throws on bad
     * wire data: failures are reported in error, unknown lists unknown field numbers.
     */
    decodeBody(cmdId, input) {
      const id = Number(cmdId);
      const msg = messageForCmd(id);
      let buf = null;
      if (Buffer.isBuffer(input)) buf = input;
      else if (input && typeof input === 'object' && input.type === 'Buffer' && Array.isArray(input.data)) buf = Buffer.from(input.data);
      else if (typeof input === 'string') {
        const s = input.trim();
        if (/^[0-9a-f]+$/i.test(s) && s.length % 2 === 0) buf = Buffer.from(s, 'hex');
        else buf = Buffer.from(s, 'base64');
      }
      if (!buf) buf = Buffer.alloc(0);
      if (buf.length > 65536) {
        return { cmdId: id, cmdName: cmdName(id), message: msg, compressed: false, summary: null, decoded: null, fields: [], unknown: [], error: 'body exceeds 64KB limit' };
      }
      const compressed = buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'ZSTD';
      let shadow = null;
      let summary = null;
      let error = null;
      if (msg && !compressed) {
        try {
          shadow = decodeSchema(msg, buf, { maxArray: 64, maxDepth: 6 });
          if (shadow) {
            summary = summarizeSchema(msg, buf, { maxArray: 64, maxDepth: 6 });
            if (shadow.unknown.length) recordProtocolDrift('decode', id, msg, shadow.unknown, 'dev decode');
          }
        } catch (e) { error = e.message; }
      }
      let rawFieldsOut = [];
      if (shadow) rawFieldsOut = shadow.fields;
      else { try { rawFieldsOut = decodeMessage(buf) || []; } catch { rawFieldsOut = []; } }
      return {
        cmdId: id,
        cmdName: cmdName(id),
        message: msg,
        compressed,
        summary,
        decoded: shadow ? shadow.value : null,
        fields: rawFieldsOut,
        unknown: shadow ? shadow.unknown : [],
        error,
      };
    },

    fastTravelTo(pointId) {
      const key = Number(pointId);
      const rec = fastTravel.points.get(key);
      if (!rec) return { ok: false, error: 'unknown fast-travel point ' + key };
      const now = Date.now();
      const cdLeft = (fastTravelCooldowns.get(key) || 0) - now;
      if (cdLeft > 0) return { ok: false, error: `fast-travel point ${key} is cooling down (${Math.ceil(cdLeft / 1000)}s after retcode 582)` };
      if (now < sceneRequestBackoffUntil) return { ok: false, error: `scene requests cooling down (${Math.ceil((sceneRequestBackoffUntil - now) / 1000)}s)` };
      if (sceneLoadBusy(now)) return { ok: false, error: 'scene is loading, try again in a moment' };
      if (typeof onInject !== 'function') return { ok: false, error: 'no injector' };
      // A teleport supersedes any in-flight scene refresh cycle.
      if (autoRefresh.phase !== 'idle') {
        dlog('refresh', `refresh phase '${autoRefresh.phase}' reset by fast travel to point ${key}`);
        autoRefresh.phase = 'idle';
        autoRefresh.phaseAt = now;
      }
      clearAllCapturePending();
      const body = Buffer.from(rec.bodyHex, 'hex');
      injectCommand(902, body);
      pushEvent('travel', `fast travel to ${rec.label || 'point ' + rec.pointId}${rec.sceneId !== null ? ' (scene ' + rec.sceneId + ')' : ''}`);
      dlog('travel', `injected 902 point ${rec.pointId} body=${rec.bodyHex}`);
      return { ok: true, pointId: rec.pointId, label: rec.label, sceneId: rec.sceneId };
    },
    setFastTravelLabel(pointId, label) {
      const rec = fastTravel.points.get(Number(pointId));
      if (!rec) return null;
      rec.label = String(label || '').slice(0, 40);
      stateDirty = true;
      return { pointId: rec.pointId, label: rec.label };
    },
    deleteFastTravelPoint(pointId) {
      const key = Number(pointId);
      const rec = fastTravel.points.get(key);
      if (!rec) return { ok: false, error: 'unknown fast-travel point ' + key };
      fastTravel.points.delete(key);
      if (fastTravel.lastPointId === key) fastTravel.lastPointId = null;
      stateDirty = true;
      dlog('travel', `deleted fast-travel point ${key}${rec.label ? ' (' + rec.label + ')' : ''}`);
      return { ok: true, pointId: key };
    },
    get fastTravelState() {
      return {
        points: [...fastTravel.points.values()]
          .sort((a, b) => (a.label || '\uffff' + a.pointId).localeCompare(b.label || '\uffff' + b.pointId))
          .map((p) => ({
            pointId: p.pointId, pointGuid: p.pointGuid, label: p.label,
            sceneId: p.sceneId, count: p.count, lastAt: p.lastAt,
            cooldownMs: Math.max(0, (fastTravelCooldowns.get(Number(p.pointId)) || 0) - Date.now()),
          })),
      };
    },
    setTemplateLearn(v) { gatherTemplateLearn = v === true; stateDirty = true; return { enabled: gatherTemplateLearn }; },
    get templateLearnEnabled() { return gatherTemplateLearn; },
    setAutoGather({ enabled, drops, shells, trees, plants, minerals, chests, rangeM, swingMs, forget } = {}) {
      if (forget === true) {
        autoGather.actions.clear();
        autoGather.verbatim.clear();
        autoGather.pending = null;
        autoGather.lastError = null;
        autoGather.picked = 0;
        autoGather.chopped = 0;
        autoGather.harvested = 0;
        autoGather.failed = 0;
        autoGather.attempts = 0;
        autoGather.paceMs = 0;
        stateDirty = true;
        pushGatherLog({ ok: true, status: 'notice', name: 'auto gather', detail: 'forgot learned actions + reset stats' });
      }
      if (typeof enabled === 'boolean') {
        if (autoGather.enabled && !enabled) autoGather.pending = null;
        autoGather.enabled = enabled;
      }
      for (const [k, v] of Object.entries({ drops, shells, trees, plants, minerals, chests })) {
        if (typeof v === 'boolean') autoGather[k] = v;
      }
      if (Number.isFinite(Number(rangeM))) autoGather.rangeM = Math.max(0, Math.min(500, Math.round(Number(rangeM))));
      if (Number.isFinite(Number(swingMs))) autoGather.swingMs = Math.max(120, Math.min(2000, Math.round(Number(swingMs))));
      if (autoGather.enabled) { autoGather.nextAt = 0; autoGather.lastError = null; }
      return api.autoGatherState;
    },
    startGatherLearn(category) {
      const cat = String(category || '');
      if (!['drop', 'shell', 'plant', 'tree', 'mineral', 'chest', 'water'].includes(cat)) {
        return { ok: false, error: 'unknown learn category' };
      }
      autoGather.learn = { category: cat, at: Date.now(), done: null, error: null };
      autoGather.lastError = null;
      autoWater.lastError = null;
      pushGatherLog({ ok: true, status: 'learn-arm', name: cat, guid: '', detail: `waiting for one manual ${cat} action` });
      return { ok: true, learn: api.gatherLearnState };
    },
    cancelGatherLearn() {
      autoGather.learn = { category: null, at: 0, done: null, error: null };
      return api.gatherLearnState;
    },
    get gatherLearnState() {
      return {
        category: autoGather.learn.category,
        at: autoGather.learn.at,
        done: autoGather.learn.done,
      };
    },
    get autoGatherState() {
      const counts = {};
      for (const node of gatherNodes.values()) counts[node.category] = (counts[node.category] || 0) + 1;
      const templates = [];
      for (const list of autoGather.actions.values()) {
        for (const t of list) templates.push({
          cmd: t.cmd, cmdName: cmdName(t.cmd), category: t.category, at: t.at,
          slot: t.sig ? t.sig.slot : null, wins: t.wins, losses: t.losses,
        });
      }
      const pg = autoGather.pending;
      return {
        enabled: autoGather.enabled,
        drops: autoGather.drops,
        shells: autoGather.shells,
        trees: autoGather.trees,
        plants: autoGather.plants,
        minerals: autoGather.minerals,
        chests: autoGather.chests,
        rangeM: autoGather.rangeM,
        swingMs: autoGather.swingMs,
        paceMs: autoGather.paceMs || 0,
        picked: autoGather.picked,
        chopped: autoGather.chopped,
        harvested: autoGather.harvested,
        failed: autoGather.failed,
        attempts: autoGather.attempts,
        nodeCounts: counts,
        templates,
        learnedCategories: [...autoGather.actions.keys()],
        verbatimCount: autoGather.verbatim.size,
        learn: api.gatherLearnState,
        pending: pg ? { cmd: pg.cmd, guid: pg.guid, name: pg.name, category: pg.category, swings: pg.swings, acked: pg.acked } : null,
        lastError: autoGather.lastError,
        log: gatherLog.slice(-14).reverse(),
      };
    },
    setAutoWater({ enabled, teleport, rangeM, gatherRangeM, batch, intervalMs, pickEnabled, pickSkipHybrid } = {}) {
      if (typeof teleport === 'boolean') { autoWater.teleport = teleport; if (!teleport) waterRestoreOrigin(); }
      if (typeof pickEnabled === 'boolean') { autoWater.pickEnabled = pickEnabled; if (!pickEnabled) waterCancelPickSession(true); }
      if (typeof pickSkipHybrid === 'boolean') autoWater.pickSkipHybrid = pickSkipHybrid;
      if (typeof enabled === 'boolean') {
        if (autoWater.enabled && !enabled) {
          autoWater.pending = null;
          waterRestoreOrigin();
          waterResetSeek();
        }
        autoWater.enabled = enabled;
      }
      if (Number.isFinite(Number(rangeM))) autoWater.rangeM = Math.max(1, Math.min(300, Number(rangeM)));
      if (Number.isFinite(Number(gatherRangeM))) autoWater.gatherRangeM = Math.max(1.5, Math.min(8, Number(gatherRangeM)));
      if (Number.isFinite(Number(batch))) autoWater.batch = Math.max(1, Math.min(6, Math.round(Number(batch))));
      if (Number.isFinite(Number(intervalMs))) autoWater.intervalMs = Math.max(120, Math.min(5000, Math.round(Number(intervalMs))));
      if (autoWater.enabled) {
        autoWater.nextAt = 0;
        if (!pickWateringCanGuid()) autoWater.lastError = 'no watering can in bag (configId 20012/20014)';
        else autoWater.lastError = null;
      }
      stateDirty = true;
      return api.autoWaterState;
    },
    setFlowerPick(opts = {}) {
      if (typeof opts.teleport === 'boolean') { flowerPick.teleport = opts.teleport; if (!opts.teleport) restoreOriginOf(flowerPick, 'flowerPick'); }
      if (typeof opts.skipHybrid === 'boolean') flowerPick.skipHybrid = opts.skipHybrid;
      if (typeof opts.enabled === 'boolean') {
        if (flowerPick.enabled && !opts.enabled) { if (waterPickSession) waterCancelPickSession(true); restoreOriginOf(flowerPick, 'flowerPick'); }
        if (opts.enabled && !flowerPick.enabled) { flowerPick.emptySince = 0; flowerPick.lastRunFinished = false; }
        flowerPick.enabled = opts.enabled;
      }
      if (Number.isFinite(Number(opts.rangeM))) flowerPick.rangeM = Math.max(1, Math.min(300, Number(opts.rangeM)));
      if (Number.isFinite(Number(opts.gatherRangeM))) flowerPick.gatherRangeM = Math.max(1.5, Math.min(10, Number(opts.gatherRangeM)));
      if (Number.isFinite(Number(opts.intervalMs))) flowerPick.intervalMs = Math.max(150, Math.min(3000, Math.round(Number(opts.intervalMs))));
      if (flowerPick.enabled) { flowerPick.nextAt = 0; flowerPick.lastError = null; }
      stateDirty = true;
      return flowerPickView();
    },
    get flowerPickState() { return flowerPickView(); },
    setShakeTree(opts = {}) {
      if (typeof opts.teleport === 'boolean') shakeTree.teleport = opts.teleport;
      if (typeof opts.pickDrops === 'boolean') shakeTree.pickDrops = opts.pickDrops;
      if (typeof opts.includeEmpty === 'boolean') shakeTree.includeEmpty = opts.includeEmpty;
      if (typeof opts.enabled === 'boolean') {
        if (shakeTree.enabled && !opts.enabled) {
          if (shakeSession && (shakeSession.stage === 'interact' || shakeSession.stage === 'swing')) sendShakeStop994();
          shakeSession = null; shakePendPick.clear(); restoreOriginOf(shakeTree, 'shakeTree');
        }
        shakeTree.enabled = opts.enabled;
      }
      if (Number.isFinite(Number(opts.rangeM))) shakeTree.rangeM = Math.max(1, Math.min(300, Number(opts.rangeM)));
      if (Number.isFinite(Number(opts.gatherRangeM))) shakeTree.gatherRangeM = Math.max(1.5, Math.min(10, Number(opts.gatherRangeM)));
      if (Number.isFinite(Number(opts.swings))) shakeTree.swings = Math.max(1, Math.min(10, Math.round(Number(opts.swings))));
      if (Number.isFinite(Number(opts.intervalMs))) shakeTree.intervalMs = Math.max(250, Math.min(1200, Math.round(Number(opts.intervalMs))));
      if (shakeTree.enabled) { shakeTree.nextAt = 0; shakeTree.lastError = null; }
      stateDirty = true;
      return shakeTreeView();
    },
    get shakeTreeState() { return shakeTreeView(); },
    setCollectGroup(group, opts) { return setCollectGroupState(group, opts || {}); },
    get collectGroupsState() { return collectGroupsView(); },
    setSpeciesFilter(kind, configIds) { return setSpeciesFilterState(kind, configIds); },
    get collectFilterState() { return collectFilterView(); },
    get autoWaterState() {
      const now = Date.now();
      let candidates = 0;
      for (const n of gatherNodes.values()) {
        if (n.category !== 'plant' || !n.flower || n.flower.watered !== false) continue;
        if (waterFilterIds.length && !waterFilterIds.includes(Number(n.configId))) continue;
        if ((waterFailUntil.get(n.guid) || 0) > now) continue;
        if (distanceToNode(n) <= (autoWater.rangeM || 120)) candidates += 1;
      }
      const pw = autoWater.pending;
      return {
        enabled: autoWater.enabled,
        rangeM: autoWater.rangeM,
        gatherRangeM: autoWater.gatherRangeM !== undefined ? autoWater.gatherRangeM : 4.5,
        teleport: autoWater.teleport !== false,
        teleports: autoWater.teleports || 0,
        seekPhase: autoWater.seek ? autoWater.seek.phase : 'idle',
        batch: autoWater.batch,
        intervalMs: autoWater.intervalMs,
        pickEnabled: autoWater.pickEnabled === true,
        pickSkipHybrid: autoWater.pickSkipHybrid !== false,
        pickedFlowers: autoWater.pickedFlowers || 0,
        learned: false,
        itemGuid: pickWateringCanGuid(),
        itemConfigId: (() => {
          const g = pickWateringCanGuid();
          const it = g ? itemBag.get(String(g)) : null;
          return it ? Number(it.configId) : null;
        })(),
        attempts: autoWater.attempts,
        watered: autoWater.watered,
        failed: autoWater.failed,
        candidates,
        breakdown: (() => {
          const b = { trackedPlants: 0, flowerEntities: 0, cropEntities: 0, unwateredTotal: 0, nearestUnwateredM: null };
          let bestD = Infinity;
          for (const n of gatherNodes.values()) {
            if (n.category !== 'plant' || !n.flower) continue;
            b.trackedPlants += 1;
            if (n.flower.source === 'crop') b.cropEntities += 1; else b.flowerEntities += 1;
            if (n.flower.watered === false) {
              b.unwateredTotal += 1;
              const d = distanceToNode(n);
              if (d < bestD) bestD = d;
            }
          }
          if (Number.isFinite(bestD)) b.nearestUnwateredM = Math.round(bestD * 10) / 10;
          return b;
        })(),
        pending: pw ? { count: pw.guids.length, at: pw.at, ageMs: now - pw.at } : null,
        lastError: autoWater.lastError,
      };
    },
    setAutoEat({ enabled, threshold, useGoldFood, useEdibleIngredients, fixedMode, fixedConfigId } = {}) {
      if (Number.isFinite(Number(threshold))) autoEat.threshold = Math.max(0, Math.min(50, Number(threshold)));
      if (typeof useGoldFood === 'boolean') autoEat.useGoldFood = useGoldFood;
      if (typeof useEdibleIngredients === 'boolean') autoEat.useEdibleIngredients = useEdibleIngredients;
      if (fixedConfigId !== undefined) {
        const fc = Number(fixedConfigId);
        autoEat.fixedConfigId = Number.isInteger(fc) && fc > 0 ? fc : null;
      }
      if (typeof fixedMode === 'boolean') autoEat.fixedMode = fixedMode;
      if (autoEat.fixedMode && (autoEat.fixedConfigId === null || autoEat.fixedConfigId === undefined)) {
        const opts = bagFoodOptionsList();
        if (opts.length) autoEat.fixedConfigId = opts[0].configId;
      }
      autoEat.pendingUntil = 0; autoEat.pendingGuid = null; autoEat.preparedGuid = null;
      stateDirty = true;
      if (typeof enabled === 'boolean') autoEat.enabled = enabled;
      if (autoEat.enabled) {
        autoEat.nextAt = 0; autoEat.lastError = null;
        autoEat.offUntil = 0; autoEat.failCount = 0;
        autoEat.pendingUntil = 0; autoEat.pendingGuid = null;
      }
      return api.autoEatState;
    },
    setAutoCook({ enabled, intervalMs, recipeId, keepRareSpecies, keepStar3, keepConfigIds } = {}) {
      if (typeof keepRareSpecies === 'boolean') { autoCook.keepRareSpecies = keepRareSpecies; stateDirty = true; }
      if (typeof keepStar3 === 'boolean') { autoCook.keepStar3 = keepStar3; stateDirty = true; }
      if (Array.isArray(keepConfigIds)) { autoCook.keepConfigIds = keepConfigIds.map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(0, 200); stateDirty = true; }
      if (recipeId !== undefined && recipeId !== null && recipeId !== '') {
        const rid = Number(recipeId);
        const off = Number.isInteger(rid) && rid > 0 ? findOfficialCookRecipe({ recipeId: rid }) : null;
        if (off) {
          autoCook.selectedRecipeId = Number(off.id);
          autoCook.outputConfigId = Number(off.dishId) || autoCook.outputConfigId;
          autoCook.nextAt = 0;
          autoCook.lastError = null;
        } else {
          autoCook.lastError = '该菜谱暂无官方槽位表，无法直连烹饪';
        }
      }
      if (typeof enabled === 'boolean') autoCook.enabled = enabled;
      if (intervalMs !== undefined && Number.isFinite(Number(intervalMs))) {
        autoCook.intervalMs = Math.max(200, Math.min(15000, Math.round(Number(intervalMs))));
      }
      if (autoCook.enabled) {
        if (autoCook.selectedRecipeId === null || autoCook.selectedRecipeId === undefined) {
          autoCook.lastError = '请先选择已学会菜谱';
        } else {
          autoCook.nextAt = 0;
          autoCook.lastError = null;
        }
        if (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined) {
          if (!autoEat.food || autoEat.food.configId !== autoCook.outputConfigId) {
            autoEat.food = { ...(autoEat.food || {}), guid: null, configId: autoCook.outputConfigId };
          }
        }
      }
      stateDirty = true;
      return api.autoCookState;
    },
    setAutoRefresh({ enabled, mode, delayMs } = {}) {
      if (typeof enabled === 'boolean') autoRefresh.enabled = enabled;
      if (enabled === true && rapidSync.enabled) {
        rapidSync.enabled = false;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
      }
      if (mode === 'switch' || mode === 'resync') autoRefresh.mode = mode;
      if (delayMs !== undefined && Number.isFinite(Number(delayMs))) {
        autoRefresh.delayMs = Math.max(500, Math.min(15000, Math.round(Number(delayMs))));
        autoRefresh.emptySince = 0;
      }
      if (!autoRefresh.enabled) {
        autoRefresh.emptySince = 0;
        autoRefresh.nextAt = 0;
        // A disabled refresh must never leave a stale phase behind: the
        // capture/gather engines treat phase != idle as "busy".
        autoRefresh.phase = 'idle';
        autoRefresh.targetScene = null;
        autoRefresh.phaseAt = 0;
      } else {
        autoRefresh.nextAt = 0;
        autoRefresh.lastError = null;
      }
      stateDirty = true;
      return api.autoRefreshState;
    },
    refreshSceneNow(opts = {}) {
      if (autoRefresh.phase !== 'idle') return { ...api.autoRefreshState, busy: true };
      if (sceneLoadBusy()) return { ...api.autoRefreshState, error: 'scene is still loading' };
      if (typeof onInject !== 'function') return { ...api.autoRefreshState, error: 'no injector' };
      const scene = semantic.sceneId;
      const target = lastCreatureSceneId;
      if (scene === null || target === null) return { ...api.autoRefreshState, error: 'scene not known yet' };
      const now = Date.now();
      if (now < sceneRequestBackoffUntil) return { ...api.autoRefreshState, error: `scene requests cooling down (${Math.ceil((sceneRequestBackoffUntil - now) / 1000)}s)` };
      if (scene !== target) {
        const body = pickReturnRequest(target);
        if (!body) return { ...api.autoRefreshState, error: 'no return request for scene' };
        autoRefresh.resyncSeq = sceneLoadSeq;
        injectCommand(902, body);
        autoRefresh.targetScene = target;
        autoRefresh.phase = 'waiting_return';
        autoRefresh.phaseAt = now;
        autoRefresh.attempts += 1;
        pushEvent('refresh', `returning from scene ${scene} to ${target}`);
        return api.autoRefreshState;
      }
      const requested = opts && (opts.mode === 'resync' || opts.mode === 'switch') ? opts.mode : autoRefresh.mode;
      let started = false;
      if (requested === 'resync') {
        started = startResyncRefresh(now, target, 'manual');
        if (!started) started = startSwitchRefresh(now, target, 'same-scene body unavailable, using aux scene');
      } else {
        started = startSwitchRefresh(now, target, 'manual');
      }
      if (!started) return { ...api.autoRefreshState, error: 'no scene refresh request learned yet' };
      return api.autoRefreshState;
    },
    getCaptureLog() {
      return captureLog.slice();
    },
    /** Persist state-cache.json immediately (also used by tests and graceful stop). */
    flush() { saveState(); return true; },
    captureOnce,
    getCreatures() {
      let playerGroundRef = null;
      if (playerPos && typeof playerPos.x === 'number' && typeof playerPos.z === 'number') {
        playerGroundRef = terrainCache.groundHeightAt(playerPos.x, playerPos.z);
        if (playerGroundRef === null && Number.isFinite(Number(playerPos.y))) playerGroundRef = Number(playerPos.y);
      }
      return [...creatures.values()].map((c) => {
        const info = creatureInfo(c.configId);
        let rawGY = null;
        if (c.x !== null && c.x !== undefined && c.z !== null && c.z !== undefined) rawGY = terrainCache.groundHeightAt(Number(c.x), Number(c.z));
        let tGY = rawGY;
        if (tGY !== null) tGY = Math.round(tGY * 100) / 100;
        let tReg = null;
        if (c.x !== null && c.x !== undefined && c.z !== null && c.z !== undefined) tReg = terrainCache.regionAt(Number(c.x), Number(c.z));
        let tLabels = [];
        if (tReg && Array.isArray(tReg.labels)) tLabels = tReg.labels;
        let tDiff = null;
        if (rawGY !== null && playerGroundRef !== null) tDiff = Math.round((rawGY - playerGroundRef) * 10) / 10;
        return {
          guid: c.guid, configId: c.configId, type: c.type, kind: c.kind, name: c.name, nameZh: (info && info.nameZh) || nameZhOf(c.configId) || null,
          rarity: info && info.rarity ? Number(info.rarity) : null,
          sizeScale: c.sizeScale ?? null,
          sizeStar: sizeStarFromScale(c.sizeScale),
          x: c.x, y: c.y, z: c.z, yaw: c.yaw, plane: c.plane,
          isFishKing: c.isFishKing === true,
          colorId: c.colorId || 0,
          groundY: tGY,
          heightDiff: tDiff,
          terrainRegion: tReg ? tReg.primary : null,
          terrainLayers: tLabels,
          outConfigId: c.outConfigId ?? null,
          outDataMap: c.outDataMap || {},
          dropItem: c.dropItem || null,
          isAllowedPickup: c.isAllowedPickup === true,
          distance: Number.isFinite(distanceToCreature(c)) ? distanceToCreature(c) : null,
        };
      });
    },
    getRadar({ radius = 120 } = {}) {
      let px = playerPos ? playerPos.x : null;
      let py = playerPos ? playerPos.y : null;
      let pz = playerPos ? playerPos.z : null;
      let pyaw = playerPos && playerPos.yaw !== undefined && playerPos.yaw !== null ? Number(playerPos.yaw) : null;
      if (pyaw !== null && !Number.isFinite(pyaw)) pyaw = null;
      // Honor live cmd 150 client movement reports (playerPos) over sparse entity-table snapshots:
      // only fall back to entities[playerEntityId] coordinates when no move report arrived in 15s
      // (same freshness rule used by applyTransform/upsertEntity for playerPos itself).
      const playerMoveFresh = playerPos !== null && (Date.now() - lastMoveReportAt <= 15000);
      if (playerEntityId !== null) {
        const pe = entities.get(String(playerEntityId));
        if (pe) {
          if (!playerMoveFresh) {
            if (typeof pe.x === 'number') px = pe.x;
            if (typeof pe.z === 'number') pz = pe.z;
          }
          if (py === null && typeof pe.y === 'number') py = pe.y;
          if (pyaw === null && pe.yaw !== undefined && pe.yaw !== null && Number.isFinite(Number(pe.yaw))) pyaw = Number(pe.yaw);
        }
      }
      const now = Date.now();
      const points = [];
      const seenIds = new Set();
      for (const c of creatures.values()) {
        if (c.x === null || c.z === null) continue;
        seenIds.add(c.guid);
        const ci = creatureInfo(c.configId);
        let tReg = null;
        if (typeof c.x === 'number' && typeof c.z === 'number') tReg = terrainCache.regionAt(Number(c.x), Number(c.z));
        let espCat = null;
        if (c.kind === 'fish') espCat = 'fish';
        else if (c.kind === 'insect') espCat = 'insect';
        else if (c.kind === 'shore') espCat = 'sea';
        points.push({
          id: String(c.guid), guid: String(c.guid), x: c.x, y: c.y, z: c.z, kind: c.kind, espCat,
          name: c.name, nameZh: (ci && ci.nameZh) || nameZhOf(c.configId) || c.name,
          configId: c.configId, creature: true,
          rarity: ci && ci.rarity ? Number(ci.rarity) : null,
          sizeStar: sizeStarFromScale(c.sizeScale), sizeScale: c.sizeScale ?? null,
          colorId: c.colorId || 0, isFishKing: c.isFishKing === true,
          icon: ci && ci.icon ? ci.icon : null,
          terrainRegion: tReg && tReg.primary ? tReg.primary : null,
          distance: Number.isFinite(distanceToCreature(c)) ? distanceToCreature(c) : null,
        });
      }
      const distXZ = (x, z) => (px !== null && pz !== null ? Math.hypot(Number(x) - Number(px), Number(z) - Number(pz)) : null);
      const baseExtra = (id, espCat, x, y, z, nameZh, cfgId) => ({
        id, guid: id, x, y: y || 0, z, kind: espCat, espCat, name: nameZh, nameZh,
        configId: cfgId || 0, creature: false, rarity: null, sizeStar: null, sizeScale: null, colorId: 0, isFishKing: false, distance: distXZ(x, z),
      });
      for (const n of gatherNodes.values()) {
        const espCat = gatherEspCatFor(n);
        if (!espCat || n.x === null || n.z === null || n.x === undefined || n.z === undefined) continue;
        const id = String(n.guid);
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        const nm = nameZhOf(n.configId) || n.name || ('#' + n.configId);
        const pt = baseExtra(id, espCat, n.x, n.y, n.z, nm, n.configId);
        pt.name = n.name || nm; pt.gatherCategory = n.category;
        points.push(pt);
      }
      for (const n of radarDewNodes.values()) {
        if (n.x === null || n.z === null || n.x === undefined || n.z === undefined || seenIds.has(n.guid)) continue;
        seenIds.add(n.guid);
        points.push(baseExtra(n.guid, 'dew', n.x, n.y, n.z, nameZhOf(n.configId) || '露水', n.configId));
      }
      for (const n of radarNpcNodes.values()) {
        let nx = n.x, ny = n.y, nz = n.z;
        const ent = entities.get(n.guid);
        if (ent && typeof ent.x === 'number' && typeof ent.z === 'number') { nx = ent.x; ny = ent.y; nz = ent.z; }
        if (nx === null || nz === null || nx === undefined || nz === undefined || seenIds.has(n.guid)) continue;
        seenIds.add(n.guid);
        points.push(baseExtra(n.guid, 'npc', nx, ny, nz, npcNameZhOf(n.configId) || ('NPC' + (n.configId ? '·' + n.configId : '')), n.configId));
      }
      for (const p of otherPlayers.values()) {
        if (playerUid !== null && String(p.uid) === String(playerUid)) continue;
        if (!p.sticky && now - p.lastSeen > 30000) continue;
        const ent = p.entityId !== null && p.entityId !== undefined ? entities.get(String(p.entityId)) : null;
        if (!ent || typeof ent.x !== 'number' || typeof ent.z !== 'number') continue;
        const id = 'player-' + p.uid;
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        if (p.entityId !== null && p.entityId !== undefined) seenIds.add(String(p.entityId));
        const pt = baseExtra(id, 'player', ent.x, ent.y, ent.z, p.name || '其他玩家', 0);
        pt.isOtherPlayer = true; pt.entityId = String(p.entityId);
        points.push(pt);
      }
      for (const e of entities.values()) {
        if (e.id === playerEntityId || e.x === null || e.z === null) continue;
        if (seenIds.has(e.id)) continue;
        if (now - e.lastSeen > 120000) continue;
        points.push({ id: e.id, x: e.x, y: e.y, z: e.z, yaw: e.yaw, kind: e.kind, name: e.name, creature: false });
      }
      return {
        radius, origin: { x: 0, z: 0 },
        player: px === null ? null : { x: px, y: py === null || py === undefined ? 0 : py, z: pz, yaw: pyaw },
        points,
        categories: RADAR_ESP_CATEGORIES,
        teleport: {
          canReturn: !!radarTpState.origin,
          origin: radarTpState.origin ? { ...radarTpState.origin } : null,
          lastTarget: radarTpState.target ? { ...radarTpState.target } : null,
          lastAt: radarTpState.lastAt || 0,
          lastError: radarTpState.lastError || null,
        },
      };
    },
    // Route B real teleport: when relay attaches s2cTeleportHook, sends s2c PlayerTransportNotify (904) via KCP sn-preserving swap
    // so the game client teleports its local entity and reports it to server via native c2s 150. Legacy fallback (no hook) is c2s 150.
    setS2cTeleportHook(fn) { s2cTeleportHook = typeof fn === 'function' ? fn : null; return true; },
    teleportToPosition(opts = {}) {
      const now = Date.now();
      const fail = (msg) => { radarTpState.lastError = msg; stateDirty = true; return { ok: false, error: msg }; };
      if (!s2cTeleportHook && (typeof onInject !== 'function' || !playerGuid)) return fail('尚未获取玩家 GUID 或注入通道');
      if (!playerPos || !Number.isFinite(Number(playerPos.x)) || !Number.isFinite(Number(playerPos.z))) return fail('尚无玩家坐标');
      if (sceneLoadBusy(now)) return fail('场景正在加载中，请稍候再传送');
      if (toolJob.active || meteoriteDig.active) return fail('砍树/挖矿/陨星自动任务运行中，请先停止该任务再手动传送');
      if (autoWater.enabled && autoWater.seek && autoWater.seek.phase !== 'idle') return fail('自动浇水正在瞬移寻址中，请稍候或先关闭自动浇水再传送');
      if (now - radarTpState.lastSentAt < 800) return fail('操作太快，请稍候再传送');
      if (opts.useOrigin) {
        if (!radarTpState.origin) return fail('还没有可返回的原位记录');
        const ox = Number(radarTpState.origin.x), oy = Number(radarTpState.origin.y), oz = Number(radarTpState.origin.z);
        let ro = null;
        if (s2cTeleportHook) ro = s2cTeleportHook({ x: ox, y: oy + 0.25, z: oz });
        else ro = injectCommand(150, jobPosBody(ox, oy, oz));
        if (!ro || ro.ok === false) return fail((ro && ro.error) || '位置传送包注入失败');
        radarTpState.lastSentAt = now; radarTpState.target = { x: ox, y: oy, z: oz }; radarTpState.lastAt = now; radarTpState.lastError = null;
        pushEvent('travel', 'radar return to origin');
        dlog('travel', 'radar teleport back to origin (' + ox.toFixed(2) + ', ' + oy.toFixed(2) + ', ' + oz.toFixed(2) + ')');
        stateDirty = true;
        return { ok: true, target: { x: ox, y: oy, z: oz }, origin: { ...radarTpState.origin } };
      }
      let tx = null, ty = null, tz = null;
      if (opts.guid !== undefined && opts.guid !== null && String(opts.guid).trim() !== '') {
        const c = creatures.get(String(opts.guid).trim());
        if (!c || c.x === null || c.x === undefined || c.z === null || c.z === undefined) return fail('目标生物已离开当前场景列表或无坐标');
        tx = Number(c.x); tz = Number(c.z);
        ty = Number.isFinite(Number(c.y)) ? Number(c.y) : (Number(playerPos.y) || 0);
      } else {
        tx = Number(opts.x); tz = Number(opts.z); ty = opts.y !== undefined && opts.y !== null ? Number(opts.y) : NaN;
        if (!Number.isFinite(tx) || !Number.isFinite(tz) || Math.abs(tx) > 1e6 || Math.abs(tz) > 1e6) return fail('目标坐标无效');
        if (!Number.isFinite(ty)) ty = Number(playerPos.y) || 0;
        if (Math.abs(ty) > 1e5) return fail('目标高度无效');
      }
      const standoff = opts.standoffM !== undefined ? Number(opts.standoffM) : 1.6;
      if (!Number.isFinite(standoff) || standoff < 0 || standoff > 8) return fail('站距必须是 0..8 之间的数字');
      const snapGround = opts.snapGround !== false;
      let sx = tx, sz = tz;
      if (standoff > 0) {
        const pdx = Number(playerPos.x) - tx, pdz = Number(playerPos.z) - tz;
        const dl = Math.hypot(pdx, pdz);
        if (dl > 0.1) { sx = tx + (pdx / dl) * standoff; sz = tz + (pdz / dl) * standoff; }
        else { sx = tx; sz = tz + standoff; }
      }
      const spotBad = (x, z) => {
        if (typeof terrainCache.layersAt === 'function') return terrainCache.layersAt(x, z).includes('Fishing');
        return false;
      };
      if (snapGround && (spotBad(sx, sz) || terrainCache.groundHeightAt(sx, sz) === null)) {
        let found = null;
        for (let r = 1; r <= 8 && !found; r += 1) {
          for (let k = 0; k < 8; k += 1) {
            const ang = k * (Math.PI / 4);
            const cx = sx + Math.cos(ang) * r, cz = sz + Math.sin(ang) * r;
            if (!spotBad(cx, cz) && terrainCache.groundHeightAt(cx, cz) !== null) { found = { x: cx, z: cz }; break; }
          }
        }
        if (found) { sx = Math.round(found.x * 100) / 100; sz = Math.round(found.z * 100) / 100; }
      }
      let fy = ty + (standoff > 0 ? 0.35 : 0.3);
      if (snapGround) {
        const sy = snapTerrainYAt(sx, sz);
        if (sy !== null) fy = sy;
      }
      sx = Math.round(sx * 1000) / 1000; sz = Math.round(sz * 1000) / 1000; fy = Math.round(fy * 1000) / 1000;
      const originBefore = { x: Number(playerPos.x), y: Number(playerPos.y) || 0, z: Number(playerPos.z) };
      let r = null;
      if (s2cTeleportHook) r = s2cTeleportHook({ x: sx, y: fy + 0.25, z: sz });
      else r = injectCommand(150, jobPosBody(sx, fy, sz));
      if (!r || r.ok === false) return fail((r && r.error) || '位置传送包注入失败');
      radarTpState.origin = originBefore;
      radarTpState.target = { x: sx, y: fy, z: sz };
      radarTpState.lastAt = now; radarTpState.lastSentAt = now; radarTpState.lastError = null;
      pushEvent('travel', 'radar teleport to position');
      dlog('travel', 'radar position teleport (' + sx + ', ' + fy + ', ' + sz + ') origin=(' + originBefore.x.toFixed(2) + ', ' + originBefore.z.toFixed(2) + ')');
      stateDirty = true;
      return { ok: true, target: { x: sx, y: fy, z: sz }, origin: { ...radarTpState.origin } };
    },
    getTeleportToolState() {
      const act = activeQuestTracking();
      const taskId = act ? act.id : null;
      const tInfo = taskId !== null ? taskTargets.get(taskId) : null;
      return {
        sceneId: semantic.sceneId,
        saved: savedTpPoints.map((p) => ({ ...p })),
        players: listPlayerTpTargets(),
        npcs: listNpcTpTargets(),
        tracking: { curTrackType, activeTaskId: taskId, hasTargetInfo: !!(tInfo && (tInfo.npcIds.length || tInfo.positions.length)), trackedCount: trackingMap.size, knownTasks: taskTargets.size },
        lastQuest: lastQuestTp,
      };
    },
    saveCurrentTeleportPoint(label) {
      if (!playerPos || !Number.isFinite(Number(playerPos.x)) || !Number.isFinite(Number(playerPos.z))) return { ok: false, error: '尚未获取玩家坐标' };
      if (savedTpPoints.length >= 100) return { ok: false, error: '最多保存 100 个点位，请先删除旧点位' };
      savedTpSeq += 1;
      const clean = String(label || '').trim().slice(0, 30) || ('我的点位 ' + (savedTpPoints.length + 1));
      const point = {
        id: 'tp' + Date.now().toString(36) + '-' + savedTpSeq, label: clean,
        x: Math.round(Number(playerPos.x) * 1000) / 1000, y: Math.round((Number(playerPos.y) || 0) * 1000) / 1000, z: Math.round(Number(playerPos.z) * 1000) / 1000,
        sceneId: semantic.sceneId !== null && semantic.sceneId !== undefined ? Number(semantic.sceneId) : null,
        sceneConfigId: semantic.sceneConfigId !== null && semantic.sceneConfigId !== undefined ? Number(semantic.sceneConfigId) : null,
        createdAt: Date.now(),
      };
      savedTpPoints.push(point);
      stateDirty = true; saveState();
      return { ok: true, point, saved: savedTpPoints.map((p) => ({ ...p })) };
    },
    deleteTeleportPoint(id) {
      const before = savedTpPoints.length;
      savedTpPoints = savedTpPoints.filter((p) => String(p.id) !== String(id));
      if (savedTpPoints.length === before) return { ok: false, error: '该点位已不存在' };
      stateDirty = true; saveState();
      return { ok: true, saved: savedTpPoints.map((p) => ({ ...p })) };
    },
    teleportToSavedPoint(id) {
      const pt = savedTpPoints.find((p) => String(p.id) === String(id));
      if (!pt) return { ok: false, error: '点位不存在或已删除' };
      if (pt.sceneId !== null && semantic.sceneId !== null && Number(pt.sceneId) !== Number(semantic.sceneId)) {
        return { ok: false, error: '点位「' + pt.label + '」在场景 ' + pt.sceneId + '，当前在场景 ' + semantic.sceneId + '；请先用「官方传送石旅行」切到对应场景' };
      }
      const r = api.teleportToPosition({ x: pt.x, y: pt.y, z: pt.z, standoffM: 0, snapGround: true });
      if (r && r.ok) { r.label = pt.label; pushEvent('travel', 'saved point real teleport: ' + pt.label); }
      return r;
    },
    teleportToEntityTarget(kind, id) {
      const list = kind === 'player' ? listPlayerTpTargets() : listNpcTpTargets();
      const t = list.find((it) => String(it.id) === String(id));
      if (!t) return { ok: false, error: '目标已不在当前场景可见列表中，请刷新列表后重试' };
      const r = api.teleportToPosition({ x: t.x, y: t.y, z: t.z, standoffM: 1.6, snapGround: true });
      if (r && r.ok) { r.label = t.label; pushEvent('travel', kind + ' real teleport: ' + t.label); }
      return r;
    },
    teleportToQuestTarget() {
      const act = activeQuestTracking();
      if (!act || !act.id) { lastQuestTp = { ok: false, error: '当前没有追踪中的任务或未收到追踪包（请先在游戏里追踪一个任务）', at: Date.now() }; return { ok: false, error: lastQuestTp.error, quest: lastQuestTp }; }
      const taskId = Number(act.id);
      const info = taskTargets.get(taskId);
      if (act.longId && radarNpcNodes.has(String(act.longId))) {
        const n = radarNpcNodes.get(String(act.longId));
        if (n.x !== null && n.z !== null) {
          const r = api.teleportToPosition({ x: n.x, y: n.y, z: n.z, standoffM: 1.6, snapGround: true });
          lastQuestTp = r && r.ok ? { ok: true, via: 'entity', trackId: taskId, name: npcNameZhOf(n.configId) || '追踪目标', at: Date.now() } : { ok: false, trackId: taskId, error: r && r.error, at: Date.now() };
          return Object.assign({}, r, { quest: lastQuestTp });
        }
      }
      if (info && info.npcIds.length) {
        for (const cid of info.npcIds) {
          const matches = sceneTargetsForConfig(cid);
          if (!matches.length) continue;
          matches.sort((a, b) => (distToPlayerXZ(a.x, a.z) || 0) - (distToPlayerXZ(b.x, b.z) || 0));
          const t = matches[0];
          const r = api.teleportToPosition({ x: t.x, y: t.y, z: t.z, standoffM: 1.6, snapGround: true });
          lastQuestTp = r && r.ok ? { ok: true, via: 'npc', trackId: taskId, npcConfigId: cid, name: t.nameZh, at: Date.now() } : { ok: false, trackId: taskId, error: r && r.error, at: Date.now() };
          return Object.assign({}, r, { quest: lastQuestTp, label: t.nameZh });
        }
      }
      if (info && info.positions && info.positions.length) {
        const sameScene = info.positions.filter((p) => !p.sceneId || !semantic.sceneId || Number(p.sceneId) === Number(semantic.sceneId));
        const pool = sameScene.length ? sameScene : info.positions;
        const sorted = pool.slice().sort((a, b) => (distToPlayerXZ(a.x, a.z) || 0) - (distToPlayerXZ(b.x, b.z) || 0));
        const tp = sorted[0];
        const r = api.teleportToPosition({ x: tp.x, y: tp.y, z: tp.z, standoffM: 1.6, snapGround: true });
        lastQuestTp = r && r.ok ? { ok: true, via: 'position', trackId: taskId, name: '任务坐标点', at: Date.now() } : { ok: false, trackId: taskId, error: r && r.error, at: Date.now() };
        return Object.assign({}, r, { quest: lastQuestTp });
      }
      lastQuestTp = { ok: false, trackId: taskId, error: '暂未找到追踪任务（ID ' + taskId + '）在场景内的目标 NPC/坐标（任务包未刷新或目标不在当前场景；可在游戏里重新点一下追踪后重试）', at: Date.now() };
      return { ok: false, error: lastQuestTp.error, quest: lastQuestTp };
    },
    returnRadarOrigin() {
      return api.teleportToPosition({ useOrigin: true });
    },
    get playerState() { return { uid: playerUid, name: playerName, pos: playerPos, entityId: playerEntityId, guid: playerGuid ? playerGuid.toString() : null }; },
    get regionState() {
      const rg = resolveCurrentRegion();
      return { ...rg, serverHost, serverPort };
    },
    setKey(nextKey, source) {
      // Guard: while manual key lock is active, only explicit 'manual' updates apply.
      if (manualKeyLock && source !== 'manual') return false;
      key = nextKey && nextKey.length ? Buffer.from(nextKey) : null;
      keySource = key ? (source || 'manual') : 'none';
      // New game connection (or relaunch): do not touch scene traffic until we
      // see real in-world traffic from this session.
      liveInWorld = false;
      clientSceneIntentAt = 0;
      clearStealth('key updated');
      rapidSync.waitingSeq = 0;
      rapidSync.waitingAt = 0;
      rapidSync.nextAt = 0;
      rapidSync.emptySince = 0;
      if (autoRefresh.phase === 'waiting_resync') {
        autoRefresh.phase = 'idle';
        autoRefresh.emptySince = 0;
      }
      stateDirty = true;
      return true;
    },
    get keyState() { return { source: keySource, length: key ? key.length : 0, manual: manualKeyLock }; },
    setManualKeyLock(v) { manualKeyLock = v === true; stateDirty = true; return api.keyState; },
    xorOut(buf) { return key ? xorKeystream(buf, key) : buf; },
    applySceneBody(body) { try { applySceneData(body); return creatures.size; } catch (error) { log(`[decoder] applySceneBody failed: ${error.message}`); return -1; } },
    nextClientSn() { return streams.c2s.nextSn; },
    isSceneLoadingNow() { return sceneLoadBusy(); },
    isStealthHideNow() { return stealthHide; },
    peekServerCmd(data) {
      try {
        if (!data || data.length < 4) return null;
        const head = key ? xorKeystream(data.subarray(0, Math.min(data.length, 12)), key) : data.subarray(0, Math.min(data.length, 12));
        if (head.length < 4 || head.readUInt16LE(0) !== FRAME_HEAD_MAGIC) return null;
        return head.readUInt16BE(2);
      } catch { return null; }
    },
    harmlessWireFrame() {
      const head = buildHead({ rpcId: 0, clientSequenceId: 0, sentMs: Date.now() });
      // Empty SceneEntityRemoveNotify (5017): a valid s2c notify that removes
      // nothing, used to replace hidden scene packets without leaving KCP sn gaps.
      const frame = buildFrame(5017, head, Buffer.alloc(0));
      return key ? xorKeystream(frame, key) : frame;
    },
    consumeSuppressServerFrame() { const v = suppressServerPacket; suppressServerPacket = false; return v; },
    allowInjectWhileSceneLoading() { return allowInjectDuringSceneLoad; },
    injectRaw(cmdId, body, opts = {}) {
      if (typeof onInject !== 'function') return null;
      const rawBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'base64');
      validateInjectedBody(Number(cmdId), rawBuf);
      headState.rpcId += 1;
      headState.clientSequenceId += 1;
      const rpcId = headState.rpcId;
      const head = buildHead({
        rpcId: opts.noRpcId ? null : rpcId,
        clientSequenceId: headState.clientSequenceId,
        sentMs: Date.now(),
      });
      const frame = buildFrame(Number(cmdId), head, rawBuf);
      onInject(frame);
      return { cmdId: Number(cmdId), rpcId, bytes: frame.length };
    },
    getKey() { return key; },
    registerCommand(cmdId, schema) { commandSchemas.set(Number(cmdId), schema); },
    get counters() { return counters; },
    // exposed for tests / tools
    _internals: { readLocation, resolveEntityCfg, buildAttackBody },
  };
  return api;
}

export default createDecoder;
