// DSH Core Guidelines local gate (zero external dependencies).
// G.5: no nested conditional expressions outside the pre-merge baseline;
// syntax: node --check on JS modules, JSON.parse on package.json, vm.Script on inline scripts;
// hygiene on merge-changed text files: LF endings, single trailing newline, no conflict markers.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BASELINE_FILE = path.join(HERE, 'core-guidelines.baseline.json');

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.git' || ent.name === 'runtime' || ent.name === 'data') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const REGEX_PREV = new Set(['', '(', '{', '[', '=', ',', ':', ';', '!', '&', '|', '?', 'return', 'typeof', 'void', 'delete', 'in', 'of', 'case', '=>', '||', '&&', '==', '===', '!=', '!==']);

function isBs(c) { return c.charCodeAt(0) === 92; }
function skipRegexLit(src, i) {
  i += 1; let cls = false;
  while (i < src.length) {
    const c = src[i];
    if (isBs(c)) { i += 2; continue; }
    if (c.charCodeAt(0) === 10) break;
    if (c === "[") cls = true; else if (c === "]") cls = false;
    else if (c === "/" && !cls) { i += 1; break; }
    i += 1;
  }
  while (i < src.length && /[a-z]/i.test(src[i])) i += 1;
  return i;
}
function skipQuotedStr(src, i, q) {
  i += 1;
  while (i < src.length && src[i] !== q) { if (isBs(src[i])) i += 2; else i += 1; }
  return i + 1;
}
function scanInterpEnd(src, i) {
  let d = 1, prev = "";
  while (i < src.length && d > 0) {
    const c = src[i], code = c.charCodeAt(0);
    if (code === 32 || code === 9 || code === 10 || code === 13) { i += 1; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i].charCodeAt(0) !== 10) i += 1; continue; }
    if (c === "/" && src[i + 1] === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1; i += 2; continue; }
    if (c === "/" && REGEX_PREV.has(prev)) { i = skipRegexLit(src, i); prev = "REGEX"; continue; }
    if (c === String.fromCharCode(39) || c === String.fromCharCode(34)) { i = skipQuotedStr(src, i, c); prev = "STR"; continue; }
    if (code === 96) { i = skipTemplateEnd(src, i); prev = "STR"; continue; }
    if (/[A-Za-z_$]/.test(c)) {
      const s0 = i; while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      prev = src.slice(s0, i); continue;
    }
    if (c === "{") d += 1; else if (c === "}") d -= 1;
    prev = c; i += 1;
  }
  return i - 1;
}
function skipTemplateEnd(src, i) {
  i += 1;
  while (i < src.length) {
    if (isBs(src[i])) { i += 2; continue; }
    if (src[i].charCodeAt(0) === 96) return i + 1;
    if (src[i].charCodeAt(0) === 36 && src[i + 1] === "{") { i = scanInterpEnd(src, i + 2) + 1; continue; }
    i += 1;
  }
  return i;
}
function templateExprSlices(src, i) {
  const slices = [];
  i += 1;
  while (i < src.length) {
    if (isBs(src[i])) { i += 2; continue; }
    if (src[i].charCodeAt(0) === 96) return { end: i + 1, slices };
    if (src[i].charCodeAt(0) === 36 && src[i + 1] === "{") {
      const end = scanInterpEnd(src, i + 2);
      slices.push(src.slice(i + 2, end));
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return { end: i, slices };
}
export function tokenizeJs(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  let prev = '';
  const push = (t) => { toks.push(t); prev = t; };
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i += 1; continue; }
    if (ch === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i += 1; continue; }
    if (ch === '/' && src[i + 1] === '*') { i += 2; while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 2; continue; }
    if (ch === '/' && REGEX_PREV.has(prev)) {
      i += 1; let cls = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '[') cls = true;
        else if (c === ']') cls = false;
        else if (c === '/' && !cls) { i += 1; break; }
        else if (c === '\n') break;
        i += 1;
      }
      while (i < n && /[a-z]/i.test(src[i])) i += 1;
      push('REGEX'); continue;
    }
    if (ch === "'" || ch === '"') {
      i += 1;
      while (i < n && src[i] !== ch) { if (src[i] === '\\') i += 2; else i += 1; }
      i += 1; push('STR'); continue;
    }
    if (ch.charCodeAt(0) === 96) {
      const res = templateExprSlices(src, i);
      for (const exprSrc of res.slices) {
        push("{");
        for (const t of tokenizeJs(exprSrc)) toks.push(t);
        push("}");
      }
      i = res.end;
      push("STR"); continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const s = i; while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      push(src.slice(s, i)); continue;
    }
    if (/[0-9]/.test(ch)) {
      const s = i; while (i < n && /[0-9a-fA-FxXoObBn_.]/.test(src[i])) i += 1;
      push('NUM'); continue;
    }
    const three = src.slice(i, i + 3), two = src.slice(i, i + 2);
    if (['===', '!==', '>>>'].includes(three)) { push(three); i += 3; continue; }
    if (['?.', '??', '==', '!=', '<=', '>=', '&&', '||', '=>', '++', '--'].includes(two)) { push(two); i += 2; continue; }
    push(ch); i += 1;
  }
  return toks;
}

export function findNestedTernaries(src) {
  const toks = tokenizeJs(src);
  const stack = [];
  const out = [];
  let openParen = 0, openBrack = 0, openBrace = 0;
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t === '(') openParen += 1;
    else if (t === ')') openParen = Math.max(0, openParen - 1);
    else if (t === '[') openBrack += 1;
    else if (t === ']') openBrack = Math.max(0, openBrack - 1);
    else if (t === '{') openBrace += 1;
    else if (t === '}') openBrace = Math.max(0, openBrace - 1);
    else if (t === '?') {
      const level = stack.length;
      stack.push({ p: openParen, b: openBrack, c: openBrace });
      if (level >= 1) {
        const win = toks.slice(Math.max(0, i - 6), Math.min(toks.length, i + 12)).join(' ');
        const hash = crypto.createHash('sha1').update(win).digest('hex').slice(0, 16);
        out.push({ hash, snippet: toks.slice(Math.max(0, i - 4), Math.min(toks.length, i + 10)).join(' ') });
      }
    } else if (t === ':') {
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        const s = stack[k];
        if (s.p === openParen && s.b === openBrack && s.c === openBrace) { stack.splice(k, 1); break; }
      }
    }
  }
  return out;
}

function inlineScripts(text) {
  const out = [];
  for (const m of text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) out.push(m[1]);
  return out;
}

function codeFiles(root) {
  const files = [];
  for (const d of ['server/src', 'client', 'shared', 'scripts', 'test']) {
    for (const f of walk(path.join(root, d))) {
      if (/\.(?:js|mjs|cjs)$/.test(f) && f.includes('windivert' + path.sep + 'LICENSE') === false) files.push(f);
    }
  }
  return files.sort();
}

function relKey(root, full) {
  return path.relative(root, full).replace(/\\/g, '/');
}

function nestedHashesOfText(text) {
  const found = findNestedTernaries(text);
  for (const s of inlineScripts(text)) {
    for (const x of findNestedTernaries(s)) found.push(x);
  }
  return { found, hashes: found.map((f) => f.hash) };
}

function multisetDiff(currentArr, baseArr) {
  const pool = new Map();
  for (const h of baseArr || []) pool.set(h, (pool.get(h) || 0) + 1);
  const extra = [];
  currentArr.forEach((h, idx) => {
    const left = pool.get(h) || 0;
    if (left > 0) pool.set(h, left - 1);
    else extra.push({ hash: h, idx });
  });
  const leftover = [];
  for (const [h, cnt] of pool) {
    for (let k = 0; k < cnt; k += 1) leftover.push(h);
  }
  return { extra, leftover };
}

function intersectMultiset(currentArr, baseArr) {
  const pool = new Map();
  for (const h of currentArr) pool.set(h, (pool.get(h) || 0) + 1);
  const kept = [];
  for (const h of baseArr) {
    const c = pool.get(h) || 0;
    if (c > 0) { kept.push(h); pool.set(h, c - 1); }
  }
  return kept;
}

function changedTextFiles(root) {
  const r = spawnSync('git', ['-C', root, 'diff', '--name-only', '--diff-filter=ACMR', 'origin/main'], { encoding: 'utf8' });
  const tracked = r.status === 0 ? (r.stdout || '').split(/\r?\n/).filter(Boolean) : [];
  const untrackedR = spawnSync('git', ['-C', root, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' });
  const untracked = untrackedR.status === 0 ? (untrackedR.stdout || '').split(/\r?\n/).filter(Boolean) : [];
  const all = new Set([...tracked, ...untracked]);
  for (const d of ['scripts', 'test']) {
    for (const f of walk(path.join(root, d))) all.add(relKey(root, f));
  }
  const out = [];
  for (const rel of all) {
    if (!/\.(?:js|mjs|cjs|json|md|css|html)$/.test(rel) && !['.gitignore', '.gitattributes'].includes(rel)) continue;
    const full = path.join(root, rel);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) out.push(full);
  }
  return out.sort();
}

function main() {
  const prune = process.argv.includes('--prune');
  const baseline = fs.existsSync(BASELINE_FILE) ? JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')) : { version: 1, files: {} };
  const baseFiles = baseline.files || {};
  const errors = [];

  for (const full of codeFiles(ROOT)) {
    const r = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' });
    if (r.status !== 0) errors.push('语法错误: ' + relKey(ROOT, full) + '\n' + (r.stderr || '').slice(0, 600));
  }
  const pkgFile = path.join(ROOT, 'package.json');
  try { JSON.parse(fs.readFileSync(pkgFile, 'utf8')); } catch (e) { errors.push('package.json JSON 错误: ' + e.message); }
  const pageText = fs.readFileSync(path.join(ROOT, 'server', 'src', 'page.js'), 'utf8');
  for (const s of inlineScripts(pageText)) {
    try { new vm.Script(s); } catch (e) { errors.push('内嵌页面脚本语法错误: ' + e.message); }
  }

  let prunedCount = 0;
  const nextBase = {};
  for (const full of codeFiles(ROOT)) {
    const key = relKey(ROOT, full);
    if (key.startsWith('scripts/')) continue;
    const { found, hashes } = nestedHashesOfText(fs.readFileSync(full, 'utf8'));
    const { extra, leftover } = multisetDiff(hashes, baseFiles[key] || []);
    if (extra.length) {
      const detail = extra.slice(0, 15).map((e) => '  片段: ' + found[e.idx].snippet + ' [fp=' + e.hash + ']').join('\n');
      errors.push('G.5 新增嵌套三元: ' + key + '（' + extra.length + ' 处不在基线内，请改为 if/switch/查找表）\n' + detail);
    }
    if (prune) prunedCount += leftover.length;
    if (baseFiles[key] && baseFiles[key].length) {
      if (prune) nextBase[key] = intersectMultiset(hashes, baseFiles[key]);
      else nextBase[key] = baseFiles[key].slice();
    }
  }
  const selfNested = findNestedTernaries(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8'));
  if (selfNested.length) errors.push('G.5 门禁脚本自身含嵌套三元 ' + selfNested.length + ' 处');

  for (const full of changedTextFiles(ROOT)) {
    // client-config.json is rewritten locally by the launcher with a local token.
    if (full.endsWith('client-config.json')) continue;
    const text = fs.readFileSync(full, 'utf8');
    const key = relKey(ROOT, full);
    if (/\r\n/.test(text)) errors.push('CRLF 换行（要求 LF）: ' + key);
    if (!text.endsWith('\n') || text.endsWith('\n\n')) errors.push('文件必须以恰好一个换行结尾: ' + key);
    if (/^(?:<<<<<<<|=======|>>>>>>>)/m.test(text)) errors.push('遗留合并冲突标记: ' + key);
  }

  if (prune) {
    fs.writeFileSync(BASELINE_FILE, JSON.stringify({ version: 1, rule: 'G.5', files: nextBase }, null, 2) + '\n');
    process.stdout.write('baseline --prune 清理陈旧条目 ' + prunedCount + ' 个\n');
  }
  if (errors.length) {
    process.stderr.write(errors.join('\n\n') + '\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write('verify-core-guidelines: PASS（语法、内嵌脚本、G.5 基线外嵌套三元=0、变更文本 LF/换行/空白/冲突标记）\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
