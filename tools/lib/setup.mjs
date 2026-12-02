// `dlm setup`: interactive guide. Asks one question at a time, uses whatever it detects as the default; at the end writes dlm.config.json, installs hooks, commits, and runs doctor.
// It can also run non-interactively: --yes (all defaults) or --answers file.json ({ questionId: answer }).
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_PATTERNS, brownfieldGates, detectProject } from './brownfield.mjs';
import { DEFAULTS, loadConfig } from './config.mjs';
import { hostHas } from './doctor.mjs';
import { DLM_CLAUDE_HOOKS } from './hooks.mjs';
import { assertNotLegacy } from './legacy.mjs';
import { git } from './git.mjs';
import { existingProjectOff, loadStack, probe } from './stack.mjs';
import { recordSeedFile } from './install.mjs';
import { DlmError, atomicWrite, readJson, run, stableJson, tail, writeJson } from './util.mjs';

/** A template file a stack ships with dlm (stack.json ships): the project's installed copy, else this dlm checkout's. */
function shippedTemplate(root, stack, file) {
  const installed = join(root, 'tools', 'stacks', stack, 'template', file);
  return existsSync(installed) ? installed : join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'stacks', stack, 'template', file);
}

/**
 * Default worker / critic command (Claude Code). Tools that are not allowed are simply denied in headless mode, so Bash is allowed explicitly;
 * the worker is the same OS user as you, so rm -rf / sudo are blocked (what those delete cannot be recovered).
 * The worker builds in a copy with no .git (see sandbox.mjs).
 */
export const CLAUDE_WORKER_DENY = ['Bash(rm -rf *)', 'Bash(rm -fr *)', 'Bash(sudo *)'];
export const CLAUDE_WORKER_CMD = `claude -p --output-format json --permission-mode acceptEdits --allowedTools "Bash" --disallowedTools ${CLAUDE_WORKER_DENY.map((r) => `"${r}"`).join(' ')} < "$DLM_PROMPT"`;
export const CLAUDE_CRITIC_TOOLS = ['Read', 'Grep', 'Glob', 'Bash(git show*)'];
// v4: v3's default granted no tool permissions, so in headless mode the Critic was denied even Read and could not "actually confirm"; changed to read-only tools + running tests.
// v4.11: which test commands it may run is not written here: {test_tools} becomes one Bash(<prefix>*) per verify.rerun_allow (core + stack + gates.commands), see agents.mjs
export const CLAUDE_CRITIC_CMD = `claude -p --output-format json --allowedTools ${CLAUDE_CRITIC_TOOLS.map((t) => `"${t}"`).join(' ')} {test_tools} --disallowedTools "Edit" "Write" "NotebookEdit"`;
export const CLAUDE_VERIFIER_CMD = 'claude -p --model haiku --tools "" --no-session-persistence';
/** The worker_cmd answer meaning "keep the default command of the account's CLI" (the default when the worker already has accounts). */
export const VIA_ACCOUNTS = '(用帳號)';

export function detectEnvironment() {
  return { claude: hostHas('claude') };
}

/** Q&A helper: ask(q) returns the string the user typed (empty string = use the default). */
function asker(ask, log) {
  const choose = async (id, text, choices, def) => {
    // When the key itself is a number (autonomy level 0/1/2), use the key as the number: v3 showed 1) L0 2) L1 3) L2,
    // so "2" in --answers was taken as the 2nd option L1 (seen in a real run), and the on-screen numbers did not match the levels either
    const numeric = choices.every((c) => /^\d+$/.test(c.key));
    const label = (c, i) => (numeric ? c.key : String(i + 1));
    const lines = choices.map((c, i) => `  ${label(c, i)}) ${c.label}${c.key === def ? '(預設)' : ''}${c.note ? ` —— ${c.note}` : ''}`);
    for (;;) {
      const raw = String(await ask({ id, text: `${text}\n${lines.join('\n')}\n選擇 [${numeric ? def : choices.findIndex((c) => c.key === def) + 1}]: `, default: def })).trim();
      if (!raw) return def;
      const hit = numeric ? choices.find((c) => c.key === raw) : (choices[Number(raw) - 1] ?? choices.find((c) => c.key === raw));
      if (hit) return hit.key;
      log(`  看不懂「${raw}」,請輸入 ${numeric ? choices.map((c) => c.key).join('/') : `1–${choices.length}`}`);
    }
  };
  const input = async (id, text, def) => {
    const raw = String(await ask({ id, text: `${text}${def !== undefined && def !== '' ? ` [${def}]` : ''}: `, default: def })).trim();
    return raw || def;
  };
  const yesno = async (id, text, def = true) => {
    const raw = String(await ask({ id, text: `${text} [${def ? 'Y/n' : 'y/N'}]: `, default: def ? 'y' : 'n' })).trim().toLowerCase();
    if (!raw) return def;
    // v4.10.1: answers from --answers / setupProject arrive as JSON booleans, which String() turns into "true" / "false"
    return ['y', 'yes', 'true', '是', '好', '要', 'ok'].includes(raw);
  };
  return { choose, input, yesno };
}

/** Merge dlm's hooks into the project's existing .claude/settings.json (not added twice if already there). Returns whether anything changed. */
export function mergeClaudeHooks(root) {
  return mergeHooks(join(root, '.claude', 'settings.json'), DLM_CLAUDE_HOOKS);
}

/** v4.6: Add dlm's MCP server to the project's .mcp.json (Claude Code's project-level MCP config; left alone if already there). */
export function mergeMcpJson(root) {
  const p = join(root, '.mcp.json');
  const cur = existsSync(p) ? readJson(p) : {};
  cur.mcpServers ??= {};
  // the entry from before 4.8.0 (dp → tools/dp.mjs) would offer the same tools twice
  const legacy = cur.mcpServers.dp && JSON.stringify(cur.mcpServers.dp).includes('tools/dp.mjs');
  if (legacy) delete cur.mcpServers.dp;
  if (cur.mcpServers.dlm && !legacy) return false;
  cur.mcpServers.dlm ??= { command: 'node', args: ['tools/dlm.mjs', 'mcp'] };
  writeJson(p, cur);
  return true;
}

function mergeHooks(p, mine) {
  const cur = existsSync(p) ? readJson(p) : {};
  let changed = false;
  cur.hooks ??= {};
  for (const [event, entries] of Object.entries(mine)) {
    cur.hooks[event] ??= [];
    const already = JSON.stringify(cur.hooks[event]).includes('dlm.mjs\\" hook') || JSON.stringify(cur.hooks[event]).includes('dlm.mjs hook');
    if (!already) { cur.hooks[event].push(...entries); changed = true; }
  }
  if (changed) writeJson(p, cur);
  return changed;
}

export async function setup(root, { ask, detect, project: projectDetect, log = console.log } = {}) {
  assertNotLegacy(root);
  if (!existsSync(join(root, 'tools', 'dlm.mjs')) || !existsSync(join(root, '.dlm-install.json'))) {
    throw new DlmError(`${root} 還沒裝 dlm。先跑:node <dev-loop-mcp>/tools/dlm.mjs init <目錄>(既有專案加 --existing)`);
  }
  const env = detect ?? detectEnvironment();
  const { choose, input, yesno } = asker(ask, log);
  const raw = readJson(join(root, 'dlm.config.json'), {});
  const cur = (() => { try { return loadConfig(root); } catch { return DEFAULTS; } })();
  const written = ['dlm.config.json'];

  log('\n— dlm setup —  按 Enter 用預設值。隨時可以重跑。\n');

  // 0. v4.5: greenfield / brownfield. If existing code is detected, default to brownfield
  const proj = projectDetect ?? detectProject(root);
  const modeDefault = raw.project?.mode ?? proj.suggested_mode;
  const mode = await choose('mode', '這是新專案還是既有專案?', [
    { key: 'greenfield', label: 'Greenfield:從零開始', note: `用 dlm init 裝的技術棧範本(${cur.project?.stack ?? 'none'})` },
    { key: 'brownfield', label: 'Brownfield:既有專案', note: `${proj.code_files} 個程式檔、${proj.test_files} 個測試檔;gate 跑專案自己的測試` },
  ], modeDefault);
  let bfGates = null;
  if (mode === 'brownfield') {
    log(`  偵測到:${proj.language}${proj.test.how ? `,測試用 ${proj.test.how}` : ',沒找到測試指令'}`);
    const npmTest = proj.scripts.includes('test') && !proj.test.cmd;
    const def = raw.gates?.commands?.test ?? proj.test.cmd ?? (npmTest ? 'npm test' : '');
    let testCmd = await input('test_cmd', '專案的測試指令(gate 合併前會在臨時樹跑它)', def);
    while (!testCmd) testCmd = await input('test_cmd', '一定要有測試指令(沒有測試就先寫一個會跑的,例 npm test)', '');
    // v4.13: test folders outside pytest's testpaths, and the project's own lint / type checks. Rerunning setup defaults to what the
    // chain has now (so Enter keeps it); the first run defaults to all of them.
    const prevChain = raw.gates?.chain ?? null;
    const pick = async (id, text, offered) => {
      if (!offered.length) return [];
      const short = (x) => x.name.replace(/^test:/, '');
      const def = (prevChain ? offered.filter((x) => prevChain.includes(x.name)) : offered).map(short).join(',') || 'none';
      const ans = String(await input(id, text, def)).trim();
      if (!ans || /^(none|no|n|否|不要|-)$/i.test(ans)) return [];
      const want = new Set(ans.split(/[\s,]+/).filter(Boolean).map((w) => w.replace(/^test:/, '')));
      const unknown = [...want].filter((w) => !offered.some((x) => short(x) === w));
      if (unknown.length) log(`  沒有這些:${unknown.join(', ')}(可以選:${offered.map(short).join(', ')})`);
      return offered.filter((x) => want.has(short(x)));
    };
    // v4.13: an existing Python project with pytest-bdd step modules can use the stack's accept.py: the merge gate and each node's
    // acceptance then run the step modules bound to a feature (also through paths relative to the module, as pytest-bdd resolves them)
    let accept = null;
    const py3 = (testCmd.match(/^(\S+) -m pytest\b/) ?? [])[1];
    if (proj.language === 'python' && py3 && proj.bdd_steps > 0) {
      const have = existsSync(join(root, 'scripts', 'accept.py'));
      if (have || await yesno('accept', `features/steps 有 ${proj.bdd_steps} 個 pytest-bdd 步驟模組。裝 dlm 的 scripts/accept.py,讓合併 gate 與每個節點的驗收照 feature 跑它們?`, true)) {
        if (!have) {
          atomicWrite(join(root, 'scripts', 'accept.py'), readFileSync(shippedTemplate(root, 'python', 'scripts/accept.py')));
          written.push('scripts/accept.py');
          // and mark it as dlm's in the install manifest, which the setup commit must include (real run: the manifest was left
          // modified, and doctor then said the tick would refuse to run)
          if (recordSeedFile(root, 'scripts/accept.py')) written.push('.dlm-install.json');
        }
        accept = `${py3} scripts/accept.py`;
      }
    }
    if (accept) {
      // accept.py already runs every step module under features/steps: a features/ suite would run the same tests twice
      const dup = (proj.suites ?? []).filter((x) => x.dir === 'features');
      if (dup.length) log('  features/ 的步驟模組由 accept 跑,不另外開 test:features');
      proj.suites = (proj.suites ?? []).filter((x) => x.dir !== 'features');
    }
    if (proj.suites?.length) {
      log(`  pytest 的 testpaths 沒包含、但有測試的資料夾:${proj.suites.map((x) => `${x.dir}/(${x.tests} 個測試檔)`).join('、')}`);
      log('  每個資料夾是自己一個 gate、自己一個 pytest 行程(資料夾裡的 conftest.py 不會跟主套件打架)');
    }
    const suites = await pick('test_suites', '合併前也跑這些資料夾的測試?(逗號分隔;none = 都不跑)', proj.suites ?? []);
    if (proj.checks?.length) log(`  專案自己的檢查:${proj.checks.map((c) => `${c.name}(${c.how})`).join('、')}`);
    const checks = await pick('checks', '合併前也跑這些檢查?(逗號分隔;none = 都不跑;主線上本來就有的錯會記進基線,不擋)', proj.checks ?? []);
    // 'npm test' is the same as running the npm script test, so it still goes through npm run (no separate mapping needed)
    bfGates = brownfieldGates(proj, testCmd === 'npm test' && npmTest ? null : testCmd, { prev: raw.gates ?? null, suites, checks, accept });
  }

  // 0b. v4.12: the main branch. A repo on another branch (git's default master, say) with no `main_branch` branch: ask to use the current one,
  // otherwise every tick refuses to run and doctor's old advice (`git switch main`) fails
  let mainBranch = cur.main_branch;
  const branchExists = (b) => git(root, `rev-parse --verify --quiet 'refs/heads/${b.replace(/'/g, '')}'`, { allowFail: true }).code === 0;
  const head = git(root, 'symbolic-ref --quiet --short HEAD', { allowFail: true });
  const curBranch = head.code === 0 ? head.stdout.trim() : '';
  if (curBranch && curBranch !== mainBranch && !branchExists(mainBranch) && branchExists(curBranch)
    && await yesno('main_branch', `這個 repo 沒有 ${mainBranch} 分支。主線用 ${curBranch}?`, true)) {
    mainBranch = curBranch;
  }

  // 1. Dev AI
  const platform = await choose('platform', '施工用哪個 AI 工具?', [
    { key: 'claude', label: 'Claude Code', note: env.claude ? '已安裝' : '沒找到 claude 指令' },
    { key: 'custom', label: '其他(自己填指令)' },
  ], cur.agents.worker.cmd && cur.platform !== 'claude' ? 'custom' : 'claude');
  // v2's Claude default (acceptEdits only) cannot run any command in headless mode, so treat it as unset and use the new default
  const v2ClaudeDefault = cur.agents.worker.cmd === 'claude -p --output-format json --permission-mode acceptEdits < "$DLM_PROMPT"';
  if (v2ClaudeDefault) log('  你原本的 Claude 指令是 v2 預設(acceptEdits),headless 下 worker 跑不了測試,預設值已換成新的寫法。');
  const keepOld = cur.agents.worker.cmd && cur.platform === platform && !v2ClaudeDefault;
  // v4.7.3: the worker already uses accounts (no cmd of its own, runs the account CLI's default command) -> keep that default. Before, re-running setup always wrote Claude's fixed command,
  // overriding the account default (could not switch CLI, could not pass a model). Seen in a real run: re-running setup just to change the budget turned the worker into custom_cmd
  const pool = cur.agents.worker.accounts ?? [];
  const viaAccounts = !cur.agents.worker.cmd && pool.length > 0;
  const workerDefault = viaAccounts ? VIA_ACCOUNTS
    : platform === 'custom' ? (cur.agents.worker.cmd ?? '') : (keepOld ? cur.agents.worker.cmd : CLAUDE_WORKER_CMD);
  let workerCmd = await input('worker_cmd', viaAccounts
    ? `施工 AI 的啟動指令(現在用帳號 ${pool.join('、')} 的預設指令,按 Enter 維持;要換帳號用 dlm account use worker)`
    : '施工 AI 的啟動指令(不懂就按 Enter)', workerDefault);
  while (!workerCmd) workerCmd = await input('worker_cmd', '一定要有施工指令', '');
  const keepAccounts = viaAccounts && workerCmd === VIA_ACCOUNTS;
  log('  worker 在沒有 .git 的副本裡施工,程式以你的身分在這台電腦上執行(見 docs/dlm/SECURITY.md)。');

  // 2. Verifier
  const verifier = { ...(raw.agents?.verifier ?? {}) };
  if (platform === 'claude') {
    // v4: use Claude's small model with all tools off, as a checker that can only say no
    const curKey = cur.agents.verifier.backend === 'cmd' && cur.agents.verifier.cmd !== CLAUDE_VERIFIER_CMD ? 'keep' : 'haiku';
    const choices = [
      { key: 'haiku', label: '用 Claude Haiku(小模型、不給任何工具;每一棒多幾次很便宜的呼叫)' },
      { key: 'none', label: '不用(有 gherkin 的最後一棒會來問你)' },
      ...(curKey === 'keep' ? [{ key: 'keep', label: '保留現在的設定' }] : []),
    ];
    const pick = await choose('verifier', 'Verifier(小模型,只能說不)要用什麼?', choices, curKey);
    if (pick === 'haiku') Object.assign(verifier, { backend: 'cmd', cmd: CLAUDE_VERIFIER_CMD });
    else if (pick === 'none') Object.assign(verifier, { backend: 'none' });
  } else if (cur.agents.verifier.backend === 'none') {
    log('先不用 Verifier(有 gherkin 的最後一棒會來問你);要用的話在 agents.verifier.cmd 填一個讀 stdin、回 JSON 的指令。');
  }

  // 3. Autonomy, budget, parallelism
  const levels = [
    { key: '0', label: 'L0:每次合併都問我' },
    { key: '1', label: 'L1:機器全過就自動合併,沒把握才問我' },
    { key: '2', label: 'L2:沒把握的先交 Critic(另一個大模型),它也沒把握才問我' },
  ];
  const level = Number(await choose('autonomy', '自治等級?', levels, String(Math.min(cur.autonomy.level, 2))));
  const agents = { ...(raw.agents ?? {}), worker: { ...(raw.agents?.worker ?? {}), ...(keepAccounts ? {} : { cmd: workerCmd }) }, verifier };
  if (level >= 2 && platform !== 'custom') {
    const useCritic = await yesno('critic', '要開 Critic 嗎?(用 Claude 審,會多花一點錢)', true);
    const oldCritic = cur.platform === platform && cur.agents.critic.cmd && cur.agents.critic.cmd !== 'claude -p --output-format json' ? cur.agents.critic.cmd : null;
    agents.critic = { ...(raw.agents?.critic ?? {}), cmd: useCritic ? (oldCritic ?? CLAUDE_CRITIC_CMD) : null };
  }
  const budget = Number(await input('budget', '每天最多花多少美金?', String(cur.budget.daily_usd)));
  const parallel = Number(await input('parallel', '同時最多幾個 worker?', String(cur.caps.parallel)));

  // Write the config (keeping your other settings); restore it if validation fails
  const next = {
    ...raw,
    ...(mainBranch !== cur.main_branch ? { main_branch: mainBranch } : {}),
    project: { ...(raw.project ?? {}), mode, ...(mode === 'brownfield' ? { language: proj.language } : {}) },
    platform: platform === 'custom' ? 'generic' : platform,
    agents,
    autonomy: { ...(raw.autonomy ?? {}), level },
    budget: { ...(raw.budget ?? {}), daily_usd: Number.isFinite(budget) ? budget : cur.budget.daily_usd },
    caps: { ...(raw.caps ?? {}), parallel: Number.isInteger(parallel) && parallel > 0 ? parallel : cur.caps.parallel },
  };
  if (bfGates) {
    // Existing project: the gate runs the project's own tests; stack defaults that need the stack's template (node-ts: cucumber dry-run, stryker)
    // are turned off when the project does not have them (stack.json existing_project_needs)
    next.gates = { ...(raw.gates ?? {}), chain: bfGates.chain, commands: bfGates.commands };
    const off = existingProjectOff(root, loadStack(cur.project?.stack));
    next.verify = {
      ...(raw.verify ?? {}),
      ...('dry_run_cmd' in off ? { dry_run_cmd: null } : {}),
      mutation: { ...(raw.verify?.mutation ?? {}), ...(off.mutation ?? {}) },
    };
    const tests = [...new Set([...(raw.paths?.tests ?? DEFAULTS.paths.tests), ...(TEST_PATTERNS[proj.language] ?? [])])];
    next.paths = { ...(raw.paths ?? {}), tests };
    // v4.12: an existing Python project uses the python stack (it is never detected, see stacks/python), with its own virtualenv as the
    // dependency folder (linked into every copy, fingerprinted) or none. The stack's .venv offer is for its template, so it is switched off;
    // the gate commands above still win over the stack's (they run the project's own tests).
    if (proj.language === 'python' && (!raw.project?.stack || raw.project.stack === 'python')) {
      next.project = { ...next.project, stack: 'python' };
      next.deps = { ...(raw.deps ?? {}), dirs: proj.venv ? [proj.venv] : [], setup: null };
      log(proj.venv ? `  Python 依賴:${proj.venv}/(每個副本裡都是 symlink,施工前後比對指紋)` : '  沒找到 virtualenv(.venv / venv / env):測試用系統的 python3 跑');
    }
  }
  const before = existsSync(join(root, 'dlm.config.json')) ? readFileSync(join(root, 'dlm.config.json'), 'utf8') : null;
  writeJson(join(root, 'dlm.config.json'), next);
  try {
    loadConfig(root);
  } catch (e) {
    if (before !== null) atomicWrite(join(root, 'dlm.config.json'), before);
    throw new DlmError(`產生的設定不合法,已還原:${e.message}`);
  }

  // 4. hooks
  if (next.platform === 'claude') {
    if (mergeClaudeHooks(root)) { written.push('.claude/settings.json'); log('✓ 已把 dlm 的 hooks 加進 .claude/settings.json(你原本的設定都還在)'); }
    // v4.7: MCP is installed once per machine (dlm mcp install), no longer written into each project's .mcp.json
    log('提示:要讓 Claude Code 直接呼叫 dlm(所有專案共用一個 MCP),跑一次 node tools/dlm.mjs mcp install');
  } else {
    log(`提醒:${next.platform} 沒有 hooks。Front 轉達的決定照樣記錄,只是不會附上你原話的簽章。`);
  }

  // 5. Dependencies: the merge gate runs tests, and without the dependency folder everything would be red.
  // v4.12: what to install comes from the stack (deps.setup; node-ts = npm install, python = a .venv from requirements-dev.txt), read from the config
  // just written. The answer id stays npm_install so existing answers files keep working.
  const depSetup = loadConfig(root).deps?.setup ?? null;
  if (depSetup && probe(root, depSetup.when) && !existsSync(join(root, depSetup.dir))
    && await yesno('npm_install', `還沒裝依賴(合併前的測試要用)。現在 ${depSetup.label}?(要下載,幾分鐘)`, true)) {
    log(`  ${depSetup.label} 中…`);
    let r = run(depSetup.cmd, { cwd: root, timeoutMs: 30 * 60000 });
    if (r.code !== 0 && depSetup.retry) {
      // node-ts: npm 10 crashes on the optional peer dependencies of some packages (Cannot read properties of null (reading 'edgesOut')),
      // the stack's retry is compatibility mode
      log(`  ${depSetup.label} 失敗(${tail(r.stderr || r.stdout, 200).trim().split('\n').pop()}),改用 ${depSetup.retry} 再試一次…`);
      r = run(depSetup.retry, { cwd: root, timeoutMs: 30 * 60000 });
    }
    log(r.code === 0 ? '  ✓ 依賴裝好了' : `  ✗ ${depSetup.label} 失敗(exit ${r.code}):${tail(r.stderr || r.stdout, 300)}\n    之後自己跑一次:${depSetup.retry ?? depSetup.cmd}`);
    if (r.code === 0) for (const f of depSetup.commit_files ?? []) if (existsSync(join(root, f))) written.push(f);
  }

  // 6. commit (tick refuses to run when the root has uncommitted changes)
  let committed = false;
  if (await yesno('commit', `把設定 commit 起來?(${written.join('、')})`, true)) {
    git(root, `add -- ${written.map((f) => `'${f}'`).join(' ')}`);
    if (git(root, 'diff --cached --quiet', { allowFail: true }).code !== 0) {
      const r = git(root, 'commit --quiet -m "dlm setup"', { allowFail: true });
      if (r.code !== 0) git(root, '-c user.name=dlm -c user.email=dlm@localhost commit --quiet -m "dlm setup"');
      committed = true;
    }
  }
  if (mode === 'brownfield') log('\n既有專案的下一步:跑 `node tools/dlm.mjs onboard`(記下測試基線、產生 docs/AS-IS.md 草稿與 ROADMAP v0),再請 Front 照 brownfield-onboard 補完現況。');
  log(`\n✓ 設定寫好了:${stableJson({ mode, platform: next.platform, verifier: verifier.backend === 'cmd' ? (verifier.cmd === CLAUDE_VERIFIER_CMD ? 'claude-haiku' : 'cmd') : 'none', autonomy: `L${level}` }).replace(/\n\s*/g, ' ')}`);
  return { config: next, written, committed };
}
