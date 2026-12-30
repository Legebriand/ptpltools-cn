// Prints key=value lines from client-config.json for the .cmd launcher.
// Usage (from the project root): node server/tools/read-config.cjs
const fs = require('fs');
const path = require('path');
let cfg = {};
try {
  cfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'client-config.json'), 'utf8'));
} catch { /* missing/invalid config -> empty values */ }
const pick = (k, fallback = '') => {
  const v = cfg[k];
  return v === undefined || v === null ? fallback : String(v);
};
process.stdout.write(`token=${pick('token')}\n`);
process.stdout.write(`gameProcess=${pick('gameProcess', 'PetitPlanet')}\n`);
process.stdout.write(`relayPort=${pick('relayPort', '9443')}\n`);
