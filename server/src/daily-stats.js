import fs from 'node:fs';
import path from 'node:path';

export function localDateKey(now = Date.now()) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function emptyQuality() { return { white: 0, purple: 0, gold: 0, shiny: 0 }; }
function emptyKind() { return { fish: 0, insect: 0, shore: 0, other: 0 }; }
function emptyDay() { return { attacks: 0, captured: 0, quality: emptyQuality(), fishKing: 0, kind: emptyKind(), species: {} }; }
function normKind(k) {
  const s = String(k || '').toLowerCase();
  if (s === 'fish') return 'fish';
  if (s === 'insect') return 'insect';
  if (s === 'shore' || s === 'beach') return 'shore';
  return 'other';
}
function sumInto(acc, d) {
  if (!d) return acc;
  acc.attacks += Number(d.attacks) || 0;
  acc.captured += Number(d.captured) || 0;
  for (const k of ['white', 'purple', 'gold', 'shiny']) acc.quality[k] += Number(d.quality && d.quality[k]) || 0;
  acc.fishKing += Number(d.fishKing) || 0;
  for (const k of ['fish', 'insect', 'shore', 'other']) acc.kind[k] += Number(d.kind && d.kind[k]) || 0;
  return acc;
}
function publicDay(d, date, exists) {
  const out = sumInto({ attacks: 0, captured: 0, quality: emptyQuality(), fishKing: 0, kind: emptyKind() }, d);
  const sp = d && d.species && typeof d.species === 'object' ? Object.values(d.species) : [];
  const sorted = sp.map((s) => ({ configId: s.configId || null, name: s.name || '', count: Number(s.count) || 0 }));
  sorted.sort((a, b) => b.count - a.count || String(a.name).localeCompare(String(b.name), 'zh-CN'));
  return {
    exists: !!exists,
    date: date || '',
    attacks: out.attacks,
    captured: out.captured,
    speciesCount: sp.length,
    quality: out.quality,
    fishKing: out.fishKing,
    kind: out.kind,
    species: sorted,
  };
}

/** Persistent per-day catch statistics with atomic JSON writes. */
export class DailyStats {
  constructor(filePath = null) {
    this.filePath = filePath || null;
    this.writeErrors = 0;
    this.days = {};
    this.load();
  }
  load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (parsed && parsed.days && typeof parsed.days === 'object' && !Array.isArray(parsed.days)) this.days = parsed.days;
    } catch { /* corrupted stats file starts empty rather than crashing relay */ }
  }
  save() {
    if (!this.filePath) return false;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = this.filePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, days: this.days }, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.filePath);
      return true;
    } catch {
      this.writeErrors += 1;
      return false;
    }
  }
  ensureDay(date) {
    if (!this.days[date] || typeof this.days[date] !== 'object') this.days[date] = emptyDay();
    const d = this.days[date];
    if (!d.quality || typeof d.quality !== 'object') d.quality = emptyQuality();
    if (!d.kind || typeof d.kind !== 'object') d.kind = emptyKind();
    if (!d.species || typeof d.species !== 'object') d.species = {};
    return d;
  }
  recordAttack(count = 1, now = Date.now()) {
    const d = this.ensureDay(localDateKey(now));
    d.attacks += Math.max(1, Math.floor(Number(count) || 1));
    this.save();
  }
  recordCatch(info = {}, now = Date.now()) {
    const d = this.ensureDay(localDateKey(now));
    d.captured += 1;
    const rarity = Number(info.rarity) || 1;
    if (info.shiny) d.quality.shiny += 1;
    else if (rarity >= 3) d.quality.gold += 1;
    else if (rarity === 2) d.quality.purple += 1;
    else d.quality.white += 1;
    if (info.isFishKing) d.fishKing += 1;
    d.kind[normKind(info.kind)] += 1;
    const key = String(info.configId || info.name || 'unknown');
    const prev = d.species[key];
    if (prev) prev.count += 1;
    else d.species[key] = { configId: Number(info.configId) || null, name: String(info.name || ('#' + key)), count: 1 };
    this.save();
  }
  summary(date = localDateKey(), now = Date.now()) {
    const todayKey = localDateKey(now);
    const dates = Object.keys(this.days).sort().reverse();
    const total = { attacks: 0, captured: 0, speciesCount: 0, quality: emptyQuality(), fishKing: 0, days: dates.length, kind: emptyKind() };
    const allSpecies = new Map();
    for (const k of dates) {
      const s = publicDay(this.days[k], k, true);
      total.attacks += s.attacks;
      total.captured += s.captured;
      total.fishKing += s.fishKing;
      for (const qk of ['white', 'purple', 'gold', 'shiny']) total.quality[qk] += s.quality[qk];
      for (const kk of ['fish', 'insect', 'shore', 'other']) total.kind[kk] += s.kind[kk];
      for (const sp of s.species) {
        const sk = String(sp.configId || sp.name);
        allSpecies.set(sk, (allSpecies.get(sk) || 0) + sp.count);
      }
    }
    total.speciesCount = allSpecies.size;
    const recent = dates.slice(0, 14).map((k) => publicDay(this.days[k], k, true));
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : todayKey;
    return {
      date: todayKey,
      selectedDate: safeDate,
      today: publicDay(this.days[todayKey], todayKey, !!this.days[todayKey]),
      total,
      recent,
      dates: dates.slice(0, 365),
      detail: publicDay(this.days[safeDate], safeDate, !!this.days[safeDate]),
    };
  }
}
