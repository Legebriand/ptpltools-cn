import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, waitFor, fieldNum } from './helpers.mjs';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

const itemMsg = (cfg, guid, count = 5) => Buffer.concat([pbVarint(1, cfg), pbVarint(2, guid), pbVarint(4, count), pbVarint(19, 41), pbVarint(20, 0)]);
const bag1634 = (items) => {
  const im = Buffer.concat(items.map((it) => pbMessage(1, [it])));
  const bi = Buffer.concat([pbVarint(1, 1), pbMessage(2, [im]), pbVarint(3, 99)]);
  return Buffer.concat([pbMessage(1, [bi]), pbVarint(2, 1)]);
};
const setStamina = (h, val) => h.s2c(3403, Buffer.concat([pbVarint(2, val), pbVarint(4, 45)]));

test('autoEat defaults off for gold & edible ingredients; bag fallback picks highest baseStrength first', async (t) => {
  const h = createHarness(t, {});
  // 2010024 strength 30 (Uncommon), 2010027 strength 40 (Uncommon), 2010038 strength 170 (Stellar gold), 30161 apple (edible fruit)
  h.s2c(1634, bag1634([itemMsg(2010024, 50001), itemMsg(2010027, 50002), itemMsg(2010038, 50004), itemMsg(30161, 50003)]));
  setStamina(h, 2);
  assert.equal(h.dec.autoEatState.staminaPoints, 2);
  assert.equal(h.dec.autoEatState.hasQuickFood, false);
  assert.equal(h.dec.autoEatState.useGoldFood, false);
  assert.equal(h.dec.autoEatState.useEdibleIngredients, false);
  h.dec.setAutoEat({ enabled: true, threshold: 50 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 1619), 3000);
  const eat = h.injected.filter((f) => f && f.cmdId === 1619).slice(-1)[0];
  assert.equal(fieldNum(eat.body, 1), 50002, 'highest non-gold dish baseStrength 40 chosen over 30, gold 170 and apple');
});

test('autoEat with only gold dish and raw apple eats nothing by default, then opt-in flags independently allow each', async (t) => {
  const h1 = createHarness(t, {});
  h1.s2c(1634, bag1634([itemMsg(2010038, 50004), itemMsg(30161, 50003)]));
  setStamina(h1, 2);
  h1.dec.setAutoEat({ enabled: true, threshold: 50 });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(h1.injected.filter((f) => f && f.cmdId === 1619).length, 0, 'no 1619 sent when only gold & raw apple exist and both flags default off');
  h1.dec.setAutoEat({ useGoldFood: true });
  await waitFor(() => h1.injected.some((f) => f && f.cmdId === 1619), 3000);
  const eat1 = h1.injected.filter((f) => f && f.cmdId === 1619).slice(-1)[0];
  assert.equal(fieldNum(eat1.body, 1), 50004, 'useGoldFood=true allows gold dish');

  const h2 = createHarness(t, {});
  h2.s2c(1634, bag1634([itemMsg(2010038, 50004), itemMsg(30161, 50003)]));
  setStamina(h2, 2);
  h2.dec.setAutoEat({ enabled: true, threshold: 50, useEdibleIngredients: true });
  await waitFor(() => h2.injected.some((f) => f && f.cmdId === 1619), 3000);
  const eat2 = h2.injected.filter((f) => f && f.cmdId === 1619).slice(-1)[0];
  assert.equal(fieldNum(eat2.body, 1), 50003, 'useEdibleIngredients=true eats fruit while gold still excluded');
});

test('quickbar slot 0-2 packs still precede bag food, skipping gold when gold flag is off', async (t) => {
  const h = createHarness(t, {});
  h.s2c(1634, bag1634([itemMsg(2010038, 50101), itemMsg(2010024, 50201)])); // slot0 holds GOLD guid 50101, bag dish 30
  h.s2c(3931, pbMessage(1, [pbVarint(1, 0), pbVarint(2, 50101)]));
  setStamina(h, 2);
  h.dec.setAutoEat({ enabled: true, threshold: 50 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 1619), 3000);
  const eat = h.injected.filter((f) => f && f.cmdId === 1619).slice(-1)[0];
  assert.equal(fieldNum(eat.body, 1), 50201, 'gold item in slot0 skipped when gold flag off -> falls to bag dish');
});

test('autoEat fixedMode scans bag dishes and eats ONLY selected configId (mutually exclusive with quickbar auto scheme)', async (t) => {
  const h = createHarness(t, {});
  h.s2c(1634, bag1634([itemMsg(2010027, 50002), itemMsg(2010024, 50001)]));
  h.s2c(3931, pbMessage(1, [pbVarint(1, 0), pbVarint(2, 50002)]));
  setStamina(h, 2);
  assert.equal(h.dec.autoEatState.fixedMode, false, 'fixed mode default off');
  assert.ok(h.dec.autoEatState.bagFoodOptions.some((o) => o.configId === 2010024 && o.count === 5), 'bagFoodOptions scans bag dishes');
  h.dec.setAutoEat({ enabled: true, threshold: 50, fixedMode: false });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 1619), 3000);
  assert.equal(fieldNum(h.injected.filter((f) => f && f.cmdId === 1619)[0].body, 1), 50002, 'auto mode eats quickbar slot0');

  const h2 = createHarness(t, {});
  h2.s2c(1634, bag1634([itemMsg(2010027, 50002), itemMsg(2010024, 50001)]));
  h2.s2c(3931, pbMessage(1, [pbVarint(1, 0), pbVarint(2, 50002)]));
  setStamina(h2, 2);
  h2.dec.setAutoEat({ enabled: true, threshold: 50, fixedMode: true, fixedConfigId: 2010024 });
  assert.equal(h2.dec.autoEatState.fixedMode, true);
  assert.equal(h2.dec.autoEatState.fixedConfigId, 2010024);
  await waitFor(() => h2.injected.some((f) => f && f.cmdId === 1619), 3000);
  assert.equal(fieldNum(h2.injected.filter((f) => f && f.cmdId === 1619)[0].body, 1), 50001, 'fixed mode ignores quickbar slot0 and eats chosen bag dish guid 50001');
});

test('autoEatState.nextFood previews the exact food the eat loop will eat (not stale learned autoEat.food)', async (t) => {
  const h = createHarness(t, {});
  // 2010024 strength 30, 2010027 strength 40; slot0 holds 2010024 guid 50001
  h.s2c(1634, bag1634([itemMsg(2010024, 50001), itemMsg(2010027, 50002)]));
  h.s2c(3931, pbMessage(1, [pbVarint(1, 0), pbVarint(2, 50001)]));
  setStamina(h, 2);
  // Preview while disabled must still reflect slot0 priority (not legacy learned state)
  const previewSlot = h.dec.autoEatState.nextFood;
  assert.ok(previewSlot && previewSlot.configId === 2010024 && previewSlot.guid === '50001', 'nextFood previews slot0 dish configId 2010024 guid 50001');
  assert.ok(String(h.dec.autoEatState.nextFoodSource).startsWith('slot-'), 'nextFoodSource marks quickbar slot');
  h.dec.setAutoEat({ enabled: true, threshold: 50 });
  await waitFor(() => h.injected.some((f) => f && f.cmdId === 1619), 3000);
  const eat1 = h.injected.filter((f) => f && f.cmdId === 1619)[0];
  assert.equal(String(fieldNum(eat1.body, 1)), String(previewSlot.guid), 'actual 1619 target guid matches previewed nextFood.guid');

  // Fixed mode preview ignores slot0 and points strictly at chosen fixedConfigId
  const h2 = createHarness(t, {});
  h2.s2c(1634, bag1634([itemMsg(2010024, 50001), itemMsg(2010027, 50002)]));
  h2.s2c(3931, pbMessage(1, [pbVarint(1, 0), pbVarint(2, 50002)]));
  setStamina(h2, 2);
  h2.dec.setAutoEat({ enabled: false, fixedMode: true, fixedConfigId: 2010024 });
  const st = h2.dec.autoEatState;
  assert.equal(st.nextFood.configId, 2010024);
  assert.equal(st.nextFood.guid, '50001');
  assert.equal(st.nextFoodSource, 'bag-fixed-dish');
  assert.ok(st.nextFoodInfo && Number(st.nextFoodInfo.baseStrength) === 30, 'nextFoodInfo carries selected dish stamina strength');
});
