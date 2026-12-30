Petit Planet — Local Packet Companion
=====================================

A portable, local-only companion for Petit Planet. It captures the game's own
UDP traffic on your PC, decrypts it, shows live creatures / captures on a
dashboard, and can send crafted game requests (auto capture, fast travel,
auto food, auto sell). No account, UID or Discord ID has to be entered: your
player info is read from the game's own packets. No game memory is read for
cheat logic.

This is a fresh profile: there is no saved account data or bag cache in this
folder, and a new local tunnel token is generated on first start.

Requirements
------------
- Windows 10 / 11 (64-bit)
- Petit Planet installed and able to log in
- No Node.js install needed: runtime\node.exe is bundled
- Administrator once when starting (WinDivert network capture + key read)

Quick start
-----------
1. Extract this folder anywhere on your PC (for example C:\PetitPlanet-Tool).
2. Double-click  Start-PetitPlanet.cmd  and accept the UAC prompt.
   It starts the local relay, the dashboard and the WinDivert proxy:
     dashboard : http://127.0.0.1:8787/
     relay     : 127.0.0.1:9443
3. Launch Petit Planet (process name PetitPlanet). If the game was already
   running before the launcher, change scene / re-enter once so a fresh scene
   packet is captured.
4. The header pill should say "updating every 1s". Open the dashboard and use
   the cards. The first http://127.0.0.1:8787/ tab opens automatically.

Stop everything with  Stop-PetitPlanet.cmd  (or close the two node processes).

First-time learning (one action per feature)
--------------------------------------------
Most features replay a real request once so they stay compatible with the
game's protocol:
- Auto capture: catch one creature manually in game. That teaches the capture
  request template; then enable Auto capture. It pipelines attacks and adapts
  its gap to your server's rate limit automatically. It catches fish,
  shellfish/critters and insects.
- Auto food: cook your usual dish manually once at the stove (learns the batch
  recipe), and eat one food item once (learns the eat request / quickbar).
  Auto cook keeps one meal stocked; Auto eat eats at 0 stamina.
- Auto sell: visit a shop/market once or sell one item manually so the tool
  learns the sell NPC. Auto-Sell Creatures sells every sellable creature stack
  (fish / shellfish / insects) in batches of 99 — shiny/radiant included —
  while leaving crops, meals, tools and equipped items alone. The optional
  "Auto sell every [1-10] hr" checkbox repeats it on a timer and persists
  across restarts.
- Fast travel: teleport once in game (map / scene point). The point is saved
  and can be labelled, then used with one click.

Dashboard cards
---------------
- Auto capture   Adaptive max-speed capture. Start gap / Pipeline are starting
                 values; a rate-limit notification backs off once, otherwise the
                 gap tightens and pipeline grows toward the fastest safe rate.
                 Priority can favour nearest, Fish King, rarest or unseen
                 species; the server's call-limit map caps pipeline depth.
- Auto food      Merged box with Auto cook and Auto eat. Shows food/recipe
                 names, icons, missing ingredients, recipe proficiency and last
                 cook result (first-time/perfect/great/star).
- Auto sell      Creature-only sell in batches of 99, plus periodic timer.
                 Uses the shop's observed price list and shows estimated/earned
                 gold while selling.
- Fast travel    Learns every teleport point; list grows to fit (no inner
                 scroll). Rename / Delete / Go per row.
- Session        Player, UID, scene and connection counters.
- Creatures      Live nearby creature table (Fish King marker + variant hints).
- Capture log    Capture history with a persistent collection summary
                 (total caught, unique species, shiny/Fish King counts, best
                 rarity) and NEW / FISH KING badges.
- Debug mode     Its own card at the bottom. Verbose trace + "trace all
                 packets" + Copy debug log / Clear logs, plus schema-drift,
                 shadow-parse, rate-governor and injection diagnostics.
- Auto scene refresh and Rapid 5001 sync are still implemented and working,
  but their cards are hidden in the UI. They stay off on a fresh profile.

Protocol hardening (decomp-derived, passive/additive)
-----------------------------------------------------
- A compact protobuf schema table (server\src\schema.js) adds readable debug
  summaries, schema validation before injections, and exact parsing of key
  notifications (bag 1631, capture reward 364, cook 3901/3902/3936, scene
  5001, rate limits 22/34, sell 178/366, travel 902/903).
- Shadow parsing compares live packets against the schema and records any
  unexpected/missing fields as protocol drift without changing forwarding or
  breaking old fallback templates. Unknown commands still pass through.
- One shared rate governor consumes the server's call-limit and rate-limit
  notifications across capture, eat, cook, sell and scene requests; global
  escape retcodes are treated as non-fatal instead of feature failures.
- Wrong retcode 582 adds a scene-request cooldown, 504 backs off cook retries,
  601 blacklists rejected food for a while, and 620 skips rejected sell stacks.
- Dev helpers: POST /api/dev/decode (decode a body by cmd id) and
  GET /api/dev/protocol-drift. Nothing is sent anywhere; all local.

Portable / multi-user notes
---------------------------
- Everything is relative to this folder; move or copy the folder anywhere.
- A fresh token is generated into client-config.json on first start if empty.
- Settings, learned templates, bag cache and history are saved in
  server\state-cache.json. Delete that file while stopped to reset the tool
  to a clean profile.
- The game's packet XOR key is read live and cached in server\keys-key1.bin
  at runtime; it is refreshed automatically from the running game.
- One relay runs at a time; the launcher stops previous relay/proxy instances.
- If the game executable has a different process name, set "gameProcess" in
  client-config.json (default: PetitPlanet). No other config is needed.

Configuration (optional)
------------------------
client-config.json:
  gameProcess   process name WinDivert watches (default "PetitPlanet")
  relayPort     TCP port between proxy and relay (default 9443)
  token         local auth token (generated automatically if missing)
  serverHost    keep 127.0.0.1 (everything stays on localhost)

Environment overrides understood by Start-PetitPlanet.cmd:
  PP_PORT       relay TCP port (default 9443)
  PP_HTTP       dashboard HTTP port (default 8787)
  PP_RELAY_ONLY start only relay + dashboard (no WinDivert proxy)
  PP_SKIP_STOP  do not kill existing relay/proxy before starting

Troubleshooting
---------------
- Dashboard does not open: read server\relay.err.log and server\relay.log.
  Port 8787 may be busy; set PP_HTTP=8790 and PP_PORT=9444 before starting.
- Header stays "connecting": read client\client.err.log and client\client.log.
  Make sure the game process name matches "gameProcess", and accept UAC so
  WinDivert can attach. Antivirus may also ask to allow the helper.
- No creatures / empty scene: the relay started after the game was already
  in a scene. Change scene once, or start the launcher before logging in.
- Stale travel points or counters: stop, delete server\state-cache.json, start.
- Nothing is sent to any remote server; relay, dashboard and proxy all run on
  127.0.0.1. The relay's own UDP egress uses ports 40000-40099 internally so it
  does not capture itself.

Folder map
----------
Start-PetitPlanet.cmd / Stop-PetitPlanet.cmd   one-click start / stop
runtime\node.exe      bundled Node.js runtime
client\               WinDivert capture proxy + helpers
server\src\           relay, decoder, dashboard (page.js), protocol,
                      compact schema codec (schema.js)
server\data\          entity names, UI icons/art, command names
server\state-cache.json  created at runtime (learnt state; safe to delete)
server\keys-key1.bin  created at runtime (packet key read from the game)
shared\               tunnel framing helpers
AI-BUILD-PROMPT.txt   complete AI rebuild / fork brief

Credits / notes
---------------
Packet-based only: the only game-process access is the one-time 4096-byte XOR
key read used for decrypting traffic, per connection. This tool is unofficial
and not affiliated with the game's publisher; use at your own discretion.
