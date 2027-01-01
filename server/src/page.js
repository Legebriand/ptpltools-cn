// Local dashboard / map page for the relay.
//
//   GET  /                     dashboard (radar, creature list, auto capture / auto eat)
//   GET  /ui/<asset>           local UI art downloaded from mumu-petitplanet.com
//   GET  /api/state            counters + creatures + radar + auto state (JSON)
//   POST /api/auto-capture     { enabled, intervalMs? } -> { autoCapture }
//   POST /api/auto-eat         { enabled } -> { autoEat }
//   POST /api/auto-cook        { enabled?, intervalMs?, forget? } -> { autoCook }
//
// Served on http://127.0.0.1:<httpPort>/ (loopback only).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize } from './proto.js';

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'ui');
const UI_MIME = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const PAGE = `<!doctype html>
<html lang='zh-CN'>
<head>
<meta charset='utf-8'>
<meta name='viewport' content='width=device-width, initial-scale=1'>
<title>星布谷地 · 本地中继</title>
<link rel='icon' type='image/png' href='/ui/app-192.png'>
<style>
  :root {
    color-scheme: light;
    --ink: #4a3a2a;
    --ink-soft: #7c6a55;
    --paper: #f4ead8;
    --paper-2: #fffaf0;
    --paper-3: #f3e7d0;
    --brown: #5e4a32;
    --line: #d8c6a4;
    --teal: #25695c;
    --mint: #8fd0c4;
    --coral: #f29c8b;
    --yellow: #f5c451;
    --lav: #b0a8e6;
    --shadow: #cdb992;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    color: var(--ink);
    font: 14px/1.45 "Chiron GoRound TC", "Huninn", "Microsoft YaHei", "Segoe UI", system-ui, sans-serif;
    background-color: #e7d8b8;
    background-image:
      radial-gradient(circle at 1px 1px, rgba(94, 74, 50, .11) 1px, transparent 1.5px),
      linear-gradient(180deg, #f8f0e2 0%, #eee1c8 65%, #e7d8b8 100%);
    background-size: 19px 19px, 100% 100%;
  }
  .topbar {
    max-width: 1460px;
    margin: 0 auto;
    padding: 18px 20px 0;
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    background: var(--paper-2);
    border: 2px solid var(--brown);
    border-radius: 20px;
    padding: 8px 18px 8px 10px;
    box-shadow: 4px 4px 0 var(--shadow);
    transform: rotate(-.45deg);
  }
  .brand img {
    width: 54px;
    height: 54px;
    border-radius: 14px;
    border: 2px solid var(--brown);
    box-shadow: 2px 2px 0 var(--shadow);
    background: var(--lav);
    display: block;
  }
  .brand h1 {
    margin: 0;
    font-size: 21px;
    line-height: 1.1;
    font-weight: 800;
    letter-spacing: .01em;
    color: var(--brown);
  }
  .brand .tagline {
    margin-top: 3px;
    font-size: 11px;
    letter-spacing: .09em;
    text-transform: uppercase;
    color: var(--ink-soft);
    font-weight: 700;
  }
  .top-right {
    margin-left: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  #uid { display: none; }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 700;
    border: 2px solid #9bc8b9;
    background: #e9f5ef;
    color: var(--teal);
    box-shadow: 2px 2px 0 rgba(94, 74, 50, .13);
  }
  .pill.uid {
    border-color: #d8c6a4;
    background: #fff6e3;
    color: var(--ink-soft);
  }
  .pill.err {
    border-color: #e4a69b;
    background: #fdeae5;
    color: #a04433;
  }
  .pill .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
    box-shadow: 0 0 0 3px rgba(37, 105, 92, .13);
  }
  .postcard {
    display: none;
    height: 76px;
    border: 2px solid var(--brown);
    border-radius: 12px;
    object-fit: cover;
    box-shadow: 3px 3px 0 var(--shadow);
    transform: rotate(1.1deg);
    background: var(--paper-3);
  }
  main {
    max-width: 1460px;
    margin: 0 auto;
    padding: 18px 20px 32px;
    display: grid;
    grid-template-columns: 148px minmax(360px, 560px) minmax(0, 1fr);
    gap: 18px;
    align-items: start;
  }
  .page-nav {
    position: sticky;
    top: 14px;
    background: var(--paper-2);
    border: 2px solid var(--brown);
    border-radius: 18px;
    box-shadow: 4px 4px 0 var(--shadow);
    padding: 10px 8px 12px;
  }
  .nav-group + .nav-group { margin-top: 10px; padding-top: 8px; border-top: 1px dashed #cdb992; }
  .nav-group-title {
    padding: 2px 8px 4px;
    font-size: 10.5px;
    font-weight: 800;
    letter-spacing: .06em;
    color: var(--ink-soft);
  }
  .nav-item {
    display: block;
    width: 100%;
    margin-top: 2px;
    padding: 6px 8px 6px 10px;
    border: 0;
    border-left: 3px solid transparent;
    border-radius: 8px;
    background: transparent;
    color: var(--ink);
    font: inherit;
    font-size: 12.5px;
    font-weight: 700;
    text-align: left;
    cursor: pointer;
  }
  .nav-item:hover { background: var(--paper-3); }
  .nav-item.active { background: #f7e3c3; border-left-color: #c86a2a; color: var(--brown); }
  .page-panel { display: none; }
  .page-panel.active { display: block; }
  .col { min-width: 0; }
  .card {
    background: var(--paper-2);
    border: 2px solid var(--brown);
    border-radius: 20px;
    padding: 14px 16px 15px;
    box-shadow: 4px 4px 0 var(--shadow);
  }
  .card + .card { margin-top: 18px; }
  .card-head {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 11px;
  }
  .card-head img {
    width: 36px;
    height: 36px;
    border-radius: 11px;
    border: 2px solid var(--brown);
    box-shadow: 2px 2px 0 var(--shadow);
    background: var(--paper-3);
    flex: none;
  }
  .card-head h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 800;
    letter-spacing: .02em;
    color: var(--brown);
  }
  .card-head .sub { margin-left: auto; }
  .sub {
    font-size: 11.5px;
    color: var(--ink-soft);
    line-height: 1.4;
    word-break: break-word;
  }
  .empty { color: #9b886c; font-size: 12px; padding: 10px 0; text-align: center; }
  .err { color: #b04b36; }
  .radar-shell {
    background: #173c3a;
    border: 2px solid var(--brown);
    border-radius: 16px;
    padding: 7px;
    box-shadow: inset 0 0 0 2px rgba(143, 208, 196, .18);
  }
  #radar {
    display: block;
    width: 100%;
    max-width: 460px;
    aspect-ratio: 1;
    margin: 0 auto;
    border-radius: 11px;
    background: #173c3a;
  }
  .radar-note { margin-top: 8px; text-align: center; }
  .capture-scroll { max-height: 520px; }
  .cap-badge {
    display: inline-block;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 800;
    white-space: nowrap;
  }
  .cap-ok { color: #1f5f52; background: #d9f0e6; border: 1px solid #a5d8c5; }
  .cap-fail { color: #8d3320; background: #f8ddd4; border: 1px solid #e6b3a2; }
  .cap-new { color: #1f4f8d; background: #e7f1ff; border: 1px solid #a9c9ee; }
  .cap-king { color: #7a4b00; background: #fff0c2; border: 1px solid #e5c46b; }
  .cap-line { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .cap-icon {
    width: 26px;
    height: 26px;
    object-fit: contain;
    flex: none;
    image-rendering: auto;
  }
  .cap-text { font-weight: 600; }
  .cap-shiny {
    color: #e6ad00;
    text-shadow: 0 0 5px rgba(255, 216, 64, .85), 0 0 12px rgba(255, 200, 0, .45);
    animation: cap-glitter 1.6s ease-in-out infinite alternate;
  }
  @keyframes cap-glitter {
    from { filter: brightness(1); }
    to { filter: brightness(1.35); }
  }
  .inline-icon {
    width: 22px;
    height: 22px;
    object-fit: contain;
    vertical-align: -6px;
    margin: 0 3px;
  }
  .tool {
    background: #fcf5e7;
    border: 2px solid #e0cfaf;
    border-radius: 15px;
    padding: 10px 12px 11px;
  }
  .tool + .tool { margin-top: 10px; }
  .tool-head { display: flex; align-items: center; gap: 10px; }
  .tool-head img {
    width: 42px;
    height: 42px;
    border-radius: 12px;
    border: 2px solid var(--brown);
    box-shadow: 2px 2px 0 var(--shadow);
    background: var(--paper-3);
    flex: none;
  }
  .tool-title { flex: 1; min-width: 0; }
  .tool-title strong {
    display: block;
    font-size: 13.5px;
    font-weight: 800;
    color: var(--brown);
  }
  .tool-title span {
    display: block;
    font-size: 11px;
    color: var(--ink-soft);
    line-height: 1.3;
    margin-top: 1px;
  }
  .tool-title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .tool-title .tool-title-row strong { display: inline; }
.tool-help { display: inline-flex; align-items: center; justify-content: center; width: 15px; height: 15px; margin-left: 5px; border-radius: 50%; border: 1px solid #b9a98c; color: #8c7a5b; font-size: 11px; line-height: 1; cursor: help; vertical-align: middle; user-select: none; flex: none; }
.tool-help:hover { border-color: #c86a2a; color: #c86a2a; }
.tool-title .tool-title-row .tool-help, .tool-title > .tool-help { display: inline-flex; margin-top: 0; font-size: 10px; color: #8c7a5b; white-space: nowrap; }
.tool-title > strong { display: inline; }
.card-head .group-help { display: inline-flex; margin-left: 8px; vertical-align: middle; }
#page-collect .tool { padding: 6px 10px 7px; border-width: 1.5px; border-radius: 12px; }
#page-collect .tool + .tool { margin-top: 6px; }
#page-collect .tool-head { gap: 8px; }
#page-collect .tool-head img { width: 32px; height: 32px; border-radius: 9px; border-width: 1.5px; }
#page-collect .tool .row { margin-top: 5px; gap: 4px 8px; }
#page-collect .tool > .sub { margin-top: 4px; line-height: 1.3; }
  .tool-title .tool-live {
    display: inline-flex;
    align-items: center;
    margin-top: 0;
    padding: 1px 8px;
    border: 1.5px solid #e0cfaf;
    border-radius: 999px;
    background: #fff1cf;
    color: var(--brown);
    font-size: 10.5px;
    font-weight: 800;
    line-height: 1.55;
    white-space: nowrap;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 9px;
  }
  .field {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    font-weight: 700;
    color: var(--ink-soft);
  }
  .chk {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11.5px;
    font-weight: 700;
    color: var(--ink-soft);
    background: #fffdf6;
    border: 2px solid #d4c19c;
    border-radius: 10px;
    padding: 4px 8px;
    cursor: pointer;
  }
  .chk input { margin: 0; }
  input[type=number], select {
    background: #fffdf6;
    color: var(--ink);
    border: 2px solid #d4c19c;
    border-radius: 10px;
    padding: 5px 8px;
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    outline: none;
  }
  input[type=number] { width: 86px; }
  select { max-width: 170px; }
  input[type=number]:focus, select:focus {
    border-color: #8a7357;
    box-shadow: 0 0 0 3px rgba(143, 208, 196, .38);
  }
  .btn {
    background: var(--mint);
    color: #1f3f39;
    border: 2px solid var(--brown);
    border-radius: 12px;
    padding: 6px 12px;
    font: inherit;
    font-size: 12px;
    font-weight: 800;
    cursor: pointer;
    box-shadow: 0 3px 0 #b7a27b;
    transition: transform .08s ease, box-shadow .08s ease, filter .08s ease;
  }
  .btn:hover { filter: brightness(1.04); }
  .btn:active { transform: translateY(2px); box-shadow: 0 1px 0 #b7a27b; }
  .btn.coral { background: var(--coral); color: #4b2a22; }
  .btn.cream { background: #fff1cf; color: var(--brown); }
  .btn.on { background: #8fc47a; color: #24351c; }
  .switch {
    position: relative;
    width: 46px;
    height: 25px;
    flex: none;
    display: inline-block;
  }
  .switch input { opacity: 0; width: 0; height: 0; position: absolute; }
  .slider {
    position: absolute;
    inset: 0;
    background: #e3d3b0;
    border: 2px solid #b9a57f;
    border-radius: 999px;
    cursor: pointer;
    transition: .15s;
    box-shadow: inset 0 2px 0 rgba(94, 74, 50, .08);
  }
  .slider:before {
    content: '';
    position: absolute;
    width: 17px;
    height: 17px;
    left: 2px;
    top: 2px;
    background: #fffaf0;
    border-radius: 50%;
    box-shadow: 1px 1px 0 #b7a27b;
    transition: .15s;
  }
  .switch input:checked + .slider { background: var(--mint); border-color: #5e8f85; }
  .switch input:checked + .slider:before { transform: translateX(21px); }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .stat {
    background: #f7edd9;
    border: 2px solid #e2d1b0;
    border-radius: 13px;
    padding: 8px 10px;
    min-width: 0;
  }
  .stat .k {
    font-size: 10px;
    letter-spacing: .06em;
    text-transform: uppercase;
    color: #8d7a63;
    font-weight: 700;
  }
  .stat .v {
    font-size: 17px;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
    color: var(--brown);
    overflow-wrap: anywhere;
  }
  .stat .v.on { color: var(--teal); }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td {
    text-align: left;
    padding: 5px 7px;
    vertical-align: top;
  }
  th {
    color: #8d7a63;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: .06em;
    font-weight: 800;
    border-bottom: 2px solid #e1d0ae;
    position: sticky;
    top: 0;
    background: var(--paper-2);
    z-index: 1;
  }
  td { border-bottom: 1px dashed #e5d7bc; color: var(--ink); }
  tbody tr:hover td { background: #fbf1dd; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  code {
    color: #7a4f35;
    background: #f3e6cc;
    border: 1px solid #e0cfae;
    border-radius: 6px;
    padding: 1px 6px;
    font-size: 11px;
  }
  .frames, .scroll { overflow: auto; scrollbar-color: #cdb992 transparent; }
  .frames { max-height: 40vh; font-family: "Cascadia Mono", Consolas, monospace; font-size: 11px; }
  .scroll { max-height: 44vh; }
  .scroll.short { max-height: 22vh; }
  .ft-list { overflow: visible; }
  .ft-list table { width: 100%; }
  .kind-fish { color: #2f879b; font-weight: 700; }
  .kind-insect { color: #b27812; font-weight: 700; }
  .kind-shore { color: #c2623a; font-weight: 700; }
  .kind-shell { color: #6d61b8; font-weight: 700; }
.kind-archpor { color: #25695c; font-weight: 700; }
.rarity-1 { color: #8a7a66; font-weight: 700; }
.rarity-2 { color: #7a5bc7; font-weight: 700; }
.rarity-3 { color: #c79316; font-weight: 700; }
.size-star { color: #2f6f73; font-weight: 700; }
.btn.row-btn { padding: 3px 8px; font-size: 12px; border-radius: 7px; width: auto; }
  @media (max-width: 1180px) {
    main { grid-template-columns: 148px minmax(0, 1fr); }
    .focus-col { grid-column: 1 / -1; }
  }
  @media (max-width: 980px) {
    main { grid-template-columns: 1fr; }
    .focus-col { grid-column: auto; }
    .page-nav { position: static; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px 10px; }
    .nav-group + .nav-group { margin-top: 0; padding-top: 0; border-top: 0; }
    .postcard { display: none; }
    .top-right { margin-left: 0; }
  }
  @media (max-width: 560px) {
    .topbar, main { padding-left: 12px; padding-right: 12px; }
    .brand h1 { font-size: 18px; }
    .grid { grid-template-columns: 1fr 1fr; }
  }
.cap-shiny-badge { background: #fae8ff; color: #c026d3; border: 1px solid #f5d0fe; }


  .topbar { align-items: stretch; }
  .top-refresh { margin-left: auto; flex: 1 1 480px; max-width: 860px; min-width: 300px; box-sizing: border-box; background: var(--paper-2); border: 2px solid var(--brown); border-radius: 18px; padding: 8px 14px 9px; box-shadow: 4px 4px 0 var(--shadow); display: flex; flex-direction: column; justify-content: center; }
  main.radar-wide { grid-template-columns: 148px minmax(0, 1fr); }
  @media (max-width: 980px) { main.radar-wide { grid-template-columns: 1fr; } .top-refresh { flex: 1 1 100%; margin-left: 0; } }
  .radar-chips { display: flex; flex-wrap: wrap; gap: 4px; }
  .radar-chip { padding: 3px 10px; border: 1px solid #d4c19c; border-radius: 999px; background: #fffdf6; color: #6b5a45; font: inherit; font-size: 12px; cursor: pointer; }
  .radar-chip.on { background: #c86a2a; border-color: #c86a2a; color: #fff; font-weight: 700; }
  .radar-stats { display: flex; align-items: center; gap: 8px; margin: 6px 0; flex-wrap: wrap; }
  .radar-stat { flex: 0 0 auto; background: var(--paper-3); border: 1px solid #dccbae; border-radius: 999px; padding: 3px 10px; display: flex; flex-direction: row; align-items: baseline; gap: 6px; cursor: default; user-select: none; }
  .radar-stat strong { font-size: 13px; color: var(--brown); font-family: Consolas, monospace; }
  .radar-stat span { font-size: 11px; color: var(--ink-soft); }
  .radar-sel-wrap { background: var(--paper-3); border: 1px solid #dccbae; border-radius: 10px; padding: 5px 10px; margin: 6px 0; }
  .radar-detail-body { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; }
  .radar-detail-title { font-size: 13px; font-weight: 800; color: var(--brown); }
  .radar-inline-kv { font-size: 11.5px; white-space: nowrap; }
  .radar-inline-kv span { color: var(--ink-soft); margin-right: 3px; }
  .radar-canvas { width: 100%; height: 560px; display: block; border-radius: 14px; background: #faf5eb; border: 1px solid #dccbae; cursor: grab; touch-action: none; }
  .radar-list-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 10px; font-size: 12px; color: var(--ink-soft); }
  .radar-table-wrap { margin-top: 5px; border: 1px solid #e3d3b8; border-radius: 10px; overflow: auto; max-height: 300px; background: #fffdf6; }
  .radar-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12px; }
  .radar-table th { position: sticky; top: 0; background: #f5ecdc; color: var(--ink-soft); font-weight: 600; text-align: left; padding: 5px 8px; border-bottom: 1px solid #e3d3b8; font-size: 11.5px; z-index: 1; }
  .radar-table td { padding: 4px 8px; border-bottom: 1px solid #f2e8d5; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; height: 26px; box-sizing: border-box; vertical-align: middle; }
  .radar-table th.num, .radar-table td.num { text-align: right; font-family: Consolas, monospace; }
  .radar-table tbody tr:hover { background: #f9f1e3; }
  .radar-table tbody tr.sel { background: #fbead3; }
  .radar-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; margin-right: 5px; vertical-align: 1px; }
  .radar-foot { display: flex; flex-wrap: wrap; gap: 4px 18px; font-size: 11.5px; color: var(--ink-soft); margin-top: 6px; min-height: 16px; }
</style>
<body>
<header class='topbar'>
  <div class='brand'>
    <img src='/ui/menu-planet.webp' alt=''>
    <div>
      <h1>星布谷地</h1>
      <div class='tagline'>本地中继 · 实时封包雷达</div>
    </div>
  </div>
  <div class='top-right'>
    <span class='pill' id='conn'><span class='dot'></span><span id='connText'>连接中...</span></span>
    <span class='pill uid' id='uid'>UID -</span>
    <img class='postcard' src='/ui/x-starry.webp' alt=''>
  </div>
  <div class='top-refresh' aria-label='自动刷新场景'>
    <div class='card-head' style='margin-bottom:6px'>
      <img src='/ui/app-season.webp' alt='' style='width:28px;height:28px'>
      <h2 style='font-size:14px'>自动刷新场景</h2>
      <label class='switch' style='margin-left:auto'><input type='checkbox' id='autoRefresh'><span class='slider'></span></label>
    </div>
    <div class='row' style='gap:8px;flex-wrap:wrap;align-items:center'>
      <label class='field' style='font-size:12px'>模式
        <select id='refreshMode' style='padding:4px 6px;font-size:12px;max-width:158px'><option value='resync'>原地重同步同一场景</option><option value='switch'>10030 场景往返</option></select>
      </label>
      <label class='field' style='font-size:12px'>空场
        <input type='number' id='refreshDelay' min='500' max='15000' step='100' value='2000' style='width:66px;padding:4px 5px;font-size:12px'> ms
      </label>
    </div>
    <div class='row' style='gap:6px;flex-wrap:wrap;margin-top:6px'>
      <button class='btn row-btn' id='refreshNow' type='button'>立即刷新场景</button>
      <button class='btn coral row-btn' id='resyncNow' type='button'>立即重同步</button>
    </div>
    <div class='sub' id='autoRefreshState' style='margin-top:5px;font-size:11.5px'>已关闭</div>
  </div>
</header>
<div id='multiGuardBanner' style='display:none;margin:10px 16px 0;padding:14px 18px;border-radius:10px;border:2px solid #e5484d;background:rgba(229,72,77,0.12)'>
  <div style='display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px'>
    <strong id='multiGuardBannerTitle' style='font-size:15px;color:#ff4d4f'>多人同岛保护</strong>
    <label style='display:inline-flex;align-items:center;gap:6px;font-size:12px'>
      <input type='checkbox' id='multiGuardEnabledToggle' checked> <span>启用多人同岛自动保护</span>
    </label>
  </div>
  <div class='sub' id='multiGuardBannerDesc' style='margin-top:6px;line-height:1.6'></div>
  <div class='row' style='margin-top:10px;gap:10px;flex-wrap:wrap'>
    <button class='btn' id='multiGuardResumeBtn' type='button'>⚠️ 恢复自动化（需确认风险）</button>
    <button class='btn' id='multiGuardStopBtn' type='button'>立即关闭所有自动化</button>
  </div>
</div>
<div id='multiGuardModal' style='display:none;position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.6);align-items:center;justify-content:center'>
  <div class='card' style='max-width:480px;margin:20px;padding:20px;border:2px solid #e5484d'>
    <h3 style='margin:0 0 10px;color:#ff4d4f'>⚠️ 多人同岛开启自动化风险提示</h3>
    <div class='sub' id='multiGuardModalDesc' style='line-height:1.7'></div>
    <label style='display:flex;align-items:flex-start;gap:8px;margin:14px 0;font-size:13px;cursor:pointer'>
      <input type='checkbox' id='multiGuardRiskCheck'>
      <span>我已理解多人同岛使用自动化可能导致封号/被举报/被强制下线的风险，自愿承担开启后果</span>
    </label>
    <div class='row' style='gap:10px;justify-content:flex-end'>
      <button class='btn' id='multiGuardCancelBtn' type='button'>取消（保持关闭）</button>
      <button class='btn primary' id='multiGuardConfirmBtn' type='button' disabled>确认开启（自担风险）</button>
    </div>
  </div>
</div>
<main id='mainLayout'>
  <nav class='page-nav' id='pageNav' aria-label='功能页签'>
    <div class='nav-group'>
      <div class='nav-group-title'>自动化</div>
      <button class='nav-item active' id='nav-collect' type='button'>采集</button>
      <button class='nav-item' id='nav-routes' type='button' style='display:none'>路线</button>
      <button class='nav-item' id='nav-cook' type='button'>烹饪</button>
      <button class='nav-item' id='nav-bag' type='button'>背包与礼物</button>
      <button class='nav-item' id='nav-daily' type='button'>NPC与每日</button>
    </div>
    <div class='nav-group'>
      <div class='nav-group-title'>角色</div>
      <button class='nav-item' id='nav-move' type='button'>移动与传送</button>
      <button class='nav-item' id='nav-outfit' type='button' style='display:none'>换装</button>
      <button class='nav-item' id='nav-qol' type='button'>便捷工具</button>
    </div>
    <div class='nav-group'>
      <div class='nav-group-title'>世界</div>
      <button class='nav-item' id='nav-esp' type='button'>生物雷达</button>
      <button class='nav-item' id='nav-camera' type='button' style='display:none'>镜头与世界</button>
      <button class='nav-item' id='nav-building' type='button' style='display:none'>建造</button>
    </div>
    <div class='nav-group'>
      <div class='nav-group-title'>系统</div>
      <button class='nav-item' id='nav-settings' type='button'>系统设置</button>
      <button class='nav-item' id='nav-debug' type='button'>调试模式</button>
    </div>
  </nav>
  <div class='col page-panels' id='pagePanels'>
    <div class='page-panel active' id='page-collect' data-page='collect'>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-creature.webp' alt=''>
          <h2>无需瞬移 · 消耗体力</h2><span class='tool-help group-help' title='钓鱼/捕虫/赶海 · 捕捉飞流星'>?</span>
        </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-creature.webp' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>自动捕捉</strong><span class='tool-help' title='按所选优先级流水线捕捉附近生物，自动探测服务端允许的最高频率'>?</span><span class='tool-live' id='autoCaptureLive'>场上生物 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='autoCapture'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>起始间隔 (ms)
            <input type='number' id='autoInterval' min='0' max='1500' step='5' value='0'>
          </label>
          <label class='field'>流水线并发
            <input type='number' id='autoDepth' min='1' max='3' step='1' value='2'>
          </label>
          <label class='field'>捕捉优先级
            <select id='autoPriority'>
              <option value='nearest'>距离最近</option>
              <option value='fishking'>优先金边鱼影</option>
              <option value='shiny'>优先焕彩</option>
              <option value='rarest'>稀有度优先</option>
              <option value='unseen'>新物种优先</option>
            </select>
          </label>
          <label class='field' style='flex-direction:row;align-items:center;gap:8px'>
            <input type='checkbox' id='autoSkipCommon'> <span>跳过普通品质</span>
          </label>
        </div>
        <div class='row' style='flex-wrap:wrap;gap:12px'>
          <label class='field' style='flex-direction:row;align-items:center;gap:5px'><input type='checkbox' id='autoSkipShiny'> <span>不抓焕彩(保留)</span></label>
          <label class='field' style='flex-direction:row;align-items:center;gap:5px'><input type='checkbox' id='autoOnlyShiny'> <span>只抓焕彩</span></label>
          <label class='field' style='flex-direction:row;align-items:center;gap:5px'><input type='checkbox' id='autoToolMatch' checked> <span>匹配工具参数(免模板)</span></label>
          <label class='field' style='flex-direction:row;align-items:center;gap:5px'><input type='checkbox' id='autoEquipTool'> <span>自动切工具(122)</span></label>
        </div>
        <div class='sub' id='autoCaptureState'>已关闭</div>
        <div class='row' style='flex-wrap:wrap;gap:10px;align-items:center;margin-top:6px'>
          <label class='field' style='flex-direction:row;align-items:center;gap:4px'><input type='checkbox' id='soundShinyEnabled'> <span>焕彩出现时响铃</span></label>
          <button class='btn cream' id='soundTestBtn' type='button'>试听</button>
        </div>
        <div class='sub' id='soundAlertState'>提示音默认关闭（首次快照只登记不响）</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-automation.png' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>捕捉飞流星</strong><span class='tool-help' title='飞流星 = 捕虫网捕捉（网 236，等价捕捉昆虫）'>?</span><span class='tool-live' id='starFlyingLive'>场上飞流星 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='starCatchFlying'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>搜索半径 (米，最大 500)
            <input type='number' id='starCatchRangeM' min='1' max='500' step='1' value='120' style='width:90px'>
          </label>
        </div>
        <div class='sub' id='starFlyingStateText'>已关闭</div>
      </div>
      </section>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-automation.png' alt=''>
          <h2>需要瞬移 · 消耗体力</h2><span class='tool-help group-help' title='砍树/挖矿 · 花卉浇水'>?</span>
        </div>
      <div class='row' style='flex-wrap:wrap;gap:10px 16px;align-items:center;padding:6px 10px;background:#f7f0df;border-radius:8px;margin:4px 0 10px;font-size:12.5px'>
        <strong style='font-size:12px'>本组统一设定</strong>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px' title='自动搜寻远处目标并瞬移寻址的半径（默认抄自 Photon seek_radius=120m）'>搜索半径
          <input type='number' id='grpStaminaRangeM' min='5' max='500' step='5' value='120' style='width:66px'> 米</label>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px' title='在该距离内原地直接作业、不再瞬移靠近的半径（默认 4m，参考 Photon 静默采集 silent_range=4m）'>原地作业半径
          <input type='number' id='grpStaminaNearM' min='1' max='30' step='0.5' value='4' style='width:62px'> 米</label>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px' title='统一控制本组功能的自动瞬移寻址；关闭后只处理原地作业半径内的目标'>自动瞬移
          <input type='checkbox' id='grpStaminaTeleport' checked></label>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px' title='开启后掉落物优先合并为一个 cmd 990 包批量拾取（最多 6 个），分项不再重复设置'>合并批量拾取
          <input type='checkbox' id='grpStaminaBatch990' checked></label>
        <span class='sub' style='font-size:11px'>（统一作用于本组分项，默认 120 / 6.5m）</span>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-island.webp' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>自动砍树</strong><span class='tool-help' title='自动瞬移到目标旁采集（站距 2m、就位 350ms），6.5m 内就近原地砍；自动拾取木材，结束还原位置'>?</span><span class='tool-live' id='chopLive'>场上树木 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='chopEnabled'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>每棵最大刀数
            <input type='number' id='chopMaxHits' min='1' max='30' step='1' value='4'>
          </label>
        </div>
        <details id='chopSpeciesDetails' style='margin:4px 0;font-size:12.5px'><summary style='cursor:pointer'>树种筛选（不勾=砍全部树种；勾选后只砍选中树种）<span class='sub' id='chopSpeciesCount'></span></summary>
          <div id='chopSpeciesBox' style='max-height:140px;overflow:auto;padding:6px;background:#fffdf6;border-radius:6px;margin-top:4px'></div>
        </details>
        <div class='sub' id='chopState'>空闲</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-travel.png' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>自动挖矿</strong><span class='tool-help' title='普通矿点（不含陨星矿）· 镐斧挥击 cmd 125，自动瞬移靠近与就近直采，耗体力，结束还原位置'>?</span><span class='tool-live' id='mineLive'>场上矿点 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='mineEnabled'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>最多矿点 (0=全部)
            <input type='number' id='mineMaxOres' min='0' max='10000' step='1' value='0'>
          </label>
          <label class='field'>每处最大刀数
            <input type='number' id='mineMaxHits' min='1' max='30' step='1' value='6'>
          </label>
        </div>
        <div class='sub' id='mineState'>空闲</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-island.webp' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>自动浇水</strong><span class='tool-help' title='绑定自动瞬移到花旁批量浇水，浇完空闲回原位；自动摘花已拆到下方「需要瞬移 · 不消耗体力」独立卡（不耗体力）'>?</span><span class='tool-live' id='autoWaterLive'>可浇水 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='autoWater'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>每轮最多
            <input type='number' id='autoWaterBatch' min='1' max='6' step='1' value='6' style='width:66px'>
          </label>
          <label class='field'>间隔 (ms)
            <input type='number' id='autoWaterIntervalMs' min='120' max='5000' step='10' value='350' style='width:80px'>
          </label>
        </div>
        <div class='row'>
        </div>
        <details id='waterSpeciesDetails' style='margin:4px 0;font-size:12.5px'><summary style='cursor:pointer'>花株筛选（不勾=浇全部花株；勾选后只浇选中花株）<span class='sub' id='waterSpeciesCount'></span></summary>
          <div id='waterSpeciesBox' style='max-height:140px;overflow:auto;padding:6px;background:#fffdf6;border-radius:6px;margin-top:4px'></div>
        </details>
        <div class='sub' id='autoWaterState'>已关闭</div>
      </div>
      </section>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-island.webp' alt=''>
          <h2>需要瞬移 · 不消耗体力</h2><span class='tool-help group-help' title='摘花 · 摇果树 · 挖陨星矿 · 拾贝壳/珊瑚 · 捡蘑菇/除草 · 杂项掉落 · 捕捉漂流星'>?</span>
        </div>
      <div class='row' style='flex-wrap:wrap;gap:10px 16px;align-items:center;padding:6px 10px;background:#f7f0df;border-radius:8px;margin:4px 0 10px;font-size:12.5px'>
        <strong style='font-size:12px'>本组统一设定</strong>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px' title='自动搜寻远处目标并瞬移寻址的半径（默认抄自 Photon seek_radius=120m）'>搜索半径
          <input type='number' id='grpNoStaminaRangeM' min='5' max='500' step='5' value='120' style='width:66px'> 米</label>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px' title='在该距离内原地直接作业、不再瞬移靠近的半径（默认 4m，参考 Photon 静默采集 silent_range=4m）'>原地作业半径
          <input type='number' id='grpNoStaminaNearM' min='1' max='30' step='0.5' value='4' style='width:62px'> 米</label>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px' title='统一控制本组功能的自动瞬移寻址；关闭后只处理原地作业半径内的目标'>自动瞬移
          <input type='checkbox' id='grpNoStaminaTeleport' checked></label>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px' title='开启后掉落物优先合并为一个 cmd 990 包批量拾取（最多 6 个），分项不再重复设置'>合并批量拾取
          <input type='checkbox' id='grpNoStaminaBatch990' checked></label>
        <span class='sub' style='font-size:11px'>（统一作用于本组分项，默认 120 / 6.5m）</span>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-island.webp' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>自动摘花</strong><span class='tool-help' title='独立功能（已从自动浇水拆出）· 不耗体力：2614+992 花交互 → 单发 125 / 小簇 990 拾取，按 987 确认；自动瞬移并还原原位'>?</span><span class='tool-live' id='flowerPickLive'>可摘花 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='flowerPickEnabled'><span class='slider'></span></label>
        </div>
        <div class='row'>
        </div>
        <div class='row' style='gap:12px;flex-wrap:wrap'>
          <label class='field' style='flex-direction:row;align-items:center;gap:6px'><input type='checkbox' id='flowerPickSkipHybrid' checked> <span>不摘杂交花（蓝/紫/金品质）</span></label>
        </div>
        <div class='sub' id='flowerPickStateText'>已关闭</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-automation.png' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>自动摇树</strong><span class='tool-help' title='参考 Photon 摇果树：优先只摇有果实的树（tree_info 可摇落物 &gt; 0）· 992(tag 1017968191) + 125(f11=3) 摇晃产果，不耗体力'>?</span><span class='tool-live' id='shakeTreeLive'>可摇果树 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='shakeTreeEnabled'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>每棵摇击次数
            <input type='number' id='shakeTreeSwings' min='1' max='10' step='1' value='3' style='width:56px'>
          </label>
        </div>
        <div class='row' style='gap:12px;flex-wrap:wrap'>
          <label class='field' style='flex-direction:row;align-items:center;gap:6px'><input type='checkbox' id='shakeTreePickDrops' checked> <span>摇完顺手用 943 捡起掉落果实</span></label>
          <label class='field' style='flex-direction:row;align-items:center;gap:6px' title='默认只摇树模型上还有可见果子的树（必掉、掉光即停）；勾选后才额外去摇槽位已空的树碰低概率掉落'><input type='checkbox' id='shakeTreeIncludeEmpty'> <span>连空槽树也摇（碰运气）</span></label>
        </div>
        <div class='sub' id='shakeTreeStateText'>已关闭</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-travel.png' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>自动挖陨星矿</strong><span class='tool-help' title='陨星矿土包 10202（Dirt Mound）· 铲子挖坑 cmd 914 SceneDigPitReq → 915，自动瞬移靠近并还原，不耗体力；与普通挖矿独立'>?</span><span class='tool-live' id='meteoriteLive'>场上陨星矿 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='meteoriteEnabled'><span class='slider'></span></label>
        </div>
        <div class='row'>
        </div>
        <div class='row'><label class='field' style='flex-direction:row;align-items:center;gap:6px' title='挖完土包后，就近对新挖出的 10201 土坑再发铲子协议 cmd 914 填平（协议候选，若被拒会计入填坑失败并显示服务端 retcode，绝不调用消耗物品的 912）'><input type='checkbox' id='meteoriteFillPit'> <span>自动填坑（挖完就近对 10201 土坑发 914 填平）</span></label></div>
        <div class='sub' id='meteoriteState'>空闲</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-automation.png' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>贝壳与珊瑚采集</strong><span class='tool-help' title='贝壳 42014–42016 / 碎贝壳 30050 · 珊瑚枝 42017–42018 · 943 拾取，可选钳子抓海岸生物'>?</span><span class='tool-live' id='shellLive'>场上贝壳 0 · 珊瑚 0 · 海岸生物 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='shellGatherEnabled'><span class='slider'></span></label>
        </div>
        <div class='row' style='flex-direction:column;align-items:flex-start;gap:6px'>
          <label style='display:inline-flex;align-items:center;gap:8px;font-size:13px'>
            <input type='checkbox' id='shellGatherShells' checked> <span>采贝壳</span>
            <input type='checkbox' id='shellGatherCorals' checked style='margin-left:12px'> <span>采珊瑚枝</span>
          </label>
          <label style='display:inline-flex;align-items:center;gap:8px;font-size:13px'>
            <input type='checkbox' id='shellGatherCatchSea'> <span>赶海钳模式（贝壳/珊瑚仍用 943 拾取；另用钳子抓附近刷出的海岸生物，耗体力）</span>
          </label>
        </div>
        <div class='sub' id='shellGatherStateText'>已关闭</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-automation.png' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>蘑菇与杂草</strong><span class='tool-help' title='5 种蘑菇 + 杂草 · 直接 943 / 合并 990 拾取（无需 992 前缀），自动瞬移靠近'>?</span><span class='tool-live' id='mushroomLive'>场上蘑菇 0 · 杂草 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='mushroomEnabled'><span class='slider'></span></label>
        </div>
        <div class='row' style='flex-direction:column;align-items:flex-start;gap:6px'>
          <label style='display:inline-flex;align-items:center;gap:8px;font-size:13px'>
            <input type='checkbox' id='mushroomIncMush' checked> <span>采蘑菇</span>
            <input type='checkbox' id='mushroomIncWeed' checked style='margin-left:12px'> <span>采杂草</span>
          </label>
        </div>
        <div class='sub' id='mushroomStateText'>已关闭</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-automation.png' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>杂项掉落拾取</strong><span class='tool-help' title='参考 Photon loot_on：独立掉落循环，清理砍树残余木材/矿物等地面掉落'>?</span><span class='tool-live' id='lootLive'>场上掉落 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='lootEnabled'><span class='slider'></span></label>
        </div>
        <div class='row' style='flex-direction:column;align-items:flex-start;gap:6px'>
          <label style='display:inline-flex;align-items:center;gap:8px;font-size:13px'>
            <input type='checkbox' id='lootIgnoreDropped' checked> <span>跳过玩家丢弃的物品（天然木材/矿物掉落不受影响）</span>
          </label>
          <label class='field'>掉落关键字（逗号分隔，留空全捡）
            <input type='text' id='lootFilterText' placeholder='如：碎木,原木,竹子' style='width:200px;font-size:12px'>
          </label>
        </div>
        <div class='sub' id='lootStateText'>已关闭</div>
      </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-automation.png' alt=''>
          <div class='tool-title'>
            <div class='tool-title-row'><strong>拾取漂流星</strong><span class='tool-help' title='漂流星 = 地面拾取（0x03af，等价拾取贝壳、珊瑚）'>?</span><span class='tool-live' id='starDriftingLive'>场上漂流星 0</span></div>
          </div>
          <label class='switch'><input type='checkbox' id='starPickDrifting'><span class='slider'></span></label>
        </div>
        <div class='row' style='flex-direction:column;align-items:flex-start;gap:6px'>
        </div>
        <div class='sub' id='starDriftingStateText'>已关闭</div>
      </div>
      </section>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-island.webp' alt=''>
          <h2>季节活动采集</h2>
        </div>
        <div class='tool'>
          <div class='tool-head'>
            <img src='/ui/app-automation.png' alt=''>
            <div class='tool-title'>
              <div class='tool-title-row'><strong>扫除雪堆</strong><span class='tool-help' title='雪堆 30269–30272（Snow Mound）· cmd 4325 交互，领取雪晶 30299 等季节奖励'>?</span><span class='tool-live' id='snowdriftLive'>场上雪堆 0</span></div>
            </div>
            <label class='switch'><input type='checkbox' id='snowdriftEnabled'><span class='slider'></span></label>
          </div>
          <div class='row' style='flex-direction:column;align-items:flex-start;gap:6px'>
            <label class='field'>作用范围 (米，最大 500)
              <input type='number' id='snowdriftRangeM' min='1' max='500' step='1' value='120' style='width:80px'>
            </label>
            <label class='field'>就近范围 (米)
              <input type='number' id='snowdriftGatherRangeM' min='2' max='15' step='0.5' value='4' style='width:70px'>
            </label>
          </div>
          <div class='sub' id='snowdriftStateText'>已关闭</div>
        </div>
      </section>
    </div>
    <div class='page-panel' id='page-routes' data-page='routes'>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-guide.webp' alt=''>
          <h2>路线</h2>
        </div>
        <div class='sub'>Photon 的「路线」页用于自动寻路与步行路线录制；本工具当前没有对应功能卡片。</div>
      </section>
    </div>
    <div class='page-panel' id='page-cook' data-page='cook'>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-cook.webp' alt=''>
          <h2>烹饪</h2>
        </div>
      <div class='tool'>
        <div class='tool-head'>
          <img src='/ui/app-cook.webp' alt=''>
          <div class='tool-title'>
            <strong>自动烹饪</strong><span class='tool-help' title='扫描服务器下发的已学会菜谱并在其中选择，自动直连批量烹饪（3935）；下方也可按官方配方单锅下锅'>?</span>
          </div>
          <label class='switch'><input type='checkbox' id='autoCook'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>间隔 (ms)
            <input type='number' id='autoCookInterval' min='200' max='15000' step='100' value='1200'>
          </label>
          <label class='field' style='flex:1;min-width:210px'>已学会菜谱
            <select id='autoCookRecipe'></select>
          </label>
        </div>
        <div class='sub' id='autoCookState'>已关闭</div>
        <div style='margin-top:10px;padding-top:8px;border-top:1px dashed #cdb992'>
          <div class='sub' style='margin-bottom:6px'><strong>官方配方快捷烹饪</strong>（最小费用最大流凑料 · 单包最多 5 份 · 自动保护焕彩食材）</div>
          <div class='row' style='flex-wrap:wrap;gap:8px'>
            <label class='field' style='min-width:220px;flex:1'>官方菜谱
              <select id='cookOfficialRecipe'></select>
            </label>
            <label class='field'>份数(1-5)
              <input type='number' id='cookOfficialQty' min='1' max='5' step='1' value='1' style='width:64px'>
            </label>
          </div>
          <div class='row' style='flex-wrap:wrap;gap:10px;margin-top:4px'>
            <label class='field' style='flex-direction:row;align-items:center;gap:4px'><input type='checkbox' id='cookKeepRare'> <span>保护紫/金物种</span></label>
            <label class='field' style='flex-direction:row;align-items:center;gap:4px'><input type='checkbox' id='cookKeepStar3'> <span>保护3★食材</span></label>
            <label class='field' style='flex-direction:row;align-items:center;gap:4px'>保留ID
              <input type='text' id='cookKeepIds' placeholder='如 41008,41062' style='width:120px'>
            </label>
          </div>
          <div class='row' style='gap:8px;margin-top:6px'>
            <button class='btn cream' id='cookPreviewBtn' type='button'>算可做份数</button>
            <button class='btn primary' id='cookNowBtn' type='button'>立即做一锅</button>
          </div>
          <div class='sub' id='cookOfficialState' style='margin-top:4px'>官方配方加载中…</div>
        </div>
      </div>
      </section>
    </div>
    <div class='page-panel' id='page-bag' data-page='bag'>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-island.webp' alt=''>
        <h2>自动出售</h2><span class='tool-help group-help' title='出售背包中所有可出售的生物（鱼类/赶海与贝类/昆虫），每批最多 99 只；保留作物、料理与工具；包含焕彩个体'>?</span>
        <span class='sub' id='autoSellState'>就绪</span>
      </div>
      <div class='row'>
        <button class='btn coral' id='autoSellAllBtn'>一键出售生物（每批 99）</button>
      </div>
      <div class='row' style='align-items:center;gap:8px;flex-wrap:wrap'>
        <label style='display:inline-flex;align-items:center;gap:6px;font-size:13px'><input type='checkbox' id='autoSellPeriodic'> 定时自动出售，每</label>
        <select id='autoSellPeriodicHours' style='padding:4px 6px;border:2px solid #d4c19c;border-radius:8px;background:#fffdf6;color:var(--ink);font:inherit;font-size:13px'>
          <option value='1'>1</option><option value='2'>2</option><option value='3'>3</option><option value='4'>4</option><option value='5'>5</option>
          <option value='6'>6</option><option value='7'>7</option><option value='8'>8</option><option value='9'>9</option><option value='10'>10</option>
        </select>
        <span class='sub' style='margin:0'>小时一次</span>
      </div>
      <div class='sub' id='autoSellPeriodicState'></div>
      <div class='sub' id='autoSellDetail'></div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-island.webp' alt=''>
        <h2>锁定保护（防误吃/误煮/误卖）</h2><span class='tool-help group-help' title='本地清单持久保存。游戏内的背包锁定只存在客户端内存中、不随网络背包包下发（已在官方协议 1,949 命令/3,839 消息中核实无对应字段），因此这里使用本工具的本地独立锁定清单：锁定的物品 ID 或具体堆叠 GUID 不会被自动吃、自动煮、自动出售。清单保存在本地缓存，重启不丢。'>?</span>
      </div>
      <div class='row' style='margin-top:8px;flex-wrap:wrap;gap:8px;align-items:center'>
        <label class='field' style='flex:1;min-width:220px'>当前背包物品
          <select id='lockBagSelect'></select>
        </label>
      </div>
      <div class='row' style='margin-top:6px;flex-wrap:wrap;gap:6px'>
        <button class='btn' id='lockByCfgBtn' type='button'>锁此物品(整个ID)</button>
        <button class='btn cream' id='lockByGuidBtn' type='button'>只锁这一堆</button>
        <button class='btn cream' id='lockRefreshBtn' type='button'>刷新背包/清单</button>
        <button class='btn coral' id='lockClearAllBtn' type='button'>清空本地锁定</button>
      </div>
      <div class='row' style='margin-top:6px;gap:6px'>
        <input type='text' id='lockManualInput' placeholder='手动输入物品configId或堆叠GUID' style='flex:1'>
        <button class='btn' id='lockManualBtn' type='button'>按输入锁定</button>
      </div>
      <div class='sub' id='lockStateText' style='margin-top:8px'>尚未加载锁定清单</div>
    </section>
    </div>
    <div class='page-panel' id='page-daily' data-page='daily'>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-season.webp' alt=''>
        <h2>每日领奖</h2><span class='tool-help group-help' title='参考 Photon 的 12 个来源每日领奖：全部为直接命令实现，只发真实可构包，逐条核对回包，间隔 0.35s、模块间 1.2s；默认勾选全部模块。'>?</span>
        <span class='sub' id='dailyStateText'>就绪</span>
      </div>
      <div class='grid' style='margin-top:8px'>
          <div><label class='chk'><input type='checkbox' id='dly_act' checked> <span>活动中心</span></label><div class='sub' id='dly_hint_act'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_lomi' checked> <span>络米足迹</span></label><div class='sub' id='dly_hint_lomi'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_market' checked> <span>星空街市</span></label><div class='sub' id='dly_hint_market'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_chef' checked> <span>烹饪能力等级</span></label><div class='sub' id='dly_hint_chef'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_hab' checked> <span>星球建设</span></label><div class='sub' id='dly_hint_hab'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_wheel' checked> <span>好运转盘</span></label><div class='sub' id='dly_hint_wheel'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_codex' checked> <span>万象收藏</span></label><div class='sub' id='dly_hint_codex'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_mail' checked> <span>飞件箱</span></label><div class='sub' id='dly_hint_mail'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_season' checked> <span>赛季每日任务</span></label><div class='sub' id='dly_hint_season'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_tree' checked> <span>星球树</span></label><div class='sub' id='dly_hint_tree'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_express' checked> <span>星订单</span></label><div class='sub' id='dly_hint_express'></div></div>
          <div><label class='chk'><input type='checkbox' id='dly_stall' checked> <span>摊位收款</span></label><div class='sub' id='dly_hint_stall'></div></div>
      </div>
      <div class='row'>
        <button class='btn' id='dailyStartBtn'>一键领取所选</button>
        <button class='btn cream' id='dailyStopBtn'>停止</button>
      </div>
      <div class='sub' id='dailyResults' style='margin-top:8px'></div>
    </section>
    </div>
    <div class='page-panel' id='page-move' data-page='move'>
    <section class='card' id='realTpCard' style='margin-bottom:12px'>
      <div class='card-head'>
        <img src='/ui/app-travel.png' alt=''>
        <h2>真实传送</h2><span class='tool-help group-help' title='复刻 Photon 指定点传送。通过 s2c 位移通知让游戏客户端自己真实瞬移并用原生移动包汇报坐标（不依赖传送石）。每次传送会自动记录原位，可在「生物雷达」页点「返回原位」回跳。'>?</span>
      </div>
      <div class='row' style='flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px'>
        <button type='button' class='btn primary' id='tpQuestBtn'>传送至任务</button>
        <input type='text' id='tpSaveName' placeholder='点位名称（留空自动命名）' style='flex:1;min-width:130px;max-width:250px;padding:5px 10px;border:1px solid #d4c19c;border-radius:8px;font-size:12.5px;background:#fffdf6;color:var(--ink)'>
        <button type='button' class='btn' id='tpSaveBtn'>保存当前点</button>
        <button type='button' class='btn' id='tpRefreshListBtn'>刷新列表</button>
      </div>
      <div class='sub' id='tpRealNote' style='margin-top:6px'>传送至任务：按 Photon 逻辑找追踪任务的目标 NPC / 任务坐标点，落在目标旁 1.6m 站位；下方列表按距离排序。</div>
      <div class='row' style='gap:6px;align-items:center;margin-top:10px;flex-wrap:wrap'>
        <div class='radar-chips' id='tpKindTabs' style='gap:6px'>
          <button type='button' class='radar-chip on' id='tpTabSaved'>已保存</button>
          <button type='button' class='radar-chip' id='tpTabPlayers'>玩家</button>
          <button type='button' class='radar-chip' id='tpTabNpcs'>NPC</button>
        </div>
      </div>
      <div class='ft-list' style='margin-top:8px'>
        <table><thead><tr><th style='width:36%'>名称</th><th style='width:28%'>坐标 (x, z)</th><th class='num' style='width:14%'>距离</th><th style='width:22%'>操作</th></tr></thead><tbody id='realTpListBody'></tbody></table>
      </div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-travel.png' alt=''>
        <h2>官方传送石旅行</h2><span class='tool-help group-help' title='重放官方 902 传送包（非自由坐标瞬移）：在游戏内地图点击已解锁传送石传送一次会自动学习，重命名后可一键重放（同一点位有冷却）。'>?</span>
        <span class='sub' id='fastTravelCount'></span>
      </div>
      <div class='ft-list'>
        <table><thead><tr><th>名称</th><th class='num'>点位</th><th class='num'>场景</th><th class='num'>次数</th><th></th></tr></thead><tbody id='fastTravel'></tbody></table>
      </div>
      <div class='sub' id='fastTravelNote'></div>
    </section>
    </div>
    <div class='page-panel' id='page-outfit' data-page='outfit'>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-guide.webp' alt=''>
          <h2>换装</h2>
        </div>
        <div class='sub'>本工具当前未提供换装或保存穿搭槽位功能。</div>
      </section>
    </div>
    <div class='page-panel' id='page-qol' data-page='qol'>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-creature.webp' alt=''>
        <h2>每日捕获统计</h2><span class='tool-help group-help' title='记录雷达确认的捕获与 125 攻击次数，跨重启按天保留（存于本地 server/daily-stats.json，不上传）。'>?</span>
        <span class='sub' id='dailyStatDateText'>本地持久保存</span>
      </div>
      <div class='sub' id='dailyStatToday' style='margin-top:8px'>今日：加载中…</div>
      <div class='sub' id='dailyStatTotal' style='margin-top:4px'>累计：-</div>
      <div class='row' style='gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap'>
        <input type='date' id='dailyStatDate'>
        <button class='btn cream' id='dailyStatQueryBtn' type='button'>查询日期</button>
      </div>
      <div class='sub' id='dailyStatSelected' style='margin-top:6px'>-</div>
      <div class='sub' id='dailyStatSpecies' style='margin-top:6px'></div>
      <div class='sub' id='dailyStatRecent' style='margin-top:6px'></div>
    </section>
    </div>
    <div class='page-panel' id='page-esp' data-page='esp'>
      <section class='card'>
        <div class='card-head' style='margin-bottom:6px'>
          <img src='/ui/app-creature.webp' alt=''>
          <h2>生物雷达</h2>
          <span class='sub' id='radarLiveBadge'>平面雷达</span>
        </div>
        <div class='row' style='flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:4px'>
          <input type='search' id='radarSearch' placeholder='⌕ 搜索生物名称 / ID（ESC 清空）' style='flex:1;min-width:160px;padding:5px 10px;border:1px solid #d4c19c;border-radius:8px;font-size:12.5px;background:#fffdf6;color:var(--ink)'>
          <div class='radar-chips' id='radarRankChips'>
            <button type='button' class='radar-chip on' data-rank='all'>全部</button>
            <button type='button' class='radar-chip' data-rank='3'>金</button>
            <button type='button' class='radar-chip' data-rank='2'>紫</button>
            <button type='button' class='radar-chip' data-rank='1'>普通</button>
            <button type='button' class='radar-chip' data-rank='shiny'>炫彩</button>
          </div>
        </div>
        <div style='margin-bottom:5px'><div class='sub' style='font-size:11.5px;margin-bottom:4px'>类别开关（对齐 Photon ESP 13 类 · 颜色对应画布非生物点位）：</div><div class='radar-chips' id='radarCatChips' style='display:flex;flex-wrap:wrap;gap:5px'></div></div>
        <div class='row' style='flex-wrap:wrap;gap:8px 14px;align-items:center;margin-bottom:6px'>
          <button type='button' class='btn row-btn' id='radarCatAll'>全选类别</button>
          <button type='button' class='btn row-btn' id='radarCatNone'>清空类别</button>
          <label class='field' style='font-size:12px'>区域 <select id='radarRegion' style='padding:3px 6px;font-size:12px'><option value='all'>全部区域</option></select></label>
          <button type='button' class='btn row-btn' id='radarHomeBtn'>回到玩家</button>
          <span class='sub' id='radarScaleText' style='margin-left:auto;font-size:11px'>平面 1:1 坐标投影</span>
        </div>
        <div class='radar-stats'>
          <div class='radar-stat' title='在场生物总数'><strong id='radarStatTotal'>0</strong><span>在场目标</span></div>
          <div class='radar-stat' title='不同物种数量'><strong id='radarStatSpecies'>0</strong><span>物种数</span></div>
          <div class='radar-stat' id='radarSortBox' title='点击切换列表排序（稀有度/数量/名称）' style='cursor:pointer'><strong id='radarStatShown'>0</strong><span id='radarSortLabel'>显示中 · 稀有度</span></div>
        </div>
        <div class='radar-sel-wrap'>
          <div class='sub' id='radarDetailEmpty' style='font-size:12px'>在平面图或下方列表单击选中生物（查看坐标/手动捕捉/传送需点显式按钮）</div>
          <div id='radarDetailBody' class='radar-detail-body' style='display:none'>
            <span class='radar-detail-title' id='radarDName'>-</span>
            <span class='sub' id='radarDMeta' style='font-size:11px'>-</span>
            <span class='radar-inline-kv'><span>坐标</span><strong id='radarDW'>-</strong></span>
            <span class='radar-inline-kv'><span>偏移</span><strong id='radarDOff'>-</strong></span>
            <span class='radar-inline-kv'><span>方位</span><strong id='radarDBearing'>-</strong></span>
            <span class='radar-inline-kv'><span>距离</span><strong id='radarDDist'>-</strong></span>
            <label class='field' style='font-size:11.5px;flex-direction:row;align-items:center;gap:3px'>站距 <select id='radarTpMode' style='padding:2px 4px;font-size:11.5px'><option value='1.6'>1.6m</option><option value='0'>0m</option><option value='2.5'>2.5m</option></select></label>
            <label style='font-size:11.5px;display:inline-flex;align-items:center;gap:3px'><input type='checkbox' id='radarSnapGround' checked>贴地</label>
            <button type='button' class='btn row-btn primary' id='radarTpBtn'>传送到位置</button>
            <button type='button' class='btn row-btn' id='radarBackBtn'>返回原位</button>
            <button type='button' class='btn row-btn' id='radarCapBtn'>手动捕捉</button>
            <button type='button' class='btn row-btn' id='radarFocusBtn'>聚焦</button>
            <button type='button' class='btn row-btn' id='radarClearSelBtn'>取消</button>
          </div>
        </div>
        <canvas id='radarMapCanvas' class='radar-canvas'></canvas>
        <div class='radar-list-head'>
          <span>雷达目标列表（单击选中聚焦；非生物显示类别徽章与定位）</span>
          <button type='button' class='btn row-btn' id='radarSortBtn'>列表排序：稀有度</button>
        </div>
        <div class='radar-table-wrap'>
          <table class='radar-table'>
            <thead><tr><th style='width:8%'>类别/品质</th><th style='width:22%'>名称</th><th style='width:7%'>体型</th><th style='width:8%' class='num'>数量</th><th style='width:21%'>坐标 (x, z)</th><th style='width:10%' class='num'>距离</th><th style='width:24%'>操作</th></tr></thead>
            <tbody id='radarListBody'></tbody>
          </table>
        </div>
        <div class='radar-foot'>
          <span id='radarCapStatus'></span>
          <span id='radarTpStatus'>传送走 cmd 150 位置上报直达目标旁 · 拖拽平移 / 滚轮缩放 / 双击回玩家</span>
        </div>
      </section>
    </div>
    <div class='page-panel' id='page-camera' data-page='camera'>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-island.webp' alt=''>
          <h2>镜头与世界</h2>
        </div>
        <div class='sub'>本工具未提供镜头、天气或相册导入设置。</div>
      </section>
    </div>
    <div class='page-panel' id='page-building' data-page='building'>
      <section class='card'>
        <div class='card-head'>
          <img src='/ui/app-island.webp' alt=''>
          <h2>建造</h2>
        </div>
        <div class='sub'>本工具未提供岛屿建造辅助设置。</div>
      </section>
    </div>
    <div class='page-panel' id='page-settings' data-page='settings'>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-session.png' alt=''>
        <h2>会话状态</h2>
        <span class='sub' id='keySourceText'>密钥：-</span>
      </div>
      <div class='grid' id='stats'></div>
      <div class='row' style='margin-top:10px;align-items:center;gap:8px;flex-wrap:wrap'>
        <button class='btn' id='keyReloadBtn'>重读 key 文件</button>
        <label class='field' style='flex-direction:row;align-items:center;gap:4px'>
          <input type='checkbox' id='keyManualLock'> <span>锁定手动密钥</span>
        </label>
      </div>
      <div class='row' style='margin-top:6px;align-items:center;gap:8px;flex-wrap:wrap'>
        <input type='file' id='keyImportFile' accept='.bin,.json,.txt,.hex,.b64,*/*' style='font-size:11.5px;max-width:230px'>
        <button class='btn' id='keyImportBtn'>导入密钥</button>
      </div>
      <div class='sub' id='keyReloadState'>支持 .bin 原始字节 / hex / base64 / read-key JSON；导入即生效并自动开启手动锁定（锁定期间自动推导 K0 与代理推送不会覆盖它）。</div>
    </section>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-session.png' alt=''>
        <h2>采集模板学习</h2><span class='tool-help group-help' title='开启后会从游戏客户端发出的 992/990/943/3601 等采集交互包中被动学习请求模板并写入模板库（供旧自动采集接口回放）。默认关闭：关闭时不会学习、不更新模板库。工具内部注入的自动摇树/采花等包不走该学习通道。'>?</span>
      </div>
      <div class='row' style='margin-top:4px'>
        <label class='field' style='flex-direction:row;align-items:center;gap:6px'><input type='checkbox' id='gatherTemplateLearn'> <span>启用采集动作模板学习（默认关闭）</span></label>
      </div>
      <div class='sub' id='templateLearnHint' style='margin-top:4px'>默认禁用。除排查协议问题外无需开启。</div>
    </section>
      <div style='display:none'>
      <div class='tool' style='display:none'>
        <div class='tool-head'>
          <img src='/ui/app-island.webp' alt=''>
          <div class='tool-title'>
            <strong>快速 5001 同步</strong>
            <span>在当前场景通过 cmd 5026 重触发 5001 并对游戏隐藏加载包；生物生成或列表到达时立即抓取</span>
          </div>
          <label class='switch'><input type='checkbox' id='rapidSync'><span class='slider'></span></label>
        </div>
        <div class='row'>
          <label class='field'>间隔 (ms)
            <input type='number' id='rapidInterval' min='0' max='5000' step='10' value='0'>
          </label>
          <button class='btn coral' id='rapidNow'>立即触发 5001</button>
        </div>
        <div class='sub' id='rapidSyncState'>已关闭</div>
      </div>
      </div>
    </div>
    <div class='page-panel' id='page-debug' data-page='debug'>
    <section class='card'>
      <div class='card-head'>
        <img src='/ui/app-debug.png' alt=''>
        <h2>调试模式</h2>
        <label class='switch' style='margin-left:auto'><input type='checkbox' id='debugMode'><span class='slider'></span></label>
      </div>
      <div class='sub' style='margin-bottom:10px'>详细记录同步/刷新决策、场景握手、封包注入与隐藏以及诊断日志</div>
      <div class='row'>
        <label class='field' style='flex-direction:row;align-items:center;gap:8px'>
          <input type='checkbox' id='debugTrace'> <span>记录所有数据包</span>
        </label>
        <button class='btn' id='debugCopy'>复制调试日志</button>
        <button class='btn' id='debugClear'>清空日志</button>
      </div>
      <div class='sub' id='debugState'>已关闭</div>
      <div class='sub' id='debugDiagnostics'></div>
      <div class='scroll short'><table><thead><tr><th>时间</th><th>分类</th><th>内容</th></tr></thead><tbody id='debugLogs'></tbody></table></div>
    </section>
    </div>
  </div>
  <div class='col focus-col' id='focusCol' aria-label='聚焦卡片'>
    <section class='card focus-card'>
      <div class='card-head'>
        <img src='/ui/app-cook.webp' alt=''>
        <h2>自动进食</h2>
        <span class='sub' id='autoEatLive'>体力 -/- · 食物 0</span>
        <label class='switch' style='margin-left:auto'><input type='checkbox' id='autoEat'><span class='slider'></span></label>
      </div>
      <div class='sub' style='margin-bottom:8px'>静默进食（直连 1619）：自动方案先用便携餐格 0–2 再按背包体力恢复从高到低吃；开启「吃固定料理」则只吃下拉选中的背包料理（两种方案互斥）</div>
      <div class='row'>
        <label class='field'>力气 ≤
          <input type='number' id='autoEatThreshold' min='0' max='50' step='1' value='5'>
        </label>
        <span class='sub' style='margin:0'>时进食</span>
      </div>
      <div class='row' style='gap:12px;flex-wrap:wrap'>
        <label class='field' style='flex-direction:row;align-items:center;gap:6px'><input type='checkbox' id='autoEatGold'> <span>使用金色食物</span></label>
        <label class='field' style='flex-direction:row;align-items:center;gap:6px'><input type='checkbox' id='autoEatEdible'> <span>使用可食用素材（水果、蔬菜等作物）</span></label>
      </div>
      <div class='row' style='gap:8px;flex-wrap:wrap;align-items:center'>
        <label class='field' style='flex-direction:row;align-items:center;gap:6px'><input type='checkbox' id='autoEatFixedMode'> <span>吃固定料理</span></label>
        <span class='sub' style='margin:0;font-size:11px'>下拉可随时打开预选料理；勾选上方开关后才只吃所选料理</span>
      </div>
      <div class='row' style='margin-bottom:6px'>
        <label class='field' style='display:flex;flex-direction:column;align-items:stretch;gap:4px;width:100%;font-size:12px'>背包料理
          <select id='autoEatFixedDish' style='max-width:none;width:100%;min-width:0;box-sizing:border-box'></select>
        </label>
      </div>
      <div class='sub' id='autoEatState'>已关闭</div>
    </section>
    <section class='card focus-card'>
      <div class='card-head'>
        <img src='/ui/app-creature.webp' alt=''>
        <h2>实时生物</h2>
        <span class='sub' id='creatureCount'></span>
      </div>
      <div class='row' style='align-items:center;gap:8px;flex-wrap:wrap'>
        <label class='field' style='flex-direction:row;align-items:center;gap:8px'>稀有度
          <select id='creatureRarityFilter'>
            <option value='all'>全部稀有度</option>
            <option value='1'>普通</option>
            <option value='2'>紫</option>
            <option value='3'>金</option>
            <option value='shiny'>焕彩（炫彩）</option>
            <option value='unknown'>未知</option>
          </select>
        </label>
        <label class='field' style='flex-direction:row;align-items:center;gap:8px'>星级
          <select id='creatureStarFilter'>
            <option value='all'>全部星级</option>
            <option value='3'>3★</option>
            <option value='2'>2★</option>
            <option value='1'>1★</option>
          </select>
        </label>
        <label class='field' style='flex-direction:row;align-items:center;gap:8px'>区域
          <select id='creatureRegionFilter'>
            <option value='all'>全部区域</option>
            <option value='沙滩'>沙滩</option>
            <option value='河岸'>河岸</option>
            <option value='赶海海面'>赶海海面</option>
            <option value='开阔地'>开阔地</option>
            <option value='农田'>农田</option>
            <option value='陡崖'>陡崖</option>
            <option value='钓鱼区'>钓鱼区</option>
          </select>
        </label>
        <span class='sub' id='creatureActionState'></span>
      </div>
      <div class='scroll'>
        <table>
          <thead><tr><th>名称</th><th>类别</th><th>稀有度</th><th class='num'>星级</th><th class='num'>配置</th><th class='num'>距离</th><th class='num'>X</th><th class='num'>Z</th><th></th></tr></thead>
          <tbody id='creatures'></tbody>
        </table>
      </div>
    </section>
    <section class='card focus-card'>
      <div class='card-head'>
        <img src='/ui/app-island.webp' alt=''>
        <h2>捕捉记录</h2>
        <span class='sub' id='captureLogCount'></span>
      </div>
      <div class='scroll capture-scroll'>
        <table>
          <thead><tr><th>时间</th><th>结果</th><th>生物</th><th class='num'>配置</th><th>详情</th></tr></thead>
          <tbody id='captureLog'></tbody>
        </table>
      </div>
    </section>
  </div>
</main>
<script>
const $ = (id) => document.getElementById(id);
const TAB_PAGE_IDS = ['collect', 'routes', 'cook', 'bag', 'daily', 'move', 'outfit', 'qol', 'esp', 'camera', 'building', 'settings', 'debug'];
const HIDDEN_TAB_PAGE_IDS = ['routes', 'outfit', 'camera', 'building'];
function switchTabPage(id) {
  if (!TAB_PAGE_IDS.includes(id) || HIDDEN_TAB_PAGE_IDS.includes(id)) return;
  for (const p of TAB_PAGE_IDS) {
    const isOn = p === id;
    const panel = $('page-' + p);
    const btn = $('nav-' + p);
    if (panel && panel.classList) {
      if (isOn) panel.classList.add('active');
      else panel.classList.remove('active');
    }
    if (btn && btn.classList) {
      if (isOn) btn.classList.add('active');
      else btn.classList.remove('active');
    }
  }
  const isRadarTab = id === 'esp';
  const fcEl = $('focusCol');
  if (fcEl && fcEl.style) fcEl.style.display = isRadarTab ? 'none' : '';
  const mainEl = $('mainLayout');
  if (mainEl && mainEl.classList) {
    if (isRadarTab) mainEl.classList.add('radar-wide');
    else mainEl.classList.remove('radar-wide');
  }
  try { localStorage.setItem('pp_tab_page', id); } catch { /* ignore */ }
}
for (const p of TAB_PAGE_IDS) {
  const btn = $('nav-' + p);
  if (btn && btn.addEventListener) {
    btn.addEventListener('click', () => switchTabPage(p));
  }
}
for (const hiddenId of HIDDEN_TAB_PAGE_IDS) {
  const hiddenBtn = $('nav-' + hiddenId);
  if (hiddenBtn && hiddenBtn.style) hiddenBtn.style.display = 'none';
}
let initialTabPage = 'collect';
try {
  const savedTab = localStorage.getItem('pp_tab_page');
  if (savedTab && TAB_PAGE_IDS.includes(savedTab) && !HIDDEN_TAB_PAGE_IDS.includes(savedTab)) initialTabPage = savedTab;
} catch { /* ignore */ }
switchTabPage(initialTabPage);
const CMD_NAMES = {};
fetch('/api/cmd-names').then((r) => r.json()).then((m) => Object.assign(CMD_NAMES, m)).catch(() => {});
const STAT_KEYS = [
  ['flows', '数据流'], ['gameFrames', '游戏封包'], ['kcpPackets', 'KCP 包'],
  ['kcpMessages', 'KCP 消息'], ['kcpPending', '待处理'], ['kcpResyncs', '重同步次数'],
  ['creatures', '生物数量'], ['sceneEntities', '场景实体'],
  ['playerName', '玩家'], ['playerUid', 'UID'], ['region', '区服'], ['server', '服务器'], ['sceneId', '当前场景'],
  ['decodeErrors', '解码错误'], ['opaqueSync', '未解析同步'],
  ['staminaPoints', '力气'], ['staminaLimit', '力气上限'], ['keySource', '密钥来源'],
];
const KEY_SOURCE_ZH = { option: '参数指定', file: '文件载入', traffic: '流量推导 K0', manual: '手动导入', live: '实读推送', none: '无密钥' };
let busyKeyMode = false;
const KIND_ZH = { fish: '鱼类', insect: '昆虫', shore: '赶海', shell: '贝壳', archpor: '阿奇宝' };
const LEVEL_ZH = { error: '错误', warn: '警告' };
const CAT_ZH = {
  tick: '循环', sync: '同步', session: '会话', travel: '传送', capture: '捕捉', refresh: '刷新',
  scene: '场景', cook: '烹饪', sell: '出售', water: '浇水', eat: '进食', gather: '采集',
  inject: '注入', frame: '封包', debug: '调试', relay: '中继', attack: '攻击', key: '密钥', star: '流星', chop: '砍树', mine: '挖矿', job: '作业',
};
const PHASE_ZH = { next: '寻找目标', swing: '挥击', wait: '等待', collect: '拾取掉落', done: '完成', idle: '空闲', settle: '就位等待', dig: '挖坑' };
const REASON_ZH = { done: '完成', cancelled: '已手动停止', 'no-injector': '无注入通道', 'no-stamina': '力气耗尽', 'no-scene': '场景未知', 'multiplayer-guard': '多人保护触发' };
const CAP_STATUS_ZH = { success: '已捕获', rejected: '被拒绝', 'stamina-empty': '力气耗尽', timeout: '超时', evicted: '已消失', failed: '失败' };
const MSG_ZH = {
  'disabled': '已关闭', 'enabled': '已开启', 'idle': '空闲', 'done': '完成', 'off': '已关闭', 'on': '已开启',
  'cancelled': '已手动停止', 'no-stamina': '力气耗尽', 'no-injector': '无注入通道', 'no such job running': '没有正在运行的对应任务',
  'stamina is 0 (retcode 145) - Auto capture disabled': '力气为 0（retcode 145），已关闭自动捕捉',
  'attack rejected retcode 145 (stamina is 0) - Auto capture disabled': '攻击被拒：力气为 0（retcode 145），已关闭自动捕捉',
  'attack rejected retcode 145': '攻击被拒（retcode 145，力气不足）',
  'no PlayEateReq seen yet (eat a food item once)': '直接进食请求未就绪（1619）',
  'no eat template learned yet': '直接进食请求未就绪（1619）',
  'watering rejected (retcode 179)': '浇水被拒：交互距离超限 retcode 179（已临时冷却这些目标 60 秒）',
  'watering rejected (retcode 625)': '浇水被拒：目标不是作物 retcode 625（已冷却 10 分钟）',
  'watering rejected (retcode 925)': '浇水被拒：目标不可浇水 retcode 925（已冷却 10 分钟）',
  'ingredient list unknown for this recipe (cook it once manually to learn it)': '该菜谱配料未知（请手动烹饪一次以学习）',
  'cook result timeout': '烹饪结果超时', 'eat result timeout': '进食结果超时',
  'waiting for current scene': '等待当前场景信息', 'scene is loading, try again in a moment': '场景加载中，请稍后再试',
  'scene is still loading': '场景仍在加载中', 'scene refresh busy': '场景刷新忙碌中', 'no injector': '无注入通道',
  'cooldown': '冷却中', 'scene loading': '场景加载中', 'waiting for stamina packet': '等待力气封包',
  'unknown point': '未知点位', 'unknown fast-travel point': '未知的快速传送点位',
  'enabled must be boolean': 'enabled 参数必须是布尔值', 'decoder not ready': '解码器尚未就绪',
  'guid must be numeric': 'guid 必须是数字', 'hours must be between 1 and 10': '小时数必须在 1 到 10 之间',
  'mode must be resync or switch': 'mode 必须是 resync 或 switch', 'skipOneStar must be boolean': 'skipOneStar 必须是布尔值',
  'pointId required': '必须提供 pointId', 'capture failed': '捕捉失败', 'could not start chop job': '无法启动砍树任务',
  'could not start mining job': '无法启动挖矿任务', 'no decoder': '无解码器',
  'unknown creature guid': '未知的生物 guid', 'capture already in flight for this creature': '该生物已有捕捉请求在进行中',
  'no valid capture template (catch one creature manually first)': '无有效的捕捉模板（请先手动捕捉一只生物）',
  'capture cooldown (500ms)': '捕捉冷却中（500ms）', 'could not send capture request': '无法发送捕捉请求',
  'quantity must be an integer between 1 and 50': '数量必须是 1 到 50 之间的整数', 'pick a food first': '请先选择食物',
  'unknown food recipe': '未知的菜谱', 'already cooking': '正在烹饪中', 'recipe id unknown': '菜谱 ID 未知',
  'no stove found; cook one dish manually once so the tool learns your stove': '未找到灶台（请手动做一道菜让工具学习灶台位置）',
  'invalid stove guid': '无效的灶台 guid', 'auto sell already running': '自动出售已在运行中',
  'another tree/mining job is already running': '已有砍树/挖矿任务在运行中', 'no player GUID/position yet; enter the world first': '尚无玩家坐标，请先进入游戏世界',
  'no trees in the current scene': '当前场景内没有树木', 'no ore deposits in the current scene': '当前场景内没有矿点',
  'unknown fast-travel point': '未知的快速传送点位', 'unknown learn category': '未知的采集学习分类', 'scene not known yet': '尚未获知当前场景',
  'no return request for scene': '尚未学习到场景返回包', 'no scene refresh request learned yet': '尚未学习到场景刷新包',
  'eat rejected (601): re-setting the food slot': '进食被拒（601）：正在重新设置食物槽位',
  'auto eat paused for 60s after 2 unconfirmed eats': '连续 2 次进食未恢复力气，自动进食已暂停 60 秒',
  'eat did not raise stamina (+3 within 3s); trying another food': '进食未恢复力气（3 秒内未 +3），正在尝试其它食物',
  'account changed - cleared cached bag': '账号已切换，已清空缓存背包',
  'bag is empty (waiting for bag sync)': '背包为空（等待背包同步）',
  'no shop NPC known yet; visit a shop/market or sell one item manually once so the tool learns the NPC': '尚未记录出售商店 NPC（去格连商店找格连，或手动出售一件物品）',
  'stamina is 0 (retcode 145) - flying-star catch disabled': '力气为 0（retcode 145），已关闭飞流星捕捉',
};
function zhMsg(raw) {
  if (raw === null || raw === undefined || raw === '') return '';
  const s = String(raw);
  if (MSG_ZH[s]) return MSG_ZH[s];
  if (REASON_ZH[s]) return REASON_ZH[s];
  let t = s;
  let m;
  if ((m = t.match(/^missing ingredient (.+) for portion ([0-9]+)$/))) return '第 ' + m[2] + ' 份缺少食材 ' + zhIngredient(m[1]);
  if ((m = t.match(/^missing ingredient config ([0-9]+) x([0-9]+) for portion ([0-9]+)$/))) return '第 ' + m[3] + ' 份缺少食材配置 ' + m[1] + ' x' + m[2];
  if ((m = t.match(/^eat retcode ([0-9]+)$/))) return '进食被拒（错误码 ' + m[1] + '）';
  if ((m = t.match(/^quickbar set rejected retcode ([0-9]+)$/))) return '设置快捷栏被拒（错误码 ' + m[1] + '）';
  if ((m = t.match(/^attack rejected retcode ([0-9]+) (.+)$/))) return '捕捉攻击被拒（错误码 ' + m[1] + '）· ' + zhMsg(m[2]);
  if ((m = t.match(/^attack rejected retcode ([0-9]+)$/))) return '捕捉攻击被拒（错误码 ' + m[1] + '）';
  if ((m = t.match(/^rate-limited retcode ([0-9]+) [(]cmd ([0-9]+)[)]; backoff ([0-9]+)ms$/))) return '触发限速（错误码 ' + m[1] + '，cmd ' + m[2] + '），退避 ' + m[3] + 'ms';
  if ((m = t.match(/^no reward packet after ([0-9]+)ms [(]attack accepted[)]$/))) return '发出后 ' + m[1] + 'ms 未收到奖励包（攻击已被接受）';
  if ((m = t.match(/^no reward packet after ([0-9]+)ms$/))) return '发出后 ' + m[1] + 'ms 未收到奖励包';
  if ((m = t.match(/^removed after ([0-9]+) unanswered attempts .*$/))) return '连续 ' + m[1] + ' 次无响应已移除（服务器已无此实体）';
  if ((m = t.match(/^config ([0-9]+) · rpc (.*)$/))) return '配置 ' + m[1] + ' · rpc ' + m[2];
  if ((m = t.match(/^rate-limited [(]retcode ([0-9]+)[)]; governor now ([0-9]+)ms, depth ([0-9]+)$/))) return '触发限速（retcode ' + m[1] + '），当前间隔 ' + m[2] + 'ms、并发 ' + m[3];
  if ((m = t.match(/^sell rate-limited [(]retcode ([0-9]+), cmd ([0-9]+)[)]$/))) return '出售触发限速（retcode ' + m[1] + '，cmd ' + m[2] + '）';
  if ((m = t.match(/^(?:flying-star catch|drifting-star pickup) rejected retcode ([0-9]+)$/))) return '流星事件请求被拒（retcode ' + m[1] + '）';
  if ((m = t.match(/^item rejected retcode ([0-9]+) [(](.+)[)]$/))) return '物品被拒（retcode ' + m[1] + '）：' + m[2];
  if ((m = t.match(/^sell rejected retcode ([0-9]+) [(](.+)[)]$/))) return '出售被拒（retcode ' + m[1] + '）：' + m[2];
  if ((m = t.match(/^sell response timeout [(](.+)[)]$/))) return '出售回复超时：' + m[1];
  if (t.indexOf('unknown fast-travel point ') === 0) return '未知的快速传送点位 ' + t.slice(25);
  if (t.indexOf('unknown creature guid ') === 0) return '未知的生物 guid ' + t.slice(21);
  t = t.replace('stamina is 0 (retcode 145)', '力气为 0（retcode 145）');
  t = t.replace(' - Auto capture disabled', '，已关闭自动捕捉');
  t = t.replace('sell response timeout', '出售回复超时');
  t = t.replace('stopped after ', '连续失败停止，已失败 ');
  t = t.replace(' failures: ', ' 次：');
  t = t.replace('retcode', '错误码');
  return t;
}
const ING_SLOT_ZH = { 'fish': '鱼类', 'freshwater fish': '淡水鱼', 'saltwater fish': '海鱼', 'shellfish': '贝类', 'shell': '贝类', 'seafood': '海鲜', 'shrimp': '虾类', 'crab': '蟹类', 'lobster': '龙虾', 'sea urchin': '海胆', 'insect': '昆虫', 'mushroom': '蘑菇', 'mushrooms': '蘑菇', 'vegetable': '蔬菜类', 'vegetables': '蔬菜类', 'fruit': '水果类', 'fruits': '水果类', 'flower': '鲜花', 'flowers': '鲜花', 'meat': '肉', 'egg': '蛋', 'eggs': '蛋', 'milk': '奶', 'grains': '谷物类', 'grain': '谷物类', 'wheat': '小麦', 'rice': '水稻', 'meat dish': '荤菜', 'vegetable meat dish': '蔬菜类/荤菜', 'apple': '苹果', 'avocado': '牛油果', 'bamboo shoot': '竹笋', 'blue fruit': '蓝色水果', 'blueberry': '蓝莓', 'cabbage': '卷心菜', 'cactus fruit': '仙人掌果', 'carrot': '胡萝卜', 'corn': '玉米', 'cucumber': '黄瓜', 'dragon fruit': '火龙果', 'eggplant': '茄子', 'garlic': '大蒜', 'green fruit': '绿色水果', 'green vegetable': '绿色蔬菜', 'mango': '芒果', 'melon': '甜瓜', 'passion fruit': '百香果', 'pepper': '辣椒', 'pineapple': '菠萝', 'plum': '李子', 'potato': '土豆', 'red fruit': '红色水果', 'red vegetable': '红色蔬菜', 'strawberry': '草莓', 'tomato': '番茄', 'yellow fruit': '黄色水果', 'yellow vegetable': '黄色蔬菜', 'herb': '香草', 'herbs': '香草', 'starch': '淀粉类', 'seaweed': '海藻' };
function zhIngredient(label) {
  let s = String(label || '');
  s = s.replace('(Rare)', '（特优紫）').replace('(Stellar)', '（顶级金）').replace('(Uncommon)', '（优质）');
  const parts = s.split(' + ').map((part) => {
    const alts = part.split(' / ').map((a) => { const k = a.trim().toLowerCase(); return ING_SLOT_ZH[k] || a.trim(); });
    return alts.join(' / ');
  });
  return parts.join(' + ');
}
function onOff(v) { return v ? '开启' : '关闭'; }
let busyCapture = false, busyEat = false, busyCook = false, busyRefresh = false, busyRapid = false, busyDebug = false, busyGather = false, busyWater = false, busyLearn = false, busyAutoSell = false, busyAutoSellPeriodic = false, lastState = null;
let audioCtx = null;
let captureLogSeen = false;
const shinyLogKeys = new Set();
function ensureAudioCtx() {
  try {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    if (!audioCtx) audioCtx = new Ctor();
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch { return null; }
}
function playShineSound() {
  const ctx = ensureAudioCtx();
  if (!ctx) return;
  try {
    const t0 = ctx.currentTime;
    const master = ctx.createGain();
    master.gain.value = 0.035;
    master.connect(ctx.destination);
    const notes = [[1568, 0, 0.45], [2093, 0.07, 0.5], [2637, 0.14, 0.55], [3136, 0.22, 0.42]];
    for (const [freq, delay, dur] of notes) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t0 + delay);
      g.gain.setValueAtTime(0.0001, t0 + delay);
      g.gain.exponentialRampToValueAtTime(0.75, t0 + delay + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + delay + dur);
      osc.connect(g);
      g.connect(master);
      osc.start(t0 + delay);
      osc.stop(t0 + delay + dur + 0.03);
    }
  } catch { /* audio unavailable */ }
}
window.addEventListener('pointerdown', () => { ensureAudioCtx(); }, { passive: true });
window.addEventListener('keydown', () => { ensureAudioCtx(); }, { passive: true });
function fmt(v) { return v === null || v === undefined ? '-' : String(v); }
function escHtml(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function starsText(n) {
  const k = Number(n);
  if (!Number.isFinite(k) || k <= 0) return '';
  return '★'.repeat(Math.max(1, Math.min(5, Math.round(k))));
}
function foodChipHtml(info, configId) {
  if (info && (info.nameZh || info.name)) {
    const icon = info.icon ? '<img class="inline-icon" src="/ui/food/' + encodeURIComponent(info.icon) + '" alt="">' : '';
    return icon + '<strong>' + escHtml(info.nameZh || info.name) + '</strong>';
  }
  return configId !== null && configId !== undefined ? escHtml(configId) : '';
}
const PRIORITY_ZH = { nearest: '距离最近', fishking: '优先金边鱼影', shiny: '优先焕彩', rarest: '稀有度优先', unseen: '新物种优先' };
const RARITY_ZH = { 1: '普通', 2: '紫', 3: '金' };
function setHtmlIfChanged(el, html) {
  if (el && el.innerHTML !== html) el.innerHTML = html;
}
let lastStatsDomKey = '';
let lastDebugDomKey = '';
let lastDailyResDomKey = '';
let lastCaptureDomKey = '';
if ($('gatherTemplateLearn')) $('gatherTemplateLearn').addEventListener('change', async (ev) => {
  try {
    const data = await post('/api/settings/template-learn', { enabled: ev.target.checked === true });
    if ($('templateLearnHint')) $('templateLearnHint').textContent = data && data.templateLearnEnabled ? '模板学习已开启：正在记录客户端采集交互包。' : '模板学习已关闭：不会学习或更新任何采集模板。';
  } catch (e) { if ($('templateLearnHint')) $('templateLearnHint').textContent = '切换失败：' + e.message; }
});
function render(st) {
  const stats = $('stats');
  if ($('keySourceText')) {
    const ksrc = st.counters.keySource || 'none';
    const klen = Number(st.counters.keyLength) || 0;
    $('keySourceText').textContent = '密钥：' + (KEY_SOURCE_ZH[ksrc] || ksrc) + (klen ? '（' + klen + 'B）' : '') + (st.counters.manualKeyLock ? ' · 已锁定' : '');
  }
  if (!busyKeyMode && $('keyManualLock')) $('keyManualLock').checked = st.counters.manualKeyLock === true;
  if ($('gatherTemplateLearn')) $('gatherTemplateLearn').checked = st.templateLearnEnabled === true;
  if ($('templateLearnHint')) $('templateLearnHint').textContent = st.templateLearnEnabled ? '模板学习已开启：正在记录客户端采集交互包。' : '默认禁用：不会学习或更新任何采集交互模板。';
  let sKey = '';
  for (const [key, label] of STAT_KEYS) {
    const v0 = key === 'keySource' ? (KEY_SOURCE_ZH[st.counters[key]] || st.counters[key] || '无密钥') : st.counters[key];
    sKey += key + ':' + String(label) + ':' + String(fmt(v0)) + ':' + ((v0 === true || (typeof v0 === 'number' && v0 > 0)) ? '1' : '0') + ';';
  }
  if (sKey !== lastStatsDomKey) {
    lastStatsDomKey = sKey;
    stats.innerHTML = '';
  for (const [key, label] of STAT_KEYS) {
    const value = key === 'keySource' ? (KEY_SOURCE_ZH[st.counters[key]] || st.counters[key] || '无密钥') : st.counters[key];
    const div = document.createElement('div');
    div.className = 'stat';
    div.innerHTML = '<div class="k"></div><div class="v"></div>';
    div.firstChild.textContent = label;
    div.lastChild.textContent = fmt(value);
    if (value === true || (typeof value === 'number' && value > 0)) div.lastChild.classList.add('on');
    stats.appendChild(div);
  }
  }
  renderCreatures(st.creatures || []);
  renderRadarPanel(st);
  renderAuto(st);
  renderChopState(st.autoChop || {});
  renderMiningState(st.autoMining || {});
  renderMeteoriteState(st.meteoriteDig || {});
  renderMultiGuard(st.multiGuard || {});
  renderStarEvents(st.starEvents || {});
  renderShellGather(st.shellGather || {});
  renderSnowdrift(st.snowdriftGather || {});
  renderMushroom(st.mushroomGather || {});
  renderLootPickup(st.lootPickup || {});
  renderCaptureLog(st.captureLog || [], st.captureCollection || null);
  renderFastTravel(st.fastTravel || { points: [] });
  maybeFetchRealTpState();
  renderDailyClaim(st.dailyClaim);
  renderDailyStats(st.dailyStats || null);
  checkSpawnAlerts(st);
}
const DAILY_KEYS = ['act', 'lomi', 'market', 'chef', 'hab', 'wheel', 'codex', 'mail', 'season', 'tree', 'express', 'stall'];
const SOUND_STORE_KEY = 'ptpl_sound_alert_v1';
let soundCfg = { shiny: false };
try {
  const savedS = localStorage.getItem(SOUND_STORE_KEY);
  if (savedS) { const p = JSON.parse(savedS); soundCfg.shiny = p.shiny === true; }
} catch (e) { /* ignore storage errors */ }
let audioCtxRef = null;
let lastChimeAt = { shiny: 0, king: 0 };
function playChime(kind, forcePlay) {
  const now = Date.now();
  if (!forcePlay) {
    if (kind === 'shiny' && !soundCfg.shiny) return false;
    if (now - lastChimeAt[kind] < 2000) return false;
  }
  lastChimeAt[kind] = now;
  try {
    const AC = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext);
    if (!AC) return false;
    if (!audioCtxRef) audioCtxRef = new AC();
    if (audioCtxRef.resume) audioCtxRef.resume();
    const notes = kind === 'shiny' ? [880, 1318.5, 1760] : [660, 990];
    for (let i = 0; i < notes.length; i++) {
      const osc = audioCtxRef.createOscillator();
      const gain = audioCtxRef.createGain();
      osc.type = 'sine';
      osc.frequency.value = notes[i];
      const t0 = audioCtxRef.currentTime + i * 0.11;
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.12, t0 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2);
      osc.connect(gain); gain.connect(audioCtxRef.destination);
      osc.start(t0); osc.stop(t0 + 0.22);
    }
    return true;
  } catch (e) { return false; }
}
function saveSoundCfg() {
  try { localStorage.setItem(SOUND_STORE_KEY, JSON.stringify(soundCfg)); } catch (e) { /* ignore */ }
  renderSoundState();
}
function renderSoundState() {
  if ($('soundShinyEnabled')) $('soundShinyEnabled').checked = soundCfg.shiny === true;
  const el = $('soundAlertState');
  if (!el) return;
  const cur = el.textContent || '';
  if (cur.indexOf('刚出现') === 0) return;
  const parts = [];
  if (soundCfg.shiny) parts.push('焕彩响铃已开');
  el.textContent = parts.length ? ('已开启：' + parts.join(' · ')) : '提示音默认关闭（首次快照只登记不响）';
}
let alertSeededScene = null;
let alertSeenGuids = new Set();
function checkSpawnAlerts(st) {
  const list = Array.isArray(st.creatures) ? st.creatures : [];
  const counters = st.counters || {};
  const sceneKey = (counters.sceneId !== undefined && counters.sceneId !== null) ? String(counters.sceneId) : 'scene';
  if (alertSeededScene !== sceneKey || alertSeenGuids.size > 6000) {
    alertSeededScene = sceneKey;
    alertSeenGuids = new Set();
    for (const c of list) if (c && c.guid !== undefined && c.guid !== null) alertSeenGuids.add(String(c.guid));
    return;
  }
  let bestKind = null;
  let bestLabel = '';
  for (const c of list) {
    if (!c || c.guid === undefined || c.guid === null) continue;
    const g = String(c.guid);
    if (alertSeenGuids.has(g)) continue;
    alertSeenGuids.add(g);
    const isSh = Number(c.colorId) > 0;
    if (isSh && soundCfg.shiny) { bestKind = 'shiny'; bestLabel = (c.nameZh || c.name || g) + '（焕彩 · ' + (c.distance !== null && c.distance !== undefined ? Number(c.distance).toFixed(1) + 'm' : '距离未知') + '）'; }
  }
  if (bestKind) {
    playChime(bestKind, false);
    if ($('soundAlertState')) $('soundAlertState').textContent = '刚出现：' + bestLabel;
  }
}

function fmtQuality(q) {
  q = q || {};
  return '白 ' + (q.white || 0) + ' / 紫 ' + (q.purple || 0) + ' / 金 ' + (q.gold || 0) + ' / 焕彩 ' + (q.shiny || 0);
}
function fmtDayLine(d) {
  if (!d) return '无记录';
  return '攻击 ' + (d.attacks || 0) + ' 次 · 捕获 ' + (d.captured || 0) + ' 只（' + fmtQuality(d.quality) + '）· 物种 ' + (d.speciesCount || 0) + ' 种 · 金边 ' + (d.fishKing || 0) + ' · 鱼类 ' + ((d.kind && d.kind.fish) || 0) + ' / 昆虫 ' + ((d.kind && d.kind.insect) || 0) + ' / 赶海 ' + ((d.kind && d.kind.shore) || 0);
}
function renderDailyStats(d) {
  if (!d) return;
  if ($('dailyStatDateText')) $('dailyStatDateText').textContent = '今日 ' + (d.date || '');
  if ($('dailyStatToday')) $('dailyStatToday').textContent = '今日（' + (d.today && d.today.date) + '）：' + fmtDayLine(d.today);
  const tot = d.total || {};
  if ($('dailyStatTotal')) $('dailyStatTotal').textContent = '累计（' + (tot.days || 0) + ' 天 · 物种共 ' + (tot.speciesCount || 0) + ' 种）：攻击 ' + (tot.attacks || 0) + ' · 捕获 ' + (tot.captured || 0) + '（' + fmtQuality(tot.quality) + '）';
  const di = $('dailyStatDate');
  if (di && !di.value && d.date) di.value = d.date;
  const dt = d.detail || {};
  if ($('dailyStatSelected')) $('dailyStatSelected').textContent = (dt.exists ? '所选 ' + dt.date + '：' : '所选日期 ' + (dt.date || '') + ' 无记录（空）') + (dt.exists ? fmtDayLine(dt) : '');
  if ($('dailyStatSpecies')) {
    const sp = Array.isArray(dt.species) ? dt.species.slice(0, 8) : [];
    $('dailyStatSpecies').textContent = sp.length ? ('该日热门物种：' + sp.map(s => s.name + ' ×' + s.count).join('，')) : '';
  }
  if ($('dailyStatRecent')) {
    const r = Array.isArray(d.recent) ? d.recent.slice(0, 7) : [];
    $('dailyStatRecent').textContent = r.length ? ('近期：' + r.map(x => x.date.slice(5) + ' 捕 ' + x.captured + '/攻 ' + x.attacks).join(' ｜ ')) : '';
  }
}

let busyCookOfficial = false;
let officialCookRecipesLoaded = false;
function parseKeepIdsInput() {
  const raw = $('cookKeepIds') ? String($('cookKeepIds').value || '') : '';
  const parts = raw.split(',');
  const out = [];
  for (const p of parts) { const n = Number(String(p).trim()); if (Number.isFinite(n) && n > 0) out.push(n); }
  return out;
}
function cookKeepPayload() {
  return {
    keepRareSpecies: $('cookKeepRare') ? $('cookKeepRare').checked === true : false,
    keepStar3: $('cookKeepStar3') ? $('cookKeepStar3').checked === true : false,
    keepConfigIds: parseKeepIdsInput(),
  };
}
function selectedOfficialRecipeId() {
  const v = $('cookOfficialRecipe') ? Number($('cookOfficialRecipe').value) : 0;
  return Number.isFinite(v) && v > 0 ? v : 0;
}
async function loadOfficialCookRecipes() {
  try {
    const res = await fetch('/api/cook-recipes');
    const data = await res.json();
    const list = (data && Array.isArray(data.recipes)) ? data.recipes : [];
    const sel = $('cookOfficialRecipe');
    if (!sel) return;
    const prevVal = sel.value;
    sel.innerHTML = '';
    for (const r of list) {
      const opt = document.createElement('option');
      opt.value = String(r.recipeId);
      opt.textContent = r.name + '（' + r.applianceZh + ' · 回体力 ' + r.stamina + ' · ' + r.slotCount + ' 槽）';
      sel.appendChild(opt);
    }
    if (prevVal) sel.value = prevVal;
    officialCookRecipesLoaded = true;
    if (!list.length) $('cookOfficialState').textContent = '官方配方表为空（server/data/cook-official.json 未找到？）';
    else refreshCookPreview();
  } catch (e) { if ($('cookOfficialState')) $('cookOfficialState').textContent = '官方配方加载失败：' + e.message; }
}
async function refreshCookPreview() {
  const rid = selectedOfficialRecipeId();
  if (!rid || busyCookOfficial) return;
  busyCookOfficial = true;
  try {
    const payload = Object.assign({ recipeId: rid, quantity: Number($('cookOfficialQty').value) || 1 }, cookKeepPayload());
    const res = await fetch('/api/cook-preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await res.json();
    if (res.ok && data && data.ok) {
      $('cookOfficialState').textContent = '当前最多可做 ' + data.maxCookable + ' 份（单包上限 5 份）· 厨具：' + data.applianceZh + ' · 槽位：' + data.slotLabels.join(' + ') + (data.message ? ' · ' + data.message : '');
    } else {
      $('cookOfficialState').textContent = '预览失败：' + ((data && data.error) || ('HTTP ' + res.status));
    }
  } catch (e) { $('cookOfficialState').textContent = '预览请求失败：' + e.message; }
  busyCookOfficial = false;
}

function bindNewFeatureEvents() {
  if ($('autoSkipShiny')) $('autoSkipShiny').addEventListener('change', () => { post('/api/auto-capture', { skipShiny: $('autoSkipShiny').checked }).catch((e) => { $('autoCaptureState').textContent = '错误：' + e.message; }); });
  if ($('autoOnlyShiny')) $('autoOnlyShiny').addEventListener('change', () => { post('/api/auto-capture', { onlyShiny: $('autoOnlyShiny').checked }).catch((e) => { $('autoCaptureState').textContent = '错误：' + e.message; }); });
  if ($('autoToolMatch')) $('autoToolMatch').addEventListener('change', () => { post('/api/auto-capture', { autoToolMatch: $('autoToolMatch').checked }).catch((e) => { $('autoCaptureState').textContent = '错误：' + e.message; }); });
  if ($('autoEquipTool')) $('autoEquipTool').addEventListener('change', () => { post('/api/auto-capture', { autoEquipTool: $('autoEquipTool').checked }).catch((e) => { $('autoCaptureState').textContent = '错误：' + e.message; }); });
  if ($('soundShinyEnabled')) $('soundShinyEnabled').addEventListener('change', () => { soundCfg.shiny = $('soundShinyEnabled').checked; saveSoundCfg(); });
  if ($('soundTestBtn')) $('soundTestBtn').addEventListener('click', () => { const ok = playChime('shiny', true); if ($('soundAlertState') && !ok) $('soundAlertState').textContent = '当前环境不支持音频输出（浏览器需先点页面再播放）'; });
  if ($('cookPreviewBtn')) $('cookPreviewBtn').addEventListener('click', () => { refreshCookPreview(); });
  if ($('cookOfficialRecipe')) $('cookOfficialRecipe').addEventListener('change', () => { refreshCookPreview(); });
  if ($('cookKeepRare')) $('cookKeepRare').addEventListener('change', () => { refreshCookPreview(); });
  if ($('cookKeepStar3')) $('cookKeepStar3').addEventListener('change', () => { refreshCookPreview(); });
  if ($('cookNowBtn')) $('cookNowBtn').addEventListener('click', async () => {
    const rid = selectedOfficialRecipeId();
    if (!rid || busyCookOfficial) return;
    busyCookOfficial = true;
    try {
      const payload = Object.assign({ recipeId: rid, quantity: Number($('cookOfficialQty').value) || 1 }, cookKeepPayload());
      const res = await fetch('/api/cook-anywhere', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const data = await res.json();
      if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
      $('cookOfficialState').textContent = '已发送烹饪包 recipe=' + data.recipeId + '（单锅 ' + Number($('cookOfficialQty').value || 1) + ' 份），等回执与背包同步';
    } catch (e) { $('cookOfficialState').textContent = '烹饪未发送：' + e.message; }
    busyCookOfficial = false;
  });
  if ($('dailyStatQueryBtn')) $('dailyStatQueryBtn').addEventListener('click', async () => {
    const dv = $('dailyStatDate') ? String($('dailyStatDate').value || '') : '';
    try {
      const res = await fetch('/api/daily' + (dv ? '?date=' + encodeURIComponent(dv) : ''));
      const data = await res.json();
      if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
      renderDailyStats(data);
    } catch (e) { if ($('dailyStatSelected')) $('dailyStatSelected').textContent = '查询失败：' + e.message; }
  });
}

function renderDailyClaim(d) {
  if (!d) return;
  let st = '就绪';
  if (d.finishedAt) st = '上次完成于 ' + new Date(d.finishedAt).toLocaleTimeString();
  if (d.running) st = '运行中：' + (d.currentLabel || d.current || '');
  $('dailyStateText').textContent = st;
  if ($('dailyStartBtn')) $('dailyStartBtn').disabled = d.running === true;
  if ($('dailyStopBtn')) $('dailyStopBtn').disabled = d.running !== true;
  if (Array.isArray(d.sources)) {
    for (const src of d.sources) {
      const hint = $('dly_hint_' + src.key);
      if (hint) {
        hint.textContent = '已内置';
      }
    }
  }
  const box = $('dailyResults');
  if (box) {
    let rKey = '';
    if (Array.isArray(d.sources)) {
      for (const src of d.sources) { if (src && src.result) rKey += String(src.key) + ':' + JSON.stringify(src.result) + ';'; }
    }
    if (rKey === lastDailyResDomKey) return;
    lastDailyResDomKey = rKey;
    box.innerHTML = '';
    if (Array.isArray(d.sources)) {
      const withRes = d.sources.filter((src) => src.result);
      for (const src of withRes) {
        const div = document.createElement('div');
        const r = src.result;
        div.textContent = '· ' + src.label + '：' + (r.note || (r.ok ? '完成' : '-')) + (r.status === 'running' ? '（进行中）' : '');
        box.appendChild(div);
      }
    }
  }
}
async function runDailyClaimRequest(body) {
  try {
    const data = await post('/api/daily-claim', body);
    if (data && data.dailyClaim) {
      if (lastState) lastState.dailyClaim = data.dailyClaim;
      renderDailyClaim(data.dailyClaim);
    }
  } catch (e) {
    $('dailyStateText').textContent = '错误：' + e.message;
  }
}
if ($('dailyStartBtn')) $('dailyStartBtn').addEventListener('click', () => {
  const keys = DAILY_KEYS.filter((k) => { const el = $('dly_' + k); return el && el.checked; });
  runDailyClaimRequest({ start: true, sources: keys });
});
if ($('dailyStopBtn')) $('dailyStopBtn').addEventListener('click', () => { runDailyClaimRequest({ stop: true }); });
const realTpUi = { kind: 'saved', data: { saved: [], players: [], npcs: [] }, fetching: false, lastFetchAt: 0, busy: false, bound: false };
function realTpDistToPlayer(x, z) {
  const st = lastRadarState || (typeof lastState !== 'undefined' ? lastState : null);
  const pl = st && st.radar ? st.radar.player : null;
  if (!pl || pl.x === null || pl.z === null) return null;
  return Math.hypot(Number(x) - Number(pl.x), Number(z) - Number(pl.z));
}
function realTpSetNote(msg, isErr) {
  const note = $('tpRealNote');
  if (!note) return;
  note.textContent = msg;
  note.style.color = isErr ? '#b91c1c' : '';
}
function renderRealTpList() {
  const tabs = [['tpTabSaved', 'saved'], ['tpTabPlayers', 'player'], ['tpTabNpcs', 'npc']];
  for (const pair of tabs) { const b = $(pair[0]); if (b) b.className = 'radar-chip' + (realTpUi.kind === pair[1] ? ' on' : ''); }
  const box = $('realTpListBody');
  if (!box) return;
  box.innerHTML = '';
  const data = realTpUi.data || { saved: [], players: [], npcs: [] };
  const curScene = data.sceneId !== null && data.sceneId !== undefined ? Number(data.sceneId) : null;
  const mkTd = (txt, cls) => { const td = document.createElement('td'); if (cls) td.className = cls; td.textContent = txt; return td; };
  const addRow = (item, nameTxt, distTxt, disabled, kind) => {
    const tr = document.createElement('tr');
    tr.appendChild(mkTd(nameTxt, ''));
    tr.appendChild(mkTd(Number(item.x).toFixed(1) + ', ' + Number(item.z).toFixed(1), ''));
    tr.appendChild(mkTd(distTxt, 'num'));
    const act = document.createElement('td'); act.style.whiteSpace = 'nowrap';
    const goB = document.createElement('button'); goB.type = 'button'; goB.className = 'btn'; goB.textContent = '传送';
    goB.disabled = disabled || realTpUi.busy;
    goB.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); return realTpGo(kind, item.id, item.label || nameTxt); });
    act.appendChild(goB);
    if (kind === 'saved') {
      const delB = document.createElement('button'); delB.type = 'button'; delB.className = 'btn'; delB.textContent = '删除'; delB.style.marginLeft = '6px';
      delB.addEventListener('click', async (ev) => {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        try {
          const r = await post('/api/tp-tool/delete', { id: item.id });
          if (r && Array.isArray(r.saved)) { realTpUi.data.saved = r.saved; renderRealTpList(); }
          realTpSetNote('已删除点位「' + (item.label || '') + '」', false);
        } catch (e) { realTpSetNote('删除失败：' + zhMsg((e && e.message) || String(e)), true); }
      });
      act.appendChild(delB);
    }
    tr.appendChild(act);
    box.appendChild(tr);
  };
  if (realTpUi.kind === 'saved') {
    const list = (data.saved || []).slice().reverse();
    for (const p of list) {
      const cross = p.sceneId !== null && p.sceneId !== undefined && curScene !== null && Number(p.sceneId) !== curScene;
      let nm = p.label || '点位';
      if (cross) nm += '（场景 ' + p.sceneId + '）';
      const d = cross ? null : realTpDistToPlayer(p.x, p.z);
      const distTxt = d === null ? '-' : d.toFixed(1) + 'm';
      addRow(p, nm, distTxt, cross, 'saved');
    }
  } else if (realTpUi.kind === 'player') {
    for (const p of (data.players || [])) { const d = realTpDistToPlayer(p.x, p.z); addRow(p, p.label || '玩家', d === null ? '-' : d.toFixed(1) + 'm', false, 'player'); }
  } else {
    for (const n of (data.npcs || [])) { const d = realTpDistToPlayer(n.x, n.z); addRow(n, n.label || 'NPC', d === null ? '-' : d.toFixed(1) + 'm', false, 'npc'); }
  }
  if (!box.children.length) {
    const tr = document.createElement('tr'), td = document.createElement('td');
    td.colSpan = 4;
    if (realTpUi.kind === 'saved') td.textContent = '尚未保存点位——站在想记住的位置，点上方「保存当前点」即可';
    else if (realTpUi.kind === 'player') td.textContent = '当前暂未发现在线其他玩家的坐标（有同岛玩家进入视野后自动出现）';
    else td.textContent = '当前暂未收录到场景 NPC 坐标（进入新场景或重登后自动刷新）';
    tr.appendChild(td); box.appendChild(tr);
  }
}
async function fetchRealTpState(force) {
  if (realTpUi.fetching) return;
  if (!force && Date.now() - realTpUi.lastFetchAt < 2000) return;
  realTpUi.fetching = true; realTpUi.lastFetchAt = Date.now();
  try {
    const res = await fetch('/api/tp-tool/state');
    const d = await res.json();
    if (d && typeof d === 'object') realTpUi.data = { saved: d.saved || [], players: d.players || [], npcs: d.npcs || [], sceneId: d.sceneId !== undefined ? d.sceneId : null };
  } catch { /* keep last known list on transient error */ }
  realTpUi.fetching = false;
  renderRealTpList();
}
function maybeFetchRealTpState() {
  const panel = $('page-move');
  const onPage = panel && String(panel.className || '').indexOf('active') >= 0;
  if (onPage) fetchRealTpState(false);
}
async function realTpGo(kind, id, label) {
  if (realTpUi.busy) { realTpSetNote('上一次传送尚未完成，请稍候', true); return; }
  realTpUi.busy = true; renderRealTpList();
  realTpSetNote('正在传送至 ' + (label || '') + '...', false);
  try {
    const r = await post('/api/tp-tool/go', { kind, id: String(id) });
    if (r && r.ok === false) throw new Error(r.error || '传送失败');
    const t = r && r.target ? r.target : null;
    realTpSetNote('已传送至 ' + (label || '目标点') + (t ? '（' + Number(t.x).toFixed(1) + ', ' + Number(t.z).toFixed(1) + '）' : ''), false);
    fetchRealTpState(true);
  } catch (e) {
    realTpSetNote('传送失败：' + zhMsg((e && e.message) || String(e)), true);
  }
  realTpUi.busy = false; renderRealTpList();
}
function initRealTeleportCard() {
  if (realTpUi.bound) return;
  realTpUi.bound = true;
  const bindTab = (id, kind) => { const b = $(id); if (b && b.addEventListener) b.addEventListener('click', () => { realTpUi.kind = kind; renderRealTpList(); fetchRealTpState(true); }); };
  bindTab('tpTabSaved', 'saved'); bindTab('tpTabPlayers', 'player'); bindTab('tpTabNpcs', 'npc');
  const qb = $('tpQuestBtn');
  if (qb && qb.addEventListener) qb.addEventListener('click', async () => {
    if (realTpUi.busy) return;
    realTpUi.busy = true; qb.disabled = true;
    realTpSetNote('正在定位追踪任务目标...', false);
    try {
      const r = await post('/api/tp-tool/quest', {});
      const nm = r && r.quest && r.quest.name ? r.quest.name : (r && r.label ? r.label : '任务目标');
      realTpSetNote('已传送至任务目标：' + nm + (r && r.quest && r.quest.via === 'position' ? '（任务坐标点）' : ''), false);
    } catch (e) { realTpSetNote('任务传送失败：' + zhMsg((e && e.message) || String(e)), true); }
    realTpUi.busy = false; qb.disabled = false;
  });
  const sb = $('tpSaveBtn');
  if (sb && sb.addEventListener) sb.addEventListener('click', async () => {
    const input = $('tpSaveName');
    const label = input && input.value ? String(input.value) : '';
    sb.disabled = true;
    try {
      const r = await post('/api/tp-tool/save', { label });
      if (r && Array.isArray(r.saved)) { realTpUi.data.saved = r.saved; realTpUi.kind = 'saved'; renderRealTpList(); }
      if (input) input.value = '';
      realTpSetNote('已保存当前点：' + (r && r.point && r.point.label ? r.point.label : label), false);
    } catch (e) { realTpSetNote('保存失败：' + zhMsg((e && e.message) || String(e)), true); }
    sb.disabled = false;
  });
  const rb = $('tpRefreshListBtn');
  if (rb && rb.addEventListener) rb.addEventListener('click', () => { fetchRealTpState(true).then(() => realTpSetNote('列表已刷新', false)); });
  renderRealTpList();
}

function renderFastTravel(ft) {
  const tb = $('fastTravel');
  if (!tb) return;
  tb.innerHTML = '';
  const points = ft.points || [];
  $('fastTravelCount').textContent = points.length ? ('共 ' + points.length + ' 个点位') : '';
  if (!points.length) {
    tb.innerHTML = '<tr><td colspan="5" class="empty">尚未记录快速传送点位——在游戏内传送一次即可记录</td></tr>';
    return;
  }
  for (const p of points) {
    const labelText = p.label || ('点位 ' + p.pointId);
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="row"></td>';
    tr.children[0].textContent = labelText;
    tr.children[1].textContent = String(p.pointId);
    tr.children[2].textContent = p.sceneId !== null && p.sceneId !== undefined ? String(p.sceneId) : '?';
    tr.children[3].textContent = String(p.count || 0);
    const actions = tr.children[4];
    const go = document.createElement('button');
    go.className = 'btn';
    go.textContent = '前往';
    go.addEventListener('click', async () => {
      const note = $('fastTravelNote');
      if (note) note.textContent = '正在传送至 ' + labelText + '...';
      try {
        await post('/api/fast-travel', { pointId: p.pointId });
        if (note) note.textContent = '已传送至 ' + labelText;
      } catch (err) {
        if (note) note.textContent = '传送失败：' + zhMsg(err.message);
      }
    });
    actions.appendChild(go);
    const rename = document.createElement('button');
    rename.className = 'btn';
    rename.textContent = '重命名';
    rename.addEventListener('click', async () => {
      const label = prompt('点位 ' + p.pointId + (p.sceneId !== null && p.sceneId !== undefined ? '（场景 ' + p.sceneId + '）' : '') + ' 的名称', p.label || '');
      if (label === null) return;
      try { await post('/api/fast-travel-label', { pointId: p.pointId, label }); } catch { /* ignore */ }
    });
    actions.appendChild(rename);
    const del = document.createElement('button');
    del.className = 'btn';
    del.textContent = '删除';
    del.addEventListener('click', async () => {
      if (!confirm('确定删除快速传送点位「' + labelText + '」吗？')) return;
      try {
        const data = await post('/api/fast-travel-delete', { pointId: p.pointId });
        const note = $('fastTravelNote');
        if (note) note.textContent = '已删除 ' + labelText;
        if (lastState && data && data.fastTravel) lastState.fastTravel = data.fastTravel;
        renderFastTravel(data.fastTravel || { points: [] });
      } catch (err) {
        const note = $('fastTravelNote');
        if (note) note.textContent = '删除失败：' + zhMsg(err.message);
      }
    });
    actions.appendChild(del);
    tb.appendChild(tr);
  }
}
let lastCreaturesDomKey = '';
function renderCreatures(list) {
  list = Array.isArray(list) ? list : [];
  const filterEl = $('creatureRarityFilter');
  const filter = filterEl && filterEl.value ? filterEl.value : 'all';
  const starEl = $('creatureStarFilter');
  const starFilter = starEl && starEl.value ? starEl.value : 'all';
  const regionFilterEl = $('creatureRegionFilter');
  let regionFilter = 'all';
  if (regionFilterEl && regionFilterEl.value) regionFilter = regionFilterEl.value;
  const filtered = list.filter((c) => {
    if (filter === 'shiny') {
      if (!(Number(c.colorId) > 0)) return false;
    } else if (filter !== 'all') {
      const r = c.rarity === null || c.rarity === undefined ? null : Number(c.rarity);
      if (filter === 'unknown') { if (r !== null) return false; }
      else if (r !== Number(filter)) return false;
    }
    if (starFilter !== 'all') {
      const s = c.sizeStar === null || c.sizeStar === undefined ? null : Number(c.sizeStar);
      if (s !== Number(starFilter)) return false;
    }
    if (regionFilter !== 'all') { const tl = Array.isArray(c.terrainLayers) ? c.terrainLayers : []; if (tl.indexOf(regionFilter) < 0) return false; }
    return true;
  });
  // Sort: rarity high->low (unknown last), then sizeStar high->low, then nearest first.
  const sorted = filtered.slice().sort((a, b) => {
    const ra = a.rarity === null || a.rarity === undefined ? -1 : Number(a.rarity);
    const rb = b.rarity === null || b.rarity === undefined ? -1 : Number(b.rarity);
    if (rb !== ra) return rb - ra;
    const sa = Number(a.sizeStar) || 0, sb = Number(b.sizeStar) || 0;
    if (sb !== sa) return sb - sa;
    const da = a.distance === null || a.distance === undefined ? Infinity : Number(a.distance);
    const db = b.distance === null || b.distance === undefined ? Infinity : Number(b.distance);
    if (da !== db) return da - db;
    return String(a.guid).localeCompare(String(b.guid));
  });
  let countText = '';
  if (filtered.length === list.length) { if (list.length) countText = '(' + list.length + ')'; }
  else countText = '(' + filtered.length + '/' + list.length + ')';
  $('creatureCount').textContent = countText;
  const tb = $('creatures');
  // G.4 cache exception / F.2: skip rebuilding up to 120 rows when inputs unchanged.
  let domKey = filter + '|' + starFilter + '|' + regionFilter + '|' + list.length + '|' + filtered.length + ':';
  for (const c of sorted.slice(0, 120)) {
    domKey += c.guid + ':' + (c.nameZh || c.name) + ':' + c.rarity + ':' + (c.sizeStar || 0) + ':' + c.kind + ':' + c.configId + ':' + (c.distance === null || c.distance === undefined ? '-' : c.distance.toFixed(1)) + ':' + (c.x === null ? '-' : c.x) + ':' + (c.z === null ? '-' : c.z) + ':' + (c.isFishKing ? 1 : 0) + ':' + (c.colorId || 0) + ':' + (c.terrainRegion || '') + ':' + (c.heightDiff || 0) + ',';
  }
  if (domKey === lastCreaturesDomKey) return;
  lastCreaturesDomKey = domKey;
  tb.innerHTML = '';
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="9" class="empty">暂无生物数据（尚未收到 SelfEnterSceneNotify / cmd 5001）</td></tr>';
    return;
  }
  if (!filtered.length) {
    tb.innerHTML = '<tr><td colspan="9" class="empty">没有符合筛选条件的生物</td></tr>';
    return;
  }
  for (const c of sorted.slice(0, 120)) {
    const dispName = c.nameZh || c.name || ('#' + c.guid);
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td></td><td></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"></td><td></td>';
    const isShinyRow = Number(c.colorId) > 0;
    let nmLine = dispName;
    if (isShinyRow) nmLine += ' ✨焕彩';
    if (c.isFishKing) nmLine += ' ♛';
    tr.children[0].textContent = nmLine;
    if (isShinyRow) { tr.children[0].style.color = '#c026d3'; tr.children[0].style.fontWeight = '700'; } else { tr.children[0].style.color = ''; tr.children[0].style.fontWeight = ''; }
    let tip = 'cfg ' + c.configId;
    if (c.colorId) tip += isShinyRow ? (' · 焕彩/炫彩变体（color_id=' + c.colorId + '，非物种稀有度）') : (' · 颜色 ' + c.colorId);
    if (c.outConfigId !== null && c.outConfigId !== undefined) tip += ' · out ' + c.outConfigId;
    if (c.dropItem && c.dropItem.configId !== undefined) tip += ' · 掉落 ' + c.dropItem.configId + 'x' + (c.dropItem.count || 1);
    if (c.isAllowedPickup) tip += ' · 可拾取';
    if (c.isFishKing) tip += ' · 金边鱼影标记（f61）';
    if (c.outDataMap && Object.keys(c.outDataMap).length) tip += ' · outData ' + JSON.stringify(c.outDataMap);
    tr.children[0].title = tip;
    let kindLabel = KIND_ZH[c.kind] || c.kind || '';
    if (c.terrainRegion) kindLabel += ' · ' + c.terrainRegion;
    tr.children[1].textContent = kindLabel;
    if (Array.isArray(c.terrainLayers) && c.terrainLayers.length) tr.children[1].title = '地形区域：' + c.terrainLayers.join('、') + (typeof c.groundY === 'number' ? ' · 地面高度 ' + c.groundY.toFixed(2) + 'm' : '');
    else tr.children[1].title = '';
    tr.children[1].className = 'kind-' + (c.kind || 'unknown');
    tr.children[2].textContent = RARITY_ZH[c.rarity] || '-';
    tr.children[2].className = 'rarity-' + (c.rarity || 'unknown');
    tr.children[3].textContent = c.sizeStar ? String(c.sizeStar) + '★' : '-';
    tr.children[3].className = 'num size-star';
    tr.children[4].textContent = String(c.configId);
    let distText = '-';
    if (c.distance !== null && c.distance !== undefined) distText = c.distance.toFixed(1);
    if (typeof c.heightDiff === 'number' && Math.abs(c.heightDiff) >= 0.2) {
      const sign = c.heightDiff > 0 ? '+' : '';
      distText += '（高差' + sign + c.heightDiff.toFixed(1) + 'm）';
      tr.children[5].title = '相对所在地面高差 ' + sign + c.heightDiff.toFixed(1) + 'm（地面海拔 ' + (typeof c.groundY === 'number' ? c.groundY.toFixed(2) : '?') + 'm）';
    } else tr.children[5].title = '';
    tr.children[5].textContent = distText;
    tr.children[6].textContent = c.x === null ? '-' : Number(c.x).toFixed(1);
    tr.children[7].textContent = c.z === null ? '-' : Number(c.z).toFixed(1);
    const btn = document.createElement('button');
    btn.className = 'btn row-btn';
    btn.textContent = '捕捉';
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      $('creatureActionState').textContent = '正在捕捉 ' + dispName + '...';
      try {
        const data = await post('/api/capture', { guid: c.guid });
        const cap = data && data.capture ? data.capture : {};
        const capName = c.nameZh || cap.name || dispName;
        $('creatureActionState').textContent = '已发送捕捉请求：' + capName + (cap.rpcId !== null && cap.rpcId !== undefined ? '（rpc ' + cap.rpcId + '）' : '');
      } catch (e) {
        $('creatureActionState').textContent = '捕捉失败：' + zhMsg(e.message);
        btn.disabled = false;
      }
    });
    tr.children[8].appendChild(btn);
    tb.appendChild(tr);
  }
}
function renderChopState(j) {
  if (!$('chopState')) return;
  if ($('chopLive')) $('chopLive').textContent = '场上树木 ' + (j.treesLive || 0);
  if ($('chopEnabled') && !busyChop) $('chopEnabled').checked = j.active === true;
  const parts = [];
  if (j.active) {
    const tName = j.target ? (j.target.nameZh || j.target.name || ('#' + j.target.guid)) : '';
    parts.push('运行中：' + (PHASE_ZH[j.phase] || j.phase || '') + (tName ? ' · ' + tName : ''));
  } else if (j.lastRun) {
    parts.push('上次：' + (REASON_ZH[j.lastRun.reason] || j.lastRun.reason || '') + ' · 完成 ' + (j.trees || 0) + '/' + (j.planned || 0) + ' 棵');
  } else parts.push('空闲');
  parts.push('命中 ' + (j.hits || 0));
  if (j.picks) parts.push('拾取 ' + j.picks);
  if (j.refused) parts.push('被拒 ' + j.refused);
  if (j.skippedFar) parts.push('超距跳过 ' + j.skippedFar);
  if (j.teleports) parts.push('上报传送 ' + j.teleports);
  if (j.templateF2) parts.push('模板 f2=' + j.templateF2 + (j.templateLearned ? '（已学）' : '（默认）'));
  if (j.lastError) parts.push(zhMsg(j.lastError));
  $('chopState').textContent = parts.join(' · ');
}
function renderMiningState(j) {
  if (!$('mineState')) return;
  if ($('mineLive')) $('mineLive').textContent = '场上矿点 ' + (j.oresLive || 0);
  if ($('mineEnabled') && !busyMine) $('mineEnabled').checked = j.active === true;
  const parts = [];
  if (j.active) {
    const t = j.target;
    parts.push('运行中：' + (PHASE_ZH[j.phase] || j.phase || '') + (t ? ' · ' + (t.nameZh || t.name || ('#' + t.guid)) : ''));
  } else if (j.lastRun) {
    parts.push('上次：' + (REASON_ZH[j.lastRun.reason] || j.lastRun.reason || '') + ' · 已挖 ' + (j.ores || 0) + '/' + (j.planned || 0));
  } else parts.push('空闲');
  parts.push('命中 ' + (j.hits || 0));
  if (j.picks) parts.push('拾取 ' + j.picks);
  if (j.gains) parts.push('直接获得 ' + j.gains);
  if (j.refused) parts.push('被拒 ' + j.refused);
  if (j.skippedFar) parts.push('超距跳过 ' + j.skippedFar);
  if (j.teleports) parts.push('上报传送 ' + j.teleports);
  if (j.templateF2) parts.push('模板 f2=' + j.templateF2 + (j.templateLearned ? '（已学）' : '（默认）'));
  if (j.lastError) parts.push(zhMsg(j.lastError));
  $('mineState').textContent = parts.join(' · ');
}
function renderMeteoriteState(j) {
  if (!$('meteoriteState')) return;
  if ($('meteoriteLive')) $('meteoriteLive').textContent = '场上陨星矿 ' + (j.meteoritesLive || 0);
  if ($('meteoriteEnabled') && !busyMeteorite) $('meteoriteEnabled').checked = j.active === true;
  const parts = [];
  if (j.active) {
    const t = j.target;
    const tName = t ? (t.nameZh || t.name || ('#' + t.guid)) : '';
    parts.push('运行中：' + (PHASE_ZH[j.phase] || j.phase || '') + (tName ? ' · ' + tName : ''));
  } else if (j.lastRun) {
    parts.push('上次：' + (REASON_ZH[j.lastRun.reason] || j.lastRun.reason || '') + ' · 已挖 ' + (j.ores || 0) + '/' + (j.planned || 0));
  } else parts.push('空闲');
  parts.push('已挖 ' + (j.ores || 0));
  if (j.teleports) parts.push('传送 ' + j.teleports);
  if ($('meteoriteFillPit') && !busyMeteorite) $('meteoriteFillPit').checked = j.fillPit === true;
  if (j.pitsLive) parts.push('未填土坑 ' + j.pitsLive);
  if (j.pitsFilled) parts.push('已填坑 ' + j.pitsFilled);
  if (j.fillFailed) parts.push('填坑失败 ' + j.fillFailed);
  if (j.refused) parts.push('被拒 ' + j.refused);
  if (j.timeouts) parts.push('超时 ' + j.timeouts);
  if (j.lastError) parts.push(zhMsg(j.lastError));
  $('meteoriteState').textContent = parts.join(' · ');
}
let busyLoot = false;
let busyMushroom = false;
let busyShellGather = false;
let busyChop = false;
let busyMine = false;
let busyMeteorite = false;
let busySnowdrift = false;
let busyStarEvents = false;
function renderStarEvents(s) {
  const flyingOn = s.catchShootingStar === true;
  const pickOn = s.pickDriftingStar === true;
  if (!busyStarEvents) {
    if ($('starCatchFlying')) $('starCatchFlying').checked = flyingOn;
    if ($('starPickDrifting')) $('starPickDrifting').checked = pickOn;
    if ($('starCatchRangeM') && s.catchRangeM !== undefined) $('starCatchRangeM').value = String(s.catchRangeM);
    }
  if ($('starFlyingLive')) $('starFlyingLive').textContent = '场上飞流星 ' + (s.flyingStarsLive || 0);
  if ($('starDriftingLive')) $('starDriftingLive').textContent = '场上漂流星 ' + (s.driftingStarsLive || 0);
  const fparts = [];
  fparts.push(flyingOn ? '已开启' : '已关闭');
  fparts.push('已捕 ' + (s.caught || 0));
  if (s.inFlightCatch) fparts.push('进行中 ' + s.inFlightCatch);
  if (s.refused) fparts.push('被拒 ' + s.refused);
  if (s.lastError) fparts.push(zhMsg(s.lastError));
  if ($('starFlyingStateText')) $('starFlyingStateText').textContent = fparts.join(' · ');
  const dparts = [];
  dparts.push(pickOn ? '已开启' : '已关闭');
  dparts.push('瞬移 ' + (s.teleports || 0) + ' 次');
  if (s.teleported) dparts.push('瞬移锚定中');
  dparts.push('已拾取 ' + (s.picked || 0));
  if (s.inFlightPick) dparts.push('进行中 ' + s.inFlightPick);
  if (s.refused) dparts.push('被拒 ' + s.refused);
  if (s.lastError) dparts.push(zhMsg(s.lastError));
  if ($('starDriftingStateText')) $('starDriftingStateText').textContent = dparts.join(' · ');
}
function renderShellGather(s) {
  if (!$('shellGatherStateText')) return;
  if (!busyShellGather) {
    $('shellGatherEnabled').checked = s.enabled === true;
    $('shellGatherShells').checked = s.includeShells !== false;
    $('shellGatherCorals').checked = s.includeCorals !== false;
    $('shellGatherCatchSea').checked = s.catchSea === true;
  }
  if ($('shellLive')) $('shellLive').textContent = '场上贝壳 ' + (s.shellsLive || 0) + ' · 珊瑚 ' + (s.coralsLive || 0) + ' · 海岸生物 ' + (s.seaLive || 0);
  const parts = [];
  parts.push(s.enabled ? '已开启' : (s.lastRunFinished ? '已完成，已自动关闭' : '已关闭'));
  parts.push('瞬移 ' + (s.teleports || 0) + ' 次');
  if (s.teleported) parts.push('瞬移锚定中（' + s.seekPhase + '）');
  parts.push('拾取贝壳/珊瑚 ' + (s.picked || 0));
  if (s.catchSea) parts.push('抓海岸生物 ' + (s.seaCaught || 0) + '（出钳 ' + (s.seaAttempts || 0) + ' 次）');
  if (s.seaPaused) parts.push('体力 0：抓生物暂停，拾取继续');
  parts.push('被拒 ' + (s.refused || 0) + ' · 超时 ' + (s.timeouts || 0));
  if (s.lastError) parts.push(s.lastError);
  $('shellGatherStateText').textContent = parts.join(' · ');
}
function renderSnowdrift(s) {
  if (!$('snowdriftStateText')) return;
  if (!busySnowdrift) {
    $('snowdriftEnabled').checked = s.enabled === true;
    if (s.rangeM !== undefined) $('snowdriftRangeM').value = String(s.rangeM);
    if (s.gatherRangeM !== undefined) $('snowdriftGatherRangeM').value = String(s.gatherRangeM);
  }
  if ($('snowdriftLive')) $('snowdriftLive').textContent = '场上雪堆 ' + (s.snowdriftsLive || 0);
  const parts = [];
  parts.push(s.enabled ? '已开启' : '已关闭');
  parts.push('瞬移 ' + (s.teleports || 0) + ' 次');
  if (s.teleported) parts.push('瞬移锚定中（' + s.seekPhase + '）');
  parts.push('已扫雪堆 ' + (s.swept || 0));
  parts.push('雪晶 +' + (s.crystals || 0));
  if (s.attempts) parts.push('尝试 ' + s.attempts);
  if (s.refused) parts.push('被拒 ' + s.refused);
  if (s.timeouts) parts.push('超时 ' + s.timeouts);
  if (s.lastRewards && s.lastRewards.length) parts.push('上次奖励 ' + s.lastRewards.map((r) => r.configId + '×' + r.count).join('、'));
  if (s.lastError) parts.push(s.lastError);
  $('snowdriftStateText').textContent = parts.join(' · ');
}
function renderMushroom(s) {
  if (!$('mushroomStateText')) return;
  if (!busyMushroom) {
    $('mushroomEnabled').checked = s.enabled === true;
    $('mushroomIncMush').checked = s.includeMushrooms !== false;
    $('mushroomIncWeed').checked = s.includeWeeds !== false;
  }
  if ($('mushroomLive')) $('mushroomLive').textContent = '场上蘑菇 ' + (s.mushroomsLive || 0) + ' · 杂草 ' + (s.weedsLive || 0);
  const parts = [];
  parts.push(s.enabled ? '已开启' : '已关闭');
  parts.push('瞬移 ' + (s.teleports || 0) + ' 次');
  if (s.teleported) parts.push('瞬移锚定中（' + s.seekPhase + '）');
  parts.push('已采：蘑菇 ' + (s.mushroomPicked || 0) + ' · 杂草 ' + (s.weedPicked || 0) + '（总 ' + (s.picked || 0) + '）· 被拒 ' + (s.refused || 0) + ' · 超时 ' + (s.timeouts || 0));
  if (s.lastError) parts.push(s.lastError);
  $('mushroomStateText').textContent = parts.join(' · ');
}
function renderLootPickup(s) {
  if (!$('lootStateText')) return;
  if (!busyLoot) {
    $('lootEnabled').checked = s.enabled === true;
    $('lootIgnoreDropped').checked = s.ignoreDropped !== false;
    if (document.activeElement !== $('lootFilterText')) $('lootFilterText').value = s.filterText || '';
      }
  if ($('lootLive')) $('lootLive').textContent = '场上掉落 ' + (s.dropsLive || 0);
  const parts = [];
  parts.push(s.enabled ? '已开启' : '已关闭');
  parts.push('瞬移 ' + (s.teleports || 0) + ' 次');
  if (s.teleported) parts.push('瞬移锚定中');
  parts.push('已发 ' + (s.attempts || 0) + ' · 已拾 ' + (s.picked || 0) + ' · 被拒 ' + (s.refused || 0) + ' · 超时 ' + (s.timeouts || 0));
  if (s.lastError) parts.push(s.lastError);
  $('lootStateText').textContent = parts.join(' · ');
}
function isAutomationEnableCall(url, body) {
  if (!body || typeof body !== 'object') return false;
  if (url === '/api/auto-capture' || url === '/api/auto-gather' || url === '/api/auto-water' || url === '/api/auto-eat' || url === '/api/auto-cook' || url === '/api/auto-refresh') return body.enabled === true;
  if (url === '/api/shell-gather' || url === '/api/snowdrift-gather' || url === '/api/mushroom-gather' || url === '/api/loot-pickup') return body.enabled === true;
  if (url === '/api/flower-pick' || url === '/api/shake-tree') return body.enabled === true;
  if (url === '/api/star-events') return body.catchShootingStar === true || body.pickDriftingStar === true;
  if (url === '/api/chop/all' || url === '/api/mining/all' || url === '/api/meteorite/all') return true;
  return false;
}
let multiGuardModalResolve = null;
function closeMultiGuardModal(result) {
  const m = $('multiGuardModal');
  if (m && m.style) m.style.display = 'none';
  const r = multiGuardModalResolve;
  multiGuardModalResolve = null;
  if (r) r(result);
}
function confirmMultiGuardRisk(extraText) {
  const m = $('multiGuardModal');
  if (!m) return Promise.resolve(false);
  const desc = $('multiGuardModalDesc');
  if (desc) {
    let t = '多人同岛时使用自动瞬移、批量发包容易被其他玩家或平台风控察觉，可能导致强制下线、账号封禁或被举报，建议等其他玩家离开并确认安全后再恢复自动化。';
    if (extraText) t += extraText;
    desc.textContent = t;
  }
  const chk = $('multiGuardRiskCheck');
  if (chk) chk.checked = false;
  const btn = $('multiGuardConfirmBtn');
  if (btn) btn.disabled = true;
  if (m.style) m.style.display = 'flex';
  return new Promise((resolve) => { multiGuardModalResolve = resolve; });
}
async function post(url, body) {
  if (lastState && lastState.multiGuard && lastState.multiGuard.tripped && lastState.multiGuard.enabled !== false && isAutomationEnableCall(url, body)) {
    const okRisk = await confirmMultiGuardRisk('你正要开启一项自动化功能。确认后本次会先解除锁定，再执行你的开启操作（仅恢复你本次手动选择的项）。');
    if (!okRisk) return { cancelled: true };
    const r = await postRaw('/api/multiplayer-guard', { resume: true, confirmRisk: true, restorePrev: false });
    if (lastState && r && r.multiGuard) lastState.multiGuard = r.multiGuard;
  }
  return postRaw(url, body);
}
function renderMultiGuard(s) {
  const b = $('multiGuardBanner');
  if (!b) return;
  const tog = $('multiGuardEnabledToggle');
  if (tog && (typeof document === 'undefined' || document.activeElement !== tog)) tog.checked = s.enabled !== false;
  const resumeBtn = $('multiGuardResumeBtn');
  const stopBtn = $('multiGuardStopBtn');
  const title = $('multiGuardBannerTitle');
  const desc = $('multiGuardBannerDesc');
  if (s.tripped) {
    if (b.style) { b.style.display = 'block'; b.style.borderColor = '#e5484d'; b.style.background = 'rgba(229,72,77,0.12)'; }
    if (title) { title.style.color = '#ff4d4f'; title.textContent = '⚠️ 多人同岛保护已触发：全部自动化已紧急关闭'; }
    if (desc) {
      let t = '当前检测到同岛其他玩家 ' + (s.otherPlayersCount || 0) + ' 名';
      const pNames = Array.isArray(s.players) ? s.players.map(p => p && (p.name || p.uid)).filter(Boolean).slice(0, 4) : [];
      if (pNames.length) t += '（' + pNames.join('、') + (s.otherPlayersCount > pNames.length ? ' 等' : '') + '）';
      if (s.otherPlayersCount === 0) t += '（目前玩家已离开场景）';
      const labels = Array.isArray(s.stoppedLabels) ? s.stoppedLabels : [];
      if (labels.length) t += '；本次已关闭：' + labels.join('、');
      t += '。重新开启前需要逐项阅读并确认风险。';
      desc.textContent = t;
    }
    if (resumeBtn) resumeBtn.style.display = 'inline-block';
    if (stopBtn) stopBtn.style.display = 'none';
  } else if (s.overrideActive) {
    if (b.style) { b.style.display = 'block'; b.style.borderColor = '#d97706'; b.style.background = 'rgba(217,119,6,0.12)'; }
    if (title) { title.style.color = '#d97706'; title.textContent = '⚠️ 多人同岛风险放行中（当前仍有 ' + (s.otherPlayersCount || 0) + ' 名其他玩家）'; }
    if (desc) desc.textContent = '你已通过风险确认恢复自动化。若人员构成变化（有新玩家进入或离开后重进），保护会自动重新触发并再次关闭所有自动化。';
    if (resumeBtn) resumeBtn.style.display = 'none';
    if (stopBtn) stopBtn.style.display = 'inline-block';
  } else {
    if (b.style) b.style.display = 'none';
  }
}
function renderAuto(st) {
  const ac = st.autoCapture || {};
  const ae = st.autoEat || {};
  const ak = st.autoCook || {};
  if (!busyCapture) {
    $('autoCapture').checked = ac.enabled === true;
    if ($('autoSkipCommon')) $('autoSkipCommon').checked = ac.skipCommon === true;
    if ($('autoSkipShiny')) $('autoSkipShiny').checked = ac.skipShiny === true;
    if ($('autoOnlyShiny')) $('autoOnlyShiny').checked = ac.onlyShiny === true;
    if ($('autoToolMatch')) $('autoToolMatch').checked = ac.autoToolMatch !== false;
    if ($('autoEquipTool')) $('autoEquipTool').checked = ac.autoEquipTool === true;
    if (ac.priority && $('autoPriority')) $('autoPriority').value = ac.priority;
    if ($('autoInterval') && ac.governorMs !== undefined && ac.governorMs !== null) $('autoInterval').value = String(ac.governorMs);
    if (ac.depth) $('autoDepth').value = String(ac.depth);
  }
  const positioned = Array.isArray(st.creatures) ? st.creatures.filter((c) => c.x !== null && c.z !== null).length : 0;
  if ($('autoCaptureLive')) $('autoCaptureLive').textContent = '场上生物 ' + positioned;
  let s = '已关闭';
  if (ac.enabled) {
    if (ac.currentTarget) s = '正在捕捉 ' + (ac.currentTarget.nameZh || ac.currentTarget.name || ac.currentTarget.guid);
    else if (positioned) s = '等待目标出现';
    else s = '等待目标（暂无生物坐标）';
  }
  s += ' · 已捕获 ' + (ac.captured || 0);
  const capDepth = ac.effectiveDepth || ac.depth || 1;
  if (ac.governorMs) s += ' · 间隔 ' + ac.governorMs + 'ms · 并发 ' + capDepth + (ac.inFlight ? '（进行中 ' + ac.inFlight + '）' : '');
  if (ac.priority && ac.priority !== 'nearest') s += ' · ' + (PRIORITY_ZH[ac.priority] || ac.priority);
  if (ac.configLimit) s += ' · 上限 ' + ac.configLimit;
  if (ac.governBackoffMs > 0) s += ' · 限速退避 ' + ac.governBackoffMs + 'ms';
  if (ac.skipCommon) s += ' · 跳过普通品质';
  if (ac.skipShiny) s += ' · 不抓焕彩';
  if (ac.onlyShiny) s += ' · 只抓焕彩';
  if (ac.failed) s += ' · 失败 ' + ac.failed;
  if (ac.rateLimited) s += ' · 限速 ' + ac.rateLimited;
  if (ac.lastError) s += ' · ' + zhMsg(ac.lastError);
  $('autoCaptureState').textContent = s;
  const aw = st.autoWater || {};
  if (!busyWater) {
    if ($('autoWater')) $('autoWater').checked = aw.enabled === true;
    if ($('autoWaterBatch') && aw.batch !== undefined) $('autoWaterBatch').value = String(aw.batch);
    if ($('autoWaterIntervalMs') && aw.intervalMs !== undefined) $('autoWaterIntervalMs').value = String(aw.intervalMs);
  }
  if ($('autoWaterLive')) $('autoWaterLive').textContent = '可浇水 ' + (aw.candidates !== undefined ? aw.candidates : 0) + ' · 已浇 ' + (aw.watered || 0);
  let awTxt = aw.enabled ? '已开启' : '已关闭';
  if (aw.watered) awTxt += ' · 已浇水 ' + aw.watered;
  if (aw.teleports) awTxt += ' · 瞬移 ' + aw.teleports + ' 次';
  if (aw.seekPhase === 'settle') awTxt += ' · 落点就位中';
  else if (aw.seekPhase === 'anchored') awTxt += ' · 花旁浇水';
  if (aw.failed) awTxt += ' · 失败 ' + aw.failed;
  if (aw.lastError) awTxt += ' · ' + escHtml(zhMsg(aw.lastError));
  setHtmlIfChanged($('autoWaterState'), awTxt);
  renderFlowerPickShake(st);
  renderCollectUnified(st);
  const ar = st.autoRefresh || {};
  if (!busyRefresh) {
    $('autoRefresh').checked = ar.enabled === true;
    if (ar.mode === 'switch' || ar.mode === 'resync') $('refreshMode').value = ar.mode;
    if (ar.delayMs) $('refreshDelay').value = String(ar.delayMs);
  }
  let r = ar.enabled === false ? '已关闭' : '已开启';
  r += ' · ' + (ar.mode === 'resync' ? '原地重同步同场景' : '10030 场景往返');
  if (ar.phase && ar.phase !== 'idle') r += ' · ' + (PHASE_ZH[ar.phase] || ar.phase);
  r += ' · 已刷新 ' + (ar.completed || 0);
  if (ar.failures) r += ' · 失败 ' + ar.failures;
  if (ar.targetScene !== null && ar.targetScene !== undefined) r += ' · 场景 ' + ar.targetScene;
  if (ar.auxScene !== null && ar.auxScene !== undefined) r += ' / 辅助场景 ' + ar.auxScene;
  if (ar.mode === 'resync') r += ' · 同场景同步 cmd ' + (ar.syncCmd || 5026);
  if (ar.mode === 'resync' && ar.hasResync === false) r += ' · 等待当前场景';
  if (ar.lastError) r += ' · ' + zhMsg(ar.lastError);
  $('autoRefreshState').textContent = r;
  if (!busyEat) {
    $('autoEat').checked = ae.enabled === true;
    if ($('autoEatThreshold') && ae.threshold !== undefined) $('autoEatThreshold').value = String(ae.threshold);
    if ($('autoEatGold')) $('autoEatGold').checked = ae.useGoldFood === true;
    if ($('autoEatEdible')) $('autoEatEdible').checked = ae.useEdibleIngredients === true;
    if ($('autoEatFixedMode')) $('autoEatFixedMode').checked = ae.fixedMode === true;
  }
  syncAutoEatFixedDish(ae);
  if ($('autoEatLive')) {
    const sp = (ae.staminaPoints === null || ae.staminaPoints === undefined) ? '-' : ae.staminaPoints;
    const sl = ae.staminaLimit === null || ae.staminaLimit === undefined ? '-' : ae.staminaLimit;
    $('autoEatLive').textContent = '体力 ' + sp + '/' + sl + ' · 食物 ' + (ae.knownFoods || 0);
  }
  let e = ae.enabled ? '已开启' : '已关闭';
  if (ae.fixedMode) e += ' · 固定料理模式';
  e += ' · 已进食 ' + (ae.fed || 0) + ' 次';
  if (ae.staminaPoints !== null && ae.staminaPoints !== undefined) e += ' · 力气 ' + ae.staminaPoints + (ae.staminaLimit ? '/' + ae.staminaLimit : '');
  if (ae.nextFood) {
    const nfInfo = ae.nextFoodInfo || null;
    const nfCfg = ae.nextFood.configId;
    const foodLabel = nfInfo || nfCfg ? foodChipHtml(nfInfo, nfCfg) : '';
    let srcTag = '';
    if (String(ae.nextFoodSource || '').indexOf('slot-') === 0) srcTag = '（餐格' + String(ae.nextFoodSource).slice(5) + '）';
    e += ' · 下一口 ' + (foodLabel || ('料理 #' + escHtml(nfCfg || ae.nextFood.guid))) + srcTag;
    if (nfInfo && nfInfo.baseStrength) e += '（+' + escHtml(nfInfo.baseStrength) + ' 体力）';
  } else if (ae.enabled) {
    e += ' · 暂无可用食物';
  }
  if (ae.backoffMs > 0) e += ' · 退避 ' + ae.backoffMs + 'ms';
  if (ae.knownFoods !== undefined) e += ' · 可用食物 ' + ae.knownFoods;
  if (ae.offUntil && ae.offUntil > Date.now()) e += ' · 熔断暂停 ' + Math.ceil((ae.offUntil - Date.now()) / 1000) + 's';
  if (ae.lastError) e += ' · ' + escHtml(zhMsg(ae.lastError));
  setHtmlIfChanged($('autoEatState'), e);
  if (!busyCook) {
    $('autoCook').checked = ak.enabled === true;
    if (ak.intervalMs) $('autoCookInterval').value = String(ak.intervalMs);
  }
  syncAutoCookRecipeSelect(ak);
  let k = ak.enabled ? '已开启' : '已关闭';
  k += ' · 直连 3935';
  if (ak.selectedRecipeId) {
    const selRec = Array.isArray(ak.learnedRecipes) ? ak.learnedRecipes.find((r) => Number(r.recipeId) === Number(ak.selectedRecipeId)) : null;
    const recipeLabel = foodChipHtml(ak.selectedDishInfo, ak.selectedDishConfigId || ak.selectedRecipeId) || escHtml(ak.selectedRecipeName || ('菜谱 #' + ak.selectedRecipeId));
    k += ' · 菜谱 ' + recipeLabel;
    if (ak.selectedApplianceZh) k += '（' + escHtml(ak.selectedApplianceZh) + '）';
    if (ak.selectedDishConfigId) {
      k += ' · 料理（背包 ' + (ak.selectedDishBagCount || 0) + '）';
    }
    if (selRec && selRec.proficiency) k += ' · 熟练 ' + escHtml(selRec.proficiency);
    if (ak.enabled && !ak.sceneStoveFound) k += ' · 当前场景未找到烹饪台（10261）';
  } else {
    k += ' · 请在下拉框选择已学会菜谱（未显示时先进入游戏等待服务器下发菜谱列表）';
  }
  if (ak.directPending) k += ' · 烹饪中 ' + (ak.directPendingMs || 0) + 'ms';
  if (ak.directLast && ak.directLast.ok) {
    const dl = ak.directLast;
    const dlCfg = dl.resultFoodConfigId || dl.foodConfigId;
    const dlLabel = foodChipHtml(ak.directLastInfo, dlCfg) || ('料理 #' + escHtml(dlCfg || ''));
    k += ' · 上次 ' + dlLabel + ' ×' + (dl.resultCount || dl.quantity || 1);
  }
  k += ' · 已烹饪 ' + (ak.completed || 0) + ' · 尝试 ' + (ak.attempts || 0);
  if (ak.backoffMs > 0) k += ' · 退避 ' + ak.backoffMs + 'ms';
  if (ak.lastError) k += ' · ' + escHtml(zhMsg(ak.lastError));
  setHtmlIfChanged($('autoCookState'), k);

  const asl = st.autoSell || {};
  let asTxt = '就绪';
  if (asl.running) {
    if (asl.current) {
      asTxt = '正在出售 ' + escHtml(asl.current.nameZh || asl.current.name) + ' ' + (asl.current.sold || 0) + '/' + (asl.current.total || 0);
      if (asl.queueLength) asTxt += ' · 队列剩余 ' + asl.queueLength;
    } else {
      asTxt = '启动中...';
    }
    if (asl.soldUnits) asTxt += ' · 已售 ' + asl.soldUnits + (asl.totalUnits ? '/' + asl.totalUnits : '') + ' 只（' + (asl.batches || 0) + ' 批）';
    if (asl.estimatedGold) asTxt += ' · 预计 ' + asl.estimatedGold + ' 金币';
    if (asl.earnedGold) asTxt += ' · 实收 ' + asl.earnedGold + ' 金币';
    if (asl.backoffMs > 0) asTxt += ' · 退避 ' + asl.backoffMs + 'ms';
    if (asl.pending) asTxt += ' · 等待服务器回复';
  } else if (asl.last) {
    asTxt = escHtml(zhMsg(asl.last.detail || (asl.last.ok ? '完成' : '失败')));
  } else if (asl.hasNpc === false) {
    asTxt = '附近暂无商店价格表（靠近商店/集市后自动获取出售 NPC 与价格）';
  }
  setHtmlIfChanged($('autoSellState'), asTxt);
  if (!busyAutoSellPeriodic) {
    $('autoSellPeriodic').checked = asl.periodicEnabled === true;
    if (asl.periodicHours) $('autoSellPeriodicHours').value = String(asl.periodicHours);
  }
  let ps = '定时自动出售：已关闭';
  if (asl.periodicEnabled) {
    ps = '定时自动出售：每 ' + (asl.periodicHours || 1) + ' 小时一次';
    if (asl.periodicNextInMs) {
      const mins = Math.max(1, Math.ceil(asl.periodicNextInMs / 60000));
      ps += ' · 下次还有 ' + (mins >= 60 ? Math.floor(mins / 60) + ' 小时 ' + (mins % 60) + ' 分' : mins + ' 分');
    }
    if (asl.periodicLastRunAt) ps += ' · 上次 ' + new Date(asl.periodicLastRunAt).toLocaleTimeString();
    if (asl.periodicLastError) ps += ' · ' + escHtml(zhMsg(asl.periodicLastError));
  }
  $('autoSellPeriodicState').textContent = ps;
  let asDetail = '';
  if (asl.hasNpc === false) asDetail = '尚未记录出售商店 NPC——请去格连商店找格连，或先手动出售一件物品';
  else {
    const npcs = asl.sceneNpcs || [];
    if (npcs.length) asDetail += '出售商店：' + escHtml(npcs[0].nameZh || npcs[0].name || ('#' + npcs[0].npcConfigId)) + '（' + (npcs[0].itemCount || 0) + ' 种商品配置）';
    else if (asl.learnedNpcConfigId) asDetail += '最近出售商店：' + escHtml(asl.learnedNpcNameZh || asl.learnedNpcName || ('#' + asl.learnedNpcConfigId));
    if (asl.skippedUnsellable) asDetail += (asDetail ? ' · ' : '') + '已跳过 ' + asl.skippedUnsellable + ' 个不可出售/已装备物品';
    if (asl.totalUnits || asl.estimatedGold || asl.earnedGold) {
      let gold = '数量 ' + (asl.soldUnits || 0) + '/' + (asl.totalUnits || 0);
      if (asl.estimatedGold) gold += ' · 预计 ' + asl.estimatedGold;
      if (asl.earnedGold) gold += ' · 实收 ' + asl.earnedGold;
      if (asl.priceSource === 'shop-allowlist') gold += ' · 商店价目';
      asDetail += (asDetail ? ' · ' : '') + gold;
    }
  }
  if (asl.lastError && !(asl.last && !asl.last.ok)) asDetail += (asDetail ? ' · ' : '') + escHtml(zhMsg(asl.lastError));
  setHtmlIfChanged($('autoSellDetail'), asDetail);
  const rs = st.rapidSync || {};
  if (!busyRapid) {
    $('rapidSync').checked = rs.enabled === true;
    if (rs.intervalMs !== undefined) $('rapidInterval').value = String(rs.intervalMs);
  }
  let q = rs.enabled ? '已开启' : '已关闭';
  q += ' · 已发 5001：' + (rs.sent || 0) + ' · 已完成 ' + (rs.completed || 0);
  if (rs.waiting) q += ' · 同步中';
  if (rs.failures) q += ' · 失败 ' + rs.failures;
  if (rs.sceneId !== null && rs.sceneId !== undefined) q += ' · 场景 ' + rs.sceneId;
  if (rs.hasSameScene === false) q += ' · 等待当前场景';
  if (rs.syncCmd) q += ' · 同步 cmd ' + rs.syncCmd;
  if (rs.lastError) q += ' · ' + escHtml(rs.lastError);
  setHtmlIfChanged($('rapidSyncState'), q);
  const dbg = st.debug || {};
  if (!busyDebug) {
    $('debugMode').checked = dbg.enabled === true;
    $('debugTrace').checked = dbg.tracePackets === true;
  }
  const dg = dbg.diagnostics || {};
  let d = dbg.enabled ? '已开启' : '已关闭';
  if (dbg.enabled || (dbg.logs || []).length) d += ' · ' + ((dbg.logs || []).length) + ' 条日志' + (dbg.dropped ? '（已丢弃 ' + dbg.dropped + ' 条）' : '');
  if (!dbg.enabled && (dbg.logs || []).length) d += ' · 已保留（点击「清空日志」清除）';
  $('debugState').textContent = d;
  const diag = $('debugDiagnostics');
  if (dbg.enabled && dg && Array.isArray(dg.issues)) {
    const parts = [];
    if (dg.stealthHide) parts.push('封包隐藏中 ' + dg.stealthAgeMs + 'ms');
    if (dg.rapidWaiting) parts.push('快速同步等待 ' + dg.rapidWaitAgeMs + 'ms');
    if (dg.capturePending) parts.push('捕捉等待中 ' + dg.capturePending.name + ' ' + dg.capturePending.ageMs + 'ms');
    for (const i of dg.issues) parts.push('[' + (LEVEL_ZH[i.level] || i.level) + '] ' + zhMsg(i.msg));
    if (Array.isArray(dbg.protocolDrift) && dbg.protocolDrift.length) {
      const d0 = dbg.protocolDrift[0];
      parts.push('协议字段漂移 cmd=' + d0.cmdId + ' 未知字段=[' + (d0.unknown || []).join(',') + '] ×' + (d0.count || 1));
    }
    if (dbg.shadow && dbg.shadow.mismatches) parts.push('影子解析差异 ' + (dbg.shadow.mismatches || 0) + '/' + (dbg.shadow.checks || 0));
    if (dbg.rateGovernor && dbg.rateGovernor.stats) {
      let entriesList = [];
      if (Array.isArray(dbg.rateGovernor.stats)) {
        entriesList = dbg.rateGovernor.stats.map((r) => [r.cmdId, r]);
      } else {
        entriesList = Object.entries(dbg.rateGovernor.stats);
      }
      const nowMs = Date.now();
      const active = entriesList.filter((e) => e[1] && Number(e[1].until) > nowMs).map((e) => e[0] + ':' + Math.max(0, Math.round(Number(e[1].until) - nowMs)) + 'ms');
      if (active.length) parts.push('共享限速退避 ' + active.join(', '));
    }
    if (dbg.injectionSchemaWarnings) parts.push('注入 schema 警告 ' + dbg.injectionSchemaWarnings);
    diag.textContent = parts.length ? parts.join(' · ') : '暂无诊断异常';
  } else {
    diag.textContent = '';
  }
  const dl = $('debugLogs');
  const logs = Array.isArray(dbg.logs) ? dbg.logs.slice(-80).reverse() : [];
  let dKey = (dbg.enabled ? '1' : '0') + '|' + logs.length + '|';
  for (const row of logs) dKey += row.at + ':' + row.cat + ':' + row.msg + ';';
  if (dKey !== lastDebugDomKey) {
    lastDebugDomKey = dKey;
    dl.innerHTML = '';
  if (!logs.length) {
    dl.innerHTML = '<tr><td colspan="3" class="empty">' + (dbg.enabled ? '暂无调试日志' : '调试模式已关闭；开启后可记录新日志（历史日志同时保存在 server/debug.log）') + '</td></tr>';
  } else {
    for (const row of logs) {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td></td><td></td><td></td>';
      tr.children[0].textContent = new Date(row.at).toLocaleTimeString();
      tr.children[1].textContent = CAT_ZH[row.cat] || row.cat;
      tr.children[2].textContent = row.msg;
      dl.appendChild(tr);
    }
  }
}
  }

function renderCaptureLog(log, collection) {
  const tb = $('captureLog');
  const chrono = (log || []).slice();
  if (!captureLogSeen) {
    captureLogSeen = true;
    for (const r of chrono) {
      if (r && r.ok && r.shiny) shinyLogKeys.add(r.at + '|' + (r.guid || '') + '|' + (r.rpcId || ''));
    }
  } else {
    let newShiny = 0;
    for (const r of chrono) {
      if (!r || !r.ok || !r.shiny) continue;
      const key = r.at + '|' + (r.guid || '') + '|' + (r.rpcId || '');
      if (shinyLogKeys.has(key)) continue;
      shinyLogKeys.add(key);
      newShiny += 1;
    }
    if (newShiny > 0) playShineSound();
  }
  const rows = chrono.reverse();
  const ok = rows.reduce((n, r) => n + (r.ok ? 1 : 0), 0);
  const fail = rows.length - ok;
  let capSummary = rows.length ? ('成功 ' + ok + ' / 失败 ' + fail) : '';
  if (collection && collection.totalCaught) {
    let cs = '累计 ' + collection.totalCaught + ' · ' + collection.speciesCount + ' 种';
    if (collection.shinyCount) cs += ' · 焕彩 ' + collection.shinyCount;
    if (collection.fishKingCount) cs += ' · 金边 ' + collection.fishKingCount;
    if (collection.bestRarity) cs += ' · 最高稀有度 ' + (RARITY_ZH[collection.bestRarity] || '-');
    capSummary = capSummary ? (capSummary + ' · ' + cs) : cs;
  }
  $('captureLogCount').textContent = capSummary;
  let domKey = rows.length + ':';
  for (const r of rows.slice(0, 160)) domKey += r.at + ':' + r.ok + ':' + r.status + ':' + (r.nameZh || r.name) + ':' + r.configId + ':' + (r.sizeStar || 0) + ':' + (r.detail || '') + ':' + (r.newSpecies ? 1 : 0) + ':' + (r.isFishKing ? 1 : 0) + ':' + (r.shiny ? 1 : 0) + ':' + (r.rarity || 0) + ':' + (r.icon || '') + ',';
  if (domKey === lastCaptureDomKey) return;
  lastCaptureDomKey = domKey;
  tb.innerHTML = '';
  if (!rows.length) {
    tb.innerHTML = '<tr><td colspan="5" class="empty">暂无捕捉记录</td></tr>';
    return;
  }
  for (const r of rows.slice(0, 160)) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td><span class="cap-badge"></span></td><td></td><td class="num"></td><td></td>';
    tr.children[0].textContent = new Date(r.at).toLocaleTimeString();
    const badge = tr.children[1].firstChild;
    badge.className = 'cap-badge ' + (r.ok ? 'cap-ok' : 'cap-fail');
    badge.textContent = r.ok ? '已捕获' : (CAP_STATUS_ZH[r.status] || r.status || '失败');
    const cell = tr.children[2];
    cell.innerHTML = '';
    const line = document.createElement('span');
    line.className = 'cap-line';
    if (r.icon) {
      const img = document.createElement('img');
      img.className = 'cap-icon';
      img.src = '/ui/creatures/' + encodeURIComponent(r.icon);
      img.alt = '';
      img.loading = 'lazy';
      line.appendChild(img);
    }
    const text = document.createElement('span');
    text.className = 'cap-text' + (r.ok && r.shiny ? ' cap-shiny' : '');
    const dispName = r.nameZh || r.name || ('#' + (r.guid || '?'));
    if (r.ok) {
      const rLabel = RARITY_ZH[r.rarity] || '-';
      text.textContent = '成功捕获 ' + dispName + ' · 稀有度 ' + rLabel + (r.sizeStar ? ' · 星级 ' + r.sizeStar + '★' : '') + (r.shiny ? ' · 焕彩 ✨' : '');
    } else {
      text.textContent = dispName;
    }
    line.appendChild(text);
    if (r.ok && r.newSpecies) {
      const nb = document.createElement('span');
      nb.className = 'cap-badge cap-new';
      nb.textContent = '新物种';
      line.appendChild(nb);
    }
    if (r.ok && r.isFishKing) {
      const kb = document.createElement('span');
      kb.className = 'cap-badge cap-king';
      kb.textContent = '金边';
      kb.title = '金边高品质鱼影标记（EntityData f61=1，非物种稀有度）';
      line.appendChild(kb);
    }
    cell.appendChild(line);
    tr.children[3].textContent = r.configId === null || r.configId === undefined ? '-' : String(r.configId);
    tr.children[4].textContent = r.detail ? zhMsg(r.detail) : '';
    tb.appendChild(tr);
  }
}
async function postRaw(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(data && data.error ? zhMsg(data.error) : ('HTTP ' + res.status));
  return data;
}
async function saveRefreshSettings() {
  if (busyRefresh) return;
  busyRefresh = true;
  try {
    const data = await post('/api/auto-refresh', {
      enabled: $('autoRefresh').checked,
      mode: $('refreshMode').value,
      delayMs: Number($('refreshDelay').value) || 2000,
    });
    if (lastState && data && data.autoRefresh) lastState.autoRefresh = data.autoRefresh;
  } catch (e) { $('autoRefreshState').textContent = '错误：' + e.message; }
  busyRefresh = false;
}
$('autoCapture').addEventListener('change', async (ev) => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', {
      enabled: ev.target.checked,
      governorMs: Number($('autoInterval').value) || 0,
      depth: Number($('autoDepth').value) || 2,
    });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = '错误：' + e.message; }
  busyCapture = false;
});
$('autoInterval').addEventListener('change', async () => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', { enabled: $('autoCapture').checked, governorMs: Number($('autoInterval').value) || 0 });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = '错误：' + e.message; }
  busyCapture = false;
});
$('autoDepth').addEventListener('change', async () => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', { enabled: $('autoCapture').checked, depth: Number($('autoDepth').value) || 2 });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = '错误：' + e.message; }
  busyCapture = false;
});
$('autoPriority').addEventListener('change', async () => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', { enabled: $('autoCapture').checked, priority: $('autoPriority').value });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = '错误：' + e.message; }
  busyCapture = false;
});
$('autoSkipCommon').addEventListener('change', async (ev) => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', {
      enabled: $('autoCapture').checked,
      governorMs: Number($('autoInterval').value) || 0,
      depth: Number($('autoDepth').value) || 2,
      skipCommon: ev.target.checked,
    });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = '错误：' + e.message; }
  busyCapture = false;
});
$('creatureRarityFilter').addEventListener('change', () => {
  if (lastState) renderCreatures(lastState.creatures || []);
});
$('creatureStarFilter').addEventListener('change', () => {
  if (lastState) renderCreatures(lastState.creatures || []);
});
$('creatureRegionFilter').addEventListener('change', () => {
  if (lastState) renderCreatures(lastState.creatures || []);
});
async function saveChopToggle(ev) {
  if (busyChop) return;
  busyChop = true;
  try {
    if (ev.target.checked) {
      const data = await post('/api/chop/all', {
        max_hits: Number($('chopMaxHits').value) || 4,
      });
      if (data && data.cancelled) { $('chopEnabled').checked = false; busyChop = false; return; }
      if (lastState && data.chop) { lastState.autoChop = data.chop; renderChopState(data.chop); }
    } else {
      const data = await post('/api/chop/stop', {});
      if (lastState && data.chop) { lastState.autoChop = data.chop; renderChopState(data.chop); }
    }
  } catch (e) {
    $('chopEnabled').checked = false;
    $('chopState').textContent = '错误：' + e.message;
  }
  busyChop = false;
}
$('chopEnabled').addEventListener('change', saveChopToggle);
async function saveMineToggle(ev) {
  if (busyMine) return;
  busyMine = true;
  try {
    if (ev.target.checked) {
      const data = await post('/api/mining/all', {
        max_ores: Number($('mineMaxOres').value) || 0,
        max_hits: Number($('mineMaxHits').value) || 6,
      });
      if (data && data.cancelled) { $('mineEnabled').checked = false; busyMine = false; return; }
      if (lastState && data.mining) { lastState.autoMining = data.mining; renderMiningState(data.mining); }
    } else {
      const data = await post('/api/mining/stop', {});
      if (lastState && data.mining) { lastState.autoMining = data.mining; renderMiningState(data.mining); }
    }
  } catch (e) {
    $('mineEnabled').checked = false;
    $('mineState').textContent = '错误：' + e.message;
  }
  busyMine = false;
}
$('mineEnabled').addEventListener('change', saveMineToggle);
async function saveToolBatch990(sourceEl) {
  const val = sourceEl.checked !== false;
  try { await post('/api/tool-batch990', { batch990: val }); } catch (e) { /* ignore */ }
}
if ($('meteoriteFillPit')) $('meteoriteFillPit').addEventListener('change', async (ev) => {
  try {
    const r = await post('/api/meteorite/fill-pit', { fillPit: ev.target.checked === true });
    if (r && r.meteorite) renderMeteoriteState(r.meteorite);
  } catch { /* ignore transient */ }
});
async function saveMeteoriteToggle(ev) {
  if (busyMeteorite) return;
  busyMeteorite = true;
  try {
    if (ev.target.checked) {
      const data = await post('/api/meteorite/all', {
        fillPit: $('meteoriteFillPit') ? $('meteoriteFillPit').checked === true : false,
      });
      if (data && data.cancelled) { $('meteoriteEnabled').checked = false; busyMeteorite = false; return; }
      if (lastState && data.meteorite) { lastState.meteoriteDig = data.meteorite; renderMeteoriteState(data.meteorite); }
    } else {
      const data = await post('/api/meteorite/stop', {});
      if (lastState && data.meteorite) { lastState.meteoriteDig = data.meteorite; renderMeteoriteState(data.meteorite); }
    }
  } catch (e) {
    $('meteoriteEnabled').checked = false;
    $('meteoriteState').textContent = '错误：' + e.message;
  }
  busyMeteorite = false;
}
$('meteoriteEnabled').addEventListener('change', saveMeteoriteToggle);
$('starCatchFlying').addEventListener('change', async (ev) => {
  if (busyStarEvents) return;
  busyStarEvents = true;
  try {
    const data = await post('/api/star-events', { catchShootingStar: ev.target.checked, catchRangeM: Number($('starCatchRangeM').value) || 120 });
    if (data && data.cancelled) { $('starCatchFlying').checked = false; busyStarEvents = false; return; }
    if (lastState && data.starEvents) { lastState.starEvents = data.starEvents; renderStarEvents(data.starEvents); }
  } catch (e) {
    $('starCatchFlying').checked = false;
    $('starFlyingStateText').textContent = '错误：' + e.message;
  }
  busyStarEvents = false;
});
$('starPickDrifting').addEventListener('change', async (ev) => {
  if (busyStarEvents) return;
  busyStarEvents = true;
  try {
    const data = await post('/api/star-events', { pickDriftingStar: ev.target.checked });
    if (data && data.cancelled) { $('starPickDrifting').checked = false; busyStarEvents = false; return; }
    if (lastState && data.starEvents) { lastState.starEvents = data.starEvents; renderStarEvents(data.starEvents); }
  } catch (e) {
    $('starPickDrifting').checked = false;
    $('starDriftingStateText').textContent = '错误：' + e.message;
  }
  busyStarEvents = false;
});
$('starCatchRangeM').addEventListener('change', async () => {
  if (busyStarEvents) return;
  busyStarEvents = true;
  try {
    const data = await post('/api/star-events', { catchRangeM: Number($('starCatchRangeM').value) || 120 });
    if (lastState && data.starEvents) { lastState.starEvents = data.starEvents; renderStarEvents(data.starEvents); }
  } catch (e) { $('starFlyingStateText').textContent = '错误：' + e.message; }
  busyStarEvents = false;
});

async function saveShellGather() {
  if (busyShellGather) return;
  busyShellGather = true;
  try {
    const data = await post('/api/shell-gather', {
      enabled: $('shellGatherEnabled').checked,
      includeShells: $('shellGatherShells').checked,
      includeCorals: $('shellGatherCorals').checked,
      catchSea: $('shellGatherCatchSea').checked,
    });
    if (data && data.cancelled) { $('shellGatherEnabled').checked = false; busyShellGather = false; return; }
    if (lastState && data.shellGather) { lastState.shellGather = data.shellGather; renderShellGather(data.shellGather); }
  } catch (e) { $('shellGatherStateText').textContent = '错误：' + e.message; }
  busyShellGather = false;
}
for (const id of ['shellGatherEnabled', 'shellGatherShells', 'shellGatherCorals', 'shellGatherCatchSea']) {
  $(id).addEventListener('change', saveShellGather);
}
async function saveSnowdrift() {
  if (busySnowdrift) return;
  busySnowdrift = true;
  try {
    const data = await post('/api/snowdrift-gather', {
      enabled: $('snowdriftEnabled').checked,
      rangeM: Number($('snowdriftRangeM').value) || 120,
      gatherRangeM: Number($('snowdriftGatherRangeM').value) || 4,
    });
    if (data && data.cancelled) { $('snowdriftEnabled').checked = false; busySnowdrift = false; return; }
    if (lastState && data.snowdriftGather) { lastState.snowdriftGather = data.snowdriftGather; renderSnowdrift(data.snowdriftGather); }
  } catch (e) { $('snowdriftStateText').textContent = '错误：' + e.message; }
  busySnowdrift = false;
}
for (const id of ['snowdriftEnabled', 'snowdriftRangeM', 'snowdriftGatherRangeM']) {
  $(id).addEventListener('change', saveSnowdrift);
}
async function saveMushroom() {
  if (busyMushroom) return;
  busyMushroom = true;
  try {
    const data = await post('/api/mushroom-gather', {
      enabled: $('mushroomEnabled').checked,
      includeMushrooms: $('mushroomIncMush').checked,
      includeWeeds: $('mushroomIncWeed').checked,
    });
    if (data && data.cancelled) { $('mushroomEnabled').checked = false; busyMushroom = false; return; }
    if (lastState && data.mushroomGather) { lastState.mushroomGather = data.mushroomGather; renderMushroom(data.mushroomGather); }
  } catch (e) { $('mushroomStateText').textContent = '错误：' + e.message; }
  busyMushroom = false;
}
for (const id of ['mushroomEnabled', 'mushroomIncMush', 'mushroomIncWeed']) {
  $(id).addEventListener('change', saveMushroom);
}
async function saveLootPickup() {
  if (busyLoot) return;
  busyLoot = true;
  try {
    const data = await post('/api/loot-pickup', {
      enabled: $('lootEnabled').checked,
      ignoreDropped: $('lootIgnoreDropped').checked,
      filterText: $('lootFilterText').value,
    });
    if (data && data.cancelled) { $('lootEnabled').checked = false; busyLoot = false; return; }
    if (lastState && data.lootPickup) { lastState.lootPickup = data.lootPickup; renderLootPickup(data.lootPickup); }
  } catch (e) { $('lootStateText').textContent = '错误：' + e.message; }
  busyLoot = false;
}
for (const id of ['lootEnabled', 'lootIgnoreDropped', 'lootFilterText']) {
  $(id).addEventListener('change', saveLootPickup);
}

async function saveRapidSettings() {
  if (busyRapid) return;
  busyRapid = true;
  try {
    const data = await post('/api/rapid-sync', {
      enabled: $('rapidSync').checked,
      intervalMs: Number($('rapidInterval').value) || 0,
    });
    if (lastState && data && data.rapidSync) lastState.rapidSync = data.rapidSync;
  } catch (e) { $('rapidSyncState').textContent = '错误：' + e.message; }
  busyRapid = false;
}
$('rapidSync').addEventListener('change', saveRapidSettings);
$('rapidInterval').addEventListener('change', saveRapidSettings);
$('rapidNow').addEventListener('click', async () => {
  if (busyRapid) return;
  busyRapid = true;
  try {
    const data = await post('/api/rapid-sync', {
      enabled: $('rapidSync').checked,
      intervalMs: Number($('rapidInterval').value) || 0,
      trigger: true,
    });
    if (lastState && data && data.rapidSync) lastState.rapidSync = data.rapidSync;
    if (data && data.rapidSync && data.rapidSync.error) $('rapidSyncState').textContent = '立即重同步未发出：' + data.rapidSync.error;
  } catch (e) { $('rapidSyncState').textContent = '错误：' + e.message; }
  busyRapid = false;
});
$('autoRefresh').addEventListener('change', saveRefreshSettings);
$('refreshMode').addEventListener('change', saveRefreshSettings);
$('refreshDelay').addEventListener('change', saveRefreshSettings);
$('refreshNow').addEventListener('click', async () => {
  if (busyRefresh) return;
  busyRefresh = true;
  try {
    const mode = $('refreshMode').value;
    const data = await post('/api/refresh-scene', { mode });
    if (lastState && data && data.autoRefresh) lastState.autoRefresh = data.autoRefresh;
  } catch (e) { $('autoRefreshState').textContent = '错误：' + e.message; }
  busyRefresh = false;
});
$('resyncNow').addEventListener('click', async () => {
  if (busyRefresh) return;
  busyRefresh = true;
  try {
    const data = await post('/api/refresh-scene', { mode: 'resync' });
    if (lastState && data && data.autoRefresh) lastState.autoRefresh = data.autoRefresh;
  } catch (e) { $('autoRefreshState').textContent = '错误：' + e.message; }
  busyRefresh = false;
});
async function saveDebugSettings() {
  if (busyDebug) return;
  busyDebug = true;
  try {
    const data = await post('/api/debug', {
      enabled: $('debugMode').checked,
      tracePackets: $('debugTrace').checked,
    });
    if (lastState && data && data.debug) lastState.debug = data.debug;
  } catch (e) { $('debugState').textContent = '错误：' + e.message; }
  busyDebug = false;
}
$('debugMode').addEventListener('change', saveDebugSettings);
$('debugTrace').addEventListener('change', saveDebugSettings);
$('debugClear').addEventListener('click', async () => {
  if (busyDebug) return;
  busyDebug = true;
  try {
    const data = await post('/api/debug/clear', {});
    if (lastState && data && data.debug) lastState.debug = data.debug;
  } catch (e) { $('debugState').textContent = '错误：' + e.message; }
  busyDebug = false;
});
$('debugCopy').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/debug-log', { cache: 'no-store' });
    const text = await res.text();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      $('debugState').textContent = '已复制调试日志（' + text.length + ' 字符）';
    } else {
      window.open('/api/debug-log', '_blank');
    }
  } catch (e) { $('debugState').textContent = '复制失败：' + e.message; }
});
let lastAutoEatFixedOptSig = '';
let autoEatDishBusyUntil = 0;
function syncAutoEatFixedDish(ae) {
  try {
    const sel = $('autoEatFixedDish');
    if (!sel) return;
    sel.disabled = false;
    const list = Array.isArray(ae.bagFoodOptions) ? ae.bagFoodOptions : [];
    const fid = ae.fixedConfigId ? String(ae.fixedConfigId) : '';
    // Only rebuild <option> DOM nodes when the set of available configIds changes, and never while the
    // user is interacting with the select or a save is in flight (rebuilding closes native popups).
    const now = Date.now();
    const activeEl = (typeof document !== 'undefined' && document.activeElement) ? document.activeElement : null;
    const interacting = activeEl === sel || now < autoEatDishBusyUntil || !!busyEat;
    const optionIdsSig = list.map((r) => String(r.configId)).join('|');
    const hasFidOption = fid && list.some((r) => String(r.configId) === fid);
    const sig = optionIdsSig + '#' + (fid && !hasFidOption ? fid : '');
    if (!interacting && sig !== lastAutoEatFixedOptSig) {
      lastAutoEatFixedOptSig = sig;
      sel.innerHTML = '';
      for (const r of list) {
        const opt = document.createElement('option');
        opt.value = String(r.configId);
        opt.textContent = r.name + '（+' + r.strength + '体力 · 背包 ' + r.count + (r.gold ? ' · 金' : '') + '）';
        sel.appendChild(opt);
      }
      if (fid && !hasFidOption) {
        const cur = document.createElement('option');
        cur.value = fid;
        cur.textContent = '已选料理 #' + fid + '（当前背包暂无）';
        sel.appendChild(cur);
      }
      if (!list.length && !fid) {
        const empty = document.createElement('option');
        empty.value = '';
        empty.textContent = '背包中暂未发现料理';
        sel.appendChild(empty);
      }
    }
    // Never clobber value while user has the dropdown focused/open; avoid redundant .value writes.
    const desired = fid || (list.length ? String(list[0].configId) : '');
    if (!interacting && desired && sel.value !== desired) sel.value = desired;
  } catch (e) { /* ignore dropdown sync errors */ }
}
async function saveAutoEat() {
  if (busyEat) return;
  busyEat = true;
  autoEatDishBusyUntil = Date.now() + 1500;
  try {
    const data = await post('/api/auto-eat', { enabled: $('autoEat').checked, threshold: Number($('autoEatThreshold').value) || 0, useGoldFood: $('autoEatGold') ? $('autoEatGold').checked === true : false, useEdibleIngredients: $('autoEatEdible') ? $('autoEatEdible').checked === true : false, fixedMode: $('autoEatFixedMode') ? $('autoEatFixedMode').checked === true : false, fixedConfigId: $('autoEatFixedDish') && $('autoEatFixedDish').value ? Number($('autoEatFixedDish').value) : undefined });
    if (lastState && data && data.autoEat) {
      lastState.autoEat = data.autoEat;
      syncAutoEatFixedDish(data.autoEat);
    } else if (data && data.error && $('autoEatState')) {
      $('autoEatState').textContent = '自动进食保存失败：' + data.error;
    }
  } catch (e) { $('autoEatState').textContent = '错误：' + e.message; }
  busyEat = false;
}
$('autoEat').addEventListener('change', saveAutoEat);
$('autoEatThreshold').addEventListener('change', saveAutoEat);
if ($('autoEatGold')) $('autoEatGold').addEventListener('change', saveAutoEat);
if ($('autoEatEdible')) $('autoEatEdible').addEventListener('change', saveAutoEat);
if ($('autoEatFixedMode')) $('autoEatFixedMode').addEventListener('change', saveAutoEat);
if ($('autoEatFixedDish')) {
  $('autoEatFixedDish').addEventListener('change', saveAutoEat);
  if ($('autoEatFixedDish').addEventListener) {
    $('autoEatFixedDish').addEventListener('pointerdown', () => { autoEatDishBusyUntil = Date.now() + 3000; });
    $('autoEatFixedDish').addEventListener('blur', () => { setTimeout(() => { if (lastState && lastState.autoEat) syncAutoEatFixedDish(lastState.autoEat); }, 60); });
  }
}

let busyFlower = false, busyShake = false;
function renderFlowerPickShake(st) {
  const fp = (st && st.flowerPick) || {};
  if (!busyFlower) {
    if ($('flowerPickEnabled')) $('flowerPickEnabled').checked = fp.enabled === true;
    if ($('flowerPickSkipHybrid')) $('flowerPickSkipHybrid').checked = fp.skipHybrid !== false;
      }
  if ($('flowerPickLive')) $('flowerPickLive').textContent = '可摘花 ' + (fp.candidates || 0);
  let ft = fp.enabled ? '已开启' : (fp.lastRunFinished ? '已完成，已自动关闭' : '已关闭');
  if (fp.picked) ft += ' · 已摘 ' + fp.picked + ' 朵';
  if (fp.teleports) ft += ' · 瞬移 ' + fp.teleports;
  if (fp.seekPhase === 'settle') ft += ' · 落点就位中';
  if (fp.lastError) ft += ' · ' + escHtml(zhMsg(fp.lastError));
  setHtmlIfChanged($('flowerPickStateText'), ft);

  const sk = (st && st.shakeTree) || {};
  if (!busyShake) {
    if ($('shakeTreeEnabled')) $('shakeTreeEnabled').checked = sk.enabled === true;
    if ($('shakeTreePickDrops')) $('shakeTreePickDrops').checked = sk.pickDrops !== false;
  if ($('shakeTreeIncludeEmpty')) $('shakeTreeIncludeEmpty').checked = sk.includeEmpty === true;
        if ($('shakeTreeSwings') && sk.swings !== undefined) $('shakeTreeSwings').value = String(sk.swings);
  }
  if ($('shakeTreeLive')) $('shakeTreeLive').textContent = '可摇果树 ' + (sk.candidates || 0) + ' · 已摇 ' + (sk.rounds || 0) + ' 轮';
  let stx = sk.enabled ? '已开启' : '已关闭';
  if (sk.rounds) stx += ' · 已摇 ' + sk.rounds + ' 棵轮次';
  if (sk.picked) stx += ' · 已捡果实 ' + sk.picked;
  if (sk.refused) stx += ' · 被拒 ' + sk.refused;
  if (sk.failed) stx += ' · 捡取失败 ' + sk.failed;
  if (sk.teleports) stx += ' · 瞬移 ' + sk.teleports;
  if (sk.active) stx += ' · 摇晃中';
  if (sk.lastError) stx += ' · ' + escHtml(zhMsg(sk.lastError));
  setHtmlIfChanged($('shakeTreeStateText'), stx);
}

async function saveFlowerPick() {
  if (busyFlower) return;
  busyFlower = true;
  try {
    const body = {
      enabled: $('flowerPickEnabled').checked === true,
      skipHybrid: $('flowerPickSkipHybrid') ? $('flowerPickSkipHybrid').checked !== false : true,
    };
    const data = await post('/api/flower-pick', body);
    if (lastState && data && data.flowerPick) lastState.flowerPick = data.flowerPick;
  } catch (e) { if ($('flowerPickStateText')) $('flowerPickStateText').textContent = '错误：' + e.message; }
  busyFlower = false;
}
async function saveShakeTree() {
  if (busyShake) return;
  busyShake = true;
  try {
    const body = {
      enabled: $('shakeTreeEnabled').checked === true,
      pickDrops: $('shakeTreePickDrops') ? $('shakeTreePickDrops').checked !== false : true,
      includeEmpty: $('shakeTreeIncludeEmpty') ? $('shakeTreeIncludeEmpty').checked === true : false,
      swings: Math.max(1, Math.min(10, Number($('shakeTreeSwings').value) || 5)),
    };
    const data = await post('/api/shake-tree', body);
    if (lastState && data && data.shakeTree) lastState.shakeTree = data.shakeTree;
  } catch (e) { if ($('shakeTreeStateText')) $('shakeTreeStateText').textContent = '错误：' + e.message; }
  busyShake = false;
}

const grpBusy = { stamina: false, noStamina: false };
const speciesRowRefs = { tree: [], flower: [] };
function grpIds(gk) { return gk === 'stamina' ? ['grpStaminaRangeM', 'grpStaminaNearM', 'grpStaminaBatch990', 'grpStaminaTeleport'] : ['grpNoStaminaRangeM', 'grpNoStaminaNearM', 'grpNoStaminaBatch990', 'grpNoStaminaTeleport']; }
async function saveCollectGroup(gk) {
  if (grpBusy[gk]) return;
  const ids = grpIds(gk);
  const elR = $(ids[0]), elN = $(ids[1]), elB = $(ids[2]), elT = $(ids[3]);
  if (!elR || !elN || !elB || !elT) return;
  grpBusy[gk] = true;
  try {
    const r = await post('/api/collect-group', {
      group: gk,
      rangeM: Number(elR.value) || 120,
      gatherRangeM: Number(elN.value) || 4,
      batch990: elB.checked === true,
      teleport: elT.checked === true,
    });
    if (r && r.collectGroups && lastState) lastState.collectGroups = r.collectGroups;
  } catch { /* ignore transient post error; next poll restores */ }
  grpBusy[gk] = false;
}
function initCollectUnifiedBar() {
  for (const gk of ['stamina', 'noStamina']) {
    for (const id of grpIds(gk)) { const el = $(id); if (el && el.addEventListener) el.addEventListener('change', () => saveCollectGroup(gk)); }
  }
}
function renderSpeciesFilterBox(boxId, opts, selectedArr, kind, countId) {
  const box = $(boxId);
  if (!box) return;
  const sel = Array.isArray(selectedArr) ? selectedArr : [];
  const cntEl = $(countId);
  if (cntEl) {
    const txt = sel.length ? ('（已选 ' + sel.length + ' 种）') : '（当前全部）';
    if (cntEl.textContent !== txt) cntEl.textContent = txt;
  }
  const sig = JSON.stringify([opts.map((o) => [o.configId, o.count, o.nameZh]), sel]);
  if (box._sig === sig) return;
  box._sig = sig;
  box.innerHTML = '';
  const refs = [];
  for (const o of opts) {
    const lb = document.createElement('label');
    lb.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin:2px 10px 2px 0;font-size:12px';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = sel.includes(Number(o.configId));
    const sp = document.createElement('span');
    sp.textContent = (o.nameZh || String(o.configId)) + (o.count ? ' (' + o.count + ')' : '');
    lb.appendChild(cb); lb.appendChild(sp);
    box.appendChild(lb);
    refs.push({ cb, configId: Number(o.configId) });
  }
  if (!opts.length) {
    const empty = document.createElement('span');
    empty.textContent = kind === 'tree' ? '当前场景暂未收录树种（走动或切场景加载后自动出现）' : '当前场景暂未收录花株（走动或切场景加载后自动出现）';
    box.appendChild(empty);
  }
  speciesRowRefs[kind] = refs;
  for (const item of refs) {
    item.cb.addEventListener('change', async () => {
      const ids = speciesRowRefs[kind].filter((x) => x.cb.checked).map((x) => x.configId);
      try {
        const r = await post('/api/species-filter', { kind, configIds: ids });
        if (r && r.collectFilter && lastState) lastState.collectFilter = r.collectFilter;
      } catch { /* ignore transient */ }
    });
  }
}
function renderCollectUnified(st) {
  const cg = (st && st.collectGroups) || {};
  for (const gk of ['stamina', 'noStamina']) {
    const cfg = cg[gk];
    if (!cfg || grpBusy[gk]) continue;
    const ids = grpIds(gk);
    const elR = $(ids[0]), elN = $(ids[1]), elB = $(ids[2]), elT = $(ids[3]);
    if (elT && document.activeElement !== elT) elT.checked = cfg.teleport !== false;
    if (elR && document.activeElement !== elR && cfg.rangeM !== undefined) elR.value = String(cfg.rangeM);
    if (elN && document.activeElement !== elN && cfg.gatherRangeM !== undefined) elN.value = String(cfg.gatherRangeM);
    if (elB && document.activeElement !== elB) elB.checked = cfg.batch990 !== false;
  }
  const cf = (st && st.collectFilter) || {};
  renderSpeciesFilterBox('chopSpeciesBox', cf.treeOptions || [], cf.chopSelected || [], 'tree', 'chopSpeciesCount');
  renderSpeciesFilterBox('waterSpeciesBox', cf.flowerOptions || [], cf.waterSelected || [], 'flower', 'waterSpeciesCount');
}

async function saveAutoWater() {
  if (busyWater) return;
  busyWater = true;
  try {
    const data = await post('/api/auto-water', {
      enabled: $('autoWater').checked,
      batch: Math.min(6, Number($('autoWaterBatch').value) || 6),
      intervalMs: Number($('autoWaterIntervalMs').value) || 350,
    });
    if (lastState && data && data.autoWater) lastState.autoWater = data.autoWater;
  } catch (e) { $('autoWaterState').textContent = '错误：' + e.message; }
  busyWater = false;
}
if ($('autoWater')) $('autoWater').addEventListener('change', saveAutoWater);
if ($('autoWaterBatch')) $('autoWaterBatch').addEventListener('change', saveAutoWater);
if ($('autoWaterIntervalMs')) $('autoWaterIntervalMs').addEventListener('change', saveAutoWater);
if ($('flowerPickEnabled')) $('flowerPickEnabled').addEventListener('change', saveFlowerPick);
if ($('flowerPickSkipHybrid')) $('flowerPickSkipHybrid').addEventListener('change', saveFlowerPick);
if ($('shakeTreeEnabled')) $('shakeTreeEnabled').addEventListener('change', saveShakeTree);
if ($('shakeTreePickDrops')) $('shakeTreePickDrops').addEventListener('change', saveShakeTree);
if ($('shakeTreeIncludeEmpty')) $('shakeTreeIncludeEmpty').addEventListener('change', saveShakeTree);
if ($('shakeTreeSwings')) $('shakeTreeSwings').addEventListener('change', saveShakeTree);
let lastAutoCookOptSig = '';
function syncAutoCookRecipeSelect(ak) {
  try {
    const sel = $('autoCookRecipe');
    if (!sel) return;
    const list = Array.isArray(ak.learnedRecipes) ? ak.learnedRecipes : [];
    const sig = list.map((r) => r.recipeId + ':' + r.name + ':' + (r.canPlan === false ? 0 : 1)).join('|');
    if (sig !== lastAutoCookOptSig) {
      lastAutoCookOptSig = sig;
      sel.innerHTML = '';
      if (!list.length) {
        const empty = document.createElement('option');
        empty.value = '';
        empty.textContent = '尚未同步到已学会菜谱（进入游戏后自动下发）';
        sel.appendChild(empty);
      }
      for (const r of list) {
        const opt = document.createElement('option');
        opt.value = String(r.recipeId);
        opt.textContent = r.name + '（' + (r.applianceZh || '厨具') + ' · 熟练 ' + (r.proficiency || 0) + '）' + (r.canPlan === false ? ' · 无官方槽位表' : '');
        if (r.canPlan === false) opt.disabled = true;
        sel.appendChild(opt);
      }
    }
    const want = ak.selectedRecipeId !== null && ak.selectedRecipeId !== undefined ? String(ak.selectedRecipeId) : '';
    if (want && Array.from(sel.children || []).some((o) => o.tagName === 'OPTION' && o.value === want)) sel.value = want;
  } catch (e) { /* ignore dropdown sync errors */ }
}
async function saveAutoCook() {
  if (busyCook) return;
  busyCook = true;
  try {
    const data = await post('/api/auto-cook', {
      enabled: $('autoCook').checked,
      intervalMs: Number($('autoCookInterval').value) || 1200,
      recipeId: Number($('autoCookRecipe') && $('autoCookRecipe').value) || undefined,
    });
    if (lastState && data && data.autoCook) lastState.autoCook = data.autoCook;
  } catch (e) { $('autoCookState').textContent = '错误：' + e.message; }
  busyCook = false;
}
$('autoCook').addEventListener('change', saveAutoCook);
$('autoCookInterval').addEventListener('change', saveAutoCook);
if ($('autoCookRecipe')) $('autoCookRecipe').addEventListener('change', saveAutoCook);
$('autoSellAllBtn').addEventListener('click', async () => {
  if (busyAutoSell) return;
  busyAutoSell = true;
  $('autoSellState').textContent = '启动中...';
  try {
    const data = await post('/api/auto-sell', {});
    if (lastState && data && data.autoSell) lastState.autoSell = data.autoSell;
  } catch (e) {
    $('autoSellState').textContent = '错误：' + e.message;
  }
  busyAutoSell = false;
});
async function saveAutoSellPeriodic() {
  if (busyAutoSellPeriodic) return;
  busyAutoSellPeriodic = true;
  try {
    const data = await post('/api/auto-sell-periodic', {
      enabled: $('autoSellPeriodic').checked,
      hours: Number($('autoSellPeriodicHours').value) || 1,
    });
    if (lastState && data && data.autoSell) lastState.autoSell = data.autoSell;
  } catch (e) {
    $('autoSellPeriodicState').textContent = '错误：' + e.message;
  }
  busyAutoSellPeriodic = false;
}
$('autoSellPeriodic').addEventListener('change', saveAutoSellPeriodic);
$('autoSellPeriodicHours').addEventListener('change', saveAutoSellPeriodic);
async function tick() {
  try {
    const res = await fetch('/api/state', { cache: 'no-store' });
    const st = await res.json();
    lastState = st;
    if (st.uid) $('uid').textContent = 'UID ' + st.uid;
    $('connText').textContent = '每秒自动刷新 · ' + new Date().toLocaleTimeString();
    $('conn').className = 'pill';
    render(st);
  } catch (e) {
    $('connText').textContent = '无法连接本地中继';
    $('conn').className = 'pill err';
  }
}
if ($('multiGuardRiskCheck')) $('multiGuardRiskCheck').addEventListener('change', (ev) => {
  if ($('multiGuardConfirmBtn')) $('multiGuardConfirmBtn').disabled = !ev.target.checked;
});
if ($('multiGuardCancelBtn')) $('multiGuardCancelBtn').addEventListener('click', () => closeMultiGuardModal(false));
if ($('multiGuardConfirmBtn')) $('multiGuardConfirmBtn').addEventListener('click', () => {
  if ($('multiGuardRiskCheck') && !$('multiGuardRiskCheck').checked) return;
  closeMultiGuardModal(true);
});
if ($('multiGuardResumeBtn')) $('multiGuardResumeBtn').addEventListener('click', async () => {
  const ok = await confirmMultiGuardRisk((lastState && lastState.multiGuard && lastState.multiGuard.canRestorePrev !== false) ? '确认后会把本次保护触发前正在运行的自动化项一并恢复。' : '确认后会解除锁定（不会自动开启已关闭项，你可以随后手动开启需要的功能）。');
  if (!ok) return;
  try {
    const data = await postRaw('/api/multiplayer-guard', { resume: true, confirmRisk: true, restorePrev: true });
    if (lastState && data && data.multiGuard) { lastState.multiGuard = data.multiGuard; renderMultiGuard(data.multiGuard); }
    tick();
  } catch (e) { alert('恢复失败：' + e.message); }
});
if ($('multiGuardStopBtn')) $('multiGuardStopBtn').addEventListener('click', async () => {
  try {
    const data = await postRaw('/api/multiplayer-guard', { stopNow: true });
    if (lastState && data && data.multiGuard) { lastState.multiGuard = data.multiGuard; renderMultiGuard(data.multiGuard); }
    tick();
  } catch (e) { alert('操作失败：' + e.message); }
});
if ($('multiGuardEnabledToggle')) $('multiGuardEnabledToggle').addEventListener('change', async (ev) => {
  try {
    const data = await postRaw('/api/multiplayer-guard', { enabled: ev.target.checked });
    if (lastState && data && data.multiGuard) { lastState.multiGuard = data.multiGuard; renderMultiGuard(data.multiGuard); }
    tick();
  } catch (e) { alert('设置失败：' + e.message); }
});
if ($('keyReloadBtn')) $('keyReloadBtn').addEventListener('click', async () => {
  $('keyReloadState').textContent = '正在重读密钥文件...';
  try {
    const data = await post('/api/key/reload', {});
    $('keyReloadState').textContent = data.message || ('已重载 ' + data.length + ' 字节');
    if (data.manual !== undefined && $('keyManualLock')) $('keyManualLock').checked = data.manual === true;
  } catch (e) { $('keyReloadState').textContent = '重读失败：' + e.message; }
});
if ($('keyManualLock')) $('keyManualLock').addEventListener('change', async (ev) => {
  if (busyKeyMode) return;
  busyKeyMode = true;
  try {
    const data = await post('/api/key/mode', { manual: ev.target.checked });
    $('keyReloadState').textContent = data.message || ('手动锁定：' + ev.target.checked);
  } catch (e) { $('keyReloadState').textContent = '设置失败：' + e.message; }
  busyKeyMode = false;
});
if ($('keyImportBtn')) $('keyImportBtn').addEventListener('click', async () => {
  const inp = $('keyImportFile');
  if (!inp || !inp.files || !inp.files.length) { $('keyReloadState').textContent = '请先选择要导入的密钥文件（.bin / .json / hex / base64 文本）'; return; }
  $('keyReloadState').textContent = '正在导入密钥文件...';
  try {
    const buf = await inp.files[0].arrayBuffer();
    const u8 = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < u8.length; i += 32768) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
    const dataBase64 = btoa(bin);
    const data = await post('/api/key/import', { dataBase64 });
    $('keyReloadState').textContent = data.message || '导入成功';
    if ($('keyManualLock')) $('keyManualLock').checked = true;
    tick();
  } catch (e) { $('keyReloadState').textContent = '导入失败：' + e.message; }
});
let lastBagProtData = null;
function renderBagProtection(d) {
  lastBagProtData = d;
  const sel = $('lockBagSelect');
  if (sel && d && Array.isArray(d.bagItems)) {
    const prev = sel.value;
    sel.innerHTML = '';
    if (!d.bagItems.length) {
      const o = document.createElement('option'); o.value = ''; o.textContent = '（背包暂无同步物品）'; sel.appendChild(o);
    }
    for (const it of d.bagItems) {
      const o = document.createElement('option');
      o.value = it.configId + '|' + it.guid;
      let txt = it.name + ' ×' + it.count + ' (ID ' + it.configId + ')' ;
      if (it.lockedByList) txt += ' [已锁]';
      if (it.shiny) txt += ' [焕彩]';
      o.textContent = txt;
      sel.appendChild(o);
    }
    if (prev) sel.value = prev;
  }
  const stateEl = $('lockStateText');
  if (stateEl && d) stateEl.textContent = '已锁物品 ID 数：' + (d.configIds ? d.configIds.length : 0) + ' ｜ 锁定具体堆叠数：' + (d.guids ? d.guids.length : 0) + '（点 × 解锁）';
  const box = $('lockChips');
  if (box) {
    box.innerHTML = '';
    const addChip = (label, payload) => {
      const sp = document.createElement('span');
      sp.className = 'cap-badge';
      sp.style.background = '#fef3c7'; sp.style.color = '#92400e'; sp.style.border = '1px solid #fcd34d';
      sp.textContent = label + ' ';
      const btn = document.createElement('button');
      btn.textContent = '×'; btn.type = 'button';
      btn.style.marginLeft = '4px'; btn.style.cursor = 'pointer';
      btn.addEventListener('click', async () => {
        try {
          const body = Object.assign({ lock: false }, payload);
          await post('/api/bag-lock', body);
          await loadBagProtection();
        } catch (e) { if ($('lockStateText')) $('lockStateText').textContent = '解锁失败：' + e.message; }
      });
      sp.appendChild(btn);
      box.appendChild(sp);
    };
    for (const cid of (d && d.configIds) || []) addChip('ID ' + cid, { configId: cid });
    for (const g of (d && d.guids) || []) {
      const it = d.bagItems ? d.bagItems.find(x => x.guid === g) : null;
      addChip('堆叠 ' + (it ? (it.name + ' ') : '') + g.slice(-6), { guid: g });
    }
  }
}
async function loadBagProtection() {
  try {
    const res = await fetch('/api/bag-protection');
    const d = await res.json();
    if (!res.ok) throw new Error((d && d.error) || ('HTTP ' + res.status));
    renderBagProtection(d);
  } catch (e) { if ($('lockStateText')) $('lockStateText').textContent = '锁定清单加载失败：' + e.message; }
}
async function sendBagLock(body) {
  try {
    await post('/api/bag-lock', body);
    await loadBagProtection();
  } catch (e) { if ($('lockStateText')) $('lockStateText').textContent = '锁定操作失败：' + e.message; }
}
function selectedLockPair() {
  const v = $('lockBagSelect') ? String($('lockBagSelect').value || '') : '';
  const parts = v.split('|');
  const cfg = Number(parts[0]), guid = parts[1] || '';
  return { configId: Number.isFinite(cfg) && cfg > 0 ? cfg : null, guid };
}
function bindLockProtectionEvents() {
  if ($('lockByCfgBtn')) $('lockByCfgBtn').addEventListener('click', () => {
    const p = selectedLockPair(); if (p.configId) sendBagLock({ lock: true, configId: p.configId });
  });
  if ($('lockByGuidBtn')) $('lockByGuidBtn').addEventListener('click', () => {
    const p = selectedLockPair(); if (p.guid) sendBagLock({ lock: true, guid: p.guid });
  });
  if ($('lockManualBtn')) $('lockManualBtn').addEventListener('click', () => {
    const raw = $('lockManualInput') ? String($('lockManualInput').value || '').trim() : '';
    if (!raw) return;
    if (raw.length > 10) sendBagLock({ lock: true, guid: raw });
    else sendBagLock({ lock: true, configId: Number(raw) });
  });
  if ($('lockRefreshBtn')) $('lockRefreshBtn').addEventListener('click', () => { loadBagProtection(); });
  if ($('lockClearAllBtn')) $('lockClearAllBtn').addEventListener('click', async () => {
    if (!lastBagProtData) return;
    for (const cid of lastBagProtData.configIds || []) await sendBagLock({ lock: false, configId: cid });
    for (const g of lastBagProtData.guids || []) await sendBagLock({ lock: false, guid: g });
  });
}

const RADAR_ESP_CATS = [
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
const RADAR_ESP_COLORS = {};
for (const c of RADAR_ESP_CATS) RADAR_ESP_COLORS[c.key] = c.color;
const RADAR_ESP_LABELS = {};
for (const c of RADAR_ESP_CATS) RADAR_ESP_LABELS[c.key] = c.label;
function radarPointEspCat(c) {
  if (!c) return null;
  if (c.espCat && RADAR_ESP_LABELS[c.espCat]) return c.espCat;
  if (c.kind === 'fish') return 'fish';
  if (c.kind === 'insect') return 'insect';
  if (c.kind === 'shore') return 'sea';
  return null;
}

const radarUi = {
  rank: 'all', search: '', showFish: true, region: 'all',
  cats: { fish: true, insect: true, sea: true, ore: false, tree: false, mushroom: false, flower: false, crop: false, npc: false, player: false, drop: false, dew: false, star: false }, catChipSig: '',
  viewMode: 'free', viewInited: false, viewX: 0, viewZ: 0, zoom: 1, sortMode: 0, selectedGuid: null,
  icons: {}, projected: [], tpBusyUntil: 0, drag: null, listKey: '', regionKey: '', bound: false, lastSelSnap: null,
};
let lastRadarState = null;
const RADAR_SORT_NAMES = ['稀有度', '数量', '名称'];
const RADAR_RANK_COLORS = { 1: '#7c6a55', 2: '#7a5bc7', 3: '#c48a0a' };

// Fixed planar axes matching game WorldGrid (MaaPetit grid_position flips gz so row-down = -z): +x right, +z up.
const RADAR_FIXED_AXES = { ex: 1, ez: 0, ux: 0, uz: -1 };
function radarAxes() { return RADAR_FIXED_AXES; }
function radarOffsetToScreen(dx, dz, scale, axes) {
  const ax = axes || RADAR_FIXED_AXES;
  return { ox: (dx * ax.ex + dz * ax.ez) * scale, oy: (dx * ax.ux + dz * ax.uz) * scale };
}
function radarScreenToOffset(ox, oy, scale, axes) {
  const ax = axes || RADAR_FIXED_AXES;
  const s = scale || 1;
  return { dx: (ox * ax.ex + oy * ax.ux) / s, dz: (ox * ax.ez + oy * ax.uz) / s };
}

// Terrain basemap from BlockTerrainInfo (layer rects) + Navmesh (mesh polygons), cached client-side.
const radarBaseMap = { data: null, off: null, offBounds: null, loading: false, lastTryAt: 0 };
const RADAR_LAYER_COLORS = {
  OpenArea: '#d2e4c4', SeaCatchingArea: '#acd2e6', Fishing: '#bfe1ee',
  Farmland: '#e3d3a1', RiverBank: '#ded1b2', Beach: '#f1e4bf', Cliff: '#c5c0b7',
};
const RADAR_LAYER_FALLBACK_COLORS = ['#dde6d0', '#d5e2d8', '#e4dbc4'];
function radarLayerColor(name, idx) {
  if (RADAR_LAYER_COLORS[name]) return RADAR_LAYER_COLORS[name];
  return RADAR_LAYER_FALLBACK_COLORS[idx % RADAR_LAYER_FALLBACK_COLORS.length];
}
function drawRadarBaseLayers(ctx, data, toScreen, visBox) {
  if (!ctx || !data) return;
  const nav = Array.isArray(data.nav) ? data.nav : [];
  const traceNavPath = () => {
    if (!ctx || !ctx.beginPath) return false;
    ctx.beginPath();
    let nAny = false;
    for (const poly of nav) {
      if (!poly || poly.length < 7) continue;
      if (poly[2] < visBox.minX || poly[0] > visBox.maxX || poly[3] < visBox.minZ || poly[1] > visBox.maxZ) continue;
      const p0 = toScreen(poly[4], poly[5]);
      ctx.moveTo(p0.x, p0.y);
      for (let i = 6; i + 1 < poly.length; i += 2) {
        const pt = toScreen(poly[i], poly[i + 1]);
        ctx.lineTo(pt.x, pt.y);
      }
      ctx.closePath();
      nAny = true;
    }
    return nAny;
  };
  // Base walkable ground fill from navmesh (keeps plazas/paths/floors solid instead of background holes).
  if (traceNavPath()) {
    ctx.fillStyle = '#e6ecd9'; ctx.fill();
  }
  const layers = Array.isArray(data.layers) ? data.layers : [];
  for (let li = 0; li < layers.length; li += 1) {
    const l = layers[li];
    if (!l || !Array.isArray(l.rects) || !l.rects.length) continue;
    ctx.beginPath();
    let any = false;
    for (const r of l.rects) {
      if (r[0] + r[2] < visBox.minX || r[0] > visBox.maxX || r[1] + r[3] < visBox.minZ || r[1] > visBox.maxZ) continue;
      const a = toScreen(r[0], r[1]), b = toScreen(r[0] + r[2], r[1] + r[3]);
      ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(a.x, b.y); ctx.closePath();
      any = true;
    }
    if (any) { ctx.fillStyle = radarLayerColor(l.name, li); ctx.fill(); }
  }
  if (!nav.length) return;
  if (traceNavPath()) {
    ctx.strokeStyle = 'rgba(84, 116, 92, 0.30)'; ctx.lineWidth = visBox.lineWidth || 0.9; ctx.stroke();
  }
}
function radarEnsureBasemap() {
  if (typeof fetch !== 'function' || radarBaseMap.loading) return;
  const now = Date.now();
  if (radarBaseMap.data && now - radarBaseMap.lastTryAt < 10000) return;
  if (!radarBaseMap.data && now - radarBaseMap.lastTryAt < 3000) return;
  radarBaseMap.loading = true;
  radarBaseMap.lastTryAt = now;
  Promise.resolve(fetch('/api/radar-basemap', { cache: 'no-store' })).then((res) => {
    if (!res || typeof res.json !== 'function') throw new Error('bad response');
    return res.json();
  }).then((data) => {
    radarBaseMap.loading = false;
    if (!data || !data.key || !Array.isArray(data.layers)) return;
    if (radarBaseMap.data && radarBaseMap.data.key === data.key) return;
    radarBaseMap.data = data;
    radarBaseMap.off = null;
    // Pre-bake static terrain + navmesh grid to an offscreen bitmap for 60fps pan/zoom.
    if (data.bounds && typeof document !== 'undefined' && document.createElement) {
      try {
        const margin = 4, bakeScale = 16;
        const x0 = data.bounds.minX - margin, z0 = data.bounds.minZ - margin;
        const x1 = data.bounds.maxX + margin, z1 = data.bounds.maxZ + margin;
        const off = document.createElement('canvas');
        off.width = Math.max(1, Math.ceil((x1 - x0) * bakeScale));
        off.height = Math.max(1, Math.ceil((z1 - z0) * bakeScale));
        const octx = off.getContext && off.getContext('2d');
        if (octx) {
          drawRadarBaseLayers(octx, data, (wx, wz) => ({ x: (wx - x0) * bakeScale, y: (z1 - wz) * bakeScale }), { minX: x0 - 1, minZ: z0 - 1, maxX: x1 + 1, maxZ: z1 + 1, lineWidth: 1.6 });
          radarBaseMap.off = off;
          radarBaseMap.offBounds = { minX: x0, minZ: z0, maxX: x1, maxZ: z1 };
        }
      } catch { radarBaseMap.off = null; }
    }
  }).catch(() => { radarBaseMap.loading = false; });
}
function radarPointColor(c) {
  if (c.creature !== true) {
    const cat = radarPointEspCat(c);
    if (cat && RADAR_ESP_COLORS[cat]) return RADAR_ESP_COLORS[cat];
  }
  if (Number(c.colorId) > 0) return '#be185d';
  if (c.creature !== true) return '#64748b';
  return RADAR_RANK_COLORS[Number(c.rarity)] || '#94a3b8';
}
function radarPointName(c) {
  return c.nameZh || c.name || ('#' + (c.configId || c.guid));
}
function radarCreatureList(r) {
  const pts = r && Array.isArray(r.points) ? r.points : [];
  return pts.filter((p) => (p.creature === true || !!p.espCat) && p.x !== null && p.x !== undefined && p.z !== null && p.z !== undefined);
}
function radarDistToPlayer(c, player) {
  if (player && Number.isFinite(Number(player.x)) && Number.isFinite(Number(player.z))) return Math.hypot(Number(c.x) - Number(player.x), Number(c.z) - Number(player.z));
  if (c.distance !== null && c.distance !== undefined && Number.isFinite(Number(c.distance))) return Number(c.distance);
  return null;
}
function radarFilteredList(r) {
  const all = radarCreatureList(r);
  const q = String(radarUi.search || '').trim().toLowerCase();
  return all.filter((c) => {
    if (radarUi.rank === 'shiny') { if (!(Number(c.colorId) > 0)) return false; }
    else if (radarUi.rank !== 'all') { if (Number(c.rarity) !== Number(radarUi.rank)) return false; }
    if (!radarUi.showFish && (c.kind === 'fish' || c.espCat === 'fish')) return false;
    const catKey = radarPointEspCat(c);
    if (catKey && radarUi.cats[catKey] === false) return false;
    if (radarUi.region !== 'all' && c.terrainRegion !== radarUi.region) return false;
    if (q) {
      const nm = radarPointName(c).toLowerCase();
      const cid = String(c.configId || '');
      if (nm.indexOf(q) < 0 && cid.indexOf(q) < 0) return false;
    }
    return true;
  });
}
function radarCmpDefault(a, b) {
  const ra = a.rarity === null || a.rarity === undefined ? -1 : Number(a.rarity);
  const rb = b.rarity === null || b.rarity === undefined ? -1 : Number(b.rarity);
  if (rb !== ra) return rb - ra;
  const sa = Number(a.sizeStar) || 0, sb = Number(b.sizeStar) || 0;
  if (sb !== sa) return sb - sa;
  return 0;
}
function radarRowsForList(r, filtered, player) {
  const enrich = (c) => ({
    guid: String(c.guid || c.id), name: radarPointName(c), rarity: c.rarity, sizeStar: c.sizeStar, colorId: c.colorId, count: 1,
    wx: Number(c.x), wz: Number(c.z), dist: radarDistToPlayer(c, player), creature: c.creature === true, espCat: radarPointEspCat(c), rep: c,
  });
  if (radarUi.sortMode !== 1) {
    const arr = filtered.map(enrich);
    if (radarUi.sortMode === 2) arr.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
    else arr.sort((a, b) => { const base = radarCmpDefault(a.rep, b.rep); if (base !== 0) return base; return (a.dist || 0) - (b.dist || 0); });
    return arr;
  }
  const merged = new Map();
  for (const c of filtered) {
    const nm = radarPointName(c);
    const d = radarDistToPlayer(c, player);
    if (!merged.has(nm)) merged.set(nm, []);
    merged.get(nm).push(c);
  }
  const out = [];
  for (const [nm, arr] of merged.entries()) {
    const sorted = arr.slice().sort((a, b) => (radarDistToPlayer(a, player) || 0) - (radarDistToPlayer(b, player) || 0));
    const rep = enrich(sorted[0]);
    const rarMax = Math.max.apply(null, arr.map((it) => Number(it.rarity) || 0));
    rep.name = nm; rep.count = arr.length; rep.rarity = rarMax || null;
    out.push(rep);
  }
  out.sort((a, b) => b.count - a.count || radarCmpDefault(a.rep, b.rep) || a.name.localeCompare(b.name, 'zh'));
  return out;
}
function radarSetClass(el, cls, on) {
  if (!el || !el.classList) return;
  if (on) el.classList.add(cls);
  else el.classList.remove(cls);
}
function radarIsPanelActive() {
  const panel = $('page-esp');
  if (!panel) return false;
  return String(panel.className || '').indexOf('active') >= 0;
}
// One-shot jump of the free-pan camera to the player's current position (never enables follow lock).
function radarHomeToPlayer() {
  radarUi.viewMode = 'free';
  const st = lastRadarState || (typeof lastState !== 'undefined' ? lastState : null);
  const pl = st && st.radar ? st.radar.player : null;
  if (pl && pl.x !== null && pl.x !== undefined && pl.z !== null && pl.z !== undefined) {
    radarUi.viewX = Number(pl.x);
    radarUi.viewZ = Number(pl.z);
  }
  radarUi.viewInited = true;
  drawRadarCanvas();
}
// Resolve the current world-space view center: free-pan position (viewX/viewZ), or focused target if user explicitly chose 聚焦/定位.
function radarViewCenter(r) {
  if (!radarUi.viewInited) {
    const pl = r && r.player ? r.player : null;
    if (pl && pl.x !== null && pl.x !== undefined && pl.z !== null && pl.z !== undefined) {
      radarUi.viewX = Number(pl.x);
      radarUi.viewZ = Number(pl.z);
    }
    radarUi.viewInited = true;
  }
  if (radarUi.viewMode === 'focus' && r) {
    const fc = radarFindCreature(r, radarUi.selectedGuid) || (radarUi.lastSelSnap && String(radarUi.lastSelSnap.guid) === String(radarUi.selectedGuid) ? radarUi.lastSelSnap : null);
    if (fc) return { x: Number(fc.x), z: Number(fc.z) };
  }
  return { x: radarUi.viewX, z: radarUi.viewZ };
}
function radarFindCreature(r, guid) {
  if (!guid) return null;
  for (const c of radarCreatureList(r)) { if (String(c.guid || c.id) === String(guid)) return c; }
  return null;
}
function selectRadarTarget(guid, focusMap) {
  radarUi.selectedGuid = String(guid);
  radarUi.listKey = '';
  const st = lastRadarState || (typeof lastState !== 'undefined' ? lastState : null);
  const found = st && st.radar ? radarFindCreature(st.radar, guid) : null;
  if (found) radarUi.lastSelSnap = { guid: String(guid), configId: found.configId, x: found.x, y: found.y, z: found.z, nameZh: radarPointName(found), rarity: found.rarity, sizeStar: found.sizeStar, creature: found.creature, espCat: found.espCat, terrainRegion: found.terrainRegion };
  if (focusMap && found) {
    radarUi.viewMode = 'focus';
  }
  if (st) renderRadarPanel(st);
}
function radarSelectedPoint(r) {
  if (!radarUi.selectedGuid) return null;
  const found = radarFindCreature(r, radarUi.selectedGuid);
  if (found) return { item: found, gone: false };
  if (radarUi.lastSelSnap && String(radarUi.lastSelSnap.guid) === String(radarUi.selectedGuid)) return { item: radarUi.lastSelSnap, gone: true };
  return null;
}
function radarCtx2d(cv) {
  if (!cv || typeof cv.getContext !== 'function') return null;
  try { return cv.getContext('2d'); } catch { return null; }
}

function drawRadarCanvas() {
  const cv = $('radarMapCanvas');
  const ctx = radarCtx2d(cv);
  if (!ctx || typeof ctx.clearRect !== 'function') return;
  const w = Number(cv.clientWidth) || 640, h = Number(cv.clientHeight) || 440;
  let dpr = 1;
  if (typeof window !== 'undefined' && Number(window.devicePixelRatio) > 0) dpr = Number(window.devicePixelRatio);
  const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
  if (cv.width !== pw) cv.width = pw;
  if (cv.height !== ph) cv.height = ph;
  if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#faf5eb'; if (ctx.fillRect) ctx.fillRect(0, 0, w, h);

  const st = lastRadarState || (typeof lastState !== 'undefined' ? lastState : null);
  const r = st && st.radar ? st.radar : { points: [], player: null };
  const player = r.player || null;
  const cx = w / 2, cy = h / 2;
  const baseScale = (Math.min(w, h) / 2 / 48) * radarUi.zoom; // pixels per meter (48m half-view base at zoom 1)
  const axes = radarAxes();

  // Resolve view center world coords (free pan, or explicit target focus) and player screen position
  const vc = radarViewCenter(r);
  const vcx = vc.x, vcz = vc.z;
  let psx = cx, psy = cy;
  if (player && player.x !== null && player.x !== undefined) {
    const po = radarOffsetToScreen(Number(player.x) - vcx, Number(player.z) - vcz, baseScale, axes);
    psx = cx + po.ox; psy = cy + po.oy;
  }

  // Real terrain & navmesh grid basemap (no artificial range rings / crosshair).
  radarEnsureBasemap();
  const visBox = { minX: vcx - (cx / baseScale) - 2, maxX: vcx + ((w - cx) / baseScale) + 2, minZ: vcz - (cy / baseScale) - 2, maxZ: vcz + ((h - cy) / baseScale) + 2, lineWidth: Math.max(0.6, baseScale * 0.12) };
  if (radarBaseMap.data) {
    if (radarBaseMap.off && radarBaseMap.offBounds && typeof ctx.drawImage === 'function') {
      const ob = radarBaseMap.offBounds;
      const dx0 = cx + (ob.minX - vcx) * baseScale, dy0 = cy + (vcz - ob.maxZ) * baseScale;
      ctx.drawImage(radarBaseMap.off, dx0, dy0, (ob.maxX - ob.minX) * baseScale, (ob.maxZ - ob.minZ) * baseScale);
    } else {
      drawRadarBaseLayers(ctx, radarBaseMap.data, (wx, wz) => ({ x: cx + (wx - vcx) * baseScale, y: cy + (vcz - wz) * baseScale }), visBox);
    }
  } else if (ctx.beginPath) {
    // Subtle 8m reference grid while terrain caches load (straight lines only).
    const step = 8;
    ctx.beginPath();
    for (let gx = Math.floor(visBox.minX / step) * step; gx <= visBox.maxX; gx += step) {
      const sx = cx + (gx - vcx) * baseScale; ctx.moveTo(sx, 0); ctx.lineTo(sx, h);
    }
    for (let gz = Math.floor(visBox.minZ / step) * step; gz <= visBox.maxZ; gz += step) {
      const sy = cy + (gz - vcz) * baseScale; ctx.moveTo(0, sy); ctx.lineTo(w, sy);
    }
    ctx.strokeStyle = 'rgba(155, 124, 86, 0.12)'; ctx.lineWidth = 1; ctx.stroke();
  }

  // Creature points
  const items = radarFilteredList(r).map((c) => {
    const o = radarOffsetToScreen(Number(c.x) - vcx, Number(c.z) - vcz, baseScale, axes);
    return { c, sx: cx + o.ox, sy: cy + o.oy };
  });
  radarUi.projected = [];
  for (const e of items) {
    if (e.sx < -20 || e.sx > w + 20 || e.sy < -20 || e.sy > h + 20) continue;
    if (radarUi.selectedGuid && String(e.c.guid || e.c.id) === String(radarUi.selectedGuid)) continue;
    radarUi.projected.push({ guid: String(e.c.guid || e.c.id), sx: e.sx, sy: e.sy });
    const col = radarPointColor(e.c);
    ctx.beginPath(); ctx.arc(e.sx, e.sy, Number(e.c.rarity) >= 3 || Number(e.c.colorId) > 0 ? 5.5 : 4.5, 0, Math.PI * 2);
    ctx.fillStyle = col; ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = '#fffdf7'; ctx.stroke();
    if (typeof ctx.fillText === 'function') {
      const label = radarPointName(e.c) + (e.c.isFishKing ? '♛' : '');
      ctx.font = '11px Microsoft YaHei, sans-serif';
      ctx.fillStyle = col;
      ctx.fillText(label, e.sx + 7, e.sy + 4);
    }
  }

  // Selected target double halo + label + line from player
  const selInfo = radarSelectedPoint(r);
  if (selInfo) {
    const c = selInfo.item;
    const o = radarOffsetToScreen(Number(c.x) - vcx, Number(c.z) - vcz, baseScale, axes);
    const fx = cx + o.ox, fy = cy + o.oy;
    const col = radarPointColor(c);
    if (player && player.x !== null && player.x !== undefined && psx >= 0 && psx <= w && psy >= 0 && psy <= h && fx >= 0 && fx <= w && fy >= 0 && fy <= h && typeof ctx.setLineDash === 'function') {
      ctx.beginPath(); ctx.setLineDash([4, 4]); ctx.strokeStyle = col; ctx.lineWidth = 1.2;
      ctx.moveTo(psx, psy); ctx.lineTo(fx, fy); ctx.stroke(); ctx.setLineDash([]);
      const d = radarDistToPlayer(c, player);
      if (d !== null && ctx.fillText) { ctx.fillStyle = col; ctx.font = '11px Consolas, monospace'; ctx.fillText(d.toFixed(1) + 'm', (psx + fx) / 2 + 5, (psy + fy) / 2 - 5); }
    }
    if (fx >= -30 && fx <= w + 30 && fy >= -30 && fy <= h + 30) {
      ctx.beginPath(); ctx.arc(fx, fy, 12, 0, Math.PI * 2); ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.beginPath(); ctx.arc(fx, fy, 9, 0, Math.PI * 2); ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2.2; ctx.stroke();
      ctx.beginPath(); ctx.arc(fx, fy, 5, 0, Math.PI * 2); ctx.fillStyle = col; ctx.fill();
      ctx.strokeStyle = '#3d2e20'; ctx.lineWidth = 1; ctx.stroke();
      if (ctx.fillText) {
        ctx.font = 'bold 12px Microsoft YaHei, sans-serif'; ctx.fillStyle = '#3d2e20';
        ctx.fillText(radarPointName(c) + (selInfo.gone ? '（已离开）' : ''), fx + 16, fy + 4);
      }
    }
  }

  // 土坑 (10201) 专属叠加标记：来自 meteoritePits 实时追踪，不受 13 类胶囊开关影响
  const pitList = (st && st.meteoriteDig && Array.isArray(st.meteoriteDig.pits)) ? st.meteoriteDig.pits : [];
  for (const pk of pitList) {
    if (pk.x === null || pk.z === null || pk.x === undefined || pk.z === undefined) continue;
    const poP = radarOffsetToScreen(Number(pk.x) - vcx, Number(pk.z) - vcz, baseScale, axes);
    const sxP = cx + poP.ox, syP = cy + poP.oy;
    if (sxP < -30 || sxP > w + 30 || syP < -30 || syP > h + 30) continue;
    ctx.beginPath(); ctx.arc(sxP, syP, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = '#6d4423'; ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = '#ffd54f'; ctx.stroke();
    if (typeof ctx.fillText === 'function') {
      ctx.font = 'bold 11px Microsoft YaHei, sans-serif';
      ctx.fillStyle = '#6d4423';
      const pd = player && player.x !== null && player.x !== undefined ? Math.hypot(Number(pk.x) - Number(player.x), Number(pk.z) - Number(player.z)) : null;
      ctx.fillText('土坑' + (pd !== null ? ' ' + pd.toFixed(1) + 'm' : ''), sxP + 9, syP - 7);
    }
  }

  // Player marker + heading arrow (drawn last)
  if (player && player.x !== null && player.x !== undefined) {
    ctx.beginPath(); ctx.arc(psx, psy, 12, 0, Math.PI * 2); ctx.strokeStyle = 'rgba(200, 106, 42, 0.45)'; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.beginPath(); ctx.arc(psx, psy, 7, 0, Math.PI * 2); ctx.fillStyle = '#c86a2a'; ctx.fill();
    ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 2; ctx.stroke();
    // Forward direction on screen: world forward (sin(yaw), cos(yaw)) projected via axes
    let fwx = 0, fwz = -1;
    if (player.yaw !== null && player.yaw !== undefined && Number.isFinite(Number(player.yaw))) {
      const yv = Number(player.yaw), yr = yv * Math.PI / 180; // player.yaw is always degrees (0..360)
      fwx = Math.sin(yr); fwz = Math.cos(yr);
    }
    const fscr = radarOffsetToScreen(fwx, fwz, 1, axes);
    const fl = Math.hypot(fscr.ox, fscr.oy) || 1;
    const hx = fscr.ox / fl, hy = fscr.oy / fl;
    const tx = psx + hx * 24, ty = psy + hy * 24;
    if (ctx.beginPath && ctx.lineTo) {
      ctx.beginPath(); ctx.moveTo(psx, psy); ctx.lineTo(tx, ty); ctx.strokeStyle = '#c86a2a'; ctx.lineWidth = 2; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(tx, ty);
      ctx.lineTo(tx - hx * 8 - hy * 4.5, ty - hy * 8 + hx * 4.5);
      ctx.lineTo(tx - hx * 8 + hy * 4.5, ty - hy * 8 - hx * 4.5);
      ctx.closePath(); ctx.fillStyle = '#c86a2a'; ctx.fill();
    }
    if (ctx.fillText) { ctx.font = 'bold 11px Microsoft YaHei, sans-serif'; ctx.fillStyle = '#c86a2a'; ctx.fillText('你', psx - 6, psy - 15); }

    // Off-screen player indicator
    if (!(psx >= 0 && psx <= w && psy >= 0 && psy <= h)) {
      const dx = psx - cx, dy = psy - cy;
      const m = 30;
      let tt = 1;
      if (dx > 1e-9) tt = Math.min(tt, (w - m - cx) / dx);
      else if (dx < -1e-9) tt = Math.min(tt, (m - cx) / dx);
      if (dy > 1e-9) tt = Math.min(tt, (h - m - cy) / dy);
      else if (dy < -1e-9) tt = Math.min(tt, (m - cy) / dy);
      if (tt > 0) {
        const ex = cx + dx * tt, ey = cy + dy * tt;
        ctx.beginPath(); ctx.arc(ex, ey, 9, 0, Math.PI * 2); ctx.fillStyle = '#c86a2a'; ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
        const d = Math.hypot(Number(player.x) - vcx, Number(player.z) - vcz);
        if (ctx.fillText) { ctx.font = 'bold 10px Microsoft YaHei, sans-serif'; ctx.fillStyle = '#c86a2a'; ctx.fillText('你 ' + d.toFixed(0) + 'm', ex - 22, ey - 12); }
      }
    }
  }
  const sc = $('radarScaleText');
  if (sc) sc.textContent = (radarBaseMap.data ? 'BTID 地形 + Navmesh 网格' : '地形底图加载中') + ' · +x 向右 / +z 向上 · 1px ≈ ' + (1 / baseScale).toFixed(2) + ' m';
}

function renderRadarRegionOptions(list) {
  const sel = $('radarRegion');
  if (!sel) return;
  const set = new Set();
  for (const c of list) { if (c.terrainRegion) set.add(String(c.terrainRegion)); }
  const regs = Array.from(set).sort();
  const key = regs.join('|');
  if (key === radarUi.regionKey) return;
  radarUi.regionKey = key;
  sel.innerHTML = '';
  const optAll = document.createElement('option'); optAll.value = 'all'; optAll.textContent = '全部区域'; sel.appendChild(optAll);
  for (const rg of regs) { const o = document.createElement('option'); o.value = rg; o.textContent = rg; sel.appendChild(o); }
  if (radarUi.region !== 'all' && regs.indexOf(radarUi.region) < 0) radarUi.region = 'all';
  sel.value = radarUi.region;
}

function radarRenderCatChips(allCreat) {
  const box = $('radarCatChips');
  if (!box) return;
  const counts = {};
  for (const cat of RADAR_ESP_CATS) counts[cat.key] = 0;
  for (const p of allCreat) { const k = radarPointEspCat(p); if (k && counts[k] !== undefined) counts[k] += 1; }
  const parts = [];
  for (const cat of RADAR_ESP_CATS) {
    let onBit = '1'; if (radarUi.cats[cat.key] === false) onBit = '0';
    parts.push(onBit + ':' + counts[cat.key]);
  }
  const sig = parts.join(',');
  if (sig === radarUi.catChipSig) return;
  radarUi.catChipSig = sig;
  box.innerHTML = '';
  for (const cat of RADAR_ESP_CATS) {
    const on = radarUi.cats[cat.key] !== false;
    const b = document.createElement('button');
    b.type = 'button';
    let cls = 'radar-chip'; if (on) cls += ' on';
    b.className = cls;
    if (on) {
      // Swapped colors: category color fills the chip body, original chip box color (#c86a2a) becomes border.
      b.style.background = cat.color; b.style.borderColor = '#c86a2a'; b.style.color = '#ffffff'; b.style.boxShadow = '';
    } else {
      b.style.background = ''; b.style.borderColor = ''; b.style.color = ''; b.style.boxShadow = '';
    }
    let txt = cat.label; if (counts[cat.key] > 0) txt += ' ' + counts[cat.key];
    b.textContent = txt;
    b.title = '点击开关「' + cat.label + '」图层（对齐 Photon ESP 掩码位 ' + cat.mask + '）';
    b.addEventListener('click', () => {
      radarUi.cats[cat.key] = radarUi.cats[cat.key] === false;
      if (cat.key === 'fish') radarUi.showFish = radarUi.cats.fish;
      radarUi.listKey = '';
      if (lastRadarState) renderRadarPanel(lastRadarState);
    });
    box.appendChild(b);
  }
}

function renderRadarPanel(st) {
  lastRadarState = st || lastRadarState;
  const r = st && st.radar ? st.radar : (lastRadarState ? lastRadarState.radar : null);
  if (!r) return;
  const allCreat = radarCreatureList(r);
  const filtered = radarFilteredList(r);
  radarRenderCatChips(allCreat);
  const spSet = new Set();
  for (const c of allCreat) spSet.add(String(c.configId || radarPointName(c)));
  const stTotal = $('radarStatTotal'), stSp = $('radarStatSpecies'), stShown = $('radarStatShown');
  if (stTotal) stTotal.textContent = String(allCreat.length);
  if (stSp) stSp.textContent = String(spSet.size);
  if (stShown) stShown.textContent = String(filtered.length);
  const sortName = RADAR_SORT_NAMES[radarUi.sortMode] || '稀有度';
  const sortLbl = $('radarSortLabel'), sortBtn = $('radarSortBtn');
  if (sortLbl) sortLbl.textContent = '显示中 · 排序：' + sortName;
  if (sortBtn) sortBtn.textContent = '列表排序：' + sortName;
  const badge = $('radarLiveBadge');
  if (badge) badge.textContent = '平面投影 · 显示 ' + filtered.length + '/' + allCreat.length;

  renderRadarRegionOptions(allCreat);
  const sel = radarSelectedPoint(r);
  const emptyEl = $('radarDetailEmpty'), bodyEl = $('radarDetailBody');
  if (emptyEl) emptyEl.style.display = sel ? 'none' : '';
  if (bodyEl) bodyEl.style.display = sel ? '' : 'none';
  if (sel) {
    const c = sel.item;
    const rarTxt = c.rarity === null || c.rarity === undefined ? '未知' : (c.rarity === 3 ? '金' : (c.rarity === 2 ? '紫' : '普通'));
    let nm = radarPointName(c);
    if (Number(c.colorId) > 0) nm += ' ✨炫彩';
    if (c.isFishKing) nm += ' ♛金边';
    const nameEl = $('radarDName'); if (nameEl) nameEl.textContent = nm;
    const meta = $('radarDMeta');
    const metaCat = radarPointEspCat(c);
    const metaCatTxt = metaCat ? ((RADAR_ESP_LABELS[metaCat] || '点位') + ' · ') : '';
    if (meta) {
      if (c.creature === false) meta.textContent = metaCatTxt + 'ID ' + (c.configId || '-') + (c.terrainRegion ? ' · ' + c.terrainRegion : '') + (sel.gone ? ' · 已离开当前列表（显示最后坐标）' : '');
      else meta.textContent = 'ID ' + (c.configId || '-') + ' · 稀有度 ' + rarTxt + ' · 体型 ' + (c.sizeStar ? c.sizeStar + '★' : '-') + (c.terrainRegion ? ' · ' + c.terrainRegion : '') + (sel.gone ? ' · 已离开当前列表（显示最后坐标）' : '');
    }
    const put = (id, txt) => { const el = $(id); if (el) el.textContent = txt; };
    put('radarDW', Number(c.x).toFixed(2) + ', ' + Number(c.y || 0).toFixed(2) + ', ' + Number(c.z).toFixed(2));
    const pl = r.player;
    if (pl && pl.x !== null && pl.x !== undefined) {
      const dx = Number(c.x) - Number(pl.x), dz = Number(c.z) - Number(pl.z);
      put('radarDOff', (dx >= 0 ? '+' : '') + dx.toFixed(1) + ' / ' + (dz >= 0 ? '+' : '') + dz.toFixed(1) + ' m');
      const brg = (Math.atan2(dx, dz) * 180 / Math.PI + 360) % 360;
      put('radarDBearing', brg.toFixed(1) + '°');
    } else { put('radarDOff', '-'); put('radarDBearing', '-'); }
    const dPlayer = radarDistToPlayer(c, r.player);
    put('radarDDist', dPlayer !== null ? dPlayer.toFixed(1) + ' m' : '-');
  }
  const tpState = r.teleport || {};
  const backBtn = $('radarBackBtn'); if (backBtn) backBtn.disabled = !tpState.canReturn;
  const tpBtn = $('radarTpBtn');
  if (tpBtn) tpBtn.disabled = !sel || Date.now() < radarUi.tpBusyUntil;
  const capBtnTop = $('radarCapBtn');
  if (capBtnTop) {
    const canCap = !!(sel && sel.item && sel.item.creature === true);
    capBtnTop.disabled = !canCap || sel.gone;
    capBtnTop.style.display = sel && !canCap ? 'none' : '';
  }

  const rows = radarRowsForList(r, filtered, r.player);
  const sigParts = [radarUi.sortMode, radarUi.selectedGuid || '', rows.length];
  for (const row of rows.slice(0, 200)) sigParts.push(row.guid + ':' + row.name + ':' + row.count + ':' + (row.dist !== null ? row.dist.toFixed(1) : '-'));
  const key = sigParts.join('|');
  const box = $('radarListBody');
  if (box && key !== radarUi.listKey) {
    radarUi.listKey = key;
    box.innerHTML = '';
    if (!rows.length) {
      const tr0 = document.createElement('tr');
      const td0 = document.createElement('td');
      td0.colSpan = 7; td0.textContent = '暂无符合筛选条件的生物';
      tr0.appendChild(td0); box.appendChild(tr0);
    }
    for (const row of rows.slice(0, 200)) {
      const tr = document.createElement('tr');
      if (row.guid === radarUi.selectedGuid) radarSetClass(tr, 'sel', true);
      const mkTd = (txt, cls) => { const td = document.createElement('td'); if (cls) td.className = cls; td.textContent = txt; return td; };
      let rarTxtFinal = '普通';
      if (row.colorId > 0) rarTxtFinal = '炫彩';
      if (row.rarity === 3) rarTxtFinal = '金';
      if (row.rarity === 2) rarTxtFinal = '紫';
      if (row.creature !== true) rarTxtFinal = RADAR_ESP_LABELS[row.espCat] || '点位';
      const rkTd = mkTd('', '');
      const dot = document.createElement('span');
      dot.className = 'radar-dot';
      dot.style.background = radarPointColor(row.rep);
      rkTd.appendChild(dot);
      const rkTxt = document.createElement('span'); rkTxt.textContent = rarTxtFinal; rkTd.appendChild(rkTxt);
      tr.appendChild(rkTd);
      tr.appendChild(mkTd(row.name + (row.count > 1 ? ' ×' + row.count : ''), ''));
      tr.appendChild(mkTd(row.sizeStar ? row.sizeStar + '★' : '-', ''));
      tr.appendChild(mkTd(row.count > 1 ? String(row.count) : '-', 'num'));
      const cTd = mkTd(row.wx.toFixed(1) + ', ' + row.wz.toFixed(1), ''); cTd.title = '平面世界坐标 x, z (m)'; tr.appendChild(cTd);
      tr.appendChild(mkTd(row.dist !== null ? row.dist.toFixed(1) + 'm' : '-', 'num'));
      const actTd = document.createElement('td');
      const locB = document.createElement('button'); locB.type = 'button'; locB.className = 'btn row-btn'; locB.textContent = '定位';
      locB.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); selectRadarTarget(row.guid, true); });
      actTd.appendChild(locB);
      if (row.creature === true) {
        const spGap = document.createElement('span'); spGap.textContent = ' '; actTd.appendChild(spGap);
        const capB = document.createElement('button'); capB.type = 'button'; capB.className = 'btn row-btn primary'; capB.textContent = '捕捉';
        capB.title = '手动捕捉（guid ' + row.guid + '）';
        capB.addEventListener('click', (ev) => { if (ev && ev.stopPropagation) ev.stopPropagation(); radarCaptureGuid(row.guid, row.name, capB); });
        actTd.appendChild(capB);
      }
      tr.appendChild(actTd);
      tr.addEventListener('click', () => selectRadarTarget(row.guid, true));
      box.appendChild(tr);
    }
  }
  drawRadarCanvas();
}

async function radarCaptureGuid(guid, label, btn) {
  if (!guid) return { ok: false };
  if (btn && btn.disabled) return { ok: false };
  if (btn) btn.disabled = true;
  const stEl = $('radarCapStatus');
  if (stEl) { stEl.textContent = '正在捕捉 ' + (label || ('#' + guid)) + '...'; stEl.style.color = ''; }
  try {
    const data = await post('/api/capture', { guid: String(guid) });
    const cap = data && data.capture ? data.capture : {};
    const nm = (label && String(label)) || cap.name || ('#' + guid);
    if (stEl) stEl.textContent = '已发送捕捉请求：' + nm + (cap.rpcId !== null && cap.rpcId !== undefined ? '（rpc ' + cap.rpcId + '）' : '');
    return { ok: true, data };
  } catch (e) {
    if (stEl) { stEl.textContent = '捕捉失败：' + zhMsg((e && e.message) || String(e)); stEl.style.color = '#b91c1c'; }
    return { ok: false, error: (e && e.message) || String(e) };
  } finally {
    if (btn) btn.disabled = false;
  }
}

// FIXME: cmd 150 位置上报在当前版本不会让游戏内角色实际移动（用户实测确认），暂保留入口供后续更换传送协议。
async function radarSendTeleport(useOrigin) {
  const statusEl = $('radarTpStatus');
  const now = Date.now();
  if (now < radarUi.tpBusyUntil) return;
  radarUi.tpBusyUntil = now + 800;
  if (statusEl) { statusEl.textContent = '正在发送传送…'; statusEl.style.color = ''; }
  const tpBtn = $('radarTpBtn'); if (tpBtn) tpBtn.disabled = true;
  try {
    let res = null;
    if (useOrigin) res = await post('/api/radar-return', {});
    else {
      const st = lastRadarState || (typeof lastState !== 'undefined' ? lastState : null);
      const sel = st && st.radar ? radarSelectedPoint(st.radar) : null;
      if (!sel) throw new Error('请先选中一只生物');
      const modeEl = $('radarTpMode'), snapEl = $('radarSnapGround');
      const standoffM = modeEl ? Number(modeEl.value) : 1.6;
      const snapGround = snapEl ? snapEl.checked !== false : true;
      const body = { standoffM, snapGround };
      if (!sel.gone && sel.item && sel.item.guid && sel.item.creature === true) body.guid = String(sel.item.guid);
      else { body.x = Number(sel.item.x); body.y = Number(sel.item.y); body.z = Number(sel.item.z); }
      res = await post('/api/radar-teleport', body);
    }
    if (res && res.ok === false) throw new Error(res.error || '传送失败');
    const t = res && res.target ? res.target : null;
    if (statusEl) {
      statusEl.textContent = t ? '已发送位置传送：(' + Number(t.x).toFixed(2) + ', ' + Number(t.y).toFixed(2) + ', ' + Number(t.z).toFixed(2) + ')' : '已发送传送请求';
      statusEl.style.color = '#15803d';
    }
  } catch (e) {
    if (statusEl) { statusEl.textContent = (e && e.message) ? e.message : String(e); statusEl.style.color = '#b91c1c'; }
  }
  radarUi.tpBusyUntil = 0;
  const tpB = $('radarTpBtn'); if (tpB) tpB.disabled = !radarUi.selectedGuid;
}

function radarAnimLoop() {
  if (radarIsPanelActive()) drawRadarCanvas();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(radarAnimLoop);
}

function initPlanarRadar() {
  if (radarUi.bound) return;
  radarUi.bound = true;
  const searchEl = $('radarSearch');
  if (searchEl && searchEl.addEventListener) {
    searchEl.addEventListener('input', () => { radarUi.search = searchEl.value || ''; radarUi.listKey = ''; if (lastRadarState) renderRadarPanel(lastRadarState); });
    searchEl.addEventListener('keydown', (ev) => { if (ev && ev.key === 'Escape') { searchEl.value = ''; radarUi.search = ''; radarUi.listKey = ''; if (lastRadarState) renderRadarPanel(lastRadarState); } });
  }
  const chipBox = $('radarRankChips');
  if (chipBox) {
    const ranks = ['all', '3', '2', '1', 'shiny'];
    const kids = Array.from(chipBox.children || []);
    ranks.forEach((rk, idx) => {
      const b = kids[idx];
      if (!b || !b.addEventListener) return;
      b.addEventListener('click', () => {
        radarUi.rank = rk; radarUi.listKey = '';
        ranks.forEach((rk2, j) => radarSetClass(kids[j], 'on', rk2 === rk));
        if (lastRadarState) renderRadarPanel(lastRadarState);
      });
    });
  }
  const bindCheck = (id, key) => {
    const el = $(id); if (!el || !el.addEventListener) return;
    el.addEventListener('change', () => { radarUi[key] = el.checked === true; radarUi.listKey = ''; if (lastRadarState) renderRadarPanel(lastRadarState); });
  };
  bindCheck('radarShowFish', 'showFish');
  const setAllCats = (val) => {
    for (const cat of RADAR_ESP_CATS) radarUi.cats[cat.key] = val;
    radarUi.showFish = val;
    radarUi.listKey = '';
    if (lastRadarState) renderRadarPanel(lastRadarState);
  };
  const catAllB = $('radarCatAll'); if (catAllB && catAllB.addEventListener) catAllB.addEventListener('click', () => setAllCats(true));
  const catNoneB = $('radarCatNone'); if (catNoneB && catNoneB.addEventListener) catNoneB.addEventListener('click', () => setAllCats(false));
  const regEl = $('radarRegion');
  if (regEl && regEl.addEventListener) regEl.addEventListener('change', () => { radarUi.region = regEl.value || 'all'; radarUi.listKey = ''; if (lastRadarState) renderRadarPanel(lastRadarState); });
  const sortCycle = () => { radarUi.sortMode = (radarUi.sortMode + 1) % 3; radarUi.listKey = ''; if (lastRadarState) renderRadarPanel(lastRadarState); };
  const sb = $('radarSortBtn'); if (sb && sb.addEventListener) sb.addEventListener('click', sortCycle);
  const sbx = $('radarSortBox'); if (sbx && sbx.addEventListener) sbx.addEventListener('click', sortCycle);
  const homeBtn = $('radarHomeBtn'); if (homeBtn && homeBtn.addEventListener) homeBtn.addEventListener('click', radarHomeToPlayer);
  const tpB = $('radarTpBtn'); if (tpB && tpB.addEventListener) tpB.addEventListener('click', () => radarSendTeleport(false));
  const capB = $('radarCapBtn'); if (capB && capB.addEventListener) capB.addEventListener('click', () => { const st = lastRadarState || (typeof lastState !== 'undefined' ? lastState : null); const sel = st && st.radar ? radarSelectedPoint(st.radar) : null; if (sel) radarCaptureGuid(String(sel.item.guid || sel.item.id), radarPointName(sel.item), capB); });
  const backB = $('radarBackBtn'); if (backB && backB.addEventListener) backB.addEventListener('click', () => radarSendTeleport(true));
  const focusB = $('radarFocusBtn'); if (focusB && focusB.addEventListener) focusB.addEventListener('click', () => {
    if (!radarUi.selectedGuid) return;
    radarUi.viewMode = 'focus';
  });
  const clrB = $('radarClearSelBtn'); if (clrB && clrB.addEventListener) clrB.addEventListener('click', () => { radarUi.selectedGuid = null; radarUi.listKey = ''; if (radarUi.viewMode === 'focus') radarUi.viewMode = 'free'; if (lastRadarState) renderRadarPanel(lastRadarState); });

  const cv = $('radarMapCanvas');
  if (cv && cv.addEventListener) {
    cv.addEventListener('pointerdown', (e) => {
      const st = lastRadarState || (typeof lastState !== 'undefined' ? lastState : null);
      const vc0 = radarViewCenter(st && st.radar ? st.radar : { points: [], player: null });
      const cx0 = vc0.x, cz0 = vc0.z;
      radarUi.drag = { x: e.clientX, y: e.clientY, cx0, cz0, moved: false };
    });
    cv.addEventListener('pointermove', (e) => {
      const d = radarUi.drag; if (!d) return;
      const mx = e.clientX - d.x, my = e.clientY - d.y;
      if (Math.abs(mx) + Math.abs(my) > 4) d.moved = true;
      if (d.moved) {
        const st = lastRadarState || (typeof lastState !== 'undefined' ? lastState : null);
        const scale = (Math.min(Number(cv.clientWidth) || 640, Number(cv.clientHeight) || 440) / 2 / 48) * radarUi.zoom;
        const axes = radarAxes();
        const shift = radarScreenToOffset(mx, my, scale, axes);
        radarUi.viewMode = 'free';
        radarUi.viewX = d.cx0 - shift.dx;
        radarUi.viewZ = d.cz0 - shift.dz;
      }
    });
    const endDrag = (e) => {
      const d = radarUi.drag; if (!d) return;
      radarUi.drag = null;
      if (d.moved) return;
      let rect = { left: 0, top: 0 };
      if (typeof cv.getBoundingClientRect === 'function') rect = cv.getBoundingClientRect();
      const px = e.clientX - rect.left, py = e.clientY - rect.top;
      let best = null, bestD = 14;
      for (const pt of radarUi.projected) {
        const dist = Math.hypot(pt.sx - px, pt.sy - py);
        if (dist < bestD) { bestD = dist; best = pt; }
      }
      if (best) selectRadarTarget(best.guid, false);
    };
    cv.addEventListener('pointerup', endDrag);
    if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('pointerup', endDrag);
    cv.addEventListener('dblclick', () => radarHomeToPlayer());
    cv.addEventListener('wheel', (e) => {
      if (e && e.preventDefault) e.preventDefault();
      const dy = e && Number(e.deltaY) ? Number(e.deltaY) : 0;
      radarUi.zoom = Math.max(0.3, Math.min(8, radarUi.zoom * (dy > 0 ? 0.88 : 1.14)));
    });
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(radarAnimLoop);
}
globalThis.__autoEatDishTest = { syncAutoEatFixedDish, saveAutoEat };
globalThis.__radarMapTest = { radarOffsetToScreen, radarScreenToOffset, radarAxes, drawRadarBaseLayers, baseMap: radarBaseMap, renderRadarPanel, drawRadarCanvas, radarUi, radarFilteredList, radarRowsForList, selectRadarTarget, radarRenderCatChips, radarPointEspCat, RADAR_ESP_CATS, realTpUi, renderRealTpList, send: radarSendTeleport, cap: radarCaptureGuid, getState: () => ({ selectedGuid: radarUi.selectedGuid, sortMode: radarUi.sortMode }) };

bindNewFeatureEvents();
initRealTeleportCard();
initCollectUnifiedBar();
bindLockProtectionEvents();
renderSoundState();
loadOfficialCookRecipes();
initPlanarRadar();
tick();
setInterval(tick, 1000);
</script>
</body>
</html>`;

function badRequest(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}
function readJsonBody(req) {
  // Both behaviors are explicit in the contract: an empty body means {} (for
  // parameter-less POST actions); a non-empty body must be a JSON object.
  // Malformed JSON, non-object JSON and oversize bodies reject with statusCode
  // and never silently collapse into {}.
  return new Promise((resolve, reject) => {
    let data = '';
    let tooLarge = false;
    req.on('data', (c) => {
      if (tooLarge) return;
      data += c;
      if (data.length > 65536) { tooLarge = true; data = ''; }
    });
    req.on('end', () => {
      if (tooLarge) { reject(badRequest('请求体过大（超过 64KB）', 413)); return; }
      if (!data.trim()) { resolve({}); return; }
      let parsed;
      try { parsed = JSON.parse(data); } catch { reject(badRequest('请求体不是合法的 JSON')); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { reject(badRequest('请求体必须是 JSON 对象')); return; }
      resolve(parsed);
    });
    req.on('error', (err) => reject(badRequest('读取请求体失败：' + (err && err.message ? err.message : ''), 400)));
  });
}
// Boundary conversion for optional numeric fields from external HTTP JSON.
function optBoundaryNumber(value, label, min, max, integer) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw badRequest(label + ' 必须是 ' + min + '..' + max + ' 之间的' + (integer ? '整数' : '数字'));
  }
  return n;
}
function optBoundaryBool(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw badRequest(label + ' 必须是布尔值');
  return value;
}

export function createPage({ relay, decoder, uid = '', host = '127.0.0.1', port = 8787 }) {
  async function handlePageRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);
    const json = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'GET' && url.pathname.startsWith('/ui/')) {
      let rel = '';
      try { rel = decodeURIComponent(url.pathname.slice(4)); } catch { rel = ''; }
      const file = path.resolve(UI_DIR, rel);
      if (rel && !rel.includes('..') && file.startsWith(UI_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const type = UI_MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream';
        res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=3600' });
        res.end(fs.readFileSync(file));
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    if (url.pathname === '/api/cmd-names') {
      // Static cmd id -> proto name map (from the game assembly dump);
      // immutable, so it can be cached aggressively by the dashboard.
      try {
        const data = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'cmd-names.json'));
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=86400' });
        res.end(data);
      } catch {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{}');
      }
      return;
    }
    if (url.pathname === '/api/radar-basemap' && req.method === 'GET') {
      if (decoder && decoder.getRadarBasemap) json(200, decoder.getRadarBasemap());
      else json(200, { key: null, scene: null, mapId: null, bounds: null, nav: [], layers: [] });
      return;
    }
    if (url.pathname === '/api/state') {
      const counts = relay.counters;
      const frames = (decoder?.recentFrames || []).slice(-60).map((f) => ({
        at: f.at, dir: f.dir, cmdId: f.cmdId, cmdName: f.cmdName, bodyLen: f.bodyLen,
        summary: f.schemaSummary || summarize(f.fields, 10),
        schemaSummary: f.schemaSummary || null,
      }));
      let liveCounts = counts;
      try { if (decoder?.snapshot) liveCounts = { ...counts, ...decoder.snapshot() }; } catch { /* ignore */ }
      let creatures = [];
      try { if (decoder?.getCreatures) creatures = decoder.getCreatures(); } catch { /* ignore */ }
      creatures.sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
      const body = {
        uid: uid || (liveCounts.playerUid ? String(liveCounts.playerUid) : ''),
        captureLog: decoder?.getCaptureLog ? decoder.getCaptureLog() : [],
        captureCollection: decoder?.getCollectionSummary ? decoder.getCollectionSummary() : null,
        fastTravel: relay.fastTravelState || { points: [] },
        counters: liveCounts,
        radar: decoder?.getRadar ? decoder.getRadar({ radius: 120 }) : null,
        creatures,
        region: decoder?.regionState || null,
        autoCapture: decoder?.autoCaptureState || {},
        autoChop: relay.autoChopState || {},
        autoMining: relay.autoMiningState || {},
        meteoriteDig: relay.autoMeteoriteState || {},
        starEvents: relay.starEventsState || {},
        shellGather: relay.shellGatherState || {},
        snowdriftGather: relay.snowdriftGatherState || {},
        mushroomGather: relay.mushroomGatherState || {},
        lootPickup: relay.lootPickupState || {},
        multiGuard: relay.multiGuardState || {},
        autoGather: relay.autoGatherState || { enabled: false, learnedCategories: [], log: [] },
        templateLearnEnabled: relay.templateLearnEnabled === true,
        autoWater: decoder?.autoWaterState || {},
      collectGroups: decoder?.collectGroupsState || null,
      collectFilter: decoder?.collectFilterState || null,
      flowerPick: decoder?.flowerPickState || {},
      shakeTree: decoder?.shakeTreeState || {},
        autoEat: decoder?.autoEatState || {},
        autoCook: decoder?.autoCookState || {},
        dailyClaim: decoder?.getDailyClaimState ? decoder.getDailyClaimState() : null,
        dailyStats: decoder?.getDailyStatsSummary ? decoder.getDailyStatsSummary() : null,
        autoSell: decoder?.autoSellState || {},
        autoRefresh: decoder?.autoRefreshState || {},
        rapidSync: decoder?.rapidSyncState || {},
        debug: decoder?.debugState || {},
        events: decoder?.events || [],
        frames,
      };
      json(200, body);
      return;
    }
    if (url.pathname === '/api/auto-capture' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const skipCommonOpt = optBoundaryBool(body.skipCommon, 'skipCommon');
      const skipLegacyOpt = optBoundaryBool(body.skipOneStar, 'skipOneStar');
      const opts = {
        enabled: optBoundaryBool(body.enabled, 'enabled'),
        intervalMs: optBoundaryNumber(body.intervalMs, 'intervalMs', 10, 15000, false),
        governorMs: optBoundaryNumber(body.governorMs, 'governorMs', 0, 15000, false),
        depth: optBoundaryNumber(body.depth, 'depth', 1, 3, true),
        skipCommon: skipCommonOpt !== undefined ? skipCommonOpt : skipLegacyOpt,
        priority: body.priority,
        skipShiny: optBoundaryBool(body.skipShiny, 'skipShiny'),
        onlyShiny: optBoundaryBool(body.onlyShiny, 'onlyShiny'),
        autoToolMatch: optBoundaryBool(body.autoToolMatch, 'autoToolMatch'),
        autoEquipTool: optBoundaryBool(body.autoEquipTool, 'autoEquipTool'),
      };
      if (opts.priority !== undefined && (typeof opts.priority !== 'string' || !['nearest', 'fishking', 'shiny', 'rarest', 'unseen'].includes(opts.priority))) {
        throw badRequest('priority 必须是 nearest、fishking、shiny、rarest 或 unseen');
      }
      let state = null;
      if (relay.setAutoCapture) state = relay.setAutoCapture(opts);
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoCapture: state });
      return;
    }
    if (url.pathname === '/api/capture' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const guid = body && body.guid !== undefined && body.guid !== null ? String(body.guid).trim() : '';
      if (!/^\d+$/.test(guid)) { json(400, { error: 'guid must be numeric' }); return; }
      const result = relay.captureOnce ? relay.captureOnce(guid) : null;
      if (!result) { json(400, { error: 'decoder not ready' }); return; }
      if (!result.ok) { json(400, { error: result.error || 'capture failed', capture: result }); return; }
      json(200, { capture: result });
      return;
    }
    if (url.pathname === '/api/star-events' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = {
        catchShootingStar: optBoundaryBool(body.catchShootingStar, 'catchShootingStar'),
        pickDriftingStar: optBoundaryBool(body.pickDriftingStar, 'pickDriftingStar'),
        pickTeleport: optBoundaryBool(body.pickTeleport, 'pickTeleport'),
        catchRangeM: optBoundaryNumber(body.catchRangeM, 'catchRangeM', 1, 500, false),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 1, 500, false),
      };
      let state = null;
      if (relay.setStarEvents) state = relay.setStarEvents(opts);
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { starEvents: state });
      return;
    }
    if (url.pathname === '/api/shell-gather' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = {
        enabled: optBoundaryBool(body.enabled, 'enabled'),
        includeShells: optBoundaryBool(body.includeShells, 'includeShells'),
        includeCorals: optBoundaryBool(body.includeCorals, 'includeCorals'),
        teleport: optBoundaryBool(body.teleport, 'teleport'),
        catchSea: optBoundaryBool(body.catchSea, 'catchSea'),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 1, 500, false),
        standoffM: optBoundaryNumber(body.standoffM, 'standoffM', 0.8, 4, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 2, 10, false),
        settleMs: optBoundaryNumber(body.settleMs, 'settleMs', 100, 2000, true),
      };
      const state = relay.setShellGather ? relay.setShellGather(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { shellGather: state });
      return;
    }
    if (url.pathname === '/api/snowdrift-gather' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = {
        enabled: optBoundaryBool(body.enabled, 'enabled'),
        teleport: optBoundaryBool(body.teleport, 'teleport'),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 1, 500, false),
        standoffM: optBoundaryNumber(body.standoffM, 'standoffM', 0.8, 4, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 2, 15, false),
        settleMs: optBoundaryNumber(body.settleMs, 'settleMs', 100, 2000, true),
      };
      const state = relay.setSnowdriftGather ? relay.setSnowdriftGather(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { snowdriftGather: state });
      return;
    }
    if (url.pathname === '/api/tool-batch990' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.batch990 !== undefined && typeof body.batch990 !== 'boolean') { json(400, { error: 'batch990 must be boolean' }); return; }
      const state = relay.setToolJobBatch990 ? relay.setToolJobBatch990({ batch990: body && body.batch990 }) : null;
      json(200, { toolBatch990: state });
      return;
    }
    if (url.pathname === '/api/mushroom-gather' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = {
        batch990: optBoundaryBool(body.batch990, 'batch990'),
        enabled: optBoundaryBool(body.enabled, 'enabled'),
        includeMushrooms: optBoundaryBool(body.includeMushrooms, 'includeMushrooms'),
        includeWeeds: optBoundaryBool(body.includeWeeds, 'includeWeeds'),
        teleport: optBoundaryBool(body.teleport, 'teleport'),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 1, 500, false),
        standoffM: optBoundaryNumber(body.standoffM, 'standoffM', 0.8, 4, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 2, 10, false),
        settleMs: optBoundaryNumber(body.settleMs, 'settleMs', 100, 2000, true),
      };
      const state = relay.setMushroomGather ? relay.setMushroomGather(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { mushroomGather: state });
      return;
    }
    if (url.pathname === '/api/multiplayer-guard' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = {
        enabled: optBoundaryBool(body.enabled, 'enabled'),
        radiusM: optBoundaryNumber(body.radiusM, 'radiusM', 0, 200, false),
        resume: optBoundaryBool(body.resume, 'resume'),
        confirmRisk: optBoundaryBool(body.confirmRisk, 'confirmRisk'),
        restorePrev: optBoundaryBool(body.restorePrev, 'restorePrev'),
        stopNow: optBoundaryBool(body.stopNow, 'stopNow'),
      };
      const res = relay.setMultiGuard ? relay.setMultiGuard(opts) : null;
      if (!res || !res.state) { json(400, res || { error: 'decoder not ready' }); return; }
      if (res.ok === false) { json(400, res); return; }
      json(200, { ok: true, multiGuard: res.state });
      return;
    }
    if (url.pathname === '/api/loot-pickup' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let filterText = undefined;
      if (body.filterText !== undefined && body.filterText !== null) {
        if (typeof body.filterText !== 'string' || body.filterText.length > 200) {
          json(400, { error: 'filterText 必须是长度不超过 200 的字符串' });
          return;
        }
        filterText = body.filterText;
      }
      const opts = {
        batch990: optBoundaryBool(body.batch990, 'batch990'),
        enabled: optBoundaryBool(body.enabled, 'enabled'),
        teleport: optBoundaryBool(body.teleport, 'teleport'),
        ignoreDropped: optBoundaryBool(body.ignoreDropped, 'ignoreDropped'),
        filterText,
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 1, 500, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 2, 15, false),
        settleMs: optBoundaryNumber(body.settleMs, 'settleMs', 100, 2000, true),
      };
      const state = relay.setLootPickup ? relay.setLootPickup(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { lootPickup: state });
      return;
    }
    if (url.pathname === '/api/chop/all' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let maxTrees = body.max_trees;
      if (maxTrees === undefined) maxTrees = body.maxTrees;
      let maxHits = body.max_hits;
      if (maxHits === undefined) maxHits = body.maxHits;
      const opts = {
        maxTargets: optBoundaryNumber(maxTrees, 'max_trees', 0, 10000, true),
        maxHits: optBoundaryNumber(maxHits, 'max_hits', 1, 30, true),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 5, 500, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 1, 30, false),
        teleport: typeof body.teleport === 'boolean' ? body.teleport : undefined,
      };
      let res = { ok: false, error: '解码器尚未就绪' };
      if (relay.startChopJob) res = relay.startChopJob(opts);
      if (!res || !res.ok) { json(400, { error: (res && res.error) || 'could not start chop job', chop: relay.autoChopState || null }); return; }
      json(200, { chop: relay.autoChopState || res.state });
      return;
    }
    if (url.pathname === '/api/chop/stop' && req.method === 'POST') {
      const res = relay.stopChopJob ? relay.stopChopJob() : { ok: false, error: 'decoder not ready' };
      json(res && res.ok ? 200 : 400, { ...res, chop: relay.autoChopState || null });
      return;
    }
    if (url.pathname === '/api/mining/ores' && req.method === 'GET') {
      const st = relay.autoMiningState || {};
      json(200, { ores: st.ores || [], mining: st });
      return;
    }
    if (url.pathname === '/api/mining/all' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let maxOres = body.max_ores;
      if (maxOres === undefined) maxOres = body.maxOres;
      let maxHits = body.max_hits;
      if (maxHits === undefined) maxHits = body.maxHits;
      const opts = {
        maxTargets: optBoundaryNumber(maxOres, 'max_ores', 0, 10000, true),
        maxHits: optBoundaryNumber(maxHits, 'max_hits', 1, 30, true),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 5, 500, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 1, 30, false),
        teleport: typeof body.teleport === 'boolean' ? body.teleport : undefined,
      };
      let res = { ok: false, error: '解码器尚未就绪' };
      if (relay.startMiningJob) res = relay.startMiningJob(opts);
      if (!res || !res.ok) { json(400, { error: (res && res.error) || 'could not start mining job', mining: relay.autoMiningState || null }); return; }
      json(200, { mining: relay.autoMiningState || res.state });
      return;
    }
    if (url.pathname === '/api/mining/stop' && req.method === 'POST') {
      const res = relay.stopMiningJob ? relay.stopMiningJob() : { ok: false, error: 'decoder not ready' };
      json(res && res.ok ? 200 : 400, { ...res, mining: relay.autoMiningState || null });
      return;
    }
    if (url.pathname === '/api/meteorite/all' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let maxOres = body.max_ores;
      if (maxOres === undefined) maxOres = body.maxOres;
      const opts = {
        maxTargets: maxOres === undefined || maxOres === null || maxOres === '' ? 0 : optBoundaryNumber(maxOres, 'max_ores', 0, 10000, true),
        fillPit: optBoundaryBool(body.fillPit, 'fillPit'),
        rangeM: optBoundaryNumber(body.rangeM, 'rangeM', 5, 500, false),
        gatherRangeM: optBoundaryNumber(body.gatherRangeM, 'gatherRangeM', 1, 30, false),
        teleport: typeof body.teleport === 'boolean' ? body.teleport : undefined,
      };
      let res = { ok: false, error: '解码器尚未就绪' };
      if (relay.startMeteoriteDig) res = relay.startMeteoriteDig(opts);
      if (!res || !res.ok) { json(400, { error: (res && res.error) || 'could not start meteorite dig job', meteorite: relay.autoMeteoriteState || null }); return; }
      json(200, { meteorite: relay.autoMeteoriteState || res.state });
      return;
    }
    if (url.pathname === '/api/meteorite/fill-pit' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const v = optBoundaryBool(body.fillPit, 'fillPit');
      const st = relay.setMeteoriteFillPit ? relay.setMeteoriteFillPit(v) : null;
      if (!st) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { meteorite: st });
      return;
    }
    if (url.pathname === '/api/meteorite/stop' && req.method === 'POST') {
      const res = relay.stopMeteoriteDig ? relay.stopMeteoriteDig() : { ok: false, error: 'decoder not ready' };
      json(res && res.ok ? 200 : 400, { ...res, meteorite: relay.autoMeteoriteState || null });
      return;
    }
    if (url.pathname === '/api/key/reload' && req.method === 'POST') {
      const out = relay.reloadKey ? relay.reloadKey() : { ok: false, error: '中继未就绪' };
      json(out && out.ok ? 200 : 400, { ...out, key: decoder?.keyState || null });
      return;
    }
    if (url.pathname === '/api/key/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const b64 = body && typeof body.dataBase64 === 'string' ? body.dataBase64 : '';
      if (!b64 || b64.length > 200000) { json(400, { error: '缺少密钥数据或文件过大' }); return; }
      const raw = Buffer.from(b64, 'base64');
      const out = relay.importKey ? relay.importKey(raw) : { ok: false, error: '中继未就绪' };
      json(out && out.ok ? 200 : 400, out);
      return;
    }
    if (url.pathname === '/api/key/mode' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (typeof body.manual !== 'boolean') throw badRequest('manual 字段必须是布尔值');
      let out = { ok: false, error: '中继未就绪' };
      if (relay.setManualKeyMode) out = relay.setManualKeyMode(body.manual);
      json(out && out.ok ? 200 : 400, out);
      return;
    }
    if (url.pathname === '/api/daily-claim' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!decoder || !decoder.startDailyClaim) { json(400, { error: '解码器尚未就绪' }); return; }
      if (body.sources !== undefined && (!Array.isArray(body.sources) || body.sources.some((x) => typeof x !== 'string'))) throw badRequest('sources 必须是字符串数组');
      if (body.stop !== undefined && typeof body.stop !== 'boolean') throw badRequest('stop 必须是布尔值');
      if (body && body.stop === true) { decoder.stopDailyClaim(); json(200, { ok: true, dailyClaim: decoder.getDailyClaimState() }); return; }
        const out = decoder.startDailyClaim({ sources: body ? body.sources : undefined });
      if (out && out.ok === false) { json(400, { error: out.error || '无法启动每日领取', dailyClaim: decoder.getDailyClaimState() }); return; }
      json(200, { ok: true, dailyClaim: decoder.getDailyClaimState() });
      return;
    }
    if (url.pathname === '/api/auto-eat' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      if (body && body.useGoldFood !== undefined && typeof body.useGoldFood !== 'boolean') { json(400, { error: 'useGoldFood must be boolean' }); return; }
      if (body && body.useEdibleIngredients !== undefined && typeof body.useEdibleIngredients !== 'boolean') { json(400, { error: 'useEdibleIngredients must be boolean' }); return; }
      if (body && body.fixedMode !== undefined && typeof body.fixedMode !== 'boolean') { json(400, { error: 'fixedMode must be boolean' }); return; }
      if (body && body.fixedConfigId !== undefined && body.fixedConfigId !== null && (!Number.isInteger(Number(body.fixedConfigId)) || Number(body.fixedConfigId) <= 0)) { json(400, { error: 'fixedConfigId must be positive integer' }); return; }
      let eatThreshold;
      if (body.threshold !== undefined) {
        const t = Number(body.threshold);
        if (!Number.isFinite(t) || t < 0 || t > 50) throw badRequest('threshold 必须是 0..50 的数字');
        eatThreshold = t;
      }
      let state = null;
      if (relay.setAutoEat) state = relay.setAutoEat({ enabled: body.enabled !== undefined ? body.enabled : undefined, threshold: eatThreshold, useGoldFood: body && typeof body.useGoldFood === 'boolean' ? body.useGoldFood : undefined, useEdibleIngredients: body && typeof body.useEdibleIngredients === 'boolean' ? body.useEdibleIngredients : undefined, fixedMode: body && typeof body.fixedMode === 'boolean' ? body.fixedMode : undefined, fixedConfigId: body && body.fixedConfigId !== undefined && body.fixedConfigId !== null ? Number(body.fixedConfigId) : undefined });
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoEat: state });
      return;
    }
    if (url.pathname === '/api/bag-protection' && req.method === 'GET') {
      if (!decoder || !decoder.getBagProtection) { json(400, { error: '解码器尚未就绪' }); return; }
      json(200, decoder.getBagProtection());
      return;
    }
    if (url.pathname === '/api/bag-lock' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || typeof body.lock !== 'boolean') throw badRequest('lock 字段必须是布尔值');
      const opts = { lock: body.lock };
      if (body.configId !== undefined && body.configId !== null && body.configId !== '') {
        const n = Number(body.configId);
        if (!Number.isInteger(n) || n <= 0) throw badRequest('configId 必须是正整数');
        opts.configId = n;
      }
      if (body.guid !== undefined && body.guid !== null && String(body.guid).trim() !== '') {
        const s = String(body.guid).trim();
        if (!/^\d+$/.test(s) || s === '0') throw badRequest('guid 必须是数字字符串');
        opts.guid = s;
      }
      if (opts.configId === undefined && opts.guid === undefined) throw badRequest('configId 与 guid 至少提供一个');
      if (!decoder || !decoder.setBagItemLock) { json(400, { error: '解码器尚未就绪' }); return; }
      const out = decoder.setBagItemLock(opts);
      if (!out || !out.ok) { json(400, { error: (out && out.error) || 'lock failed' }); return; }
      json(200, out.protection || out);
      return;
    }
    if (url.pathname === '/api/daily' && req.method === 'GET') {
      const dateParam = url.searchParams.get('date');
      if (dateParam !== null && !/^\d{4}-\d{2}-\d{2}$/.test(dateParam)) throw badRequest('date 必须是 YYYY-MM-DD 格式');
      if (!decoder || !decoder.getDailyStats) { json(400, { error: '解码器尚未就绪' }); return; }
      json(200, decoder.getDailyStats(dateParam || undefined));
      return;
    }
    if (url.pathname === '/api/cook-recipes' && req.method === 'GET') {
      json(200, { recipes: (decoder && decoder.getCookRecipes) ? decoder.getCookRecipes() : [] });
      return;
    }
    if (url.pathname === '/api/cook-preview' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || (body.recipeId === undefined && body.foodConfigId === undefined)) throw badRequest('缺少 recipeId 或 foodConfigId');
      const opts = {
        recipeId: body.recipeId,
        foodConfigId: body.foodConfigId,
        quantity: body.quantity !== undefined ? Number(body.quantity) : 1,
        keepRareSpecies: optBoundaryBool(body.keepRareSpecies, 'keepRareSpecies'),
        keepStar3: optBoundaryBool(body.keepStar3, 'keepStar3'),
      };
      if (!Number.isFinite(opts.quantity) || opts.quantity < 1 || opts.quantity > 5) throw badRequest('quantity 必须是 1..5 的整数');
      if (Array.isArray(body.keepConfigIds)) opts.keepConfigIds = body.keepConfigIds.map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(0, 200);
      if (!decoder || !decoder.previewCookPlan) { json(400, { error: '解码器尚未就绪' }); return; }
      json(200, decoder.previewCookPlan(opts));
      return;
    }
    if (url.pathname === '/api/cook-anywhere' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || (body.recipeId === undefined && body.foodConfigId === undefined && body.foodId === undefined)) throw badRequest('缺少 recipeId 或 foodConfigId');
      const opts = {
        recipeId: body.recipeId,
        foodConfigId: body.foodConfigId,
        foodId: body.foodId,
        quantity: body.quantity !== undefined ? Number(body.quantity) : 1,
        keepRareSpecies: optBoundaryBool(body.keepRareSpecies, 'keepRareSpecies'),
        keepStar3: optBoundaryBool(body.keepStar3, 'keepStar3'),
      };
      if (!Number.isInteger(opts.quantity) || opts.quantity < 1 || opts.quantity > 50) throw badRequest('quantity 必须是 1..50 的整数');
      if (body.stoveGuid !== undefined && body.stoveGuid !== null) {
        if (!/^\d+$/.test(String(body.stoveGuid))) throw badRequest('stoveGuid 必须是数字字符串');
        opts.stoveGuid = String(body.stoveGuid);
      }
      if (Array.isArray(body.keepConfigIds)) opts.keepConfigIds = body.keepConfigIds.map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(0, 200);
      if (!decoder || !decoder.cookAnywhere) { json(400, { error: '解码器尚未就绪' }); return; }
      const res = decoder.cookAnywhere(opts);
      if (!res || res.ok === false) { json(400, { error: (res && res.error) || 'cook failed', maxCookable: res && res.maxCookable !== undefined ? res.maxCookable : null }); return; }
      json(200, res);
      return;
    }
    if (url.pathname === '/api/auto-cook' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      if (body && body.recipeId !== undefined && body.recipeId !== null && (!Number.isInteger(Number(body.recipeId)) || Number(body.recipeId) <= 0)) { json(400, { error: 'recipeId must be a positive integer' }); return; }
      const opts = {
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        intervalMs: body ? body.intervalMs : undefined,
        recipeId: body && body.recipeId !== undefined && body.recipeId !== null ? Number(body.recipeId) : undefined,
      };
      const state = relay.setAutoCook ? relay.setAutoCook(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoCook: state });
      return;
    }
    if (url.pathname === '/api/auto-sell' && req.method === 'POST') {
      const result = relay.autoSellAll ? relay.autoSellAll() : null;
      if (!result) { json(400, { error: 'decoder not ready' }); return; }
      if (result.ok === false) {
        json(400, { error: result.error, autoSell: decoder?.autoSellState || {} });
        return;
      }
      json(200, { ok: true, autoSell: result.autoSell || decoder?.autoSellState || {} });
      return;
    }
    if (url.pathname === '/api/auto-sell-periodic' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') {
        json(400, { error: 'enabled must be boolean' });
        return;
      }
      const hours = Number(body && (body.hours !== undefined ? body.hours : body.intervalHours));
      if (body && body.hours !== undefined && (!Number.isFinite(hours) || hours < 1 || hours > 10)) {
        json(400, { error: 'hours must be between 1 and 10' });
        return;
      }
      const opts = {
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        hours: body && body.hours !== undefined ? Math.round(hours) : undefined,
      };
      const state = relay.setAutoSellPeriodic ? relay.setAutoSellPeriodic(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoSell: state });
      return;
    }
    if (url.pathname === '/api/auto-refresh' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      if (body && body.mode !== undefined && body.mode !== 'resync' && body.mode !== 'switch') { json(400, { error: 'mode must be resync or switch' }); return; }
      const opts = {
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        mode: body ? body.mode : undefined,
        delayMs: body ? body.delayMs : undefined,
      };
      const state = relay.setAutoRefresh ? relay.setAutoRefresh(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoRefresh: state });
      return;
    }
    if (url.pathname === '/api/settings/template-learn' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const v = optBoundaryBool(body.enabled, 'enabled');
      const st = relay.setTemplateLearn ? relay.setTemplateLearn(v) : null;
      if (!st) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { templateLearnEnabled: st.enabled === true });
      return;
    }
    if (url.pathname === '/api/auto-gather' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const opts = {
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        drops: body ? body.drops : undefined,
        shells: body ? body.shells : undefined,
        trees: body ? body.trees : undefined,
        plants: body ? body.plants : undefined,
        minerals: body ? body.minerals : undefined,
        chests: body ? body.chests : undefined,
        rangeM: body ? body.rangeM : undefined,
        swingMs: body ? body.swingMs : undefined,
        forget: body && body.forget === true,
      };
      const state = relay.setAutoGather ? relay.setAutoGather(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoGather: state });
      return;
    }
    if (url.pathname === '/api/flower-pick' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') throw badRequest('enabled 必须是布尔值');
      if (body && body.teleport !== undefined && typeof body.teleport !== 'boolean') throw badRequest('teleport 必须是布尔值');
      if (body && body.skipHybrid !== undefined && typeof body.skipHybrid !== 'boolean') throw badRequest('skipHybrid 必须是布尔值');
      const state = relay.setFlowerPick ? relay.setFlowerPick(body) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { flowerPick: state });
      return;
    }
    if (url.pathname === '/api/shake-tree' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') throw badRequest('enabled 必须是布尔值');
      if (body && body.teleport !== undefined && typeof body.teleport !== 'boolean') throw badRequest('teleport 必须是布尔值');
      if (body && body.pickDrops !== undefined && typeof body.pickDrops !== 'boolean') throw badRequest('pickDrops 必须是布尔值');
      if (body && body.includeEmpty !== undefined && typeof body.includeEmpty !== 'boolean') throw badRequest('includeEmpty 必须是布尔值');
      const state = relay.setShakeTree ? relay.setShakeTree(body) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { shakeTree: state });
      return;
    }
    if (url.pathname === '/api/collect-group' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const group = body.group === 'noStamina' ? 'noStamina' : (body.group === 'stamina' ? 'stamina' : '');
      if (!group) throw badRequest('group 必须是 stamina 或 noStamina');
      const r = relay.setCollectGroup ? relay.setCollectGroup(group, body) : { ok: false, error: 'decoder not ready' };
      json(r && r.ok !== false ? 200 : 400, r || { ok: false, error: '设置失败' });
      return;
    }
    if (url.pathname === '/api/species-filter' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.configIds)) throw badRequest('configIds 必须是数组');
      const r = relay.setSpeciesFilter ? relay.setSpeciesFilter(String(body.kind || ''), body.configIds) : { ok: false, error: 'decoder not ready' };
      json(r && r.ok !== false ? 200 : 400, r || { ok: false, error: '筛选失败' });
      return;
    }
    if (url.pathname === '/api/auto-water' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      if (body && body.teleport !== undefined && typeof body.teleport !== 'boolean') { json(400, { error: 'teleport must be boolean' }); return; }
      if (body && body.pickEnabled !== undefined && typeof body.pickEnabled !== 'boolean') { json(400, { error: 'pickEnabled must be boolean' }); return; }
      if (body && body.pickSkipHybrid !== undefined && typeof body.pickSkipHybrid !== 'boolean') { json(400, { error: 'pickSkipHybrid must be boolean' }); return; }
      const opts = {
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        teleport: body && typeof body.teleport === 'boolean' ? body.teleport : undefined,
        pickEnabled: body && typeof body.pickEnabled === 'boolean' ? body.pickEnabled : undefined,
        pickSkipHybrid: body && typeof body.pickSkipHybrid === 'boolean' ? body.pickSkipHybrid : undefined,
        rangeM: body ? body.rangeM : undefined,
        gatherRangeM: body ? body.gatherRangeM : undefined,
        batch: body ? body.batch : undefined,
        intervalMs: body ? body.intervalMs : undefined,
      };
      const state = relay.setAutoWater ? relay.setAutoWater(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoWater: state });
      return;
    }
    if (url.pathname === '/api/gather-learn' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.cancel === true) {
        const learn = relay.cancelGatherLearn ? relay.cancelGatherLearn() : null;
        json(200, { learn });
        return;
      }
      const learnCat = body ? body.category : null;
      const result = relay.startGatherLearn ? relay.startGatherLearn(learnCat) : null;
      if (!result || result.ok === false) { json(400, result || { error: 'decoder not ready' }); return; }
      json(200, { learn: result.learn, autoGather: relay.autoGatherState });
      return;
    }
    if (url.pathname === '/api/fast-travel-delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const pointId = Number(body ? body.pointId : NaN);
      if (!Number.isFinite(pointId)) { json(400, { error: 'pointId required' }); return; }
      const result = relay.deleteFastTravelPoint ? relay.deleteFastTravelPoint(pointId) : { ok: false, error: 'decoder not ready' };
      if (!result.ok) { json(400, result); return; }
      json(200, { ok: true, fastTravel: relay.fastTravelState });
      return;
    }
    if (url.pathname === '/api/radar-teleport' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('请求体必须是 JSON 对象');
      const opts = {};
      const hasGuid = body.guid !== undefined && body.guid !== null && String(body.guid).trim() !== '';
      if (hasGuid) {
        if (!/^\d+$/.test(String(body.guid))) throw badRequest('guid 必须是数字字符串');
        opts.guid = String(body.guid);
      } else {
        if (typeof body.x !== 'number' || !Number.isFinite(body.x) || typeof body.z !== 'number' || !Number.isFinite(body.z)) throw badRequest('x/z 必须是有限数字（或提供 guid）');
        opts.x = body.x; opts.z = body.z;
        if (body.y !== undefined && body.y !== null) {
          if (typeof body.y !== 'number' || !Number.isFinite(body.y)) throw badRequest('y 必须是有限数字');
          opts.y = body.y;
        }
      }
      if (body.standoffM !== undefined) {
        if (typeof body.standoffM !== 'number' || !Number.isFinite(body.standoffM) || body.standoffM < 0 || body.standoffM > 8) throw badRequest('standoffM 必须是 0..8 的数字');
        opts.standoffM = body.standoffM;
      }
      opts.snapGround = optBoundaryBool(body.snapGround, 'snapGround');
      if (!relay || typeof relay.teleportToPosition !== 'function') { json(400, { error: 'teleport unavailable' }); return; }
      const res = relay.teleportToPosition(opts);
      if (!res || res.ok === false) { json(400, { error: (res && res.error) || 'teleport failed' }); return; }
      json(200, res);
      return;
    }
    if (url.pathname === '/api/radar-return' && req.method === 'POST') {
      if (!relay || typeof relay.returnRadarOrigin !== 'function') { json(400, { error: 'teleport unavailable' }); return; }
      const res = relay.returnRadarOrigin();
      if (!res || res.ok === false) { json(400, { error: (res && res.error) || 'return failed' }); return; }
      json(200, res);
      return;
    }
    if (url.pathname === '/api/fast-travel' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const pointId = Number(body ? body.pointId : NaN);
      if (!Number.isFinite(pointId)) { json(400, { error: 'pointId required' }); return; }
      const result = relay.fastTravelTo ? relay.fastTravelTo(pointId) : { ok: false, error: 'decoder not ready' };
      if (!result.ok) { json(400, result); return; }
      json(200, { ok: true, fastTravel: relay.fastTravelState });
      return;
    }
    if (url.pathname === '/api/fast-travel-label' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const pointId = Number(body ? body.pointId : NaN);
      if (!Number.isFinite(pointId)) { json(400, { error: 'pointId required' }); return; }
      const ftLabel = body ? body.label : '';
      const updated = relay.setFastTravelLabel ? relay.setFastTravelLabel(pointId, ftLabel) : null;
      if (!updated) { json(400, { error: 'unknown point' }); return; }
      json(200, { fastTravel: relay.fastTravelState });
      return;
    }
    if (url.pathname === '/api/refresh-scene' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = { mode: body ? body.mode : undefined };
      const state = relay.refreshSceneNow ? relay.refreshSceneNow(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoRefresh: state });
      return;
    }
    if (url.pathname === '/api/rapid-sync' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const opts = {
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        intervalMs: body ? body.intervalMs : undefined,
      };
      const state = relay.setRapidSync ? relay.setRapidSync(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      if (body && body.trigger) {
        const out = relay.triggerRapidSyncNow ? relay.triggerRapidSyncNow() : null;
        json(200, { rapidSync: out || state });
        return;
      }
      json(200, { rapidSync: state });
      return;
    }
    if (url.pathname === '/api/debug' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const opts = {
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        tracePackets: body && typeof body.tracePackets === 'boolean' ? body.tracePackets : undefined,
        clear: body && body.clear === true,
      };
      const state = relay.setDebug ? relay.setDebug(opts) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { debug: state });
      return;
    }
    if (url.pathname === '/api/debug/clear' && req.method === 'POST') {
      const state = relay.clearDebugLogs ? relay.clearDebugLogs() : null;
      json(state ? 200 : 400, state ? { debug: state } : { error: 'decoder not ready' });
      return;
    }
    if (url.pathname === '/api/debug-log' && req.method === 'GET') {
      const dbg = decoder?.debugState || {};
      const dg = dbg.diagnostics || {};
      const lines = [
        `PetitPlanet debug log ${new Date().toISOString()} enabled=${dbg.enabled === true} trace=${dbg.tracePackets === true}`,
        `scene=${dg.scene} target=${dg.targetScene} aux=${dg.auxSceneId} phase=${dg.phase} seq=${dg.sceneLoadSeq} loading=${dg.sceneLoading} stealth=${dg.stealthHide}(${dg.stealthAgeMs}ms) rapidWaiting=${dg.rapidWaiting}(${dg.rapidWaitAgeMs}ms) creatures=${dg.creatures}/${dg.creaturesWithPos} knownScenes=${JSON.stringify(dg.knownScenes || [])}`,
        `decisions=${JSON.stringify(dbg.decisions || {})}`,
        `protocolDrift=${JSON.stringify(dbg.protocolDrift || [])}`,
        `shadow=${JSON.stringify(dbg.shadow || {})}`,
        `rateGovernor=${JSON.stringify(dbg.rateGovernor || {})}`,
        `collection=${JSON.stringify(decoder?.getCollectionSummary ? decoder.getCollectionSummary() : null)}`,
        `autoCook=${JSON.stringify(decoder?.autoCookState || {})}`,
        `issues=${JSON.stringify(dg.issues || [])}`,
      ];
      for (const l of (dbg.logs || [])) {
        lines.push(`${new Date(l.at).toISOString()} [${l.cat}/${l.level}] ${l.msg}${l.data ? ' ' + JSON.stringify(l.data) : ''}`);
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(lines.join('\n'));
      return;
    }
    if (url.pathname === '/api/dev/decode' && (req.method === 'POST' || req.method === 'GET')) {
      let cmdRaw = null;
      let input = '';
      if (req.method === 'GET') {
        cmdRaw = url.searchParams.get('cmdId') || url.searchParams.get('cmd');
        input = url.searchParams.get('body') || url.searchParams.get('input') || url.searchParams.get('hex') || '';
      } else {
        const body = await readJsonBody(req);
        cmdRaw = body.cmdId !== undefined ? body.cmdId : body.cmd;
        let cand = body.body;
        if (cand === undefined) cand = body.input;
        if (cand === undefined) cand = body.hex;
        if (cand === undefined) cand = body.data;
        input = cand === undefined || cand === null ? '' : cand;
      }
      const cmdNum = Number(cmdRaw);
      if (cmdRaw === null || cmdRaw === undefined || cmdRaw === '' || !Number.isInteger(cmdNum) || cmdNum < 1 || cmdNum > 65535) {
        throw badRequest('cmdId 必须是 1..65535 的整数');
      }
      if (typeof input !== 'string') throw badRequest('body 必须是 hex 或 base64 字符串');
      if (input.length > 131072) throw badRequest('body 长度超过上限');
      if (!decoder || !decoder.decodeBody) { json(400, { error: '解码器尚未就绪' }); return; }
      json(200, decoder.decodeBody(cmdNum, input));
      return;
    }
    if (url.pathname === '/api/dev/protocol-drift' && req.method === 'GET') {
      const drift = decoder?.getProtocolDrift ? decoder.getProtocolDrift() : [];
      const rateGovernor = decoder?.getRateGovernor ? decoder.getRateGovernor() : null;
      const dbg = decoder?.debugState || {};
      json(200, { protocolDrift: drift, rateGovernor, shadow: dbg.shadow || null, injectionSchemaWarnings: dbg.injectionSchemaWarnings || 0 });
      return;
    }
    if (url.pathname === '/api/tp-tool/state' && req.method === 'GET') {
      const st = decoder && decoder.getTeleportToolState ? decoder.getTeleportToolState() : { sceneId: null, saved: [], players: [], npcs: [], tracking: null, lastQuest: null };
      json(200, st);
      return;
    }
    if (url.pathname === '/api/tp-tool/save' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!decoder || !decoder.saveCurrentTeleportPoint) { json(503, { ok: false, error: '解码器未就绪' }); return; }
      const r = decoder.saveCurrentTeleportPoint(body.label);
      json(r && r.ok !== false ? 200 : 400, r || { ok: false, error: '保存失败' });
      return;
    }
    if (url.pathname === '/api/tp-tool/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!decoder || !decoder.deleteTeleportPoint) { json(503, { ok: false, error: '解码器未就绪' }); return; }
      const r = decoder.deleteTeleportPoint(body.id);
      json(r && r.ok !== false ? 200 : 400, r || { ok: false, error: '删除失败' });
      return;
    }
    if (url.pathname === '/api/tp-tool/go' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const kind = String(body.kind || '');
      if (!['saved', 'player', 'npc'].includes(kind)) throw badRequest('kind 必须是 saved、player 或 npc');
      if (!decoder) { json(503, { ok: false, error: '解码器未就绪' }); return; }
      let r = null;
      if (kind === 'saved') r = decoder.teleportToSavedPoint(body.id);
      else r = decoder.teleportToEntityTarget(kind, body.id);
      json(r && r.ok !== false ? 200 : 400, r || { ok: false, error: '传送失败' });
      return;
    }
    if (url.pathname === '/api/tp-tool/quest' && req.method === 'POST') {
      if (!decoder || !decoder.teleportToQuestTarget) { json(503, { ok: false, error: '解码器未就绪' }); return; }
      const r = decoder.teleportToQuestTarget();
      json(r && r.ok !== false ? 200 : 400, r || { ok: false, error: '传送至任务失败' });
      return;
    }
    if (url.pathname === '/api/dev/inject-s2c') {
      if (req.method === 'GET') { json(200, relay.s2cSwapState || { swapped: 0 }); return; }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        const cmd = Number(body.cmd !== undefined ? body.cmd : body.cmdId);
        if (!Number.isInteger(cmd) || cmd < 1 || cmd > 65535) throw badRequest('cmd 必须是 1..65535 的整数');
        const rawIn = body.body !== undefined ? body.body : (body.bodyHex !== undefined ? body.bodyHex : '');
        let bodyBuf = Buffer.alloc(0);
        if (Buffer.isBuffer(rawIn)) bodyBuf = rawIn;
        else if (typeof rawIn === 'string' && rawIn.length) {
          bodyBuf = body.encoding === 'base64' ? Buffer.from(rawIn, 'base64') : Buffer.from(rawIn, 'hex');
        }
        const out = relay.injectS2cClientPacket ? relay.injectS2cClientPacket(cmd, bodyBuf) : { ok: false, error: 'relay does not support s2c injection' };
        json(out && out.ok ? 200 : 400, out || { error: 'inject failed' });
        return;
      }
    }
    if (url.pathname === '/api/dev/inject' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = decoder?.injectRaw ? decoder.injectRaw(body.cmd, body.body, body) : null;
      json(out ? 200 : 400, out || { error: 'no decoder' });
      return;
    }
    if (url.pathname === '/api/dev/load-5001' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const file = body && body.file ? String(body.file) : 'server/m5001-cur.zst';
      try {
        const raw = fs.readFileSync(file);
        const n = decoder?.applySceneBody ? decoder.applySceneBody(raw) : -1;
        json(200, { creatures: n });
      } catch (e) { json(500, { error: e.message }); }
      return;
    }
    if (url.pathname === '/' || url.pathname.startsWith('/u/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
  const server = http.createServer((req, res) => {
    handlePageRequest(req, res).catch((error) => {
      if (res.headersSent) { try { res.end(); } catch { /* ignore */ } return; }
      const code = Number(error && error.statusCode) || 500;
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: error && error.message ? error.message : 'internal error' }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { const addr = server.address(); const boundPort = addr && typeof addr.port === 'number' ? addr.port : port; resolve({ server, port: boundPort, host, url: `http://${host}:${boundPort}/` }); });
  });
}

export default createPage;
