// v4.13: tools/openai-chat.mjs, a "prompt on stdin, answer on stdout" command for the Verifier / Critic backed by any
// OpenAI-compatible endpoint. The endpoint lives in a file on the machine, never in the committed project config.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { chat, collectStream, configPath, loadProfile } from '../tools/openai-chat.mjs';
import { run } from '../tools/lib/util.mjs';
import { REPO, cleanup, tempDir } from './helpers.mjs';

after(cleanup);

const enc = new TextEncoder();
const body = (...parts) => (async function* gen() { for (const p of parts) yield enc.encode(p); })();
const delta = (t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t }, finish_reason: null }] })}\n`;

test('the config file path: $DLM_OPENAI_CONFIG, else ~/.config/dlm/openai.json', () => {
  assert.equal(configPath({ DLM_OPENAI_CONFIG: '/x/o.json' }), '/x/o.json');
  assert.equal(configPath({ XDG_CONFIG_HOME: '/cfg' }), '/cfg/dlm/openai.json');
});

test('profiles: default, a key from an env var or from a .env style file; a missing file or profile says why', () => {
  const dir = tempDir('dlm-oc-');
  const envFile = join(dir, '.env');
  writeFileSync(envFile, 'OTHER=1\nOPENAI_API_KEY="sk-test-123"\n');
  const cfg = join(dir, 'openai.json');
  writeFileSync(cfg, JSON.stringify({
    default: 'local',
    profiles: {
      local: { base_url: 'http://127.0.0.1:1/v1/', model: 'm1', api_key_file: envFile, api_key_var: 'OPENAI_API_KEY', extra_body: { temperature: 0 } },
      env: { base_url: 'http://h/v1', model: 'm2', api_key_env: 'MY_KEY' },
    },
  }));
  const env = { DLM_OPENAI_CONFIG: cfg, MY_KEY: 'k2' };
  const p = loadProfile(null, env);
  assert.deepEqual([p.name, p.base_url, p.model, p.key, p.extra_body], ['local', 'http://127.0.0.1:1/v1', 'm1', 'sk-test-123', { temperature: 0 }]);
  assert.equal(loadProfile('env', env).key, 'k2');
  assert.throws(() => loadProfile('nope', env), /沒有 profile nope/);
  assert.throws(() => loadProfile(null, { DLM_OPENAI_CONFIG: join(dir, 'missing.json') }), /沒有 .*missing\.json/);
});

test('stream: whole text on finish_reason or [DONE]; cut off, empty, or an error chunk fails', async () => {
  const stop = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n`;
  assert.equal(await collectStream(body(delta('{"verdict"'), delta(':"FAIL"}'), stop)), '{"verdict":"FAIL"}');
  // a chunk split across reads
  assert.equal(await collectStream(body('data: {"choices":[{"delta":{"content":"ab"}}]}\ndata: [DO', 'NE]\n')), 'ab');
  await assert.rejects(collectStream(body(delta('half'))), /中途斷了/);
  await assert.rejects(collectStream(body(delta('  '), 'data: [DONE]\n')), /沒有回任何文字/);
  await assert.rejects(collectStream(body(delta('x'), 'data: {"error":{"message":"overloaded"}}\n')), /overloaded/);
});

test('chat sends a streamed request with the key; the command prints the answer, or exits 1 with one line', async () => {
  let seen = null;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(raw) };
      if (seen.body.messages[0].content.includes('boom')) { res.writeHead(500); res.end('server exploded'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${delta('{"verdict":"NO_OBJECTION","reason":"ok"}')}data: [DONE]\n`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const dir = tempDir('dlm-oc-');
    const cfg = join(dir, 'openai.json');
    writeFileSync(cfg, JSON.stringify({ profiles: { t: { base_url: `http://127.0.0.1:${server.address().port}/v1`, model: 'small', api_key_env: 'K', extra_body: { temperature: 0 }, max_tokens: 64 } } }));
    const env = { DLM_OPENAI_CONFIG: cfg, K: 'secret' };
    assert.equal(await chat(loadProfile(null, env), 'judge this'), '{"verdict":"NO_OBJECTION","reason":"ok"}');
    assert.equal(seen.url, '/v1/chat/completions');
    assert.equal(seen.auth, 'Bearer secret');
    assert.deepEqual([seen.body.model, seen.body.stream, seen.body.max_tokens, seen.body.temperature], ['small', true, 64, 0]);

    // the command, the way agents.verifier.cmd runs it (the server runs in this process, so the child must not block it)
    const cli = (input) => new Promise((resolve) => {
      import('node:child_process').then(({ execFile }) => {
        const p = execFile('node', [join(REPO, 'tools/openai-chat.mjs')], { env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
        p.stdin.end(input);
      });
    });
    const ok = await cli('judge this');
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout.trim(), '{"verdict":"NO_OBJECTION","reason":"ok"}');
    const bad = await cli('boom');
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /^openai-chat: HTTP 500:server exploded\n$/);
    assert.doesNotMatch(bad.stderr, /secret/);
  } finally {
    server.close();
  }
  assert.equal(run('node tools/openai-chat.mjs < /dev/null', { cwd: REPO, env: { DLM_OPENAI_CONFIG: '/nonexistent.json' } }).code, 1);
});
