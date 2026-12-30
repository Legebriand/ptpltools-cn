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
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PetitPlanet local relay</title>
<link rel="icon" type="image/png" href="/ui/app-192.png">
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
    grid-template-columns: minmax(350px, 470px) minmax(0, 1fr);
    gap: 18px;
    align-items: start;
  }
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
  @media (max-width: 980px) {
    main { grid-template-columns: 1fr; }
    .postcard { display: none; }
    .top-right { margin-left: 0; }
  }
  @media (max-width: 560px) {
    .topbar, main { padding-left: 12px; padding-right: 12px; }
    .brand h1 { font-size: 18px; }
    .grid { grid-template-columns: 1fr 1fr; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <img src="/ui/menu-planet.webp" alt="">
    <div>
      <h1>Petit Planet</h1>
      <div class="tagline">local relay · packet radar</div>
    </div>
  </div>
  <div class="top-right">
    <span class="pill" id="conn"><span class="dot"></span><span id="connText">connecting...</span></span>
    <span class="pill uid" id="uid">UID -</span>
    <img class="postcard" src="/ui/x-starry.webp" alt="">
  </div>
</header>
<main>
  <div class="col">
    <section class="card">
      <div class="card-head">
        <img src="/ui/app-automation.png" alt="">
        <h2>Automation</h2>
      </div>
      <div class="tool">
        <div class="tool-head">
          <img src="/ui/app-creature.webp" alt="">
          <div class="tool-title">
            <strong>Auto capture</strong>
            <span>pipelines nearby creatures and probes for the server's max safe rate</span>
          </div>
          <label class="switch"><input type="checkbox" id="autoCapture"><span class="slider"></span></label>
        </div>
        <div class="row">
          <label class="field">Start gap (ms)
            <input type="number" id="autoInterval" min="10" max="1500" step="5" value="45">
          </label>
          <label class="field">Pipeline
            <input type="number" id="autoDepth" min="1" max="3" step="1" value="2">
          </label>
          <label class="field">Priority
            <select id="autoPriority">
              <option value="nearest">Nearest</option>
              <option value="fishking">Fish King</option>
              <option value="rarest">Rarest</option>
              <option value="unseen">New species</option>
            </select>
          </label>
        </div>
        <div class="sub" id="autoCaptureState">off</div>
      </div>
      <div class="tool" style="display:none">
        <div class="tool-head">
          <img src="/ui/app-season.webp" alt="">
          <div class="tool-title">
            <strong>Auto scene refresh</strong>
            <span>reload current scene data in place with cmd 5026 without a loading screen, or round-trip through the 10030 aux scene</span>
          </div>
          <label class="switch"><input type="checkbox" id="autoRefresh"><span class="slider"></span></label>
        </div>
        <div class="row">
          <label class="field">Mode
            <select id="refreshMode">
              <option value="resync">Resync same scene</option>
              <option value="switch">10030 round-trip</option>
            </select>
          </label>
          <label class="field">Empty delay (ms)
            <input type="number" id="refreshDelay" min="500" max="15000" step="100" value="2000">
          </label>
        </div>
        <div class="row">
          <button class="btn" id="refreshNow">Refresh scene now</button>
          <button class="btn coral" id="resyncNow">Resync now</button>
        </div>
        <div class="sub" id="autoRefreshState">off</div>
      </div>
      <div class="tool" style="display:none">
        <div class="tool-head">
          <img src="/ui/app-island.webp" alt="">
          <div class="tool-title">
            <strong>Rapid 5001 sync</strong>
            <span>retrigger cmd 5001 in the current scene via cmd 5026 with the loading packet hidden from the game (no loading screen); creatures are grabbed the instant they spawn or the list arrives</span>
          </div>
          <label class="switch"><input type="checkbox" id="rapidSync"><span class="slider"></span></label>
        </div>
        <div class="row">
          <label class="field">Gap (ms)
            <input type="number" id="rapidInterval" min="0" max="5000" step="10" value="0">
          </label>
          <button class="btn coral" id="rapidNow">Trigger 5001 now</button>
        </div>
        <div class="sub" id="rapidSyncState">off</div>
      </div>
      <div class="tool">
        <div class="tool-head">
          <img src="/ui/app-cook.webp" alt="">
          <div class="tool-title">
            <strong>Auto food</strong>
            <span>auto cook keeps your meals stocked; auto eat eats food automatically when stamina reaches 0</span>
          </div>
        </div>
        <div class="row" style="justify-content:space-between;align-items:center">
          <strong>Auto cook</strong>
          <label class="switch"><input type="checkbox" id="autoCook"><span class="slider"></span></label>
        </div>
        <div class="row">
          <label class="field">Gap (ms)
            <input type="number" id="autoCookInterval" min="200" max="15000" step="100" value="1200">
          </label>
          <button class="btn" id="autoCookForget">Forget recipe</button>
        </div>
        <div class="sub" id="autoCookState">off</div>
        <div class="row" style="justify-content:space-between;align-items:center;margin-top:10px;padding-top:10px;border-top:1px dashed #cdb992">
          <strong>Auto eat</strong>
          <label class="switch"><input type="checkbox" id="autoEat"><span class="slider"></span></label>
        </div>
        <div class="sub" id="autoEatState">off</div>
      </div>
    </section>
    <section class="card">
      <div class="card-head">
        <img src="/ui/app-island.webp" alt="">
        <h2>Auto sell</h2>
        <span class="sub" id="autoSellState">ready</span>
      </div>
      <div class="sub">sells every sellable creature in your bag (fish/shellfish/insects) in batches of 99; crops, meals and tools are left alone; shiny/radiant included</div>
      <div class="row">
        <button class="btn coral" id="autoSellAllBtn">Auto-Sell Creatures (batches of 99)</button>
      </div>
      <div class="row" style="align-items:center;gap:8px;flex-wrap:wrap">
        <label style="display:inline-flex;align-items:center;gap:6px;font-size:13px"><input type="checkbox" id="autoSellPeriodic"> Auto sell every</label>
        <select id="autoSellPeriodicHours" style="padding:4px 6px;border:2px solid #d4c19c;border-radius:8px;background:#fffdf6;color:var(--ink);font:inherit;font-size:13px">
          <option value="1">1</option>
          <option value="2">2</option>
          <option value="3">3</option>
          <option value="4">4</option>
          <option value="5">5</option>
          <option value="6">6</option>
          <option value="7">7</option>
          <option value="8">8</option>
          <option value="9">9</option>
          <option value="10">10</option>
        </select>
        <span class="sub" style="margin:0">hr</span>
      </div>
      <div class="sub" id="autoSellPeriodicState"></div>
      <div class="sub" id="autoSellDetail"></div>
    </section>
    <section class="card">
      <div class="card-head">
        <img src="/ui/app-travel.png" alt="">
        <h2>Fast travel</h2>
        <span class="sub" id="fastTravelCount"></span>
      </div>
      <div class="sub">Teleport somewhere in game once (map / scene point) and it shows up here; label it for one-click travel.</div>
      <div class="ft-list">
        <table><thead><tr><th>label</th><th class="num">point</th><th class="num">scene</th><th class="num">used</th><th></th></tr></thead><tbody id="fastTravel"></tbody></table>
      </div>
      <div class="sub" id="fastTravelNote"></div>
    </section>
    <section class="card">
      <div class="card-head">
        <img src="/ui/app-session.png" alt="">
        <h2>Session</h2>
      </div>
      <div class="grid" id="stats"></div>
    </section>
  </div>
  <div class="col">
    <section class="card">
      <div class="card-head">
        <img src="/ui/app-creature.webp" alt="">
        <h2>Creatures</h2>
        <span class="sub" id="creatureCount"></span>
      </div>
      <div class="scroll">
        <table>
          <thead><tr><th>name</th><th>kind</th><th class="num">cfg</th><th class="num">dist</th><th class="num">x</th><th class="num">z</th></tr></thead>
          <tbody id="creatures"></tbody>
        </table>
      </div>
    </section>
    <section class="card">
      <div class="card-head">
        <img src="/ui/app-island.webp" alt="">
        <h2>Capture log</h2>
        <span class="sub" id="captureLogCount"></span>
      </div>
      <div class="scroll capture-scroll">
        <table>
          <thead><tr><th>time</th><th>result</th><th>creature</th><th class="num">cfg</th><th>detail</th></tr></thead>
          <tbody id="captureLog"></tbody>
        </table>
      </div>
    </section>
    <section class="card">
      <div class="card-head">
        <img src="/ui/app-debug.png" alt="">
        <h2>Debug mode</h2>
        <label class="switch" style="margin-left:auto"><input type="checkbox" id="debugMode"><span class="slider"></span></label>
      </div>
      <div class="sub" style="margin-bottom:10px">verbose trace of sync/refresh decisions, scene handshake, injects, relay packet hiding and diagnostics</div>
      <div class="row">
        <label class="field" style="flex-direction:row;align-items:center;gap:8px">
          <input type="checkbox" id="debugTrace"> <span>trace all packets</span>
        </label>
        <button class="btn" id="debugCopy">Copy debug log</button>
        <button class="btn" id="debugClear">Clear logs</button>
      </div>
      <div class="sub" id="debugState">off</div>
      <div class="sub" id="debugDiagnostics"></div>
      <div class="scroll short"><table><thead><tr><th>time</th><th>cat</th><th>message</th></tr></thead><tbody id="debugLogs"></tbody></table></div>
    </section>
  </div>
</main>
<script>
const $ = (id) => document.getElementById(id);
// Cmd id -> proto name, fetched once from /api/cmd-names (game assembly dump).
const CMD_NAMES = {};
fetch('/api/cmd-names').then((r) => r.json()).then((m) => Object.assign(CMD_NAMES, m)).catch(() => {});
const cmdLabel = (id, known) => {
  const nm = known || CMD_NAMES[String(id)];
  return nm ? nm + ' \u00b7 ' + id : String(id);
};
const STAT_KEYS = [
  ['flows', 'flows'], ['gameFrames', 'frames'], ['kcpPackets', 'kcp packets'],
  ['kcpMessages', 'kcp msgs'], ['kcpPending', 'pending'], ['kcpResyncs', 'resyncs'],
  ['creatures', 'creatures'], ['sceneEntities', 'scene entities'],
  ['playerName', 'player'], ['playerUid', 'uid'], ['sceneId', 'scene'],
  ['decodeErrors', 'decode errors'], ['opaqueSync', 'opaque'],
  ['staminaPoints', 'stamina'], ['staminaLimit', 'stamina max'],
];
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
    master.gain.value = 0.035; // quiet shimmer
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
function rarityStars(n) {
  const k = Number(n);
  if (!Number.isFinite(k) || k <= 0) return '';
  return '\u2605'.repeat(Math.max(1, Math.min(5, Math.round(k))));
}
function foodChipHtml(info, configId) {
  if (info && info.name) {
    const icon = info.icon ? '<img class="inline-icon" src="/ui/food/' + encodeURIComponent(info.icon) + '" alt="">' : '';
    return icon + '<strong>' + escHtml(info.name) + '</strong>';
  }
  return configId !== null && configId !== undefined ? escHtml(configId) : '';
}
function render(st) {
  const stats = $('stats');
  stats.innerHTML = '';
  for (const [key, label] of STAT_KEYS) {
    const value = st.counters[key];
    const div = document.createElement('div');
    div.className = 'stat';
    div.innerHTML = '<div class="k"></div><div class="v"></div>';
    div.firstChild.textContent = label;
    const v = div.lastChild;
    v.textContent = fmt(value);
    if (value === true || (typeof value === 'number' && value > 0)) v.classList.add('on');
    stats.appendChild(div);
  }
  renderCreatures(st.creatures || []);
  renderAuto(st);
  renderCaptureLog(st.captureLog || [], st.captureCollection || null);
  renderFastTravel(st.fastTravel || { points: [] });
}
function renderFastTravel(ft) {
  const tb = $('fastTravel');
  if (!tb) return;
  tb.innerHTML = '';
  const points = ft.points || [];
  $('fastTravelCount').textContent = points.length ? (points.length + ' point' + (points.length > 1 ? 's' : '')) : '';
  if (!points.length) {
    tb.innerHTML = '<tr><td colspan="5" class="empty">no fast-travel points learned yet - teleport somewhere in game once</td></tr>';
    return;
  }
  for (const p of points) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="row"></td>';
    tr.children[0].textContent = p.label || ('point ' + p.pointId);
    tr.children[1].textContent = String(p.pointId);
    tr.children[2].textContent = p.sceneId !== null && p.sceneId !== undefined ? String(p.sceneId) : '?';
    tr.children[3].textContent = String(p.count || 0);
    const actions = tr.children[4];
    const go = document.createElement('button');
    go.className = 'btn';
    go.textContent = 'Go';
    go.addEventListener('click', async () => {
      const note = $('fastTravelNote');
      if (note) note.textContent = 'traveling to ' + (p.label || 'point ' + p.pointId) + '...';
      try {
        const data = await post('/api/fast-travel', { pointId: p.pointId });
        if (note) note.textContent = 'traveled to ' + (p.label || 'point ' + p.pointId);
      } catch (err) {
        if (note) note.textContent = 'fast travel failed: ' + err.message;
      }
    });
    actions.appendChild(go);
    const rename = document.createElement('button');
    rename.className = 'btn';
    rename.textContent = 'Rename';
    rename.addEventListener('click', async () => {
      const label = prompt('Label for point ' + p.pointId + (p.sceneId !== null && p.sceneId !== undefined ? ' (scene ' + p.sceneId + ')' : ''), p.label || '');
      if (label === null) return;
      try { await post('/api/fast-travel-label', { pointId: p.pointId, label }); } catch { /* ignore */ }
    });
    actions.appendChild(rename);
    const del = document.createElement('button');
    del.className = 'btn';
    del.textContent = 'Delete';
    del.addEventListener('click', async () => {
      if (!confirm('Delete fast-travel point ' + (p.label || p.pointId) + '?')) return;
      try {
        const data = await post('/api/fast-travel-delete', { pointId: p.pointId });
        const note = $('fastTravelNote');
        if (note) note.textContent = 'deleted ' + (p.label || 'point ' + p.pointId);
        if (lastState && data && data.fastTravel) lastState.fastTravel = data.fastTravel;
        renderFastTravel(data.fastTravel || { points: [] });
      } catch (err) {
        const note = $('fastTravelNote');
        if (note) note.textContent = 'delete failed: ' + err.message;
      }
    });
    actions.appendChild(del);
    tb.appendChild(tr);
  }
}
function renderCreatures(list) {
  $('creatureCount').textContent = list.length ? '(' + list.length + ')' : '';
  const tb = $('creatures');
  tb.innerHTML = '';
  if (!list.length) {
    tb.innerHTML = '<tr><td colspan="6" class="empty">no creatures yet (SelfEnterSceneNotify / cmd 5001 not received)</td></tr>';
    return;
  }
  for (const c of list.slice(0, 120)) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td></td><td class="num"></td><td class="num"></td><td class="num"></td><td class="num"></td>';
    tr.children[0].textContent = (c.name || ('#' + c.guid)) + (c.isFishKing ? ' \u265b' : '');
    tr.children[0].title = 'cfg ' + c.configId
      + (c.colorId ? ' · color ' + c.colorId : '')
      + (c.outConfigId !== null && c.outConfigId !== undefined ? ' · out ' + c.outConfigId : '')
      + (c.dropItem ? ' · drop ' + c.dropItem.configId + 'x' + c.dropItem.count : '')
      + (c.isAllowedPickup ? ' · pickup' : '')
      + (c.outDataMap && Object.keys(c.outDataMap).length ? ' · outData ' + JSON.stringify(c.outDataMap) : '');
    tr.children[1].textContent = c.kind || '';
    tr.children[1].className = 'kind-' + (c.kind || 'unknown');
    tr.children[2].textContent = String(c.configId);
    tr.children[3].textContent = c.distance === null || c.distance === undefined ? '-' : c.distance.toFixed(1);
    tr.children[4].textContent = c.x === null ? '-' : Number(c.x).toFixed(1);
    tr.children[5].textContent = c.z === null ? '-' : Number(c.z).toFixed(1);
    tb.appendChild(tr);
  }
}
function renderAuto(st) {
  const ac = st.autoCapture || {};
  const ae = st.autoEat || {};
  const ak = st.autoCook || {};
  if (!busyCapture) {
    $('autoCapture').checked = ac.enabled === true;
    if (ac.governorMs) $('autoInterval').value = String(ac.governorMs);
    if (ac.depth) $('autoDepth').value = String(ac.depth);
    if (ac.priority && $('autoPriority')) $('autoPriority').value = ac.priority;
  }
  const positioned = Array.isArray(st.creatures) ? st.creatures.filter((c) => c.x !== null && c.z !== null).length : 0;
  let s = ac.enabled
    ? (ac.currentTarget ? 'capturing ' + (ac.currentTarget.name || ac.currentTarget.guid)
      : (positioned ? 'waiting for target' : 'waiting for target (no creature positions yet)'))
    : 'off';
  s += ' · captured ' + (ac.captured || 0);
  if (ac.governorMs) s += ' · gap ' + ac.governorMs + 'ms · depth ' + (ac.effectiveDepth || ac.depth || 1) + (ac.inFlight ? ' (' + ac.inFlight + ' in flight)' : '');
  if (ac.priority && ac.priority !== 'nearest') s += ' · ' + ac.priority;
  if (ac.configLimit) s += ' · limit cap ' + ac.configLimit;
  if (ac.governBackoffMs > 0) s += ' · rate backoff ' + ac.governBackoffMs + 'ms';
  if (ac.failed) s += ' · failed ' + ac.failed;
  if (ac.rateLimited) s += ' · limited ' + ac.rateLimited;
  if (ac.lastError) s += ' · ' + ac.lastError;
  $('autoCaptureState').textContent = s;
  const ar = st.autoRefresh || {};
  if (!busyRefresh) {
    $('autoRefresh').checked = ar.enabled === true;
    if (ar.mode === 'switch' || ar.mode === 'resync') $('refreshMode').value = ar.mode;
    if (ar.delayMs) $('refreshDelay').value = String(ar.delayMs);
  }
  let r = ar.enabled === false ? 'off' : 'enabled';
  r += ' · ' + (ar.mode === 'resync' ? 'resync same scene' : '10030 round-trip');
  if (ar.phase && ar.phase !== 'idle') r += ' · ' + ar.phase.replace(/_/g, ' ');
  r += ' · refreshed ' + (ar.completed || 0);
  if (ar.failures) r += ' · failed ' + ar.failures;
  if (ar.targetScene !== null && ar.targetScene !== undefined) r += ' · scene ' + ar.targetScene;
  if (ar.auxScene !== null && ar.auxScene !== undefined) r += ' / aux ' + ar.auxScene;
  if (ar.mode === 'resync') r += ' · same-scene sync cmd ' + (ar.syncCmd || 5026);
    if (ar.mode === 'resync' && ar.hasResync === false) r += ' · waiting for current scene';
  if (ar.lastError) r += ' · ' + ar.lastError;
  $('autoRefreshState').textContent = r;
  if (!busyEat) $('autoEat').checked = ae.enabled === true;
  let e = ae.enabled ? 'enabled' : 'off';
  e += ' · fed ' + (ae.fed || 0);
  if (ae.staminaPoints !== null && ae.staminaPoints !== undefined) e += ' · stamina ' + ae.staminaPoints + (ae.staminaLimit ? '/' + ae.staminaLimit : '');
  if (ae.food) {
    const foodLabel = foodChipHtml(ae.foodInfo, ae.food.configId);
    e += ' · food ' + (foodLabel || escHtml(ae.food.guid || ae.food.configId));
    if (ae.foodInfo && ae.foodInfo.baseStrength) e += ' (+' + escHtml(ae.foodInfo.baseStrength) + ' stamina)';
  }
  if (ae.knownFoods !== undefined) e += ' · foods ' + ae.knownFoods;
  if (ae.backoffMs > 0) e += ' · backoff ' + ae.backoffMs + 'ms';
  if (ae.lastError) e += ' · ' + escHtml(ae.lastError);
  $('autoEatState').innerHTML = e;
  if (!busyCook) {
    $('autoCook').checked = ak.enabled === true;
    if (ak.intervalMs) $('autoCookInterval').value = String(ak.intervalMs);
  }
  let k = ak.enabled ? 'enabled' : 'off';
  if (ak.learned) {
    const recipeLabel = foodChipHtml(ak.recipeInfo, ak.recipeId) || escHtml(ak.recipeId);
    k += ' · recipe ' + recipeLabel + ' · cmd ' + escHtml(ak.cmd);
    k += ' · ' + (ak.portionCount || 1) + ' portion(s)';
    k += ' · ingredients ' + (ak.ingredientCount || 0);
    if (ak.targetFoodConfigId) {
      const mealLabel = foodChipHtml(ak.mealInfo, ak.targetFoodConfigId) || escHtml(ak.targetFoodConfigId);
      k += ' · meal ' + mealLabel + ' in bag ' + (ak.bagFoodCount || 0);
    }
    if (ak.sceneId && ak.currentSceneId && ak.sceneId !== ak.currentSceneId) {
      k += ' · waiting for stove scene ' + escHtml(ak.sceneId);
    } else if (ak.stoveDistance !== null && ak.stoveDistance !== undefined && ak.stoveDistance > 15) {
      k += ' · move closer to stove (' + ak.stoveDistance + 'm)';
    }
    if (ak.recipeData && ak.recipeData.isFullyProficient) k += ' · proficient';
    else if (ak.recipeData && ak.recipeData.proficiency) k += ' · prof ' + escHtml(ak.recipeData.proficiency);
    if (Array.isArray(ak.missingIngredients) && ak.missingIngredients.length) {
      k += ' · missing ' + ak.missingIngredients.slice(0, 3).map((m) => escHtml(m.name) + ' ' + m.have + '/' + m.need).join(', ');
    }
    if (ak.lastResult) {
      const lr = ak.lastResult;
      let rt = 'last';
      if (lr.starLevel) rt += ' ' + rarityStars(lr.starLevel);
      if (lr.isGreatSuccess) rt += ' great';
      if (lr.isPerfect) rt += ' perfect';
      if (lr.isFirstTime) rt += ' first';
      if (lr.count) rt += ' x' + lr.count;
      k += ' · ' + escHtml(rt);
    }
    k += ' · cooked ' + (ak.completed || 0);
    if (ak.attempts) k += ' / tried ' + ak.attempts;
    if (ak.pending) k += ' · cooking ' + (ak.pendingMs || 0) + 'ms';
    if (ak.backoffMs > 0) k += ' · backoff ' + ak.backoffMs + 'ms';
    if (ak.failures) k += ' · failed ' + ak.failures;
  } else {
    k += ' · waiting for one manual cook to learn the recipe';
  }
  if (ak.lastError) k += ' · ' + escHtml(ak.lastError);
  $('autoCookState').innerHTML = k;
  const asl = st.autoSell || {};
  let asTxt = 'ready';
  if (asl.running) {
    if (asl.current) {
      asTxt = 'selling ' + escHtml(asl.current.name) + ' ' + (asl.current.sold || 0) + '/' + (asl.current.total || 0);
      if (asl.queueLength) asTxt += ' · ' + asl.queueLength + ' more';
    } else {
      asTxt = 'starting...';
    }
    if (asl.soldUnits) asTxt += ' · ' + asl.soldUnits + (asl.totalUnits ? '/' + asl.totalUnits : '') + ' sold in ' + (asl.batches || 0) + ' batch(es)';
    if (asl.estimatedGold) asTxt += ' · est ' + asl.estimatedGold + 'g';
    if (asl.earnedGold) asTxt += ' · earned ' + asl.earnedGold + 'g';
    if (asl.backoffMs > 0) asTxt += ' · backoff ' + asl.backoffMs + 'ms';
    if (asl.pending) asTxt += ' · waiting reply';
  } else if (asl.last) {
    asTxt = escHtml(asl.last.detail || (asl.last.ok ? 'done' : 'failed'));
  } else if (asl.hasNpc === false) {
    asTxt = 'no shop NPC known yet (visit a shop or sell once manually)';
  }
  $('autoSellState').innerHTML = asTxt;
  if (!busyAutoSellPeriodic) {
    $('autoSellPeriodic').checked = asl.periodicEnabled === true;
    if (asl.periodicHours) $('autoSellPeriodicHours').value = String(asl.periodicHours);
  }
  let ps = 'periodic auto sell off';
  if (asl.periodicEnabled) {
    ps = 'periodic auto sell every ' + (asl.periodicHours || 1) + 'h';
    if (asl.periodicNextInMs) {
      const mins = Math.max(1, Math.ceil(asl.periodicNextInMs / 60000));
      ps += ' · next in ' + (mins >= 60 ? Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm' : mins + 'm');
    }
    if (asl.periodicLastRunAt) ps += ' · last ' + new Date(asl.periodicLastRunAt).toLocaleTimeString();
    if (asl.periodicLastError) ps += ' · ' + escHtml(asl.periodicLastError);
  }
  $('autoSellPeriodicState').textContent = ps;
  let asDetail = '';
  if (asl.hasNpc === false) asDetail = 'no shop NPC known yet — stand at a shop/market or sell one item manually once';
  else {
    const npcs = asl.sceneNpcs || [];
    if (npcs.length) asDetail += 'shop: ' + escHtml(npcs[0].name || ('#' + npcs[0].npcConfigId)) + ' (' + (npcs[0].itemCount || 0) + ' item configs)';
    else if (asl.learnedNpcConfigId) asDetail += 'shop: ' + escHtml(asl.learnedNpcName || ('#' + asl.learnedNpcConfigId)) + ' (learned)';
    if (asl.skippedUnsellable) asDetail += (asDetail ? ' · ' : '') + asl.skippedUnsellable + ' non-sellable/equipped skipped';
    if (asl.totalUnits || asl.estimatedGold || asl.earnedGold) {
      let gold = 'units ' + (asl.soldUnits || 0) + '/' + (asl.totalUnits || 0);
      if (asl.estimatedGold) gold += ' · est ' + asl.estimatedGold + 'g';
      if (asl.earnedGold) gold += ' · earned ' + asl.earnedGold + 'g';
      if (asl.priceSource === 'shop-allowlist') gold += ' · shop prices';
      asDetail += (asDetail ? ' · ' : '') + gold;
    }
  }
  if (asl.lastError && !(asl.last && !asl.last.ok)) asDetail += (asDetail ? ' · ' : '') + escHtml(asl.lastError);
  $('autoSellDetail').innerHTML = asDetail;
  const rs = st.rapidSync || {};
  if (!busyRapid) {
    $('rapidSync').checked = rs.enabled === true;
    if (rs.intervalMs !== undefined) $('rapidInterval').value = String(rs.intervalMs);
  }
  let q = rs.enabled ? 'enabled' : 'off';
  q += ' · 5001 sent ' + (rs.sent || 0) + ' · completed ' + (rs.completed || 0);
  if (rs.waiting) q += ' · syncing';
  if (rs.failures) q += ' · failed ' + rs.failures;
  if (rs.sceneId !== null && rs.sceneId !== undefined) q += ' · scene ' + rs.sceneId;
  if (rs.hasSameScene === false) q += ' · waiting for current scene';
  if (rs.syncCmd) q += ' · sync cmd ' + rs.syncCmd;
  if (rs.lastError) q += ' · ' + rs.lastError;
  $('rapidSyncState').textContent = q;
  const dbg = st.debug || {};
  if (!busyDebug) {
    $('debugMode').checked = dbg.enabled === true;
    $('debugTrace').checked = dbg.tracePackets === true;
  }
  const dg = dbg.diagnostics || {};
  let d = dbg.enabled ? 'on' : 'off';
  if (dbg.enabled) d += ' · ' + ((dbg.logs || []).length) + ' log entries' + (dbg.dropped ? ' (' + dbg.dropped + ' dropped)' : '');
  $('debugState').textContent = d;
  const diag = $('debugDiagnostics');
  if (dbg.enabled && dg && Array.isArray(dg.issues)) {
    const parts = [];
    if (dg.stealthHide) parts.push('STEALTH HIDDEN ' + dg.stealthAgeMs + 'ms');
    if (dg.rapidWaiting) parts.push('rapid wait ' + dg.rapidWaitAgeMs + 'ms');
    if (dg.capturePending) parts.push('capture pending ' + dg.capturePending.name + ' ' + dg.capturePending.ageMs + 'ms');
    for (const i of dg.issues) parts.push('[' + i.level + '] ' + i.msg);
    if (Array.isArray(dbg.protocolDrift) && dbg.protocolDrift.length) {
      const d0 = dbg.protocolDrift[0];
      parts.push('protocol drift cmd=' + d0.cmdId + ' ' + (d0.message || '') + ' unknown=[' + (d0.unknown || []).join(',') + '] x' + (d0.count || 1));
    }
    if (dbg.shadow && dbg.shadow.mismatches) parts.push('shadow checks ' + (dbg.shadow.checks || 0) + ' mismatch ' + dbg.shadow.mismatches);
    if (dbg.rateGovernor && Array.isArray(dbg.rateGovernor.stats) && dbg.rateGovernor.stats.length) {
      const active = dbg.rateGovernor.stats.filter((r) => r.until > Date.now());
      if (active.length) parts.push('rate backoff ' + active.map((r) => r.cmdId + ':' + Math.max(0, r.until - Date.now()) + 'ms').join(','));
    }
    if (dbg.injectionSchemaWarnings) parts.push('inject schema warnings ' + dbg.injectionSchemaWarnings);
    diag.textContent = parts.length ? parts.join(' · ') : 'no diagnostics issues';
  } else {
    diag.textContent = '';
  }
  const dl = $('debugLogs');
  dl.innerHTML = '';
  const logs = dbg.enabled && Array.isArray(dbg.logs) ? dbg.logs.slice(-80).reverse() : [];
  if (!logs.length) {
    dl.innerHTML = '<tr><td colspan="3" class="empty">' + (dbg.enabled ? 'no debug logs yet' : 'enable debug mode to record logs') + '</td></tr>';
  } else {
    for (const row of logs) {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td></td><td></td><td></td>';
      tr.children[0].textContent = new Date(row.at).toLocaleTimeString();
      tr.children[1].textContent = row.cat;
      tr.children[2].textContent = row.msg;
      dl.appendChild(tr);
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
  let summary = rows.length ? (ok + ' captured / ' + fail + ' failed') : '';
  if (collection && collection.totalCaught) {
    let cs = 'total ' + collection.totalCaught + ' · ' + collection.speciesCount + ' species';
    if (collection.shinyCount) cs += ' · ' + collection.shinyCount + ' shiny';
    if (collection.fishKingCount) cs += ' · ' + collection.fishKingCount + ' fish king';
    if (collection.bestRarity) cs += ' · best ' + rarityStars(collection.bestRarity);
    summary = summary ? (summary + ' · ' + cs) : cs;
  }
  $('captureLogCount').textContent = summary;
  tb.innerHTML = '';
  if (!rows.length) {
    tb.innerHTML = '<tr><td colspan="5" class="empty">no capture attempts yet</td></tr>';
    return;
  }
  for (const r of rows.slice(0, 160)) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td></td><td><span class="cap-badge"></span></td><td></td><td class="num"></td><td></td>';
    tr.children[0].textContent = new Date(r.at).toLocaleTimeString();
    const badge = tr.children[1].firstChild;
    badge.className = 'cap-badge ' + (r.ok ? 'cap-ok' : 'cap-fail');
    badge.textContent = r.ok ? 'captured' : (r.status || 'failed');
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
    if (r.ok) {
      const stars = rarityStars(r.rarity);
      text.textContent = (r.name || ('#' + (r.guid || '?'))) + ' was caught! Rarity (' + (stars || '-') + ')' + (r.shiny ? ' \u2728' : '');
    } else {
      text.textContent = r.name || ('#' + (r.guid || '?'));
    }
    line.appendChild(text);
    if (r.ok && r.newSpecies) {
      const nb = document.createElement('span');
      nb.className = 'cap-badge cap-new';
      nb.textContent = 'new';
      line.appendChild(nb);
    }
    if (r.ok && r.isFishKing) {
      const kb = document.createElement('span');
      kb.className = 'cap-badge cap-king';
      kb.textContent = 'fish king';
      line.appendChild(kb);
    }
    cell.appendChild(line);
    tr.children[3].textContent = r.configId === null || r.configId === undefined ? '-' : String(r.configId);
    tr.children[4].textContent = r.detail || '';
    tb.appendChild(tr);
  }
}
async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(data && data.error ? data.error : ('HTTP ' + res.status));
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
  } catch (e) { $('autoRefreshState').textContent = 'error: ' + e.message; }
  busyRefresh = false;
}
$('autoCapture').addEventListener('change', async (ev) => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', {
      enabled: ev.target.checked,
      governorMs: Number($('autoInterval').value) || 45,
      depth: Number($('autoDepth').value) || 2,
      priority: $('autoPriority') ? $('autoPriority').value : 'nearest',
    });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = 'error: ' + e.message; }
  busyCapture = false;
});
$('autoInterval').addEventListener('change', async () => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', { enabled: $('autoCapture').checked, governorMs: Number($('autoInterval').value) || 45 });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = 'error: ' + e.message; }
  busyCapture = false;
});
$('autoDepth').addEventListener('change', async () => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', { enabled: $('autoCapture').checked, depth: Number($('autoDepth').value) || 2 });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = 'error: ' + e.message; }
  busyCapture = false;
});
const autoPriorityEl = $('autoPriority');
if (autoPriorityEl) autoPriorityEl.addEventListener('change', async () => {
  if (busyCapture) return;
  busyCapture = true;
  try {
    const data = await post('/api/auto-capture', { enabled: $('autoCapture').checked, priority: autoPriorityEl.value });
    if (lastState && data && data.autoCapture) lastState.autoCapture = data.autoCapture;
  } catch (e) { $('autoCaptureState').textContent = 'error: ' + e.message; }
  busyCapture = false;
});
async function saveRapidSettings() {
  if (busyRapid) return;
  busyRapid = true;
  try {
    const data = await post('/api/rapid-sync', {
      enabled: $('rapidSync').checked,
      intervalMs: Number($('rapidInterval').value) || 0,
    });
    if (lastState && data && data.rapidSync) lastState.rapidSync = data.rapidSync;
  } catch (e) { $('rapidSyncState').textContent = 'error: ' + e.message; }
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
  } catch (e) { $('rapidSyncState').textContent = 'error: ' + e.message; }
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
  } catch (e) { $('autoRefreshState').textContent = 'error: ' + e.message; }
  busyRefresh = false;
});
$('resyncNow').addEventListener('click', async () => {
  if (busyRefresh) return;
  busyRefresh = true;
  try {
    const data = await post('/api/refresh-scene', { mode: 'resync' });
    if (lastState && data && data.autoRefresh) lastState.autoRefresh = data.autoRefresh;
  } catch (e) { $('autoRefreshState').textContent = 'error: ' + e.message; }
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
  } catch (e) { $('debugState').textContent = 'error: ' + e.message; }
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
  } catch (e) { $('debugState').textContent = 'error: ' + e.message; }
  busyDebug = false;
});
$('debugCopy').addEventListener('click', async () => {
  try {
    const res = await fetch('/api/debug-log', { cache: 'no-store' });
    const text = await res.text();
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      $('debugState').textContent = 'debug log copied (' + text.length + ' chars)';
    } else {
      window.open('/api/debug-log', '_blank');
    }
  } catch (e) { $('debugState').textContent = 'copy failed: ' + e.message; }
});
$('autoEat').addEventListener('change', async (ev) => {
  if (busyEat) return;
  busyEat = true;
  try {
    const data = await post('/api/auto-eat', { enabled: ev.target.checked });
    if (lastState && data && data.autoEat) lastState.autoEat = data.autoEat;
  } catch (e) { $('autoEatState').textContent = 'error: ' + e.message; }
  busyEat = false;
});
async function saveAutoCook() {
  if (busyCook) return;
  busyCook = true;
  try {
    const data = await post('/api/auto-cook', {
      enabled: $('autoCook').checked,
      intervalMs: Number($('autoCookInterval').value) || 1200,
    });
    if (lastState && data && data.autoCook) lastState.autoCook = data.autoCook;
  } catch (e) { $('autoCookState').textContent = 'error: ' + e.message; }
  busyCook = false;
}
$('autoCook').addEventListener('change', saveAutoCook);
$('autoCookInterval').addEventListener('change', saveAutoCook);
$('autoCookForget').addEventListener('click', async () => {
  if (busyCook) return;
  busyCook = true;
  try {
    const data = await post('/api/auto-cook', { forget: true });
    if (lastState && data && data.autoCook) lastState.autoCook = data.autoCook;
  } catch (e) { $('autoCookState').textContent = 'error: ' + e.message; }
  busyCook = false;
});
$('autoSellAllBtn').addEventListener('click', async () => {
  if (busyAutoSell) return;
  busyAutoSell = true;
  $('autoSellState').textContent = 'starting...';
  try {
    const data = await post('/api/auto-sell', {});
    if (lastState && data && data.autoSell) lastState.autoSell = data.autoSell;
  } catch (e) {
    $('autoSellState').textContent = 'error: ' + e.message;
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
    $('autoSellPeriodicState').textContent = 'error: ' + e.message;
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
    $('connText').textContent = 'updating every 1s - ' + new Date().toLocaleTimeString();
    $('conn').className = 'pill';
    render(st);
  } catch (e) {
    $('connText').textContent = 'relay unreachable';
    $('conn').className = 'pill err';
  }
}
tick();
setInterval(tick, 1000);
</script>
</body>
</html>`;

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 65536) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

export function createPage({ relay, decoder, uid = '', host = '127.0.0.1', port = 8787 }) {
  const server = http.createServer(async (req, res) => {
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
        autoCapture: decoder?.autoCaptureState || {},
        autoGather: relay.autoGatherState || { enabled: false, learnedCategories: [], log: [] },
        autoWater: decoder?.autoWaterState || {},
        autoEat: decoder?.autoEatState || {},
        autoCook: decoder?.autoCookState || {},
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
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      if (body && body.priority !== undefined && !['nearest', 'fishking', 'rarest', 'unseen'].includes(body.priority)) {
        json(400, { error: 'priority must be nearest, fishking, rarest or unseen' });
        return;
      }
      const state = relay.setAutoCapture ? relay.setAutoCapture({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        intervalMs: body ? body.intervalMs : undefined,
        governorMs: body ? body.governorMs : undefined,
        depth: body ? body.depth : undefined,
        priority: body ? body.priority : undefined,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoCapture: state });
      return;
    }
    if (url.pathname === '/api/auto-eat' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setAutoEat ? relay.setAutoEat({ enabled: body.enabled }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoEat: state });
      return;
    }
    if (url.pathname === '/api/auto-cook' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setAutoCook ? relay.setAutoCook({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        intervalMs: body ? body.intervalMs : undefined,
        forget: body && body.forget === true,
      }) : null;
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
      const state = relay.setAutoSellPeriodic ? relay.setAutoSellPeriodic({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        hours: body && body.hours !== undefined ? Math.round(hours) : undefined,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoSell: state });
      return;
    }
    if (url.pathname === '/api/auto-refresh' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      if (body && body.mode !== undefined && body.mode !== 'resync' && body.mode !== 'switch') { json(400, { error: 'mode must be resync or switch' }); return; }
      const state = relay.setAutoRefresh ? relay.setAutoRefresh({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        mode: body ? body.mode : undefined,
        delayMs: body ? body.delayMs : undefined,
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoRefresh: state });
      return;
    }
    if (url.pathname === '/api/auto-gather' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setAutoGather ? relay.setAutoGather({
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
      }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoGather: state });
      return;
    }
    if (url.pathname === '/api/auto-water' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setAutoWater ? relay.setAutoWater({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        rangeM: body ? body.rangeM : undefined,
        batch: body ? body.batch : undefined,
        intervalMs: body ? body.intervalMs : undefined,
        forget: body && body.forget === true,
      }) : null;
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
      const result = relay.startGatherLearn ? relay.startGatherLearn(body ? body.category : null) : null;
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
      const updated = relay.setFastTravelLabel ? relay.setFastTravelLabel(pointId, body ? body.label : '') : null;
      if (!updated) { json(400, { error: 'unknown point' }); return; }
      json(200, { fastTravel: relay.fastTravelState });
      return;
    }
    if (url.pathname === '/api/refresh-scene' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const state = relay.refreshSceneNow ? relay.refreshSceneNow({ mode: body ? body.mode : undefined }) : null;
      if (!state) { json(400, { error: 'decoder not ready' }); return; }
      json(200, { autoRefresh: state });
      return;
    }
    if (url.pathname === '/api/rapid-sync' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.enabled !== undefined && typeof body.enabled !== 'boolean') { json(400, { error: 'enabled must be boolean' }); return; }
      const state = relay.setRapidSync ? relay.setRapidSync({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        intervalMs: body ? body.intervalMs : undefined,
      }) : null;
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
      const state = relay.setDebug ? relay.setDebug({
        enabled: body && typeof body.enabled === 'boolean' ? body.enabled : undefined,
        tracePackets: body && typeof body.tracePackets === 'boolean' ? body.tracePackets : undefined,
        clear: body && body.clear === true,
      }) : null;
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
      let cmd = null;
      let input = '';
      if (req.method === 'GET') {
        cmd = url.searchParams.get('cmdId') || url.searchParams.get('cmd');
        input = url.searchParams.get('body') || url.searchParams.get('input') || url.searchParams.get('hex') || '';
      } else {
        const body = await readJsonBody(req);
        cmd = body ? (body.cmdId !== undefined ? body.cmdId : body.cmd) : null;
        input = body ? (body.body !== undefined ? body.body : (body.input !== undefined ? body.input : (body.hex !== undefined ? body.hex : (body.data !== undefined ? body.data : '')))) : '';
      }
      if (cmd === null || cmd === undefined || cmd === '') { json(400, { error: 'cmdId required' }); return; }
      const out = decoder?.decodeBody ? decoder.decodeBody(cmd, input) : null;
      if (!out) { json(400, { error: 'decoder not ready' }); return; }
      json(200, out);
      return;
    }
    if (url.pathname === '/api/dev/protocol-drift' && req.method === 'GET') {
      const drift = decoder?.getProtocolDrift ? decoder.getProtocolDrift() : [];
      const rateGovernor = decoder?.getRateGovernor ? decoder.getRateGovernor() : null;
      const dbg = decoder?.debugState || {};
      json(200, { protocolDrift: drift, rateGovernor, shadow: dbg.shadow || null, injectionSchemaWarnings: dbg.injectionSchemaWarnings || 0 });
      return;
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
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve({ server, port, host, url: `http://${host}:${port}/` }));
  });
}

export default createPage;
