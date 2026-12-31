// Deep protobuf wire reader for big / heavily nested game messages
// (e.g. cmd 5001 SelfEnterSceneNotify -> SceneAllData, ~105 KB after zstd).
//
// Unlike proto.js (cheap summaries) this walks length-delimited fields and
// nested messages up to bounded limits. All varints are accumulated in exact
// BigInt (never JS Number float math, which silently rounds values > 2^53 such
// as playerGuid / makeGUID). Wire-0 entries store exact `big` and raw bytes;
// `v` is an exact Number when within safe integer range (two's-complement
// normalized for negative int32/int64) or an exact decimal string otherwise.

const MAX_DEPTH = 16;
const MAX_ENTRIES = 200000;
const MAX_LEN = 4 * 1024 * 1024; // only recurse into messages smaller than 4 MB
const MAX_FIELD_NUMBER = 536870911; // protobuf max field number = 2^29 - 1
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const SIGN_BIT_64 = 1n << 63n;

function varintPublicNumber(big) {
  const signed = big >= SIGN_BIT_64 ? BigInt.asIntN(64, big) : big;
  if (signed >= MIN_SAFE_BIG && signed <= MAX_SAFE_BIG) return Number(signed);
  return signed.toString();
}

function readVarint(buf, pos) {
  let value = 0n;
  let shift = 0n;
  let count = 0;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value |= BigInt(byte & 0x7f) << shift;
    if (!(byte & 0x80)) return { value, big: value, pos };
    shift += 7n;
    count += 1;
    if (count > 9) return null;
  }
  return null;
}

export function readVarintBig(buf, pos) {
  let value = 0n;
  let scale = 1n;
  let count = 0;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value += BigInt(byte & 0x7f) * scale;
    if (!(byte & 0x80)) return { value, pos };
    scale *= 128n;
    if (count++ > 9) return null;
  }
  return null;
}

function tryMessage(buf, depth, out) {
  if (!buf.length || depth > MAX_DEPTH) return null;
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) return null;
    pos = tag.pos;
    const fieldBig = tag.big >> 3n;
    const field = Number(fieldBig);
    const wire = Number(tag.big & 7n);
    if (fieldBig === 0n || fieldBig > BigInt(MAX_FIELD_NUMBER)) return null;
    if (out.length > MAX_ENTRIES) return null;
    if (wire === 0) {
      const start = pos;
      const v = readVarint(buf, pos);
      if (!v) return null;
      pos = v.pos;
      out.push({ f: field, w: 0, v: varintPublicNumber(v.big), big: v.big, raw: buf.subarray(start, pos) });
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      out.push({ f: field, w: 5, f32: buf.readFloatLE(pos) });
      pos += 4;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      out.push({ f: field, w: 1, d: buf.readDoubleLE(pos), u64: buf.readBigUInt64LE(pos) });
      pos += 8;
    } else if (wire === 2) {
      const l = readVarint(buf, pos);
      if (!l) return null;
      pos = l.pos;
      if (l.big > BigInt(buf.length - pos)) return null;
      const len = Number(l.big);
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      const entry = { f: field, w: 2, len, raw: slice };
      if (len >= 2 && len <= MAX_LEN && depth < MAX_DEPTH) {
        const sub = [];
        if (tryMessage(slice, depth + 1, sub) && sub.length) entry.m = sub;
      }
      if (!entry.m && len >= 1 && len <= 96) {
        const text = Buffer.from(slice).toString('utf8');
        // eslint-disable-next-line no-control-regex
        if (/^[\x20-\x7e\u00a0-\uFFFF]+$/.test(text)) entry.txt = text;
      }
      out.push(entry);
    } else {
      return null;
    }
  }
  return out;
}

// Parse a protobuf message body -> [{ f, w, v?, f32?, d?, u64?, big?, m?, raw?, txt? }].
export function parseDeep(buf) {
  if (!buf || !buf.length) return [];
  const out = [];
  return tryMessage(buf, 0, out) || [];
}

export function pfield(fields, n) {
  if (!fields) return undefined;
  for (const e of fields) if (e.f === n) return e;
  return undefined;
}

export function pfields(fields, n) {
  return (fields || []).filter((e) => e.f === n);
}

export function numOf(entry, fallback = null) {
  if (!entry) return fallback;
  if (entry.v !== undefined) return entry.v;
  if (entry.f32 !== undefined) return entry.f32;
  if (entry.d !== undefined) return entry.d;
  return fallback;
}

// Exact BigInt value of a wire-0 entry (raw unsigned varint value).
export function bigOf(entry, fallback = null) {
  if (!entry) return fallback;
  if (typeof entry.big === 'bigint') return entry.big;
  if (entry.w === 0 && entry.raw) {
    const v = readVarintBig(entry.raw, 0);
    return v ? v.value : fallback;
  }
  return fallback;
}

// Exact BigInt value of a wire-0 entry produced by parseDeep.
export function varintBigOf(entry) {
  if (!entry || entry.w !== 0) return null;
  if (typeof entry.big === 'bigint') return entry.big;
  if (!entry.raw) return null;
  const v = readVarintBig(entry.raw, 0);
  return v ? v.value : null;
}

// Parse one varint field of `buf` as BigInt (exact unsigned), or null.
export function varintFieldBig(buf, fieldNo) {
  if (!buf || !buf.length) return null;
  let pos = 0;
  const want = BigInt(fieldNo);
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) return null;
    pos = tag.pos;
    const fBig = tag.big >> 3n;
    const wire = Number(tag.big & 7n);
    if (fBig === 0n || fBig > BigInt(MAX_FIELD_NUMBER)) return null;
    if (wire === 0) {
      const start = pos;
      const v = readVarint(buf, pos);
      if (!v) return null;
      pos = v.pos;
      if (fBig === want) return readVarintBig(buf, start)?.value ?? null;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      pos += 4;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      pos += 8;
    } else if (wire === 2) {
      const l = readVarint(buf, pos);
      if (!l || l.big > BigInt(buf.length - l.pos)) return null;
      pos = l.pos + Number(l.big);
    } else return null;
  }
  return null;
}

// The movement/transform component ("PosAndRot"):
//   field 100 { f1 { f1: x, f2: y, f3: z }   f2 { f2: yawDeg } }
export function readTransform(fields) {
  const c = pfield(fields, 100);
  if (!c || !c.m) return null;
  const posMsg = pfield(c.m, 1);
  let pos = null;
  if (posMsg && posMsg.m) {
    // proto3 omits zero-valued fields on the wire, so an absent x/y/z is 0.
    const x = numOf(pfield(posMsg.m, 1), 0);
    const y = numOf(pfield(posMsg.m, 2), 0);
    const z = numOf(pfield(posMsg.m, 3), 0);
    if (typeof x === 'number' && typeof z === 'number') pos = { x, y: typeof y === 'number' ? y : 0, z };
  }
  let yaw = null;
  const rot = pfield(c.m, 2);
  if (rot && rot.m) {
    const yawEntry = pfield(rot.m, 2);
    if (yawEntry && yawEntry.f32 !== undefined) yaw = yawEntry.f32;
  }
  return pos ? { pos, yaw } : null;
}
