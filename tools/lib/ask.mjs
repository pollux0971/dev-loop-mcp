// v4.13: ask Front a question from the dashboard (asked for by the user during the real run: "I want a box to ask questions").
// The answer comes from a read-only model call that borrows the Critic's account and model: it can read the project and the
// ledger, never edit, never decide. Questions and answers live in .dlm/ask.jsonl (local, not the ledger): they are not decisions,
// and the page writer must not need tick.lock. Decisions, approvals and hand trials still go only through their own buttons / commands.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { callAgent, criticConfigured } from './agents.mjs';
import { globalUsage, pickAccount } from './accounts.mjs';
import { loadConfig } from './config.mjs';
import { loadDag } from './dag.mjs';
import { readEvents } from './ledger.mjs';
import { describe } from './render.mjs';
import { renderInbox } from './inbox.mjs';
import { assemblePrompt, dataFile, readRolePrompt } from './prompt.mjs';
import { replay } from './state.mjs';
import { DlmError, ensureDir } from './util.mjs';

export const QUESTION_MAX = 2000;
const HISTORY = 5;
const EVENTS = 40;
const DLM = new URL('../dlm.mjs', import.meta.url).pathname;

export const askSchema = {
  type: 'object',
  required: ['answer'],
  properties: { answer: { type: 'string', minLength: 1, maxLength: 8000 } },
};

const askFile = (root) => join(root, '.dlm', 'ask.jsonl');

function appendAsk(root, entry) {
  ensureDir(join(root, '.dlm'));
  appendFileSync(askFile(root), `${JSON.stringify(entry)}\n`);
}

/** Questions with their answers, oldest first (the last `limit`). A question without an answer yet has state 'asking'. */
export function askData(root, { limit = 20 } = {}) {
  if (!existsSync(askFile(root))) return [];
  const byId = new Map();
  for (const line of readFileSync(askFile(root), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // a torn line from a crash is skipped
    if (!e?.id) continue;
    const cur = byId.get(e.id) ?? { id: e.id, state: 'asking' };
    if (typeof e.q === 'string') Object.assign(cur, { q: e.q, ts: e.ts });
    if (typeof e.a === 'string') Object.assign(cur, { a: e.a, answered_ts: e.ts, state: 'answered', cost_usd: e.cost_usd ?? null });
    if (typeof e.error === 'string') Object.assign(cur, { error: e.error, answered_ts: e.ts, state: 'failed' });
    byId.set(e.id, cur);
  }
  return [...byId.values()].filter((x) => typeof x.q === 'string').slice(-limit);
}

export function checkQuestion(q) {
  const text = typeof q === 'string' ? q.trim() : '';
  if (!text) throw new DlmError('問題是空的');
  if (text.length > QUESTION_MAX || text.includes('\0')) throw new DlmError(`問題最多 ${QUESTION_MAX} 字`);
  return text;
}

/** Record a question and answer it in a separate process (the dashboard must keep serving while the model thinks). One at a time. */
export function startAsk(root, question, { spawnFn = spawn } = {}) {
  const q = checkQuestion(question);
  if (!criticConfigured(loadConfig(root))) throw new DlmError(notConfigured());
  if (askData(root).some((x) => x.state === 'asking')) throw new DlmError('上一個問題還在回答,等它好了再問');
  const id = `q-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  appendAsk(root, { id, ts: new Date().toISOString(), q });
  const child = spawnFn(process.execPath, [DLM, 'ask', '--id', id, '--root', root], { cwd: root, detached: true, stdio: 'ignore' });
  child.on?.('error', (e) => appendAsk(root, { id, ts: new Date().toISOString(), error: `開不了回答的程式:${e.message}` }));
  child.unref?.();
  return { id };
}

const notConfigured = () => '問答借用 Critic 的帳號與模型,但 Critic 還沒設定(dlm.config.json 的 agents.critic 沒有 cmd 也沒有 accounts)';

/** What the answerer gets to read: the inbox, the node list, the roadmap, recent ledger events, and the last few Q&A. */
function askContext(root, id) {
  const dag = loadDag(root);
  const events = readEvents(root);
  const state = replay(events, dag);
  const now = new Date().toISOString();
  const nodes = (dag.nodes ?? []).map((n) => {
    const s = state.nodes.get(n.id);
    return `${n.id} · ${s?.status ?? n.status ?? 'todo'} · ${n.release ?? ''} · ${n.title ?? ''}${n.depends_on?.length ? ` · 等 ${n.depends_on.join(', ')}` : ''}`;
  });
  const recent = events.slice(-EVENTS).map((e) => `#${e.seq} ${e.ts} ${e.actor} ${e.type}: ${describe(e)}`);
  const history = askData(root).filter((x) => x.id !== id && x.state === 'answered').slice(-HISTORY)
    .map((x) => `問:${x.q}\n答:${x.a}`);
  const data = [
    { source: 'dlm inbox', at: now, content: renderInbox(root, { markSeen: false }) },
    { source: 'dag.json(節點 · 狀態 · 版本 · 標題)', at: now, content: nodes.join('\n') || '(沒有節點)' },
    dataFile(root, 'docs/ROADMAP.md', { at: now, maxChars: 8000 }),
    { source: `ledger/events.jsonl(最後 ${EVENTS} 筆)`, at: now, content: recent.join('\n') || '(沒有事件)' },
  ].filter(Boolean);
  if (history.length) data.push({ source: '之前的問答(.dlm/ask.jsonl)', at: now, content: history.join('\n\n') });
  return data;
}

/** Answer one question (the CLI `dlm ask`). With id: the question recorded by startAsk; without: record `question` first. */
export function runAsk(root, { id = null, question = null, call = callAgent } = {}) {
  let entry;
  if (id) {
    entry = askData(root, { limit: Infinity }).find((x) => x.id === id);
    if (!entry) throw new DlmError(`找不到問題 ${id}`);
    if (entry.state !== 'asking') return entry;
  } else {
    entry = { id: `q-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`, q: checkQuestion(question) };
    appendAsk(root, { id: entry.id, ts: new Date().toISOString(), q: entry.q });
  }
  const fail = (msg) => {
    appendAsk(root, { id: entry.id, ts: new Date().toISOString(), error: msg });
    return { ...entry, state: 'failed', error: msg };
  };
  try {
    const config = loadConfig(root);
    const agentCfg = config.agents.critic;
    if (!criticConfigured(config)) return fail(notConfigured());
    const { rules, reminder } = readRolePrompt(root, 'ask');
    const prompt = assemblePrompt({
      role: 'ask', rules, reminder, platform: config.platform, maxBytes: config.limits?.prompt_bytes,
      envelope: { ref: `ask:${entry.id}`, question: entry.q },
      data: askContext(root, entry.id), outputSchema: askSchema,
    });
    let account = null;
    if (agentCfg.accounts?.length) {
      account = pickAccount(agentCfg.accounts, globalUsage(), Date.now(), { ignoreParallel: true });
      if (account?.wait) return fail(`帳號都在冷卻(最早 ${account.wait})`);
    }
    // Read-only answers: no test commands in the allowed tools (a question must not start an 8-minute test run)
    const r = call(agentCfg, prompt, askSchema, { cwd: root, config: { ...config, verify: { ...config.verify, rerun_allow: [] } }, role: 'critic', account });
    if (r.error) return fail(`回答失敗:${r.error}`);
    const done = { id: entry.id, ts: new Date().toISOString(), a: r.value.answer, cost_usd: r.cost ?? null, ...(account ? { account: account.name } : {}) };
    appendAsk(root, done);
    return { ...entry, state: 'answered', a: done.a, cost_usd: done.cost_usd };
  } catch (e) {
    return fail(String(e.message ?? e));
  }
}
