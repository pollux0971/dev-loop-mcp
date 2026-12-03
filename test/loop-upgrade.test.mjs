// v4.13: the background loop keeps the code it started with; after `dlm upgrade` (which rewrites .dlm-install.json)
// it hands over to a fresh process between ticks. Real run: the loop ran pre-upgrade code for hours, so fixes never reached it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { loopPid, loopStart, loopStop } from '../tools/lib/ops.mjs';
import { pidAlive } from '../tools/lib/util.mjs';
import { cleanup, makeProject, sh } from './helpers.mjs';

after(cleanup);

const until = async (pred, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out');
};
const touchManifest = (proj) => {
  const file = join(proj, '.dlm-install.json');
  const m = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...m, upgraded_in_test: Date.now() }, null, 2));
  sh(proj, 'git add .dlm-install.json && git -c user.name=t -c user.email=t@t commit -qm upgrade'); // dlm upgrade commits it
};

test('foreground dlm run stops after an upgrade and says to run it again', async () => {
  const proj = makeProject();
  const env = { ...process.env };
  delete env.DLM_LOOP_DAEMON;
  const p = spawn(process.execPath, [join(proj, 'tools/dlm.mjs'), 'run', '--root', proj, '--interval', '1', '--max-ticks', '60'], { cwd: proj, env });
  let out = '';
  p.stdout.on('data', (c) => { out += c; });
  p.stderr.on('data', (c) => { out += c; });
  const exited = new Promise((r) => p.on('exit', r));
  await until(() => /\[tick 1\]/.test(out));
  touchManifest(proj);
  assert.equal(await exited, 0);
  assert.match(out, /dlm 升級了.*重跑 dlm run/);
  assert.doesNotMatch(out, /\[tick 60\]/);
});

test('the background loop restarts itself on the new code after an upgrade', async () => {
  const proj = makeProject();
  const first = await loopStart(proj, { interval: 1 });
  try {
    await until(() => /\[tick 1\]/.test(readFileSync(join(proj, '.dlm/run.log'), 'utf8')));
    touchManifest(proj);
    const second = await until(() => { const pid = loopPid(proj); return pid && pid !== first.pid ? pid : null; });
    await until(() => !pidAlive(first.pid));
    assert.match(readFileSync(join(proj, '.dlm/run.log'), 'utf8'), new RegExp(`用新的程式重新啟動背景迴圈\\(pid ${second}\\)`));
  } finally {
    await loopStop(proj, { wait: 15 });
  }
  assert.equal(loopPid(proj), null);
});
