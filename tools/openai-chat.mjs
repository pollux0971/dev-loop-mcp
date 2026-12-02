#!/usr/bin/env node
// v4.13: a small command for dlm roles that take "prompt on stdin, answer on stdout" (agents.verifier.cmd, agents.critic.cmd),
// backed by any OpenAI-compatible chat endpoint (a local or self-hosted model, vLLM, Ollama, ...).
//
//   node tools/openai-chat.mjs [--profile <name>]  < prompt.txt
//
// The endpoint is never written into the project (dlm.config.json is committed): it comes from a file on this machine,
// ~/.config/dlm/openai.json (or $DLM_OPENAI_CONFIG):
//   { "profiles": { "<name>": { "base_url": "https://host/v1", "model": "m", "api_key_env": "VAR" | "api_key_file": "/path",
//                               "extra_body": { ... }, "max_tokens": 1024 } }, "default": "<name>" }
// The answer is streamed (a gateway that closes silent connections still gets text back) and printed whole on stdout.
// Exit 1 with a one-line reason on stderr for any failure: the caller (askVerifier) turns that into ABSTAIN, never into "no problem".
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function configPath(env = process.env) {
  return env.DLM_OPENAI_CONFIG || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'dlm', 'openai.json');
}

/** The profile to use: { base_url, model, key, extra_body, max_tokens }. Throws an Error with a one-line reason. */
export function loadProfile(name, env = process.env) {
  const p = configPath(env);
  if (!existsSync(p)) throw new Error(`沒有 ${p}(放 OpenAI 相容端點的設定,見 tools/openai-chat.mjs 開頭)`);
  let cfg;
  try { cfg = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { throw new Error(`${p} 不是合法 JSON:${e.message}`); }
  const pick = name || cfg.default || Object.keys(cfg.profiles ?? {})[0];
  const prof = cfg.profiles?.[pick];
  if (!prof) throw new Error(`${p} 沒有 profile ${pick ?? '(沒有任何 profile)'}`);
  if (!prof.base_url || !prof.model) throw new Error(`profile ${pick} 要有 base_url 與 model`);
  let key = '';
  if (prof.api_key_env) key = env[prof.api_key_env] ?? '';
  else if (prof.api_key_file) {
    // a .env style file (KEY=value lines) or a file holding only the key
    const text = readFileSync(prof.api_key_file, 'utf8');
    const line = prof.api_key_var ? text.split('\n').find((l) => l.startsWith(`${prof.api_key_var}=`)) : null;
    key = (line ? line.slice(prof.api_key_var.length + 1) : text).trim().replace(/^["']|["']$/g, '');
  }
  return { name: pick, base_url: prof.base_url.replace(/\/+$/, ''), model: prof.model, key, extra_body: prof.extra_body ?? {}, max_tokens: prof.max_tokens ?? 1024 };
}

/** Read an OpenAI chat-completions SSE stream into the whole text. A stream without an end signal is cut off: an error. */
export async function collectStream(body) {
  const decoder = new TextDecoder();
  let buf = '';
  let text = '';
  let done = false;
  const handle = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { done = true; return; }
    let chunk;
    try { chunk = JSON.parse(data); } catch { return; }
    if (chunk.error) throw new Error(`端點回錯誤:${chunk.error.message ?? JSON.stringify(chunk.error)}`);
    for (const c of chunk.choices ?? []) {
      if (typeof c.delta?.content === 'string') text += c.delta.content;
      if (c.finish_reason) done = true;
    }
  };
  for await (const part of body) {
    buf += decoder.decode(part, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
  }
  if (buf.trim()) handle(buf.trim());
  if (!done) throw new Error('回覆中途斷了(串流沒有收到結束訊號)');
  if (!text.trim()) throw new Error('模型沒有回任何文字');
  return text;
}

export async function chat(profile, prompt, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${profile.base_url}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(profile.key ? { authorization: `Bearer ${profile.key}` } : {}) },
    body: JSON.stringify({
      ...profile.extra_body,
      model: profile.model,
      messages: [{ role: 'user', content: prompt }],
      max_tokens: profile.max_tokens,
      stream: true,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}:${(await res.text()).slice(0, 200)}`);
  return collectStream(res.body);
}

async function main(argv) {
  const at = argv.indexOf('--profile');
  const name = at >= 0 ? argv[at + 1] : null;
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const prompt = Buffer.concat(chunks).toString('utf8');
  if (!prompt.trim()) throw new Error('stdin 沒有 prompt');
  process.stdout.write(await chat(loadProfile(name), prompt));
  process.stdout.write('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    // never print the key or the endpoint's full response
    process.stderr.write(`openai-chat: ${e.message}\n`);
    process.exit(1);
  });
}
