// Install and upgrade go through one pipeline (replacing v1's two: npx init + sync-gates.sh).
// Ownership is decided by the sha in .dlm-install.json:
//   does not exist -> create; exists and sha equals the last install -> may overwrite; exists but was modified -> conflict.
// If there is even one conflict, no file in the batch is written. Seed-only files (the user's project content) are created only the first time and never overwritten after that.
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectProject } from './brownfield.mjs';
import { loadDag } from './dag.mjs';
import { LEGACY, finishMigration, lockForMigration, migrateProject, migrationBlocker, migrationPlan } from './legacy.mjs';
import { readEvents } from './ledger.mjs';
import { RENDERED_NAMES, renderAll, renderedPaths, writeRendered } from './render.mjs';
import { replay } from './state.mjs';
import { DlmError, atomicWrite, listFiles, matchAny, readJson, run, runArgv, sha256, tryLock, writeJson } from './util.mjs';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const MANIFEST = '.dlm-install.json';

function readVersion() {
  return readFileSync(join(REPO_ROOT, 'VERSION'), 'utf8').trim();
}

/**
 * v4.11: the core payload names no language or framework. A stack's template (stacks/<name>/template/**: node-ts = package.json, tsconfig,
 * vitest / cucumber / stryker configs, scripts/*.ts, features/steps/*.ts) is installed at the project root only for a new project (profile full):
 * an existing project keeps its own toolchain (v4.5: a Python project would get an extra package.json and a pile of .ts gate scripts that only make the gate run the wrong things).
 * Every stack's declaration (stack.json, rules.md, checks.mjs) is installed under tools/stacks/, like the rest of tools/.
 */
export const DEFAULT_STACK = 'node-ts';

/**
 * v4.13: mark a file dlm created after the install (dlm setup writing a stack's shipped file) as dlm's in .dlm-install.json seed_files:
 * it is the project's from then on (upgrade does not touch it) but is not counted as existing code.
 */
export function recordSeedFile(target, file) {
  const p = join(resolve(target), MANIFEST);
  const m = readJson(p, null);
  if (!m) return false;
  writeJson(p, { ...m, seed_files: [...new Set([...(m.seed_files ?? []), file])].sort() });
  return true;
}

/** Returns [{ dest, content(Buffer), seed }]. With profile = 'existing' it does not include the stack template. */
export function plannedFiles(name, { profile = 'full', stack = DEFAULT_STACK } = {}) {
  const payload = join(REPO_ROOT, 'payload');
  // v4.13: the copy of dlm inside a project (tools/dlm.mjs) has no payload to install from (real run: `node tools/dlm.mjs upgrade`
  // in a project printed an ENOENT stack trace)
  if (!existsSync(payload)) {
    throw new DlmError('這是專案裡的 dlm(tools/dlm.mjs),沒有可以安裝的檔。用 dev-loop-mcp 的:node <dev-loop-mcp>/tools/dlm.mjs init / upgrade,或 MCP 的 dlm_upgrade_project');
  }
  const seedGlobs = readFileSync(join(payload, '.dlm-seed-only'), 'utf8').split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
  const out = [];
  const add = (dir, f, dest) => {
    let content = readFileSync(join(dir, f));
    const seed = matchAny(f, seedGlobs);
    if (seed && name && /\.(md|json|toml)$/.test(dest)) content = Buffer.from(content.toString('utf8').replaceAll('{{PROJECT_NAME}}', name));
    out.push({ dest, content, seed });
  };
  for (const f of listFiles(payload)) {
    if (f === '.dlm-seed-only') continue;
    add(payload, f, f === 'gitignore' ? '.gitignore' : f);
  }
  const stacks = join(REPO_ROOT, 'stacks');
  if (profile === 'full' && stack !== 'none') {
    const tpl = join(stacks, stack, 'template');
    if (!existsSync(tpl)) throw new DlmError(`沒有技術棧 ${stack} 的範本(stacks/${stack}/template)`);
    for (const f of listFiles(tpl)) add(tpl, f, f);
  }
  for (const f of listFiles(stacks)) {
    // v4.13: a stack can ship some template files with dlm itself (stack.json ships), for dlm setup to offer to an existing project
    // (python: scripts/accept.py for a project with pytest-bdd steps). The rest of the template is only for new projects.
    const t = f.match(/^([^/]+)\/template\/(.+)$/);
    if (t && !(readJson(join(stacks, t[1], 'stack.json'), {}).ships ?? []).includes(t[2])) continue;
    out.push({ dest: `tools/stacks/${f}`, content: readFileSync(join(stacks, f)), seed: false });
  }
  for (const f of listFiles(join(REPO_ROOT, 'tools'))) {
    // tools/dp.mjs only forwards to dlm.mjs for setups from before 4.8.0; a new project has nothing that calls it
    if (f === 'dp.mjs') continue;
    out.push({ dest: `tools/${f}`, content: readFileSync(join(REPO_ROOT, 'tools', f)), seed: false });
  }
  return out;
}

/**
 * v4.13: a slash command dlm installs (.claude/commands/<name>.md) whose name the project already uses for its own command
 * goes in as dlm-<name>.md instead of stopping the whole install (real run: a Python project had its own /decide). The move is
 * recorded in .dlm-install.json (relocated) and upgrade keeps it. Only commands move: other managed files are dlm's code and
 * rules, and a project file with the same path is still a conflict.
 */
const RELOCATABLE = /^\.claude\/commands\/([^/]+\.md)$/;
const relocatedDest = (dest) => dest.replace(RELOCATABLE, '.claude/commands/dlm-$1');

/** Apply the moves an earlier install recorded, so upgrade plans the files where they actually are. */
function applyRelocations(files, relocated = {}) {
  return files.map((f) => (relocated[f.dest] ? { ...f, dest: relocated[f.dest], from: f.dest } : f));
}

function plan(target, files, manifest, { relocate = false } = {}) {
  const actions = [];
  const conflicts = [];
  const decide = (f, dest) => {
    const p = join(target, dest);
    const newSha = sha256(f.content);
    if (!existsSync(p)) return { op: 'create', sha: newSha };
    const cur = sha256(readFileSync(p));
    if (f.seed) return { op: 'keep', sha: cur };
    if (cur === newSha) return { op: 'same', sha: newSha };
    if (manifest?.files?.[dest] === cur) return { op: 'update', sha: newSha };
    return null;
  };
  for (const f of files) {
    const d = decide(f, f.dest);
    if (d) { actions.push({ ...f, ...d }); continue; }
    // a command dlm installed earlier and the user then changed is a conflict, not a reason to install a second copy
    if (relocate && RELOCATABLE.test(f.dest) && !(f.dest in (manifest?.files ?? {}))) {
      const dest = relocatedDest(f.dest);
      const moved = decide(f, dest);
      if (moved) { actions.push({ ...f, dest, from: f.dest, ...moved }); continue; }
      conflicts.push(`${f.dest}(你的專案已有同名指令,改裝成 ${dest} 也撞名)`);
      continue;
    }
    conflicts.push(`${f.dest}(你改過,或不是 dlm 裝的)`);
  }
  const removals = [];
  if (manifest) {
    const planned = new Set(actions.map((a) => a.dest).concat(files.map((f) => f.dest)));
    for (const [dest, sha] of Object.entries(manifest.files)) {
      if (planned.has(dest) || !existsSync(join(target, dest))) continue;
      if (sha256(readFileSync(join(target, dest))) === sha) removals.push(dest);
      else conflicts.push(`${dest}(新版已移除,但你改過)`);
    }
  }
  return { actions, conflicts, removals };
}

/**
 * seed_files (v4.12): the seed-only files dlm created (not the user's own files it kept). They are the project's from then on, but
 * detectProject must not count them as existing code (a fresh python project has src/test_layout.py and was taken for brownfield).
 * upgrade keeps the list of the previous install.
 */
function write(target, actions, removals, profile = 'full', stack = DEFAULT_STACK, prevSeeds = []) {
  for (const a of actions) if (a.op === 'create' || a.op === 'update') atomicWrite(join(target, a.dest), a.content);
  for (const r of removals) unlinkSync(join(target, r));
  const files = {};
  for (const a of actions) if (!a.seed) files[a.dest] = a.sha;
  const relocated = Object.fromEntries(actions.filter((a) => a.from).map((a) => [a.from, a.dest]).sort());
  const seeds = [...new Set([...prevSeeds, ...actions.filter((a) => a.seed && a.op === 'create').map((a) => a.dest)])]
    .filter((f) => existsSync(join(target, f))).sort();
  writeJson(join(target, MANIFEST), {
    version: readVersion(), ...(profile !== 'full' ? { profile } : {}), ...(profile === 'full' ? { stack } : {}), files,
    // v4.13: always written (even empty), so detectProject knows this manifest lists every file dlm wrote
    seed_files: seeds,
    ...(Object.keys(relocated).length ? { relocated } : {}),
  });
}

/**
 * Lines dlm needs in .gitignore (an existing project's own .gitignore is not overwritten by the template; missing lines are appended at the end).
 * v4.12: extra = the stack's own lines (stack.json gitignore, e.g. python's .venv/ and __pycache__/), for a new project.
 */
const DLM_IGNORES = ['.dlm/', '*.tmp-*'];
function ensureIgnores(dir, extra = []) {
  const p = join(dir, '.gitignore');
  const cur = existsSync(p) ? readFileSync(p, 'utf8') : '';
  const have = new Set(cur.split('\n').map((l) => l.trim()));
  const missing = [...new Set([...DLM_IGNORES, ...extra])].filter((l) => !have.has(l));
  if (!missing.length) return false;
  atomicWrite(p, `${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}# dlm(dev-loop-mcp)\n${missing.join('\n')}\n`);
  return true;
}


/**
 * Commit dlm's files: the ones written this time, plus the ones dlm plans that are not yet in git (install manifest, generated files and .gitignore count too).
 * Commit only these paths (git commit -- <paths>), without touching anything else the user has staged. Skipped if this is not a git repo.
 * v4.7.3 real run: after installing dlm into an existing project (already in git), tools/, AGENTS.md and .claude/ were not in git; the full gate before merge, in a temp tree of main + branch,
 * ran node tools/dlm.mjs check and could not find dlm, so the dev leg was red every time and blocked after three.
 */
export function commitDlmFiles(dir, message, { touched = [], profile = 'full', stack = DEFAULT_STACK, skip = new Set() } = {}) {
  if (!existsSync(join(dir, '.git'))) return null;
  const g = (args) => runArgv('git', args, { cwd: dir });
  const tracked = new Set(g(['ls-files', '-z']).stdout.split('\0').filter(Boolean));
  const relocated = readJson(join(dir, MANIFEST), {})?.relocated ?? {};
  const planned = [...applyRelocations(plannedFiles(null, { profile, stack }), relocated).map((f) => f.dest), MANIFEST, ...renderedPaths(dir), '.gitignore'];
  const paths = [...new Set([...touched, ...planned.filter((f) => existsSync(join(dir, f)) && !tracked.has(f))])]
    .filter((f) => !skip.has(f) && (existsSync(join(dir, f)) || tracked.has(f)));
  if (!paths.length) return null;
  g(['add', '-A', '--', ...paths]);
  if (g(['diff', '--cached', '--quiet', '--', ...paths]).code === 0) return null;
  const r = g(['-c', 'user.name=dlm', '-c', 'user.email=dlm@localhost', 'commit', '--quiet', '-m', message, '--', ...paths]);
  if (r.code !== 0) throw new DlmError(`commit dlm 的檔失敗:${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return g(['rev-parse', 'HEAD']).stdout.trim();
}

/** v4.13: the generated files the project already has (its own STATUS.md, standalone.json ...). With any of them, dlm renders into GENERATED_DIR. */
export const GENERATED_DIR = 'docs/dlm';
const ownGeneratedFiles = (dir) => RENDERED_NAMES.filter((n) => existsSync(join(dir, n)));

/**
 * What `init` would do, without writing anything (v4.13 `dlm init --existing --dry-run`): the files it creates, the project files it
 * keeps, the commands it installs under another name, where the generated files go, and the conflicts that would stop it.
 */
export function initPlan(target, { name, existing = false, stack = DEFAULT_STACK } = {}) {
  const dir = resolve(target);
  const entries = existsSync(dir) ? readdirSync(dir).filter((e) => e !== '.git') : [];
  if (entries.length && !existing) throw new DlmError(`${dir} 不是空目錄。既有專案請加 --existing(只補缺的檔,衝突就一個都不寫)`);
  if (existsSync(join(dir, MANIFEST))) throw new DlmError(`${dir} 已經裝過 dlm,請用 dlm upgrade`);
  if (existsSync(join(dir, LEGACY.manifest))) throw new DlmError(`${dir} 已經裝過舊版 dp(4.8.0 以前),請用 dlm upgrade(會順便改成 dlm 的檔名)`);
  // Existing project that already has code: do not install the template's TS toolchain (the gate runs the project's own tests instead; see Brownfield in dlm setup)
  const profile = existing && entries.length && detectProject(dir).code_files > 0 ? 'existing' : 'full';
  const { actions, conflicts } = plan(dir, plannedFiles(name ?? 'my-project', { profile, stack }), null, { relocate: existing });
  const own = existing ? ownGeneratedFiles(dir) : [];
  return {
    dir, profile, actions, conflicts,
    created: actions.filter((a) => a.op === 'create').map((a) => a.dest),
    kept: actions.filter((a) => a.op === 'keep').map((a) => a.dest),
    relocated: actions.filter((a) => a.from).map((a) => ({ from: a.from, to: a.dest })),
    generated_dir: own.length ? GENERATED_DIR : '',
    own_generated: own,
  };
}

export function init(target, { name, existing = false, commit = true, stack = DEFAULT_STACK } = {}) {
  const p = initPlan(target, { name, existing, stack });
  const { dir, profile, actions, conflicts } = p;
  if (conflicts.length) throw new DlmError(`有 ${conflicts.length} 個同名檔內容不同,一個都沒寫:\n  - ${conflicts.join('\n  - ')}\n先看會發生什麼:dlm init <dir> --existing --dry-run`);
  write(dir, actions, [], profile, stack);
  // v4.11: a new project records its stack (an existing project's is detected, or set by dlm setup)
  let stackIgnores = false;
  if (profile === 'full') {
    const cfgPath = join(dir, 'dlm.config.json');
    const raw = readJson(cfgPath, {});
    // v4.12: and that it is new (greenfield), so `dlm setup` does not guess from the template's own files
    if (!raw.project?.stack || !raw.project?.mode) {
      writeJson(cfgPath, { ...raw, project: { ...(raw.project ?? {}), stack: raw.project?.stack ?? stack, mode: raw.project?.mode ?? 'greenfield' } });
    }
    // v4.12: the stack's .gitignore lines (python: .venv/, __pycache__/, .pytest_cache/) go in before the first commit
    const lines = stack === 'none' ? [] : (readJson(join(REPO_ROOT, 'stacks', stack, 'stack.json'), {}).gitignore ?? []);
    if (lines.length) stackIgnores = ensureIgnores(dir, lines);
  }
  // v4.13: the project has its own STATUS.md / DECISIONS.md / standalone.json: dlm's generated files go to docs/dlm, never over them
  if (p.generated_dir) {
    const cfgPath = join(dir, 'dlm.config.json');
    const raw = readJson(cfgPath, {});
    writeJson(cfgPath, { ...raw, paths: { ...(raw.paths ?? {}), generated_dir: p.generated_dir } });
  }
  const dag = loadDag(dir);
  const events = readEvents(dir);
  writeRendered(dir, renderAll(dir, dag, replay(events, dag), events));
  let git = 'existing';
  let committed = null;
  if (!existsSync(join(dir, '.git'))) {
    run('git init --quiet -b main', { cwd: dir });
    run('git add -A && git -c user.name=dlm -c user.email=dlm@localhost commit --quiet -m "dlm init"', { cwd: dir });
    git = 'initialized';
  } else {
    // v4.7.3: a project already in git used to commit nothing (see commitDlmFiles). Add .dlm/ to .gitignore, otherwise dlm's whole working directory shows up in git status
    const ignores = ensureIgnores(dir) || stackIgnores;
    const created = actions.filter((a) => a.op === 'create').map((a) => a.dest);
    if (commit) {
      committed = commitDlmFiles(dir, 'dlm init --existing', {
        touched: [...created, MANIFEST, ...renderedPaths(dir), ...(p.generated_dir ? ['dlm.config.json'] : []), ...(ignores ? ['.gitignore'] : [])], profile, stack,
      });
    }
  }
  return {
    profile,
    ...(profile === 'full' ? { stack } : {}),
    created: actions.filter((a) => a.op === 'create').map((a) => a.dest),
    kept: actions.filter((a) => a.op === 'keep').map((a) => a.dest),
    relocated: p.relocated,
    generated_dir: p.generated_dir,
    own_generated: p.own_generated,
    git,
    committed,
  };
}

/**
 * Upgrade the files dlm manages. v4.7.3: after writing, commit dlm's files (commitDlmFiles). Before, they stayed in the working directory, and the tick refused to run when it saw uncommitted changes;
 * an AI upgrading through MCP has no git, so it could only ask the user to commit in a terminal (seen in a real run). commit=false skips the commit.
 */
export function upgrade(target, { dryRun = false, commit = true } = {}) {
  const dir = resolve(target);
  // 4.8.0 renamed dp to dlm: an old project only has .dp-install.json. It is upgraded and renamed in the same commit.
  const legacy = !existsSync(join(dir, MANIFEST)) && existsSync(join(dir, LEGACY.manifest));
  const manifest = readJson(join(dir, legacy ? LEGACY.manifest : MANIFEST), null);
  if (!manifest) throw new DlmError(`${dir} 沒有 ${MANIFEST};不是 dlm 裝的專案,請先 dlm init --existing`);
  const profile = manifest.profile ?? 'full';
  // installs from before 4.11 had only the node-ts template
  const stack = manifest.stack ?? DEFAULT_STACK;
  let { actions, conflicts, removals } = plan(dir, applyRelocations(plannedFiles(null, { profile, stack }), manifest.relocated), manifest, { relocate: true });
  if (conflicts.length) throw new DlmError(`升級衝突 ${conflicts.length} 個,一個檔都沒寫:\n  - ${conflicts.join('\n  - ')}\n把你的改動移到別的檔(或還原),再重跑`);
  const blockerNow = () => migrationBlocker(dir, [...replay(readEvents(dir), loadDag(dir)).dispatches.values()]);
  const summarize = () => ({
    from: manifest.version, to: readVersion(),
    update: actions.filter((a) => a.op === 'update').map((a) => a.dest),
    create: actions.filter((a) => a.op === 'create').map((a) => a.dest),
    relocated: actions.filter((a) => a.from && a.op === 'create').map((a) => ({ from: a.from, to: a.dest })),
    remove: removals,
  });
  if (dryRun) {
    if (!legacy) return summarize();
    // the old config is renamed into place, not created from the template
    const s = summarize();
    const blocked = blockerNow();
    return { ...s, create: s.create.filter((f) => f !== 'dlm.config.json'), migrate: migrationPlan(dir), ...(blocked ? { blocked } : {}) };
  }
  if (!legacy) return finishUpgrade(dir, { actions, removals, profile, stack, commit, summary: summarize(), prevSeeds: manifest.seed_files ?? [] });

  const refuse = (why) => new DlmError(`這是 4.8.0 以前(dp)的專案,升級時要把 .dp/ 搬成 .dlm/:${why}`);
  const early = blockerNow();
  if (early) throw refuse(early);
  // hold tick.lock from here on: a tick started now would write into .dp/ while it moves
  const release = lockForMigration(dir);
  if (!release) throw refuse('有一次 tick 正在跑,等它結束再升級');
  try {
    const late = blockerNow(); // a worker may have been launched between the first check and the lock
    if (late && !/tick 正在跑/.test(late)) throw refuse(late);
    // seed-only files (config, package.json, hooks) are the user's: rename and rewrite them in place, then plan again,
    // so the new layout counts as existing and nothing of theirs is replaced by the template
    const { touched, warnings } = migrateProject(dir);
    ({ actions, conflicts, removals } = plan(dir, applyRelocations(plannedFiles(null, { profile, stack }), manifest.relocated), manifest, { relocate: true }));
    if (conflicts.length) throw new DlmError(`改名之後出現衝突(不應該發生):\n  - ${conflicts.join('\n  - ')}`);
    return finishUpgrade(dir, { actions, removals, profile, stack, commit, summary: summarize(), legacy: { touched, warnings } });
  } finally {
    release();
  }
}

function finishUpgrade(dir, { actions, removals, profile, stack, commit, summary, legacy = null, prevSeeds = [] }) {
  write(dir, actions, removals, profile, stack, prevSeeds);
  // STATUS.md and the other generated files come from the old version's templates (dp's wording, for one);
  // `dlm check` compares them with what this version renders and would fail until the next tick.
  // v4.13 real run: upgrading while the background loop was mid-tick committed the generated files the tick had just
  // re-rendered (ledger seq 117) next to the ledger of the last tick commit (seq 115); every merge gate after that ran
  // `dlm check` in main + branch and failed on it. So render and commit them together with the ledger, under tick.lock;
  // when a tick holds the lock (a dp migration already holds it), leave both to that tick's own commit.
  const release = legacy ? () => {} : tryLock(join(dir, '.dlm', 'tick.lock'));
  const withState = !!release && existsSync(join(dir, 'dag.json'));
  try {
    if (withState) {
      const dag = loadDag(dir);
      const events = readEvents(dir);
      writeRendered(dir, renderAll(dir, dag, replay(events, dag), events));
    }
    return commitUpgrade(dir, { profile, stack, commit, summary, legacy, withState, tickBusy: !release });
  } finally {
    if (release) release();
  }
}

function commitUpgrade(dir, { profile, stack, commit, summary, legacy, withState, tickBusy }) {
  const migrated = [];
  if (legacy) {
    migrated.push(...legacy.touched, ...finishMigration(dir));
    if (ensureIgnores(dir)) migrated.push('.gitignore');
    summary.migrated = [...new Set(migrated)];
    if (legacy.warnings.length) summary.warnings = legacy.warnings;
    summary.note = '已從 dp 改名成 dlm。重開 Claude Code 才會用新的 hooks(重開前的 session 還在呼叫 tools/dp.mjs,它現在只轉給 tools/dlm.mjs,重開後可以刪);'
      + '這台電腦的 MCP 也要從 dev-loop-mcp 重裝一次(dlm mcp install)';
  }
  // Also commit the dlm files that are not yet in git (for projects installed into an existing project before 4.7.3, tools/ etc. were never committed; dlm doctor points here)
  const message = legacy ? `dlm upgrade ${summary.from} → ${summary.to} (rename dp → dlm)` : `dlm upgrade ${summary.from} → ${summary.to}`;
  const state = withState ? ['ledger', 'dag.json', ...renderedPaths(dir)] : [];
  const skip = new Set(withState ? [] : renderedPaths(dir));
  summary.commit = commit ? commitDlmFiles(dir, message, { touched: [...summary.update, ...summary.create, ...summary.remove, MANIFEST, ...state, ...migrated], profile, stack, skip }) : null;
  if (tickBusy) {
    summary.note = [summary.note, '背景迴圈正在跑一輪 tick:STATUS.md 等產生檔留給那一輪自己 commit(跟帳本一起),背景迴圈下一輪會換成新版的程式'].filter(Boolean).join(';');
  }
  return summary;
}
