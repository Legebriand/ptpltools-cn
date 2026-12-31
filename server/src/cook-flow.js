import fs from 'node:fs';

let cachedData = null;
export function loadCookOfficial() {
  if (cachedData) return cachedData;
  try {
    const raw = JSON.parse(fs.readFileSync(new URL('../data/cook-official.json', import.meta.url), 'utf8'));
    if (raw && Array.isArray(raw.recipes) && raw.items && typeof raw.items === 'object') {
      const byRecipeId = new Map();
      const byDishId = new Map();
      for (const r of raw.recipes) {
        for (const rid of r.recipeIds || [r.id]) byRecipeId.set(Number(rid), r);
        byRecipeId.set(Number(r.id), r);
        for (const d of r.dishIds || [r.dishId]) byDishId.set(Number(d), r);
        byDishId.set(Number(r.dishId), r);
      }
      cachedData = { recipes: raw.recipes, items: raw.items, byRecipeId, byDishId };
      return cachedData;
    }
  } catch { /* official cook data optional; callers fall back */ }
  cachedData = { recipes: [], items: {}, byRecipeId: new Map(), byDishId: new Map() };
  return cachedData;
}

const APPLIANCE_ZH = { pot: '煮锅', oven: '烤箱', juicer: '搅拌机', any: '任意厨具' };
export function applianceLabel(ap) { return APPLIANCE_ZH[ap] || String(ap || '厨具'); }

export function officialRecipeList() {
  const data = loadCookOfficial();
  return data.recipes.map((r) => ({
    recipeId: r.id,
    dishId: r.dishId,
    name: r.name,
    appliance: r.appliance,
    applianceZh: applianceLabel(r.appliance),
    stamina: r.stamina,
    quality: r.quality,
    slotCount: (r.slots || []).length,
    slotLabels: (r.slots || []).map((s) => s.label),
  })).sort((a, b) => a.appliance.localeCompare(b.appliance) || a.recipeId - b.recipeId);
}

export function findOfficialCookRecipe(opts = {}) {
  const data = loadCookOfficial();
  const rid = Number(opts.recipeId);
  if (Number.isFinite(rid) && rid > 0 && data.byRecipeId.has(rid)) return data.byRecipeId.get(rid);
  for (const v of [opts.dishId, opts.foodConfigId]) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0 && data.byDishId.has(n)) return data.byDishId.get(n);
  }
  return null;
}

function itemUnitPrice(itemMeta, stack) {
  const sl = Number(stack.starLevel) || 0;
  if (itemMeta.starPrices && sl >= 1 && sl <= 3 && itemMeta.starPrices[sl - 1] !== null) {
    return Number(itemMeta.starPrices[sl - 1]) || 0;
  }
  if (Number(stack.sellPrice) > 0) return Number(stack.sellPrice);
  return Number(itemMeta.price) || 0;
}

function matchesSlot(slot, itemMeta) {
  if (!slot || !itemMeta) return false;
  if (Number(itemMeta.quality || 0) < Number(slot.minQuality || 0)) return false;
  const tags = itemMeta.tags || [];
  const accepts = slot.accepts || [];
  for (const t of accepts) if (tags.includes(t)) return true;
  return false;
}

// Build min-cost max-flow network: source -> slot -> (dish, stack) -> stack -> sink.
// pair node per (dish, stack) prevents listing the same stack twice in one dish.
function buildFlowNetwork(baseSlots, quantity, ordered, useCost) {
  const nBase = baseSlots.length;
  const slots = [];
  for (let q = 0; q < quantity; q += 1) for (const s of baseSlots) slots.push(s);
  const nSlots = slots.length;
  if (!nSlots || nSlots > 40) return null;
  const cands = [];
  for (let si = 0; si < nSlots; si += 1) {
    const list = [];
    for (let idx = 0; idx < ordered.length; idx += 1) {
      if (!matchesSlot(slots[si], ordered[idx].itemMeta)) continue;
      list.push(idx);
      if (list.length >= nSlots) break;
    }
    if (!list.length) return null;
    cands.push(list);
  }
  const graph = [];
  const newNode = () => { graph.push([]); return graph.length - 1; };
  const addEdge = (u, v, cap, cost) => {
    const f = { to: v, cap, rev: graph[v].length, cost };
    const r = { to: u, cap: 0, rev: graph[u].length, cost: -cost };
    graph[u].push(f);
    graph[v].push(r);
    return graph[u].length - 1;
  };
  const source = newNode(), sink = newNode();
  const slotNodes = slots.map(() => newNode());
  const pairNodes = new Map();
  const stackNodes = new Map();
  const slotEdges = [];
  for (let si = 0; si < nSlots; si += 1) {
    const dish = Math.floor(si / nBase);
    const edges = [];
    for (const idx of cands[si]) {
      const key = dish + ':' + idx;
      let pn = pairNodes.get(key);
      if (pn === undefined) { pn = newNode(); pairNodes.set(key, pn); }
      if (!stackNodes.has(idx)) stackNodes.set(idx, newNode());
      const edgeIdx = addEdge(slotNodes[si], pn, 1, 0);
      edges.push({ idx, edgeIdx });
    }
    slotEdges.push(edges);
  }
  for (const [key, pn] of pairNodes) {
    const idx = Number(key.split(':')[1]);
    const cost = useCost ? ordered[idx].unitCost : 0;
    addEdge(pn, stackNodes.get(idx), 1, cost);
  }
  for (const [idx, sn] of stackNodes) {
    const cap = Math.min(Number(ordered[idx].count) || 0, nSlots);
    if (cap <= 0) return null;
    addEdge(sn, sink, cap, 0);
  }
  for (const sn of slotNodes) addEdge(source, sn, 1, 0);
  return { graph, source, sink, nSlots, slotEdges, slotNodeList: slotNodes };
}

function feasibleFlow(net) {
  if (!net) return false;
  const { graph, source, sink, nSlots } = net;
  let matched = 0;
  while (matched < nSlots) {
    const prevV = new Array(graph.length).fill(-1);
    const prevE = new Array(graph.length).fill(-1);
    prevV[source] = source;
    const q = [source];
    let qh = 0;
    while (qh < q.length && prevV[sink] === -1) {
      const u = q[qh++];
      const edges = graph[u];
      for (let ei = 0; ei < edges.length; ei += 1) {
        const e = edges[ei];
        if (e.cap <= 0 || prevV[e.to] !== -1) continue;
        prevV[e.to] = u;
        prevE[e.to] = ei;
        q.push(e.to);
      }
    }
    if (prevV[sink] === -1) break;
    let v = sink;
    while (v !== source) {
      const u = prevV[v];
      const e = graph[u][prevE[v]];
      e.cap -= 1;
      graph[v][e.rev].cap += 1;
      v = u;
    }
    matched += 1;
  }
  return matched === nSlots;
}

function maxCookableFlow(baseSlots, maxQ, ordered) {
  let best = 0;
  for (let q = 1; q <= maxQ; q += 1) {
    const ok = feasibleFlow(buildFlowNetwork(baseSlots, q, ordered, false));
    if (!ok) break;
    best = q;
  }
  return best;
}

/**
 * Plan portions of an official recipe against live bag stacks using min-cost max-flow.
 * `stacks`: [{ guid, configId, count, starLevel, sellPrice }] (pre-filtered by caller).
 */
export function planCookByFlow({ recipe, quantity, stacks, excludeGuids = [], excludeConfigIds = [] }) {
  if (!recipe || !Array.isArray(recipe.slots) || !recipe.slots.length) return { ok: false, error: 'recipe has no official slots' };
  const q = Math.max(1, Math.min(5, Math.floor(Number(quantity) || 1)));
  const data = loadCookOfficial();
  const exGuids = new Set(excludeGuids.map(String));
  const exCfgs = new Set(excludeConfigIds.map(Number));
  const byGuid = new Map();
  for (const s of stacks || []) {
    const guid = String(s.guid || '');
    const cfg = Number(s.configId);
    const count = Math.floor(Number(s.count) || 0);
    if (!/^\d+$/.test(guid) || guid === '0' || !cfg || count <= 0) continue;
    if (exGuids.has(guid) || exCfgs.has(cfg)) continue;
    const itemMeta = data.items[String(cfg)];
    if (!itemMeta) continue;
    const prev = byGuid.get(guid);
    const unitCost = itemUnitPrice(itemMeta, s) * 16 + Number(itemMeta.quality || 0);
    if (prev) prev.count = Math.max(prev.count, count);
    else byGuid.set(guid, { guid, configId: cfg, count, itemMeta, unitCost });
  }
  const ordered = [...byGuid.values()].sort((a, b) => a.unitCost - b.unitCost || a.configId - b.configId || Number(BigInt(a.guid) % 100000n) - Number(BigInt(b.guid) % 100000n));
  const maxCookable = maxCookableFlow(recipe.slots, 5, ordered);
  const net = buildFlowNetwork(recipe.slots, q, ordered, true);
  const nSlots = q * recipe.slots.length;
  // Build with explicit slot node list for O(1) flow lookup
  let assignment = null;
  if (net) {
    const raw = runMinCostAugment(net, nSlots);
    if (raw) assignment = raw;
  }
  if (!assignment) {
    const label = recipe.name || String(recipe.id);
    const detail = maxCookable > 0 ? ('当前可用食材最多可做 ' + maxCookable + ' 份（请求 ' + q + ' 份）') : ('当前可用食材不足以制作 1 份 ' + label);
    return { ok: false, error: detail, maxCookable, recipeName: label };
  }
  const nBase = recipe.slots.length;
  const groups = [];
  for (let d = 0; d < q; d += 1) {
    const group = [];
    const usedInDish = new Set();
    for (let j = 0; j < nBase; j += 1) {
      const s = ordered[assignment[d * nBase + j]];
      if (usedInDish.has(s.guid)) return { ok: false, error: 'flow assignment duplicated stack within dish', maxCookable };
      usedInDish.add(s.guid);
      group.push({ guid: s.guid, configId: s.configId, count: 1 });
    }
    groups.push(group);
  }
  const agg = new Map();
  for (const g of groups) for (const p of g) agg.set(p.guid, (agg.get(p.guid) || 0) + p.count);
  const pairs = [];
  for (const [guid, count] of agg) {
    const cfg = groups.flat().find((p) => p.guid === guid).configId;
    pairs.push({ guid, configId: cfg, count });
  }
  return { ok: true, recipeId: recipe.id, dishId: recipe.dishId, name: recipe.name, groups, pairs, maxCookable, requestedQuantity: q };
}

function runMinCostAugment(net, nSlots) {
  const { graph, source, sink, slotEdges, slotNodeList } = net;
  const n = graph.length;
  let matched = 0;
  while (matched < nSlots) {
    const dist = new Array(n).fill(Infinity);
    const prevV = new Array(n).fill(-1);
    const prevE = new Array(n).fill(-1);
    const inQ = new Array(n).fill(false);
    const queue = [];
    dist[source] = 0;
    queue.push(source);
    inQ[source] = true;
    let qh = 0;
    while (qh < queue.length) {
      const u = queue[qh++];
      inQ[u] = false;
      const du = dist[u];
      const edges = graph[u];
      for (let ei = 0; ei < edges.length; ei += 1) {
        const e = edges[ei];
        if (e.cap <= 0) continue;
        const nd = du + e.cost;
        if (nd < dist[e.to]) {
          dist[e.to] = nd;
          prevV[e.to] = u;
          prevE[e.to] = ei;
          if (!inQ[e.to]) { queue.push(e.to); inQ[e.to] = true; }
        }
      }
    }
    if (prevV[sink] === -1) break;
    let v = sink;
    while (v !== source) {
      const u = prevV[v];
      const e = graph[u][prevE[v]];
      e.cap -= 1;
      graph[v][e.rev].cap += 1;
      v = u;
    }
    matched += 1;
  }
  if (matched < nSlots) return null;
  const assignment = [];
  for (let si = 0; si < nSlots; si += 1) {
    let chosen = -1;
    for (const se of slotEdges[si]) {
      if (graph[slotNodeList[si]][se.edgeIdx].cap === 0) { chosen = se.idx; break; }
    }
    if (chosen < 0) return null;
    assignment.push(chosen);
  }
  return assignment;
}
