import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, ROOT } from './helpers.mjs';
import { decodeHead, PACKET_HEAD_FIELDS } from '../server/src/decoder.js';
import { pbVarint, pbBytes, pbMessage } from '../server/src/proto-build.js';
import { messageForCmd, decodeSchema, summarizeSchema, validateMessageBody, isEscapeRetcode } from '../server/src/schema.js';

const K1 = fs.readFileSync(path.join(ROOT, 'server', 'data', 'xor-bootstrap-key.bin'));

test('traffic-derived K0 unlocks cmd 102 and decodes subsequent session frames', (t) => {
  const derived = [];
  const h = createHarness(t, { key: null, bootstrapKey: K1, wireKey: K1, onKeyDerived: (k) => derived.push(Buffer.from(k)) });
  const K0 = Buffer.alloc(4096, 0x5a);
  const b64 = Buffer.from(K0.toString('base64'), 'ascii');
  assert.ok(b64.length >= 5000 && b64.length <= 6200);
  h.s2c(102, pbBytes(25, b64));
  const snap = h.dec.snapshot();
  assert.equal(snap.derivedK0, true);
  assert.equal(snap.keySource, 'traffic');
  assert.equal(derived.length, 1);
  assert.ok(derived[0].equals(K0));
  h.wireKey = K0;
  h.s2c(3403, Buffer.concat([pbVarint(2, 37), pbVarint(4, 70)]));
  assert.equal(h.dec.snapshot().staminaPoints, 37);
});

test('manual key lock prevents traffic-derived K0 from overwriting the imported key', (t) => {
  const manualKey = Buffer.alloc(4096, 0x33);
  const derived = [];
  const h = createHarness(t, { key: manualKey, manualKeyLock: true, wireKey: manualKey, onKeyDerived: (k) => derived.push(Buffer.from(k)) });
  const K0 = Buffer.alloc(4096, 0x77);
  h.s2c(102, pbBytes(25, Buffer.from(K0.toString('base64'), 'ascii')));
  assert.equal(h.dec.snapshot().manualKeyLock, true);
  assert.equal(h.dec.snapshot().keySource, 'manual');
  assert.equal(derived.length, 0);
  assert.equal(h.dec.snapshot().derivedK0, false);
  h.s2c(3403, Buffer.concat([pbVarint(2, 19), pbVarint(4, 40)]));
  assert.equal(h.dec.snapshot().staminaPoints, 19);
});

test('decoder instances do not share rateGovernor, priority or collection state', (t) => {
  const a = createHarness(t, {}).dec;
  const b = createHarness(t, {}).dec;
  a.setAutoCapture({ priority: 'rarest' });
  assert.equal(a.autoCaptureState.priority, 'rarest');
  assert.equal(b.autoCaptureState.priority, 'nearest');
  const ha = createHarness(t, {}).dec;
  const hb = createHarness(t, {}).dec;
  const body = Buffer.concat([pbVarint(1, 1), pbVarint(2, 1619)]);
  // Inject cmd 34 via a fresh harness's real entry path:
  const h = createHarness(t, {});
  h.s2c(34, body);
  assert.ok(h.dec.getRateGovernor().stats['1619'], 'harness decoder records non-125 freq limit');
  assert.deepEqual(b.getRateGovernor().stats, {}, 'other decoders do not see rateGovernor state');
  assert.equal(ha.getCollectionSummary().totalCaught, 0);
  assert.equal(hb.getCollectionSummary().totalCaught, 0);
});

test('schema.js decodes, validates, summarizes and reports unknown fields diagnostically', () => {
  const msg = messageForCmd(125);
  assert.ok(msg);
  const body = Buffer.concat([pbVarint(1, 10001), pbVarint(2, 236), pbVarint(3, 4242), pbVarint(999, 123)]);
  const dec = decodeSchema(msg, body);
  assert.ok(dec && dec.value, 'schema decode returns value');
  const hasUnknown = dec.unknown.some((u) => String(u) === '999' || String(u && (u.no || u.field || u.f)) === '999');
  assert.ok(hasUnknown, 'unknown field 999 reported: ' + JSON.stringify(dec.unknown));
  const sum = summarizeSchema(msg, body);
  assert.equal(typeof sum, 'string');
  assert.ok(validateMessageBody(msg, Buffer.from('zz', 'hex')).ok !== undefined);
  assert.equal(isEscapeRetcode(124, 145), false);
  assert.equal(isEscapeRetcode(124, 43), false);
  assert.equal(isEscapeRetcode(1620, 601), false);
});

test('PacketHead extMap (23) and serviceAppIdMap (33) decode as plain key-value objects', () => {
  const head = Buffer.concat([
    pbVarint(2, 77),
    pbMessage(23, [pbVarint(1, 5), pbVarint(2, 99)]),
    pbMessage(33, [pbVarint(1, 7), pbVarint(2, 88)]),
  ]);
  const d = decodeHead(head);
  const f23 = PACKET_HEAD_FIELDS[23];
  const f33 = PACKET_HEAD_FIELDS[33];
  assert.ok(d[f23] && typeof d[f23] === 'object' && !Array.isArray(d[f23]), 'field 23 decoded as object');
  assert.ok(d[f33] && typeof d[f33] === 'object' && !Array.isArray(d[f33]), 'field 33 decoded as object');
  assert.equal(Number(d[f23]['5']), 99);
  assert.equal(Number(d[f33]['7']), 88);
});

test('local extended official schema tables cover all 1949 commands when proto-schema-extra.json exists', (t) => {
  if (!fs.existsSync('server/data/proto-schema-extra.json')) { t.skip('local extended schema json absent'); return; }
  assert.equal(messageForCmd(992), 'Proto.InteractEntityStartReq');
  assert.equal(messageForCmd(943), 'Proto.PickUpEntityReq');
  assert.equal(messageForCmd(990), 'Proto.BatchPickUpEntityReq');
  assert.equal(messageForCmd(150), 'Proto.PlayMoveReq');
  assert.ok(validateMessageBody('Proto.PickUpEntityReq', Buffer.concat([pbVarint(1, 12345), pbVarint(3, 888)])).ok);
  assert.equal(validateMessageBody('Proto.PickUpEntityReq', Buffer.concat([pbVarint(1, 12345), pbVarint(99, 7)])).ok, false, 'unknown field rejected');
  const tables = JSON.parse(fs.readFileSync('server/data/proto-schema-extra.json', 'utf8'));
  assert.equal(Object.keys(tables.cmdMessage).length, 1949);
});
