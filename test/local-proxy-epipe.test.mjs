import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { attachStdinErrorGuard, safeStdinWrite } from '../client/pipe-safe.js';

test('real child stdin EPIPE after helper exit is swallowed by guard and never triggers uncaughtException', async (t) => {
  let uncaught = 0;
  const onUncaught = () => { uncaught += 1; };
  process.on('uncaughtException', onUncaught);
  t.after(() => process.removeListener('uncaughtException', onUncaught));
  const child = spawn(process.execPath, ['-e', 'process.exit(0);'], { stdio: ['pipe', 'ignore', 'ignore'] });
  let reported = 0;
  attachStdinErrorGuard(child, () => { reported += 1; });
  await new Promise((resolve) => child.once('exit', resolve));
  await new Promise((r) => setTimeout(r, 150));
  for (let i = 0; i < 20; i += 1) {
    safeStdinWrite(child, Buffer.from('late server reply packet frame'));
  }
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(uncaught, 0, 'zero uncaughtException events after writing to dead child stdin (EPIPE guarded)');
  attachStdinErrorGuard(child);
});
