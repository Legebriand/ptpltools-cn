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
import { creatureInfo, foodInfo, foodInfoByRecipeId, ingredientInfo, parseIngredientSlots, ingredientMatchesSlot } from './catalog.js';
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

export function xorKeystream(buf, key) {
  if (!key || !key.length) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  const n = key.length;
  for (let i = 0; i < buf.length; i += 1) out[i] = buf[i] ^ key[i % n];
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
    named[name] = entry.s !== undefined ? entry.s
      : entry.m ? entry.m
        : entry.w === 5 ? (entry.f32 && Math.abs(entry.f32) > 1e-6 && Math.abs(entry.f32) < 1e9 ? entry.f32 : entry.v)
          : entry.w === 1 ? entry.d
            : entry.v;
  }
  return named;
}

// Split a protobuf body into its raw field chunks: [{ f, raw(Buffer) }].
function rawFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    let v = 0, s = 1, c, n = 0;
    do {
      if (pos >= buf.length || n++ > 9) return out;
      c = buf[pos++];
      v += (c & 0x7f) * s;
      s *= 128;
    } while (c & 0x80);
    const f = Math.floor(v / 8);
    const w = v % 8;
    if (w === 0) {
      do {
        if (pos >= buf.length || n++ > 9) return out;
        c = buf[pos++];
      } while (c & 0x80);
    } else if (w === 5) pos += 4;
    else if (w === 1) pos += 8;
    else if (w === 2) {
      let len = 0, s2 = 1;
      do {
        if (pos >= buf.length || n++ > 9) return out;
        c = buf[pos++];
        len += (c & 0x7f) * s2;
        s2 *= 128;
      } while (c & 0x80);
      pos += len;
    } else break;
    if (pos > buf.length) break;
    out.push({ f, raw: buf.subarray(start, pos) });
  }
  return out;
}

// A real capture MapPlayAttackReq (cmd 125) carries the player's playGUID (1),
// the target objGUID (3) and at least one posInList Pos entry (14). Other tool
// swings share cmd 125 but omit posInList, so never let them overwrite the
// capture template.
function isValidCaptureTemplate(fields) {
  if (!Array.isArray(fields) || !fields.length) return false;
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
  5001, 5015, 5017, 5018, 10327, 10328, 920, 150, 8967, 10337, 108, 4329, 4314, 4318,
  4589, 4590, 125, 124, 22, 34, 364, 1670, 3403, 1631, 3931, 178, 317, 366,
  3901, 3902, 909,
]);

function emptySemantic() {
  return {
    sceneId: null,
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
    governorMs: 45,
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
    priority: 'nearest',  // nearest | fishking | rarest | unseen
    configLimit: null,    // cmd 22 callLimitMap[125], used as a conservative depth cap
  };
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
    rangeM: 8,        // gather splash targets around the player
    batch: 10,        // max targets per watering-can request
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
    itemF3: 2, // UseItemReq field 3 (observed value 2 for watering can; not sceneId)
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
  function dlog(cat, msg, data, level = 'debug') {
    if (!debugInfo.enabled) return;
    const entry = { at: Date.now(), seq: ++debugInfo.seq, cat, level, msg };
    if (data !== undefined) entry.data = data;
    debugInfo.logs.push(entry);
    if (debugInfo.logs.length > debugInfo.maxLogs) {
      debugInfo.logs.splice(0, debugInfo.logs.length - debugInfo.maxLogs);
      debugInfo.dropped += 1;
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
  // Best-effort cache of the extracted session state so restarting the relay
  // mid-game doesn't lose creatures/templates (the game only sends cmd 5001
  // when it enters a scene).
  const STATE_FILE = options.stateFile === undefined
    ? path.join(HEREDIR, '..', 'state-cache.json')
    : options.stateFile;
  let stateDirty = false;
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
  const bagItemIsShiny = (it) => !!(it && Number(it.colorVariantId) > 0);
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
    bestRarity: 0,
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
  const gatherAttempted = new Map(); // guid -> last gather attempt ms
  const gatherLog = [];           // recent gather outcomes for the dashboard
  const pushGatherLog = (entry) => {
    gatherLog.push({ at: Date.now(), ...entry });
    if (gatherLog.length > 120) gatherLog.shift();
  };
  const autoGather = emptyAutoGather();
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

  const setPlayerUid = (uid) => {
    if (uid === null || uid === undefined) return;
    const prevUid = playerUid;
    if (prevUid !== null && prevUid !== undefined && Number(prevUid) !== Number(uid)) {
      // Account switched: cached bag / quickbar / learned cook groups belong to
      // the previous account and are not valid on the server anymore.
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
      stateDirty = true;
      dlog('session', `player account changed ${prevUid} -> ${uid}; cleared ${hadBag} cached bag item(s)`, {
        prevUid, uid, hadBag,
      }, 'warn');
      pushEvent('session', 'account changed - cleared cached bag from previous account');
    }
    playerUid = uid;
    counters.playerUid = uid;
    for (const e of entities.values()) {
      if (e.uid === uid) {
        playerEntityId = e.id;
        if (e.x !== null) playerPos = { x: e.x, y: e.y, z: e.z };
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
      if (e.x !== null) playerPos = { x: e.x, y: e.y, z: e.z };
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
    const cfg = resolveEntityCfg(configId, type);
    if (!cfg || !COOK_STOVE_RE.test(cfg.name || '')) return;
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
    if (id !== null && playerEntityId !== null && String(id) === playerEntityId && e) {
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
  const readLocation = (f4) => {
    if (!f4 || !f4.m) return null;
    const world = pfield(f4.m, 100);
    if (world && world.m) {
      const tr = readTransform([{ f: 100, w: 2, m: world.m }]);
      if (tr && tr.pos) return { x: tr.pos.x, y: tr.pos.y, z: tr.pos.z, yaw: tr.yaw, plane: null };
    }
    const plane = pfield(f4.m, 101);
    if (plane && plane.m) {
      const px = numOf(pfield(plane.m, 1), 0);
      const pz = numOf(pfield(plane.m, 2), 0);
      const dir = numOf(pfield(plane.m, 3), 0);
      if (typeof px === 'number' && typeof pz === 'number') {
        return { x: px / 100, y: 0, z: pz / 100, yaw: null, plane: { x: px, y: pz, dir: dir || 0 } };
      }
    }
    return null;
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
    return {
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
      dropItem,
      colorId: numOf(pfield(m, 46), 0) || 0,
      isFishKing: (numOf(pfield(m, 61), 0) || 0) !== 0,
      outDataMap: readUintMap(m, 11),
      lastSeen: Date.now(),
    };
  };

  // Classify a scene entity into an auto-gather category. Type 101 alone is
  // far too broad (furniture and decor are type 101 too), so floor items must
  // also be pickup-flagged or carry a drop payload.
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
    const droppedByPlayer = !!pfield(m, 45);
    const sourceType = numOf(pfield(m, 73), 0);
    const flowerInfo = pfield(m, 64);
    const cfg = resolveEntityCfg(numOf(pfield(m, 3)), type);
    const shellName = !!(cfg && SHELL_NAME_RE.test(cfg.name || ''));
    if (flowerInfo && flowerInfo.m) return 'plant';
    // Placed furniture/decor is also type 101 and often isAllowedPickup, so
    // the pickup flag alone is NOT enough: true loot carries a drop payload,
    // was dropped by a player, or has a drop source type (909 overrides this).
    if (dropItem || droppedByPlayer || sourceType === 2 || sourceType === 15) {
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
    const type = numOf(pfield(m, 2));
    const configId = numOf(pfield(m, 3));
    if (guid === null || type === null || configId === null) return null;
    const cfg = resolveEntityCfg(configId, type);
    const kind = cfg ? cfg.kind : '';
    const category = gatherCategoryOf(type, kind, m) || forceCategory;
    if (!category) return null;
    const pos = readLocation(pfield(m, 4));
    const fi = pfield(m, 64);
    const fiFields = fi && fi.m ? fi.m : null;
    const flower = fiFields ? {
      harvested: numOf(pfield(fiFields, 1), 0) !== 0,
      watered: numOf(pfield(fiFields, 2), 0) !== 0,
    } : null;
    return {
      guid: guid.toString(),
      configId,
      type,
      name: cfg ? cfg.name : ('#' + configId),
      category,
      x: pos ? pos.x : null,
      y: pos ? pos.y : 0,
      z: pos ? pos.z : null,
      addedAt: Date.now(),
      sourceGuid: null,
      pickup: !!pfield(m, 21),
      dropItem: !!pfield(m, 44),
      droppedByPlayer: !!pfield(m, 45),
      sourceType: numOf(pfield(m, 73), 0),
      flower,
    };
  };

  const trackGatherNode = (node) => {
    if (!node) return false;
    const prev = gatherNodes.get(node.guid);
    if (prev) {
      // Flower state notifications may carry only the flag; do not let an
      // update without flowerInfo erase known water/harvest state.
      const flower = node.flower || prev.flower || null;
      gatherNodes.set(node.guid, { ...prev, ...node, flower, addedAt: prev.addedAt });
      // Server says this flower needs water again: let the next splash retry
      // immediately even if we optimistically marked it watered seconds ago.
      if (flower && flower.watered === false) autoWater.wateredGuids.delete(node.guid);
    } else {
      gatherNodes.set(node.guid, node);
    }
    return !prev;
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
      noteCookStove(wrap.m);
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
        if (autoWater.pending && autoWater.pending.guids.includes(guid)) {
          autoWater.pending.guids = autoWater.pending.guids.filter((g) => g !== guid);
          if (!autoWater.pending.guids.length) {
            autoWater.watered += 1;
            autoWater.pending = null;
          }
        }
        // Gather nodes disappear through the same notify: a tree that broke,
        // a drop that was picked up, a plant that was harvested.
        cookStoves.delete(guid);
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
        if (typeof px === 'number' && typeof pz === 'number') playerPos = { x: px, y: py || 0, z: pz };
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
          noteCookStove(m);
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
    const rarityNum = Number(rewardStars || (info && info.rarity) || 0) || 0;
    const speciesKey = String(pend.configId);
    const newSpecies = !collection.species.has(speciesKey);
    collection.species.add(speciesKey);
    collection.totalCaught += 1;
    if (shiny) collection.shinyCount += 1;
    if (isFishKing) collection.fishKingCount += 1;
    if (rarityNum > collection.bestRarity) collection.bestRarity = rarityNum;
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
    pushCaptureLog({
      ok: true,
      status: 'success',
      name: shownName,
      guid: pend.guid,
      configId: pend.configId,
      rpcId: pend.rpcId,
      icon: info?.icon || null,
      rarity: rewardStars || (info?.rarity || null),
      starLevel: rewardStars,
      shiny,
      colorVariantId,
      rewardItemGuid,
      rewardCountBefore,
      rewardCountPost,
      isFishKing,
      newSpecies,
      detail: `config ${pend.configId} · rpc ${pend.rpcId}`
        + (rewardStars ? ` · star ${rewardStars}` : '')
        + (rewardCountPost !== null ? ` · count ${rewardCountPost}` : '')
        + (isFishKing ? ' · Fish King' : ''),
    });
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

  function learnCookRequestFrame(cmdId, body, parsed, source) {
    const now = Date.now();
    const prev = autoCook.cmd !== null && autoCook.recipeId === parsed.recipeId
      && autoCook.stoveGuid === parsed.stoveGuid && autoCook.cmd === cmdId;
    const sameRecipe = autoCook.recipeId === parsed.recipeId;
    autoCook.cmd = cmdId;
    autoCook.mode = parsed.mode;
    autoCook.wireStyle = parsed.wireStyle;
    autoCook.recipeId = parsed.recipeId;
    autoCook.stoveGuid = parsed.stoveGuid;
    autoCook.sceneId = semantic.sceneId !== null && semantic.sceneId !== undefined ? semantic.sceneId : null;
    {
      const stoveEnt = entities.get(String(parsed.stoveGuid));
      autoCook.stovePos = stoveEnt && typeof stoveEnt.x === 'number' && typeof stoveEnt.z === 'number'
        ? { x: stoveEnt.x, y: stoveEnt.y, z: stoveEnt.z }
        : null;
    }
    autoCook.isFreeMode = parsed.isFreeMode;
    autoCook.hadFreeModeField = parsed.hadFreeModeField;
    autoCook.templateHex = Buffer.from(body).toString('hex');
    autoCook.learnedAt = now;
    autoCook.learnedFrom = source;
    if (!sameRecipe) {
      autoCook.outputConfigId = null;
      autoCook.outputCount = 0;
    }
    const mapPair = (p) => {
      const it = itemBag.get(p.guid);
      return { guid: p.guid, count: p.count, configId: it ? it.configId : null };
    };
    autoCook.groups = parsed.groups.map((group) => group.map(mapPair));
    autoCook.ingredients = autoCook.groups.flat();
    autoCook.lastError = null;
    stateDirty = true;
    if (autoCook.enabled) autoCook.nextAt = now + Math.max(1500, autoCook.intervalMs);
    if (!prev) {
      dlog('cook', `learned cook request cmd=${cmdId} recipe=${parsed.recipeId} stove=${parsed.stoveGuid} groups=${autoCook.groups.length} pairs=${parsed.pairs.map((p) => p.guid + 'x' + p.count).join(',')}`, {
        cmdId, recipeId: parsed.recipeId, stoveGuid: parsed.stoveGuid,
        groups: autoCook.groups.length, pairs: parsed.pairs, mode: parsed.mode, wireStyle: parsed.wireStyle, source,
      });
      pushEvent('cook', `learned recipe ${parsed.recipeId} (cmd ${cmdId}, ${autoCook.groups.length} portions) from ${source}`);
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
        cookAnywhere.pending = null;
        cookAnywhere.lastError = `cook rejected retcode ${parsed.retcode}`;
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
      if (parsed) learnCookRequestFrame(frame.cmdId, body, parsed, 'manual cook request');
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
    for (const e of pfields(root, 1)) {
      if (!e.m) continue;
      const idx = numOf(pfield(e.m, 1), 0);
      const gb = varintBigOf(pfield(e.m, 2));
      if (gb === null) continue;
      const guid = gb.toString();
      if (!guid || guid === '0') continue;
      quickFoodSlots.set(idx, { guid, at: now });
    }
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

  const buildEatBodyForGuid = (guid) => {
    const fields = rawFields(eatTemplate || Buffer.alloc(0));
    const parts = [];
    const sceneIdNum = Number(semantic.sceneId);
    const haveScene = Number.isFinite(sceneIdNum) && sceneIdNum > 0;
    let wroteGuid = false;
    let wroteScene = false;
    for (const f of fields) {
      if (f.f === 1) {
        if (!wroteGuid) { parts.push(pbVarint(1, BigInt(guid))); wroteGuid = true; }
      } else if (f.f === 3) {
        if (haveScene) {
          if (!wroteScene) { parts.push(pbVarint(3, sceneIdNum)); wroteScene = true; }
        } else {
          parts.push(f.raw);
        }
      } else {
        parts.push(f.raw);
      }
    }
    if (!wroteGuid) parts.unshift(pbVarint(1, BigInt(guid)));
    if (haveScene && !wroteScene) parts.push(pbVarint(3, sceneIdNum));
    const body = Buffer.concat(parts);
    const check = validateInjectedBody(1619, body);
    if (!check.ok && eatTemplate) {
      // Fallback to the exact captured template (only itemGuid replaced).
      const fallback = replaceRawTemplateField(eatTemplate, 1, BigInt(guid));
      dlog('eat', `schema validation failed for scene-refreshed UseItemReq; using captured template fallback`, {
        reason: check.reason, sceneId: haveScene ? sceneIdNum : null,
      }, 'warn');
      validateInjectedBody(1619, fallback);
      return fallback;
    }
    return body;
  };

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

  const pickFoodCandidate = (now) => {
    const cfg = autoEat.food && autoEat.food.configId !== undefined && autoEat.food.configId !== null
      ? Number(autoEat.food.configId) : null;
    const isBad = (g) => (badFoodUntil.get(g) || 0) > now;
    if (cfg !== null) {
      // Strict target: only eat the configured meal (learned from the cook
      // result). Never silently fall back to a random quickbar/old food.
      let bestBag = null;
      for (const it of itemBag.values()) {
        if (it.configId !== cfg || it.count <= 0) continue;
        if (isBad(it.guid)) continue;
        if (!bestBag || (it.at || 0) > bestBag.at) {
          bestBag = { guid: it.guid, at: it.at || 0, source: 'bag' };
        }
      }
      if (bestBag) return bestBag;
      let bestQuick = null;
      for (const slot of quickFoodSlots.values()) {
        if (!slot || !slot.guid) continue;
        const g = slot.guid;
        const it = itemBag.get(g);
        if (!it || it.configId !== cfg || it.count <= 0) continue;
        if (isBad(g)) continue;
        if (!bestQuick || (slot.at || 0) > bestQuick.at) {
          bestQuick = { guid: g, at: slot.at || 0, source: 'quick' };
        }
      }
      return bestQuick;
    }
    let bestQuick = null;
    for (const slot of quickFoodSlots.values()) {
      if (!slot || !slot.guid) continue;
      const g = slot.guid;
      const it = itemBag.get(g);
      if (it && it.count <= 0) continue;
      if (isBad(g)) continue;
      if (!bestQuick || (slot.at || 0) > bestQuick.at) {
        bestQuick = { guid: g, at: slot.at || 0, source: 'quick' };
      }
    }
    if (bestQuick) return bestQuick;
    const lastGuid = autoEat.food && autoEat.food.guid ? String(autoEat.food.guid) : null;
    if (lastGuid && !isBad(lastGuid)) {
      const it = itemBag.get(lastGuid);
      if (!it || it.count > 0) return { guid: lastGuid, at: 0, source: 'last' };
    }
    // No learned meal yet: pick the highest-stamina known food in the bag.
    let bestBag = null;
    for (const it of itemBag.values()) {
      if (!it || it.count <= 0 || it.configId === null || it.configId === undefined) continue;
      if (isBad(it.guid)) continue;
      const info = foodInfo(it.configId);
      if (!info) continue;
      const strength = Number(info.baseStrength) || 0;
      if (!bestBag || strength > bestBag.strength
          || (strength === bestBag.strength && (it.at || 0) > bestBag.at)) {
        bestBag = { guid: it.guid, at: it.at || 0, source: 'bag-best', configId: it.configId, strength };
      }
    }
    if (bestBag) {
      if (!autoEat.food) autoEat.food = {};
      if (autoEat.food.configId === undefined || autoEat.food.configId === null) {
        autoEat.food = { ...autoEat.food, configId: bestBag.configId };
      }
      return bestBag;
    }
    return null;
  };

  const applySemantic = (direction, frame) => {
    const cmd = frame.cmdId;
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
      // Real client scene enter/transport/interaction request: let the game's
      // own 5001 + handshake through untouched and stop stealth for it.
      if (cmd === 902 || cmd === 910 || cmd === 961 || cmd === 966 || cmd === 983
          || cmd === 5002 || cmd === 5006 || cmd === 5014 || cmd === 5019
          || cmd === 5021 || cmd === 5026 || cmd === 5036 || cmd === 5038
          || cmd === 4427) {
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
    if (cmd === 5017 && direction === 's2c') {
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
    if (cmd === 150) { // item/tool world position (c2s)
      const root = parseDeep(frame.body);
      const f6 = pfield(root, 6);
      if (f6 && f6.m) {
        const x = numOf(pfield(f6.m, 1));
        const y = numOf(pfield(f6.m, 2));
        const z = numOf(pfield(f6.m, 3));
        if (typeof x === 'number' && typeof z === 'number') counters.lastToolPos = { x, y, z };
      }
      return;
    }
    if (cmd === 8967) { // player entity binding: f2 { f1: entityId, f2: uid }
      const root = parseDeep(frame.body);
      const f2 = pfield(root, 2);
      if (f2 && f2.m) {
        const id = numOf(pfield(f2.m, 1));
        const uid = numOf(pfield(f2.m, 2));
        if (uid !== null) setPlayerUid(uid);
        if (id !== null && uid !== null) upsertEntity(id, { uid });
      }
      return;
    }
    if (cmd === 10337) { // input/action: carries the player uid in f2.f3
      const root = parseDeep(frame.body);
      const f2 = pfield(root, 2);
      if (f2 && f2.m) setPlayerUid(numOf(pfield(f2.m, 3)));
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
        if (rf.length) sellReqTemplate = rf;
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
      const retRaw = numOf(pfield(root, 1));
      const ret = (retRaw === null || retRaw === undefined) ? 0 : retRaw;
      const reqE = pfield(root, 2);
      const looksLikeWater = reqE && reqE.m && pfield(reqE.m, 101);
      if (looksLikeWater || (autoWater.pending && (!reqE || !reqE.m))) {
        const pw = autoWater.pending;
        if (pw) {
          if (ret === 0) {
            const nowW = Date.now();
            autoWater.watered += pw.guids.length;
            for (const g of pw.guids) {
              const n = gatherNodes.get(g);
              if (n) n.flower = { ...(n.flower || {}), watered: true };
              autoWater.wateredGuids.set(g, nowW);
            }
            autoWater.pending = null;
            autoWater.lastError = null;
            autoWater.nextAt = Date.now() + autoWater.intervalMs;
            stateDirty = true;
            dlog('water', `watered ${pw.guids.length} flower(s) (rpc ${pw.rpcId})`, { guids: pw.guids, rpcId: pw.rpcId });
            pushGatherLog({ ok: true, status: 'watered', name: `${pw.guids.length} flower(s)`, guid: '', detail: `watering accepted (rpc ${pw.rpcId})` });
          } else {
            autoWater.failed += 1;
            autoWater.pending = null;
            autoWater.nextAt = Date.now() + Math.max(600, autoWater.intervalMs * 2);
            autoWater.lastError = `watering rejected (retcode ${ret})`;
            pushGatherLog({ ok: false, status: 'water-failed', name: `${pw.guids.length} flower(s)`, guid: '', detail: autoWater.lastError });
          }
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
        if (badGuid) {
          badFoodUntil.set(String(badGuid), Date.now() + 60000);
          itemBag.delete(String(badGuid));
        }
        autoEat.lastError = 'eat retcode ' + ret;
        autoEat.pendingUntil = 0;
        autoEat.pendingGuid = null;
        autoEat.preparedGuid = null;
        autoEat.nextAt = Date.now() + 400;
        pushEvent('eat', 'eat rejected retcode ' + ret + (badGuid ? ` (guid ${badGuid})` : ''));
      }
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
      if (newVal !== null && newVal > 0 && autoEat.pendingUntil && Date.now() <= autoEat.pendingUntil) {
        autoEat.fed += 1;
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
        autoEat.lastSentAt = 0;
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
      eatTemplate = frame.body;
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
        const pid = ackPointId !== null && ackPointId !== undefined
          ? Number(ackPointId)
          : (fastTravel.lastPointId !== null && fastTravel.lastPointId !== undefined
            ? Number(fastTravel.lastPointId) : (autoRefresh.targetScene ?? null));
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
        autoRefresh.lastError = ret === 582
          ? `scene refresh ${phase === 'waiting_enter' ? 'enter' : 'return'} replay rejected (retcode 582); retry cooled down`
          : `scene refresh ${phase === 'waiting_enter' ? 'enter' : 'return'} rejected (retcode ${ret})`;
        dlog('refresh', autoRefresh.lastError, { phase, retcode: ret, target: autoRefresh.targetScene, auxSceneId });
        pushEvent('refresh', autoRefresh.lastError);
      }
      return;
    }
    if (direction === 'c2s' && GATHER_CMDS.has(cmd)) {
      // Gather commands (943 PickUpEntity, 990 BatchPickUp, 3601 HarvestPlant,
      // 992 InteractEntityStart, 348 PickTemporaryItem): learn the real
      // client's request bodies so auto gather can replay/adapt them.
      learnGatherTemplate(cmd, frame.body);
      return;
    }
    if (cmd === 125 && direction === 'c2s') {
      // MapPlayAttackReq (capture request): remember it only when it is a real
      // capture request (playGUID + objGUID + posInList), so a tool swing
      // sending cmd 125 without posInList cannot poison the template.
      const parsed = rawFields(frame.body);
      if (isValidCaptureTemplate(parsed)) {
        attackTemplate = parsed;
        attackTemplateAt = Date.now();
        autoCapture.lastError = null;
        dlog('capture', `learned capture template (${parsed.length} fields)`);
      } else {
        dlog('capture', 'ignored cmd 125 template without posInList/playGUID');
      }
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
      }
      return;
    }
    if (cmd === 124 && direction === 's2c') {
      // MapPlayAttackRsp: f1 retcode, f4 objGUID (the attacked creature).
      // retcode 0 = accepted. With pipelining, match the specific guid; an
      // omitted guid falls back to the oldest in-flight request.
      const root124 = parseDeep(frame.body);
      const ret124raw = numOf(pfield(root124, 1));
      const ret124 = (ret124raw === null || ret124raw === undefined) ? 0 : ret124raw;
      const objGuid124 = varintBigOf(pfield(root124, 4));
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
          autoCapture.failed += 1;
          autoCapture.successStreak = 0;
          if (ret124 === 43) {
            autoCapture.governorMs = Math.min(autoCapture.maxGapMs, Math.max(240, Math.round(autoCapture.governorMs * 1.8)));
            autoCapture.paceMs = autoCapture.governorMs;
          }
          attempted.set(String(pend124.guid), Date.now());
          dlog('capture', `attack rejected (124 ret ${ret124}) for ${pend124.name || pend124.guid}`, { retcode: ret124, guid: pend124.guid, rpcId: pend124.rpcId });
          pushEvent('capture', `attack rejected (ret ${ret124}) for ${pend124.name || pend124.guid}`);
          pushCaptureLog({ ok: false, status: 'rejected', name: pend124.name || ('#' + pend124.guid), guid: pend124.guid, configId: pend124.configId, rpcId: pend124.rpcId, detail: `attack rejected retcode ${ret124}` });
        }
      }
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
        for (const de of pfields(root, 4)) {
          if (!de.m) continue;
          const node = gatherNodeFromEntityData(de.m, 'drop');
          if (node) {
            node.sourceGuid = srcGuid !== null ? srcGuid.toString() : null;
            node.fromDropNotify = true;
            trackGatherNode(node);
            added += 1;
          }
        }
        if (added > 0) {
          stateDirty = true;
          dlog('gather', `${added} floor drop(s) appeared near ${srcGuid !== null ? 'entity ' + srcGuid : 'unknown source'}`);
        }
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
    if (cmd === 993 && direction === 's2c') {
      // InteractEntityStartRsp: f1 retcode, f2 = echoed InteractEntityStartReq.
      try {
        const root = parseDeep(frame.body);
        const ret = numOf(pfield(root, 1));
        const reqE = pfield(root, 2);
        const guid = reqE && reqE.m ? varintBigOf(pfield(reqE.m, 1)) : null;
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
  const buildAttackBody = (creature) => {
    const tpl = attackTemplate;
    const parts = [];
    const extra = { f2: 192, f11: 1 };
    const have = new Set();
    if (tpl) {
      for (const e of tpl) {
        if (e.f === 3) { parts.push(pbVarint(3, creature.guid)); have.add(3); }
        else if (e.f === 1) {
          // playerGuid is per-account: use the live one, not the template bytes
          parts.push(playerGuid !== null ? pbVarint(1, playerGuid) : e.raw);
          have.add(1);
        }
        else { parts.push(e.raw); have.add(e.f); }
      }
    }
    if (!have.has(1) && playerGuid !== null) parts.push(pbVarint(1, playerGuid));
    if (!have.has(2)) parts.push(pbVarint(2, extra.f2));
    if (!have.has(3)) parts.push(pbVarint(3, creature.guid));
    if (!have.has(11)) parts.push(pbVarint(11, extra.f11));
    if (!have.has(14)) {
      const plane = creature.plane;
      if (plane) parts.push(pbMessage(14, [pbVarint(1, plane.x), pbVarint(2, plane.y), pbVarint(3, plane.dir || 1)]));
      else parts.push(pbMessage(14, [pbVarint(1, 855), pbVarint(2, 416), pbVarint(3, 1)])); // fallback mypos guess
    }
    const body = Buffer.concat(parts);
    const check = validateInjectedBody(125, body);
    if (!check.ok && tpl) {
      const fallback = Buffer.concat(tpl.map((e) => {
        if (e.f === 3) return pbVarint(3, creature.guid);
        if (e.f === 1 && playerGuid !== null) return pbVarint(1, playerGuid);
        return e.raw;
      }));
      dlog('capture', `schema validation failed for MapPlayAttackReq; using raw captured template fallback`, {
        reason: check.reason, guid: creature.guid,
      }, 'warn');
      validateInjectedBody(125, fallback);
      return fallback;
    }
    return body;
  };

  const sendCaptureRequest = (creature) => {
    if (!isValidCaptureTemplate(attackTemplate)) {
      const msg = 'no valid capture template (catch one creature manually)';
      if (autoCapture.lastError !== msg) {
        autoCapture.lastError = msg;
        dlog('capture', msg);
        pushEvent('capture', msg);
      }
      return false;
    }
    if (typeof onInject !== 'function') {
      autoCapture.lastError = 'no injector';
      return false;
    }
    const body = buildAttackBody(creature);
    const res = injectCommand(125, body);
    if (!res) { autoCapture.lastError = 'no injector'; return false; }
    const rpcId = res.rpcId;
    autoCapture.attempts += 1;
    const pend = {
      guid: creature.guid, configId: creature.configId, name: creature.name,
      rpcId, at: Date.now(), ackedAt: 0,
      isFishKing: creature.isFishKing === true,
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

    const limitCap = autoCapture.configLimit !== null && autoCapture.configLimit !== undefined
      && Number.isFinite(Number(autoCapture.configLimit)) && Number(autoCapture.configLimit) > 0
      ? Math.max(1, Math.min(autoCapture.maxDepth, Math.floor(Number(autoCapture.configLimit))))
      : autoCapture.maxDepth;
    const effectiveDepth = Math.max(1, Math.min(autoCapture.depth, limitCap));
    if (autoCapture.pendings.size >= effectiveDepth) {
      ddecision('autoCapture', 'pipeline full', `${autoCapture.pendings.size}/${effectiveDepth}`);
      return;
    }
    if (now < autoCapture.nextAt) { ddecision('autoCapture', 'governor cooldown', `${autoCapture.nextAt - now}ms left`); return; }
    const all = [...creatures.values()];
    const positionsReady = all.filter((c) => c.kind !== 'shell' && c.x !== null && c.z !== null
      && !autoCapture.pendings.has(String(c.guid)));
    const candidates = positionsReady;
    if (!candidates.length) {
      ddecision('autoCapture', 'no capturable creatures', `total=${all.length} positioned=${positionsReady.length}`);
      return;
    }
    const priority = autoCapture.priority || 'nearest';
    const rarityNum = (c) => Number(creatureInfo(c.configId)?.rarity) || 0;
    candidates.sort((a, b) => {
      if (priority === 'fishking') {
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
    if (semantic.staminaPoints > 0) { ddecision('autoEat', 'stamina ok', `${semantic.staminaPoints}/${semantic.staminaLimit ?? '?'}`); return; }
    if (now < autoEat.nextAt) { ddecision('autoEat', 'cooldown', `${autoEat.nextAt - now}ms left`); return; }
    if (eatCmd === null || !eatTemplate) {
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
      if (now - autoEat.preparedAt < 500) return;
      const guid = autoEat.preparedGuid;
      const body = buildEatBodyForGuid(guid);
      autoEat.food = { ...(autoEat.food || {}), guid };
      const res = injectCommand(eatCmd, body);
      if (!res) { autoEat.lastError = 'no injector'; return; }
      autoEat.attempts += 1;
      autoEat.nextAt = now + 1500;
      autoEat.lastSentAt = now;
      autoEat.pendingUntil = now + 5000;
      autoEat.pendingGuid = guid;
      autoEat.preparedGuid = null;
      autoEat.lastError = null;
      dlog('eat', `sent eat cmd=${eatCmd} guid=${guid} rpc=${res.rpcId} scene=${semantic.sceneId ?? '-'} schema=${res.schemaOk === null ? 'n/a' : (res.schemaOk ? 'ok' : 'warn')}`, {
        cmdId: eatCmd, guid, sceneId: semantic.sceneId,
      });
      pushEvent('eat', `sent eat request (cmd ${eatCmd}, guid ${guid})`);
      ddecision('autoEat', 'sent eat request', `guid=${guid}`);
      return;
    }
    const pick = pickFoodCandidate(now);
    if (!pick) {
      const msg = 'no food item in bag (eat/cook once to resync)';
      if (autoEat.lastError !== msg) {
        autoEat.lastError = msg;
        dlog('eat', msg);
        pushEvent('eat', msg);
      }
      autoEat.nextAt = now + 1500;
      ddecision('autoEat', 'no food candidate', `bag=${itemBag.size} quick=${quickFoodSlots.size}`);
      return;
    }
    const slot0 = quickFoodSlots.get(0);
    if (slot0 && slot0.guid === pick.guid) {
      autoEat.preparedGuid = pick.guid;
      autoEat.preparedAt = 0;
      autoEat.nextAt = 0;
      return;
    }
    // Server requires the food to be the active (slot 0) quickbar item.
    injectCommand(3932, buildQuickBarSetBody(pick.guid));
    autoEat.food = { ...(autoEat.food || {}), guid: pick.guid };
    autoEat.preparedGuid = pick.guid;
    autoEat.preparedAt = now;
    autoEat.nextAt = now + 500;
    autoEat.lastError = null;
    dlog('eat', `set quickbar slot 0 -> ${pick.guid} (${pick.source})`, { pick });
    ddecision('autoEat', 'preparing quickbar slot 0', `${pick.guid} (${pick.source})`);
    pushEvent('eat', `set food quickbar slot 0 -> ${pick.guid} (${pick.source})`);
  };

  const cookFoodInBag = (cfg) => {
    if (cfg === null || cfg === undefined) return null;
    let total = 0;
    for (const it of itemBag.values()) {
      if (it && it.configId === Number(cfg) && it.count > 0) total += it.count;
    }
    return total;
  };

  const pickCookIngredients = () => {
    const allocated = new Map(); // live bag guid -> count already reserved this request
    const sourceGroups = autoCook.mode === 'batch'
      ? (autoCook.groups.length ? autoCook.groups : [autoCook.ingredients])
      : [autoCook.ingredients];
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
              if (bagItemIsShiny(it)) continue;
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
            const avail = bagItemIsShiny(it) ? 0 : it.count - (allocated.get(it.guid) || 0);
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
            if (bagItemIsShiny(it)) return 0;
            if (wantCfg !== null && Number(it.configId) !== Number(wantCfg)) return 0;
            const avail = it.count - (allocated.get(it.guid) || 0);
            if (avail <= 0) return 0;
            return avail;
          };
          const subs = [];
          if (slot) {
            for (const it of itemBag.values()) {
              if (!it || it.count <= 0 || bagItemIsShiny(it)) continue;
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
              if (!it || it.count <= 0 || bagItemIsShiny(it)) continue;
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
    if (autoCook.cmd === null || autoCook.recipeId === null || !autoCook.ingredients.length) {
      autoCook.lastError = autoCook.lastError || 'cook meal once manually to learn the recipe';
      const msg = 'cook one dish manually once to learn the recipe request';
      if (autoCook.lastError !== msg) {
        autoCook.lastError = msg;
        dlog('cook', msg);
        pushEvent('cook', msg);
      }
      ddecision('autoCook', 'waiting for manual cook', 'no cook request learned yet');
      return;
    }
    if (autoRefresh.phase !== 'idle') { ddecision('autoCook', 'blocked by refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoCook', 'scene loading'); return; }
    const cookBackoff = Math.max(cmdBackoffLeft(autoCook.cmd, now), cmdBackoffLeft(3935, now), cmdBackoffLeft(3926, now));
    if (cookBackoff > 0) { ddecision('autoCook', 'rate-limit backoff', `${cookBackoff}ms left`); return; }
    if (autoCook.pending) {
      if (now < autoCook.pendingUntil) {
        ddecision('autoCook', 'waiting for cook result', `${now - autoCook.pendingAt}ms`);
        return;
      }
      finishAutoCookAttempt(now, false, 'cook result timeout');
      return;
    }
    // Cooking requires the stove scene/entity where the manual cook happened.
    if (autoCook.sceneId !== null && semantic.sceneId !== null && semantic.sceneId !== autoCook.sceneId) {
      ddecision('autoCook', 'wrong scene', `cook learned in ${autoCook.sceneId}, current ${semantic.sceneId}`);
      return;
    }
    if (!autoCook.stovePos && autoCook.stoveGuid !== null) {
      const stoveEnt = entities.get(String(autoCook.stoveGuid));
      if (stoveEnt && typeof stoveEnt.x === 'number' && typeof stoveEnt.z === 'number') {
        autoCook.stovePos = { x: stoveEnt.x, y: stoveEnt.y, z: stoveEnt.z };
        stateDirty = true;
      }
    }
    if (autoCook.stovePos && playerPos && typeof playerPos.x === 'number' && typeof playerPos.z === 'number') {
      const dx = playerPos.x - autoCook.stovePos.x;
      const dz = playerPos.z - autoCook.stovePos.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (dist > 15) {
        ddecision('autoCook', 'too far from stove', `${dist.toFixed(1)}m away`);
        return;
      }
    }
    if (now < autoCook.nextAt) { ddecision('autoCook', 'cooldown', `${autoCook.nextAt - now}ms left`); return; }
    // Replenish mode: keep one portion in reserve and cook once it is low.
    // Only trust the food config learned from an actual cook result. If it is
    // not known yet, cook a batch now to learn what this recipe produces
    // instead of defaulting to auto-eat's stale/wrong food config.
    const targetCfg = autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined
      ? Number(autoCook.outputConfigId)
      : null;
    if (targetCfg !== null) {
      const foodCount = cookFoodInBag(targetCfg);
      // Keep one portion in reserve: start the next batch when only one is left.
      if (foodCount > 1) {
        ddecision('autoCook', 'waiting for food to run low', `config=${targetCfg} count=${foodCount}`);
        return;
      }
    } else {
      ddecision('autoCook', 'cooking to learn meal config', `recipe=${autoCook.recipeId}`);
    }
    if (typeof onInject !== 'function') { autoCook.lastError = 'no injector'; return; }
    const selection = pickCookIngredients();
    if (!selection.ok) {
      const msg = selection.error;
      if (autoCook.lastError !== msg) {
        autoCook.lastError = msg;
        dlog('cook', `waiting for ingredients: ${msg}`, undefined, 'warn');
        pushEvent('cook', msg);
      }
      autoCook.nextAt = now + 2000;
      ddecision('autoCook', 'missing ingredients', msg);
      return;
    }
    const parts = [];
    if (autoCook.mode === 'batch') {
      // CookFinishBatchReq: f1 stoveGuid, repeated f2 ingredientData, f3 recipeId, f4 freeMode
      parts.push(pbVarint(1, BigInt(autoCook.stoveGuid)));
      if (autoCook.wireStyle === 'direct') {
        for (const p of selection.pairs) {
          parts.push(pbMessage(2, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
        }
      } else {
        for (const group of selection.groups) {
          const groupParts = [];
          for (const p of group) {
            groupParts.push(pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
          }
          if (groupParts.length) parts.push(pbMessage(2, groupParts));
        }
      }
      parts.push(pbVarint(3, autoCook.recipeId));
      if (autoCook.isFreeMode || autoCook.hadFreeModeField) {
        parts.push(pbVarint(4, autoCook.isFreeMode ? 1 : 0));
      }
    } else {
      for (const p of selection.pairs) {
        parts.push(pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
      }
      if (autoCook.isFreeMode || autoCook.hadFreeModeField) {
        parts.push(pbVarint(2, autoCook.isFreeMode ? 1 : 0));
      }
      parts.push(pbVarint(3, autoCook.recipeId));
      parts.push(pbVarint(4, BigInt(autoCook.stoveGuid)));
    }
    const body = Buffer.concat(parts);
    const res = injectCommand(autoCook.cmd, body);
    if (!res) { autoCook.lastError = 'no injector'; return; }
    // Aggregate repeated stack guids (batch portions share ingredient stacks).
    const needByGuid = new Map();
    for (const p of selection.pairs) {
      needByGuid.set(p.guid, (needByGuid.get(p.guid) || 0) + p.count);
    }
    const pendingPairs = [];
    const before = {};
    for (const [guid, count] of needByGuid) {
      pendingPairs.push({ guid, count });
      const it = itemBag.get(guid);
      before[guid] = it ? it.count : 0;
    }
    autoCook.attempts += 1;
    autoCook.pendingAt = now;
    autoCook.pendingUntil = now + 6000;
    autoCook.pending = {
      recipeId: autoCook.recipeId,
      stoveGuid: autoCook.stoveGuid,
      pairs: pendingPairs,
      groups: selection.groups.map((g) => g.map((p) => ({ ...p }))),
      before,
      rpcId: res.rpcId,
    };
    autoCook.nextAt = now + autoCook.intervalMs;
    autoCook.lastError = null;
    dlog('cook', `sent cook cmd=${autoCook.cmd} rpc=${res.rpcId} recipe=${autoCook.recipeId} stove=${autoCook.stoveGuid} groups=${selection.groups.length} pairs=${selection.pairs.map((p) => p.guid + 'x' + p.count).join(',')}`, {
      cmdId: autoCook.cmd, rpcId: res.rpcId, recipeId: autoCook.recipeId, groups: selection.groups, pairs: selection.pairs,
    });
    pushEvent('cook', `sent cook request recipe ${autoCook.recipeId} (${selection.groups.length} portions)`);
    ddecision('autoCook', 'sent cook request', `recipe=${autoCook.recipeId} groups=${selection.groups.length} pairs=${selection.pairs.length}`);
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
            if (bagItemIsShiny(it)) continue;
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
            if (bagItemIsShiny(it)) continue;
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
    const quantity = Number(opts.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      return { ok: false, error: 'quantity must be an integer between 1 and 50' };
    }
    const foodCfgRaw = opts.foodConfigId !== undefined ? opts.foodConfigId : opts.foodId;
    const foodCfg = Number(foodCfgRaw);
    if (!Number.isFinite(foodCfg)) return { ok: false, error: 'pick a food first' };
    const food = foodInfo(foodCfg);
    if (!food) return { ok: false, error: 'unknown food recipe' };
    if (cookAnywhere.pending) return { ok: false, error: 'already cooking' };
    const recipeId = (autoCook.outputConfigId !== null && autoCook.outputConfigId !== undefined
      && Number(autoCook.outputConfigId) === foodCfg && autoCook.recipeId)
      ? Number(autoCook.recipeId)
      : Number(opts.recipeId || food.cookRecipeId || (foodCfg + 100000));
    if (!Number.isInteger(recipeId) || recipeId <= 0) return { ok: false, error: 'recipe id unknown' };
    const selection = selectCookIngredients(food, quantity, recipeId);
    if (!selection.ok) return { ok: false, error: selection.error };
    if (typeof onInject !== 'function') return { ok: false, error: 'no injector' };
    const stoveGuid = findCookStoveGuid();
    if (!stoveGuid) return { ok: false, error: 'no stove found; cook one dish manually once so the tool learns your stove' };
    let stoveBig = 0n;
    try { stoveBig = BigInt(stoveGuid); } catch { return { ok: false, error: 'invalid stove guid' }; }
    if (stoveBig <= 0n) return { ok: false, error: 'invalid stove guid' };
    const parts = [pbVarint(1, stoveBig)];
    if (autoCook.wireStyle === 'direct') {
      for (const p of selection.pairs) {
        parts.push(pbMessage(2, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
      }
    } else {
      for (const group of selection.groups) {
        const groupParts = group.map((p) => pbMessage(1, [pbVarint(1, BigInt(p.guid)), pbVarint(2, p.count)]));
        if (groupParts.length) parts.push(pbMessage(2, groupParts));
      }
    }
    parts.push(pbVarint(3, recipeId));
    if (autoCook.isFreeMode || autoCook.hadFreeModeField) {
      parts.push(pbVarint(4, autoCook.isFreeMode ? 1 : 0));
    }
    const body = Buffer.concat(parts);
    const res = injectCommand(3935, body);
    if (!res) return { ok: false, error: 'no injector' };
    const before = {};
    for (const p of selection.pairs) {
      const it = itemBag.get(p.guid);
      before[p.guid] = it ? it.count : 0;
    }
    cookAnywhere.attempts += 1;
    cookAnywhere.pending = {
      recipeId,
      foodConfigId: foodCfg,
      quantity,
      stoveGuid,
      pairs: selection.pairs,
      groups: selection.groups,
      before,
      rpcId: res.rpcId,
      at: now,
      until: now + 8000,
    };
    cookAnywhere.lastError = null;
    dlog('cook', `cook anywhere sent cmd=3935 rpc=${res.rpcId} recipe=${recipeId} food=${foodCfg} qty=${quantity} stove=${stoveGuid} groups=${selection.groups.length}`, {
      recipeId, foodConfigId: foodCfg, quantity, stoveGuid,
      pairs: selection.pairs, groups: selection.groups,
    });
    pushEvent('cook', `cook anywhere sent ${food.name} x${quantity}`);
    stateDirty = true;
    return { ok: true, cookAnywhere: api.cookAnywhereState };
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
    const learned = autoSell.learnedNpcConfigId;
    let best = null;
    for (const [npcId, prices] of sellNpcs.entries()) {
      if (!prices || !prices.has(Number(configId))) continue;
      const price = Number(prices.get(Number(configId))) || 0;
      // A shop price map is the server's sell allowlist; 0 means not valued.
      if (price <= 0) continue;
      const learnedBonus = learned !== null && learned !== undefined && Number(npcId) === Number(learned) ? 0.5 : 0;
      const score = price + learnedBonus;
      if (!best || score > best.score) best = { npcConfigId: npcId, price, score };
    }
    if (best) return { npcConfigId: best.npcConfigId, price: best.price, priceSource: 'shop' };
    if (sellNpcs.size === 0 && learned !== null && learned !== undefined) {
      return { npcConfigId: learned, price: null, priceSource: 'learned' };
    }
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
        if (it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) { autoSell.skippedUnsellable += 1; continue; }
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
    if (it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) {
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
    if (sellReqTemplate) {
      const check = validateMessageBody('Proto.PlaySellReq', body);
      if (!check.ok) {
        const parts = [];
        let wroteItem = false;
        let wroteNpc = false;
        for (const f of sellReqTemplate) {
          if (f.f === 1) {
            if (!wroteItem) { parts.push(pbMessage(1, [pbVarint(1, guidBig), pbVarint(2, count)])); wroteItem = true; }
          } else if (f.f === 2) {
            if (!wroteNpc) { parts.push(pbVarint(2, npcConfigId)); wroteNpc = true; }
          } else {
            parts.push(f.raw);
          }
        }
        if (!wroteItem) parts.unshift(pbMessage(1, [pbVarint(1, guidBig), pbVarint(2, count)]));
        if (!wroteNpc) parts.push(pbVarint(2, npcConfigId));
        body = Buffer.concat(parts);
        dlog('sell', `PlaySellReq schema validation failed; using captured manual template fallback`, { reason: check.reason }, 'warn');
      }
    }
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
      autoSell.lastError = 'no shop NPC known yet; visit a shop/market or sell one item manually once so the tool learns the NPC';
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
      if (it.isTakeOn || sellUnsellableConfigs.has(Number(it.configId))) { skippedUnsellable += 1; continue; }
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
    rapidSync.lastError = null;
    dlog('sync', `rapid trigger scene=${scene} sent=${rapidSync.sent} waitSeq=${rapidSync.waitingSeq}`, { scene, sent: rapidSync.sent, waitSeq: rapidSync.waitingSeq });
    return true;
  };

  // Aggressive same-scene 5001 loop: wait for the 5001 handshake to finish,
  // then immediately capture every available creature before replaying 902
  // again. This is the fastest safe cadence the client handshake supports.
  const rapidSyncTick = () => {
    if (!rapidSync.enabled) { ddecision('rapidSync', 'disabled'); return; }
    if (typeof onInject !== 'function') { rapidSync.lastError = 'no injector'; ddecision('rapidSync', 'no injector'); return; }
    const now = Date.now();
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
    if (rapidSync.waitingAt) {
      if (sceneLoadSeq > rapidSync.waitingSeq) {
        rapidSync.completed += 1;
        rapidSync.waitingSeq = 0;
        rapidSync.waitingAt = 0;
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

  function handle(direction, info) {
    if (direction === 's2c') suppressServerPacket = false;
    const stream = streams[direction];
    const peer = streams[direction === 'c2s' ? 's2c' : 'c2s'];
    const messages = stream.feed(info.payload, peer);
    for (const rawMessage of messages) {
      const message = xorKeystream(rawMessage, key);
      const frame = findFrame(message);
      if (!frame) {
        semantic.opaqueSync += 1;
        counters.opaqueSync = semantic.opaqueSync;
        if (verbose) log(`[decoder] ${direction} opaque ${message.length}B ${message.subarray(0, 24).toString('hex')}`);
        continue;
      }
      counters.gameFrames += 1;
      const cmd = String(frame.cmdId);
      counters.commands[cmd] = (counters.commands[cmd] || 0) + 1;
      try { observeCookPacket(direction, frame); } catch (error) {
        if (debugInfo.enabled) dlog('cook', `observe failed: ${error.message}`, undefined, 'warn');
      }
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
        const traceFields = decodeMessage(frame.body) || [];
        const cookTraceCmd = frame.cmdId === 3935 || frame.cmdId === 3936
          || (frame.cmdId >= 3931 && frame.cmdId <= 3936)
          || frame.cmdId === 3902 || frame.cmdId === 1631 || frame.cmdId === 1619 || frame.cmdId === 1620;
        dlog('frame', `${direction} cmd=${cmd}${traceMsg ? ' [' + shortMessageName(traceMsg) + ']' : ''} body=${frame.bodyLen}B head=${frame.headLen}B ${schemaText || summarize(traceFields, 10)}`, {
          dir: direction, cmdId: frame.cmdId, bodyLen: frame.bodyLen, message: traceMsg,
          schema: schemaText || undefined,
          body: frame.bodyLen <= (cookTraceCmd ? 512 : 64) ? frame.body.toString('hex') : undefined,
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

  const learnWaterTemplate = (body) => {
    try {
      const root = parseDeep(body);
      const detail = pfield(root, 101);
      if (!detail || !detail.m) return false;
      const targets = readVarintList(detail.m, 1);
      const itemGuid = varintBigOf(pfield(root, 1));
      if (!targets.length || itemGuid === null) return false;
      const itemNum = numOf(pfield(root, 2), 1);
      const itemF3 = numOf(pfield(root, 3), 2);
      autoWater.itemGuid = itemGuid.toString();
      autoWater.itemNum = itemNum || 1;
      autoWater.itemF3 = itemF3 === null ? 2 : itemF3;
      autoWater.templateHex = body.toString('hex');
      autoWater.learnedAt = Date.now();
      autoWater.lastError = null;
      if (autoGather.learn.category === 'water') {
        autoGather.learn.done = 'water';
        autoGather.learn.category = null;
      }
      stateDirty = true;
      dlog('water', `learned watering action (item ${autoWater.itemGuid}, ${targets.length} target(s))`, { itemGuid: autoWater.itemGuid, targets: targets.map(String) });
      pushGatherLog({ ok: true, status: 'learned', name: 'watering can', guid: '', detail: `watering learned (${targets.length} target sample)` });
      return true;
    } catch { return false; }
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
      if (cmd === 1619) {
        if (pfield(parseDeep(body), 101)) learnWaterTemplate(body);
        return;
      }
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
      body = Buffer.concat([pbVarint(1, BigInt(node.guid)), pbVarint(2, BigInt(semantic.sceneId))]);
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
        : node.category === 'plant' ? (bestGatherAction('plant')?.cmd || 3601)
          : 992;
      if (sendGatherRequest(node, cmd)) {
        ddecision('autoGather', 'sent', `${node.category} ${node.name || node.guid}`);
        return;
      }
    }
    ddecision('autoGather', 'no eligible node');
  };

  const buildWaterBody = (guids) => {
    const packed = [];
    for (const g of guids) writeVarint(packed, BigInt(g));
    const param = Buffer.concat([
      pbBytes(1, Buffer.from(packed)),
      pbBytes(2, Buffer.from([0])),
    ]);
    return Buffer.concat([
      pbVarint(1, BigInt(autoWater.itemGuid)),
      pbVarint(2, autoWater.itemNum || 1),
      pbVarint(3, autoWater.itemF3 ?? 2),
      pbBytes(101, param),
    ]);
  };

  const pickWaterTargets = (now) => {
    const range = Math.max(1, Number(autoWater.rangeM) || 8);
    const batch = Math.max(1, Math.min(30, Number(autoWater.batch) || 10));
    const out = [];
    for (const n of gatherNodes.values()) {
      if (n.category !== 'plant' || !n.flower) continue;
      if (n.flower.watered !== false) continue;
      if (n.x === null || n.z === null) continue;
      const last = autoWater.wateredGuids.get(n.guid) || 0;
      if (now - last < 5000) continue;
      const d = distanceToNode(n);
      if (d === Infinity || d > range) continue;
      out.push({ node: n, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, batch).map((x) => x.node);
  };

  const autoWaterTick = () => {
    if (!autoWater.enabled) { ddecision('autoWater', 'disabled'); return; }
    const now = Date.now();
    if (autoRefresh.phase !== 'idle') { ddecision('autoWater', 'refresh phase', autoRefresh.phase); return; }
    if (sceneLoadBusy(now)) { ddecision('autoWater', 'scene loading'); return; }
    if (semantic.sceneId === null) return;
    if (!autoWater.itemGuid || !autoWater.templateHex) {
      if (autoWater.lastError !== 'no watering learned - use Learn > Water flowers') {
        autoWater.lastError = 'no watering learned - use Learn > Water flowers';
        pushEvent('gather', autoWater.lastError);
      }
      ddecision('autoWater', 'no template');
      return;
    }
    if (autoWater.pending) {
      if (now - autoWater.pending.at > 1600) {
        autoWater.failed += 1;
        autoWater.pending = null;
        autoWater.nextAt = now + 600;
        autoWater.lastError = 'no watering response';
      }
      return;
    }
    if (now < autoWater.nextAt) { ddecision('autoWater', 'cooldown', `${autoWater.nextAt - now}ms`); return; }
    const targets = pickWaterTargets(now);
    if (!targets.length) { ddecision('autoWater', 'no unwatered flowers in range'); return; }
    if (typeof onInject !== 'function') { autoWater.lastError = 'no injector'; return; }
    const body = buildWaterBody(targets.map((n) => n.guid));
    const r = injectCommand(1619, body);
    if (!r) return;
    autoWater.attempts += 1;
    autoWater.pending = { guids: targets.map((n) => n.guid), at: now, rpcId: r.rpcId };
    autoWater.nextAt = now + Math.max(120, autoWater.intervalMs || 350);
    autoWater.lastError = null;
    dlog('water', `watering ${targets.length} flower(s) rpc=${r.rpcId}`, { guids: targets.map((n) => n.guid) });
    ddecision('autoWater', 'sent', `${targets.length} target(s)`);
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
        sceneEntities,
        creatures: [...creatures.values()],
        attackTemplate: attackTemplate ? attackTemplate.map((e) => ({ f: e.f, raw: e.raw.toString('hex') })) : null,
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
        autoEatEnabled: autoEat.enabled,
        autoCookEnabled: autoCook.enabled,
        autoCookIntervalMs: autoCook.intervalMs,
        autoCook: {
          cmd: autoCook.cmd,
          responseCmd: autoCook.responseCmd,
          mode: autoCook.mode,
          wireStyle: autoCook.wireStyle,
          recipeId: autoCook.recipeId,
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
          batch: autoWater.batch,
          intervalMs: autoWater.intervalMs,
          itemGuid: autoWater.itemGuid,
          itemNum: autoWater.itemNum,
          itemF3: autoWater.itemF3,
          templateHex: autoWater.templateHex,
          learnedAt: autoWater.learnedAt,
          watered: autoWater.watered,
          failed: autoWater.failed,
        },
        autoCaptureGovernor: {
          governorMs: autoCapture.governorMs,
          depth: autoCapture.depth,
          priority: autoCapture.priority,
        },
        captureCollection: {
          totalCaught: collection.totalCaught,
          shinyCount: collection.shinyCount,
          fishKingCount: collection.fishKingCount,
          bestRarity: collection.bestRarity,
          species: [...collection.species],
        },
        headState: { ...headState },
      };
      fs.writeFileSync(STATE_FILE, JSON.stringify(data));
    } catch { /* cache is best-effort */ }
  };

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
      if (Number.isFinite(data.sceneId)) { semantic.sceneId = data.sceneId; counters.sceneId = data.sceneId; }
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
      if (Number.isFinite(data.autoCaptureIntervalMs)) {
        const loadedInterval = Math.round(data.autoCaptureIntervalMs);
        // Migrate the old 250 ms floor to the new fastest default.
        autoCapture.intervalMs = Math.max(50, Math.min(15000, loadedInterval === 250 ? 50 : loadedInterval));
      }
      if (data.autoEatEnabled === true) autoEat.enabled = true;
      if (data.autoCookEnabled === true) autoCook.enabled = true;
      if (Number.isFinite(Number(data.autoCookIntervalMs))) {
        autoCook.intervalMs = Math.max(200, Math.min(15000, Math.round(Number(data.autoCookIntervalMs))));
      }
      if (data.autoCook && typeof data.autoCook === 'object') {
        const c = data.autoCook;
        if (Number.isInteger(c.cmd) && c.cmd > 0 && c.cmd <= 65535) autoCook.cmd = c.cmd;
        if (Number.isInteger(c.responseCmd) && c.responseCmd > 0 && c.responseCmd <= 65535) autoCook.responseCmd = c.responseCmd;
        if (Number.isInteger(c.recipeId) && c.recipeId > 0) autoCook.recipeId = c.recipeId;
        if (typeof c.stoveGuid === 'string' && /^\d+$/.test(c.stoveGuid) && /^[1-9]/.test(c.stoveGuid)) autoCook.stoveGuid = c.stoveGuid;
        if (Number.isInteger(c.sceneId) && c.sceneId > 0) autoCook.sceneId = c.sceneId;
        if (c.stovePos && typeof c.stovePos === 'object'
            && Number.isFinite(Number(c.stovePos.x)) && Number.isFinite(Number(c.stovePos.z))) {
          autoCook.stovePos = { x: Number(c.stovePos.x), y: Number(c.stovePos.y) || 0, z: Number(c.stovePos.z) };
        }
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
        if (Number.isFinite(Number(w.rangeM))) autoWater.rangeM = Math.max(1, Math.min(60, Number(w.rangeM)));
        if (Number.isFinite(Number(w.batch))) autoWater.batch = Math.max(1, Math.min(30, Number(w.batch)));
        if (Number.isFinite(Number(w.intervalMs))) autoWater.intervalMs = Math.max(120, Math.min(5000, Number(w.intervalMs)));
        if (typeof w.itemGuid === 'string' && /^\d+$/.test(w.itemGuid)) autoWater.itemGuid = w.itemGuid;
        if (Number.isFinite(Number(w.itemNum))) autoWater.itemNum = Number(w.itemNum);
        if (Number.isFinite(Number(w.itemF3))) autoWater.itemF3 = Number(w.itemF3);
        if (autoWater.itemF3 === undefined) autoWater.itemF3 = 2;
        if (typeof w.templateHex === 'string' && /^[0-9a-f]+$/i.test(w.templateHex)) autoWater.templateHex = w.templateHex;
        if (Number.isFinite(Number(w.learnedAt))) autoWater.learnedAt = Number(w.learnedAt);
        if (Number.isFinite(Number(w.watered))) autoWater.watered = Number(w.watered);
        if (Number.isFinite(Number(w.failed))) autoWater.failed = Number(w.failed);
      }
      if (data.autoCaptureGovernor && typeof data.autoCaptureGovernor === 'object') {
        const gv = data.autoCaptureGovernor;
        if (Number.isFinite(Number(gv.governorMs))) {
          autoCapture.governorMs = Math.max(autoCapture.minGapMs, Math.min(autoCapture.maxGapMs, Number(gv.governorMs)));
        }
        if (Number.isFinite(Number(gv.depth))) autoCapture.depth = Math.max(1, Math.min(autoCapture.maxDepth, Number(gv.depth)));
        if (['nearest', 'fishking', 'rarest', 'unseen'].includes(gv.priority)) autoCapture.priority = gv.priority;
      }
      if (data.captureCollection && typeof data.captureCollection === 'object') {
        const cc = data.captureCollection;
        if (Number.isFinite(Number(cc.totalCaught))) collection.totalCaught = Math.max(0, Math.floor(Number(cc.totalCaught)));
        if (Number.isFinite(Number(cc.shinyCount))) collection.shinyCount = Math.max(0, Math.floor(Number(cc.shinyCount)));
        if (Number.isFinite(Number(cc.fishKingCount))) collection.fishKingCount = Math.max(0, Math.floor(Number(cc.fishKingCount)));
        if (Number.isFinite(Number(cc.bestRarity))) collection.bestRarity = Math.max(0, Number(cc.bestRarity));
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

  const autoTimer = setInterval(() => {
    try {
      if (stealthHide && Date.now() - stealthHideAt > 6000) {
        dlog('sync', `stealth watchdog cleared hidden state after ${Date.now() - stealthHideAt}ms`, { phase: autoRefresh.phase, rapid: rapidSync.enabled });
        clearStealth('watchdog timeout');
      }
    } catch { /* ignore */ }
    try { autoCaptureTick(); } catch (error) { autoCapture.lastError = error.message; }
    try { autoGatherTick(); } catch (error) { autoGather.lastError = error.message; }
    try { autoWaterTick(); } catch (error) { autoWater.lastError = error.message; }
    try { autoEatTick(); } catch (error) { autoEat.lastError = error.message; }
    try { autoCookTick(); } catch (error) { autoCook.lastError = error.message; }
    try { autoSellTick(); } catch (error) { autoSell.lastError = error.message; }
    try { autoSellPeriodicTick(); } catch (error) { autoSellPeriodic.lastError = error.message; }
    try { rapidSyncTick(); } catch (error) { rapidSync.lastError = error.message; }
    try { autoRefreshTick(); } catch (error) { autoRefresh.lastError = error.message; }
    if (stateDirty && Date.now() - lastStateSave > 1500) saveState();
  }, 10);
  autoTimer.unref?.();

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
      const { flows, ...rest } = counters; // relay owns `flows`
      return rest;
    },
    get recentFrames() { return recentFrames; },
    get entities() { return entities; },
    get creatures() { return creatures; },
    get events() { return eventLog; },
    get autoCaptureState() {
      return {
        enabled: autoCapture.enabled,
        intervalMs: autoCapture.intervalMs,
        paceMs: autoCapture.paceMs || 0,
        governorMs: autoCapture.governorMs,
        minGapMs: autoCapture.minGapMs,
        maxGapMs: autoCapture.maxGapMs,
        depth: autoCapture.depth,
        maxDepth: autoCapture.maxDepth,
        priority: autoCapture.priority || 'nearest',
        configLimit: autoCapture.configLimit,
        effectiveDepth: autoCapture.configLimit !== null && autoCapture.configLimit !== undefined
          && Number.isFinite(Number(autoCapture.configLimit)) && Number(autoCapture.configLimit) > 0
          ? Math.max(1, Math.min(autoCapture.depth, autoCapture.maxDepth, Math.floor(Number(autoCapture.configLimit))))
          : autoCapture.depth,
        backoffMs: Math.max(0, autoCapture.nextAt - Date.now()),
        governBackoffMs: cmdBackoffLeft(125, Date.now()),
        inFlight: autoCapture.pendings.size,
        rateLimited: autoCapture.rateLimited,
        captured: autoCapture.captured,
        failed: autoCapture.failed,
        attempts: autoCapture.attempts,
        currentTarget: autoCapture.pending ? autoCapture.currentTarget : null,
        lastError: autoCapture.lastError,
        hasTemplate: !!attackTemplate,
        rateGovernor: rateGovernorView(),
      };
    },
    get autoEatState() {
      const foodCfg = autoEat.food && autoEat.food.configId !== undefined && autoEat.food.configId !== null
        ? Number(autoEat.food.configId) : null;
      let knownFoods = 0;
      if (foodCfg !== null) {
        for (const it of itemBag.values()) if (it.configId === foodCfg && it.count > 0) knownFoods += 1;
      }
      return {
        enabled: autoEat.enabled,
        fed: autoEat.fed,
        attempts: autoEat.attempts,
        food: autoEat.food,
        foodInfo: foodInfo(foodCfg),
        lastError: autoEat.lastError,
        staminaPoints: semantic.staminaPoints,
        staminaLimit: semantic.staminaLimit,
        staminaSource: semantic.staminaSource,
        hasTemplate: eatCmd !== null,
        eatCmd,
        knownFoods,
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
      const availByCfg = new Map();
      for (const it of itemBag.values()) {
        if (!it || it.count <= 0 || bagItemIsShiny(it)) continue;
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
          missingIngredients.push({ configId: c, name: info ? info.name : String(c), need, have });
        }
      }
      return {
        enabled: autoCook.enabled,
        intervalMs: autoCook.intervalMs,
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
      return {
        running: autoSell.running,
        pending: !!autoSell.pending,
        pendingMs: autoSell.pending ? now - autoSell.pending.at : 0,
        current: cur ? {
          guid: cur.guid,
          configId: cur.configId,
          name: cur.name,
          total: cur.total,
          sold: cur.sold,
          remaining: Math.max(0, cur.remaining),
          npcConfigId: cur.npcConfigId,
          price: cur.price !== undefined && cur.price !== null ? cur.price : null,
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
        sceneNpcs: [...sellNpcs.entries()].map(([npcId, prices]) => ({
          npcConfigId: npcId,
          name: sellNpcLabel(npcId),
          itemCount: prices ? prices.size : 0,
        })),
        hasNpc: sellNpcs.size > 0 || (autoSell.learnedNpcConfigId !== null && autoSell.learnedNpcConfigId !== undefined),
        last,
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
          else { debugInfo.logs.length = 0; debugInfo.decisions = {
            autoCapture: { at: 0, reason: 'idle', detail: '' },
            autoEat: { at: 0, reason: 'idle', detail: '' },
            autoCook: { at: 0, reason: 'idle', detail: '' },
            autoSell: { at: 0, reason: 'idle', detail: '' },
            rapidSync: { at: 0, reason: 'idle', detail: '' },
            autoRefresh: { at: 0, reason: 'idle', detail: '' },
          };
          protocolDrift.clear();
          shadowStats.checks = 0;
          shadowStats.mismatches = 0;
          shadowStats.lastMismatch = null;
          }
        }
      }
      if (typeof tracePackets === 'boolean') debugInfo.tracePackets = tracePackets;
      if (clear === true) {
        debugInfo.logs.length = 0;
        debugInfo.dropped = 0;
        debugInfo.seq = 0;
      }
      stateDirty = true;
      return api.debugState;
    },
    clearDebugLogs() {
      debugInfo.logs.length = 0;
      debugInfo.dropped = 0;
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
    setAutoCapture({ enabled, intervalMs, governorMs, depth, priority } = {}) {
      if (typeof enabled === 'boolean') autoCapture.enabled = enabled;
      if (Number.isFinite(Number(intervalMs))) {
        autoCapture.intervalMs = Math.max(10, Math.min(15000, Math.round(Number(intervalMs))));
      }
      if (Number.isFinite(Number(governorMs))) {
        autoCapture.governorMs = Math.max(autoCapture.minGapMs, Math.min(autoCapture.maxGapMs, Math.round(Number(governorMs))));
      }
      if (Number.isFinite(Number(depth))) {
        autoCapture.depth = Math.max(1, Math.min(autoCapture.maxDepth, Math.round(Number(depth))));
      }
      if (typeof priority === 'string' && ['nearest', 'fishking', 'rarest', 'unseen'].includes(priority)) {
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
        bestRarity: collection.bestRarity,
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
      return {
        cmdId: id,
        cmdName: cmdName(id),
        message: msg,
        compressed,
        summary,
        decoded: shadow ? shadow.value : null,
        fields: shadow ? shadow.fields : decodeMessage(buf),
        unknown: shadow ? shadow.unknown : [],
        error,
      };
    },
    injectBodyCmd(cmdId, input) {
      const msg = messageForCmd(Number(cmdId));
      let buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ''), 'base64');
      const check = msg ? validateInjectedBody(Number(cmdId), buf) : { ok: true };
      return { ok: check.ok, cmdId: Number(cmdId), message: msg, reason: check.reason || null };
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
    setAutoWater({ enabled, rangeM, batch, intervalMs, forget } = {}) {
      if (forget === true) {
        autoWater.itemGuid = null;
        autoWater.itemNum = 1;
        autoWater.templateHex = null;
        autoWater.learnedAt = 0;
        autoWater.pending = null;
        autoWater.lastError = null;
        stateDirty = true;
        pushGatherLog({ ok: true, status: 'notice', name: 'auto water', detail: 'forgot watering action' });
      }
      if (typeof enabled === 'boolean') {
        if (autoWater.enabled && !enabled) autoWater.pending = null;
        autoWater.enabled = enabled;
      }
      if (Number.isFinite(Number(rangeM))) autoWater.rangeM = Math.max(1, Math.min(60, Math.round(Number(rangeM))));
      if (Number.isFinite(Number(batch))) autoWater.batch = Math.max(1, Math.min(30, Math.round(Number(batch))));
      if (Number.isFinite(Number(intervalMs))) autoWater.intervalMs = Math.max(120, Math.min(5000, Math.round(Number(intervalMs))));
      if (autoWater.enabled) {
        autoWater.nextAt = 0;
        if (!autoWater.itemGuid) autoWater.lastError = 'water one flower manually once to learn the watering action';
        else autoWater.lastError = null;
      }
      return api.autoWaterState;
    },
    get autoWaterState() {
      const now = Date.now();
      let candidates = 0;
      for (const n of gatherNodes.values()) {
        if (n.category !== 'plant' || !n.flower || n.flower.watered !== false) continue;
        if (distanceToNode(n) <= (autoWater.rangeM || 8)) candidates += 1;
      }
      const pw = autoWater.pending;
      return {
        enabled: autoWater.enabled,
        rangeM: autoWater.rangeM,
        batch: autoWater.batch,
        intervalMs: autoWater.intervalMs,
        learned: !!autoWater.itemGuid && !!autoWater.templateHex,
        learnedAt: autoWater.learnedAt,
        itemGuid: autoWater.itemGuid,
        attempts: autoWater.attempts,
        watered: autoWater.watered,
        failed: autoWater.failed,
        candidates,
        pending: pw ? { count: pw.guids.length, at: pw.at, ageMs: now - pw.at } : null,
        lastError: autoWater.lastError,
      };
    },
    setAutoEat({ enabled } = {}) {
      if (typeof enabled === 'boolean') autoEat.enabled = enabled;
      if (autoEat.enabled) { autoEat.nextAt = 0; autoEat.lastError = null; }
      return api.autoEatState;
    },
    setAutoCook({ enabled, intervalMs, forget } = {}) {
      if (forget === true) {
        autoCook.cmd = null;
        autoCook.mode = 'batch';
        autoCook.wireStyle = 'grouped';
        autoCook.recipeId = null;
        autoCook.stoveGuid = null;
        autoCook.sceneId = null;
        autoCook.stovePos = null;
        autoCook.groups = [];
        autoCook.ingredients = [];
        autoCook.outputConfigId = null;
        autoCook.outputCount = 0;
        autoCook.templateHex = null;
        autoCook.learnedAt = 0;
        autoCook.learnedFrom = null;
        autoCook.pending = null;
        autoCook.pendingAt = 0;
        autoCook.pendingUntil = 0;
        autoCook.nextAt = 0;
        autoCook.lastError = null;
        pushEvent('cook', 'forgot learned cook recipe');
      }
      if (typeof enabled === 'boolean') autoCook.enabled = enabled;
      if (intervalMs !== undefined && Number.isFinite(Number(intervalMs))) {
        autoCook.intervalMs = Math.max(200, Math.min(15000, Math.round(Number(intervalMs))));
      }
      if (autoCook.enabled) {
        if (autoCook.cmd === null || autoCook.recipeId === null) {
          autoCook.lastError = 'cook one dish manually once to learn the recipe request';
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
    getCreatures() {
      return [...creatures.values()].map((c) => ({
        guid: c.guid, configId: c.configId, type: c.type, kind: c.kind, name: c.name,
        x: c.x, y: c.y, z: c.z, yaw: c.yaw, plane: c.plane,
        rarity: creatureInfo(c.configId)?.rarity ?? null,
        isFishKing: c.isFishKing === true,
        colorId: c.colorId || 0,
        outConfigId: c.outConfigId ?? null,
        outDataMap: c.outDataMap || {},
        dropItem: c.dropItem || null,
        isAllowedPickup: c.isAllowedPickup === true,
        distance: Number.isFinite(distanceToCreature(c)) ? distanceToCreature(c) : null,
      }));
    },
    getRadar({ radius = 60 } = {}) {
      let px = playerPos ? playerPos.x : null;
      let pz = playerPos ? playerPos.z : null;
      if (playerEntityId !== null) {
        const pe = entities.get(String(playerEntityId));
        if (pe && typeof pe.x === 'number' && typeof pe.z === 'number') { px = pe.x; pz = pe.z; }
      }
      const now = Date.now();
      const points = [];
      const seenIds = new Set();
      for (const c of creatures.values()) {
        if (c.x === null || c.z === null) continue;
        seenIds.add(c.guid);
        points.push({
          id: c.guid, x: c.x, y: c.y, z: c.z, kind: c.kind, name: c.name,
          configId: c.configId, creature: true,
        });
      }
      for (const e of entities.values()) {
        if (e.id === playerEntityId || e.x === null || e.z === null) continue;
        if (seenIds.has(e.id)) continue;
        if (now - e.lastSeen > 120000) continue;
        points.push({ id: e.id, x: e.x, y: e.y, z: e.z, yaw: e.yaw, kind: e.kind, name: e.name });
      }
      return { radius, player: px === null ? null : { x: px, z: pz }, points };
    },
    get playerState() { return { uid: playerUid, name: playerName, pos: playerPos, entityId: playerEntityId, guid: playerGuid ? playerGuid.toString() : null }; },
    setKey(nextKey) {
      key = nextKey && nextKey.length ? Buffer.from(nextKey) : null;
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
    },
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
