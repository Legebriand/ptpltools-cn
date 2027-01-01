import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from './helpers.mjs';
import { createPage } from '../server/src/page.js';
import { pbVarint, pbMessage } from '../server/src/proto-build.js';

test('template learning is OFF by default, learns only when explicitly enabled via settings API, and stops again when disabled', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpl-learn-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 's.json');
  fs.writeFileSync(stateFile, JSON.stringify({ sceneId: 2, sceneConfigId: 2, playerGuid: '10001', playerPos: { x: 0, y: 0, z: 0 } }));
  const h = createHarness(t, { stateFile });
  assert.equal(h.dec.templateLearnEnabled, false, 'template learning default disabled');
  const tree = Buffer.concat([pbVarint(1, 70001), pbVarint(2, 1), pbVarint(3, 50295), pbMessage(4, [pbMessage(100, [pbMessage(1, [pbVarint(1, 2), pbVarint(3, 0)])])])]);
  h.s2c(5018, pbMessage(1, [tree]));
  const b992 = Buffer.concat([pbVarint(1, 70001), pbVarint(2, 31), pbVarint(3, 1017968191), pbVarint(5, 6148914691236517205n)]);
  h.c2s(992, b992);
  assert.equal(h.dec.autoGatherState.templates.length, 0, 'client 992 NOT learned while default disabled');
  assert.equal(h.dec.autoGatherState.verbatimCount, 0);
  h.dec.setTemplateLearn(true);
  h.c2s(992, b992);
  assert.equal(h.dec.autoGatherState.templates.length, 1, 'learned when explicitly enabled');
  h.dec.setTemplateLearn(false);
  h.c2s(992, b992);
  assert.equal(h.dec.autoGatherState.templates.length, 1, 'disabled again stops further template updates');
});

test('settings page hosts gatherTemplateLearn switch (not collect page), state JSON and route wire to decoder', async (t) => {
  const flags = { enabled: false };
  const page = await createPage({
    relay: {
      counters: {}, fastTravelState: { points: [] },
      get templateLearnEnabled() { return flags.enabled; },
      setTemplateLearn: (v) => { flags.enabled = v === true; return { enabled: flags.enabled }; },
      autoGatherState: { enabled: false, templates: [], log: [] },
    },
    decoder: null, host: '127.0.0.1', port: 0,
  });
  t.after(() => new Promise((resolve) => { page.server.closeAllConnections?.(); page.server.close(() => resolve()); }));
  const base = 'http://127.0.0.1:' + page.port;
  const html = await (await fetch(base + '/')).text();
  const settingsSeg = html.slice(html.indexOf("id='page-settings'"), html.indexOf("id='page-debug'"));
  assert.ok(settingsSeg.includes("id='gatherTemplateLearn'"), 'checkbox placed inside settings panel');
  const r = await fetch(base + '/api/settings/template-learn', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true }) });
  assert.equal((await r.json()).templateLearnEnabled, true);
  const st = await (await fetch(base + '/api/state')).json();
  assert.equal(st.templateLearnEnabled, true);
});
