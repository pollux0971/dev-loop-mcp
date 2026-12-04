// v4.13: ask Front a question from the dashboard (asked for by the user during the real run: "I want a box to ask questions").
// The answer comes from a read-only model call that borrows the Critic's account and model: it can read the project and the
// ledger, never edit, never decide. Questions and answers live in .dlm/ask.jsonl (local, not the ledger): they are not decisions,
// and the page writer must not need tick.lock. Decisions, approvals and hand trials still go only through their own buttons / commands.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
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
// Screenshots: asked for by the user right after the box shipped ("I also want to ask it with a screenshot")
export const IMAGES_MAX = 4;
export const IMAGE_BYTES_MAX = 5 * 1024 * 1024;
const IMAGE_TYPES = {
  png: { mime: 'image/png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  jpg: { mime: 'image/jpeg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  gif: { mime: 'image/gif', magic: (b) => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  webp: { mime: 'image/webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
};
/** Where a question's screenshots are kept (project-relative, under .dlm which is never committed). */
export const askFilesDir = (id) => join('.dlm', 'ask-files', id);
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
    if (typeof e.q === 'string') Object.assign(cur, { q: e.q, ts: e.ts, images: Array.isArray(e.images) ? e.images : [] });
    if (typeof e.a === 'string') Object.assign(cur, { a: e.a, answered_ts: e.ts, state: 'answered', cost_usd: e.cost_usd ?? null });
    if (typeof e.error === 'string') Object.assign(cur, { error: e.error, answered_ts: e.ts, state: 'failed' });
    byId.set(e.id, cur);
  }
  return [...byId.values()].filter((x) => typeof x.q === 'string').slice(-limit);
}

/** The image type of these bytes, judged by content (never by the name or the claimed type), or a reason it is refused. */
function imageExt(buf) {
  if (!buf.length) throw new DlmError('圖是空的');
  if (buf.length > IMAGE_BYTES_MAX) throw new DlmError(`一張圖最多 ${IMAGE_BYTES_MAX / 1024 / 1024} MB`);
  const ext = Object.keys(IMAGE_TYPES).find((k) => IMAGE_TYPES[k].magic(buf));
  if (!ext) throw new DlmError('只收 PNG、JPEG、GIF、WebP 的圖');
  return ext;
}

/** Decode and check screenshots before anything is written: [{ data: base64 or data: URL }] or file paths (the CLI). */
export function checkImages(images, { cwd = process.cwd() } = {}) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw new DlmError('images 要是陣列');
  if (images.length > IMAGES_MAX) throw new DlmError(`一次最多 ${IMAGES_MAX} 張圖`);
  return images.map((img) => {
    let buf;
    if (typeof img === 'string') {
      const p = resolve(cwd, img);
      if (!existsSync(p)) throw new DlmError(`找不到圖 ${img}`);
      buf = readFileSync(p);
    } else {
      const raw = typeof img?.data === 'string' ? img.data.replace(/^data:[^;,]*;base64,/, '') : '';
      if (!/^[A-Za-z0-9+/=\s]*$/.test(raw)) throw new DlmError('圖的資料不是 base64');
      buf = Buffer.from(raw, 'base64');
    }
    return { buf, ext: imageExt(buf) };
  });
}

function saveImages(root, id, checked) {
  if (!checked.length) return [];
  const dir = askFilesDir(id);
  ensureDir(join(root, dir));
  return checked.map(({ buf, ext }, i) => {
    const rel = join(dir, `${i + 1}.${ext}`);
    writeFileSync(join(root, rel), buf);
    return rel;
  });
}

/** The content type for a saved screenshot, or null when the path is not one dlm wrote (the page serves only these). */
export function askImageType(rel) {
  if (!/^\.dlm\/ask-files\/q-[a-z0-9]+-[0-9a-f]{6}\/[1-9]\.(png|jpg|gif|webp)$/.test(rel)) return null;
  return IMAGE_TYPES[extname(rel).slice(1)].mime;
}

export function checkQuestion(q, { hasImages = false } = {}) {
  const text = typeof q === 'string' ? q.trim() : '';
  if (!text && hasImages) return '(看這張圖)';
  if (!text) throw new DlmError('問題是空的');
  if (text.length > QUESTION_MAX || text.includes('\0')) throw new DlmError(`問題最多 ${QUESTION_MAX} 字`);
  return text;
}

/** Record a question and answer it in a separate process (the dashboard must keep serving while the model thinks). One at a time. */
export function startAsk(root, question, { images = null, spawnFn = spawn } = {}) {
  const checked = checkImages(images);
  const q = checkQuestion(question, { hasImages: checked.length > 0 });
  if (!criticConfigured(loadConfig(root))) throw new DlmError(notConfigured());
  if (askData(root).some((x) => x.state === 'asking')) throw new DlmError('上一個問題還在回答,等它好了再問');
  const id = newId();
  appendAsk(root, { id, ts: new Date().toISOString(), q, images: saveImages(root, id, checked) });
  const child = spawnFn(process.execPath, [DLM, 'ask', '--id', id, '--root', root], { cwd: root, detached: true, stdio: 'ignore' });
  child.on?.('error', (e) => appendAsk(root, { id, ts: new Date().toISOString(), error: `開不了回答的程式:${e.message}` }));
  child.unref?.();
  return { id };
}

const newId = () => `q-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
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
export function runAsk(root, { id = null, question = null, images = null, call = callAgent } = {}) {
  let entry;
  if (id) {
    entry = askData(root, { limit: Infinity }).find((x) => x.id === id);
    if (!entry) throw new DlmError(`找不到問題 ${id}`);
    if (entry.state !== 'asking') return entry;
  } else {
    const checked = checkImages(images);
    entry = { id: newId(), q: checkQuestion(question, { hasImages: checked.length > 0 }) };
    entry.images = saveImages(root, entry.id, checked);
    appendAsk(root, { id: entry.id, ts: new Date().toISOString(), q: entry.q, images: entry.images });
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
      // Screenshots are files the answerer opens with its Read tool (Claude Code reads images); their paths are in the work order
      envelope: { ref: `ask:${entry.id}`, question: entry.q, ...(entry.images?.length ? { images: entry.images } : {}) },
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
