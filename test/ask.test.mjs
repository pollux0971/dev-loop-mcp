// v4.13: the dashboard's question box (asked for by the user in the real run). A read-only model call borrows the Critic's
// account; questions and answers live in .dlm/ask.jsonl, never in the ledger, and never decide anything.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { askData, runAsk, startAsk } from '../tools/lib/ask.mjs';
import { serveDashboard } from '../tools/lib/dashboard.mjs';
import { readEvents } from '../tools/lib/ledger.mjs';
import { CALC, CALC_GHERKIN, REPO, cleanup, makeProject, tempDir } from './helpers.mjs';
import { proposeFeature } from '../tools/lib/intake.mjs';
import { runArgv } from '../tools/lib/util.mjs';

after(cleanup);

const FAKE_AGENT = join(REPO, 'test', 'fixtures', 'fake-agent.mjs');
const fakeCritic = (out, log) => `FAKE_OUT='${JSON.stringify(out)}'${log ? ` FAKE_PROMPT_LOG=${log}` : ''} node ${FAKE_AGENT}`;
const until = async (pred, ms = 20000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out');
};

describe('dlm ask(主控台問答框)', () => {
  test('answers from a read-only call with the inbox and nodes as data; stored in .dlm/ask.jsonl, not the ledger', () => {
    const log = join(tempDir('dlm-ask-'), 'prompt.log');
    const proj = makeProject({ config: { agents: { critic: { cmd: fakeCritic({ answer: 'calc/v1 還在等你批准' }, log) } } } });
    proposeFeature(proj, CALC, CALC_GHERKIN);
    const before = readEvents(proj).length;
    const r = runAsk(proj, { question: 'calc 什麼時候開始?' });
    assert.equal(r.state, 'answered');
    assert.equal(r.a, 'calc/v1 還在等你批准');
    const prompt = readFileSync(log, 'utf8');
    assert.match(prompt, /<rules role="ask">/);
    assert.match(prompt, /你不能替使用者決定任何事/);
    assert.match(prompt, /"question": "calc 什麼時候開始\?"/);
    assert.match(prompt, /source="dlm inbox"/);
    assert.match(prompt, /calc\/v1/, 'the node list / inbox is in the data');
    assert.doesNotMatch(prompt, /Bash\(node --test/, 'no test commands are handed to the answerer');
    assert.equal(readEvents(proj).length, before, 'asking writes nothing to the ledger');
    const list = askData(proj);
    assert.equal(list.length, 1);
    assert.deepEqual([list[0].q, list[0].a, list[0].state], ['calc 什麼時候開始?', 'calc/v1 還在等你批准', 'answered']);

    // The next question sees the earlier answer (so a follow-up makes sense)
    runAsk(proj, { question: '那要怎麼批准?' });
    const second = readFileSync(log, 'utf8').split('\n=====\n').filter(Boolean).at(-1);
    assert.match(second, /之前的問答/);
    assert.match(second, /問:calc 什麼時候開始\?\n答:calc\/v1 還在等你批准/);
  });

  test('a bad reply, a missing Critic, an empty or too long question all say why', () => {
    const proj = makeProject({ config: { agents: { critic: { cmd: fakeCritic({ nope: 1 }) } } } });
    const r = runAsk(proj, { question: '在幹嘛?' });
    assert.equal(r.state, 'failed');
    assert.match(r.error, /回答失敗/);
    assert.equal(askData(proj).at(-1).state, 'failed');
    assert.throws(() => runAsk(proj, { question: '   ' }), /問題是空的/);
    assert.throws(() => runAsk(proj, { question: 'x'.repeat(2001) }), /最多 2000 字/);

    const bare = makeProject({ config: { agents: { critic: { cmd: null, accounts: [] } } } });
    assert.throws(() => startAsk(bare, '在幹嘛?'), /Critic 還沒設定/);
    assert.match(runAsk(bare, { question: '在幹嘛?' }).error, /Critic 還沒設定/);
  });

  test('dlm ask "<question>" prints the answer', () => {
    const proj = makeProject({ config: { agents: { critic: { cmd: fakeCritic({ answer: '沒有事等你' }) } } } });
    const r = runArgv(process.execPath, [join(proj, 'tools/dlm.mjs'), 'ask', '現在', '怎樣?'], { cwd: proj });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), '沒有事等你');
    assert.equal(askData(proj).at(-1).q, '現在 怎樣?');
  });

  test('the page asks in the background: POST /api/ask returns at once, the answer shows up in data.json; one at a time', async () => {
    const proj = makeProject({ config: { agents: { critic: { cmd: `sleep 1; ${fakeCritic({ answer: '還在等 I1 的試用' })}` } } } });
    const server = await serveDashboard(proj, { port: 0, log: () => {} });
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const html = await (await fetch(`${base}/`)).text();
      assert.match(html, /function askBar\(/);
      const token = JSON.parse(html.match(/var TOKEN = ("[0-9a-f]+");/)[1]);
      const post = (body, headers = {}) => fetch(`${base}/api/ask`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dlm-token': token, ...headers }, body: JSON.stringify(body) });
      assert.equal((await post({ question: 'v2?' }, { 'x-dlm-token': 'nope' })).status, 403);
      assert.equal((await post({ question: '  ' })).status, 400);
      const t0 = Date.now();
      const r = await (await post({ question: 'v2 什麼時候開始?' })).json();
      assert.ok(r.ok && r.id, JSON.stringify(r));
      assert.ok(Date.now() - t0 < 900, 'the reply does not wait for the model');
      const busy = await post({ question: '再問一題' });
      assert.equal(busy.status, 400);
      assert.match((await busy.json()).out, /上一個問題還在回答/);
      const done = await until(async () => {
        const a = (await (await fetch(`${base}/data.json`)).json()).asks.find((x) => x.id === r.id);
        return a?.state === 'answered' ? a : null;
      });
      assert.equal(done.a, '還在等 I1 的試用');
      assert.ok(existsSync(join(proj, '.dlm', 'ask.jsonl')));
    } finally {
      server.close();
    }
  });
});
