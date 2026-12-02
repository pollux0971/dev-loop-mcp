// v4.5 existing project (brownfield): detect language and test command, test baseline, AS-IS draft, default characterize paths.
// Does not import external code (the v4.0 intake import was removed); it only handles "keep developing inside this repo".
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { git, headSha, removeWorktree } from './git.mjs';
import { depDirs } from './config.mjs';
import { linkDeps, sandboxExec } from './sandbox.mjs';
import { renderedPaths } from './render.mjs';
import { atomicWrite, listFiles, matchAny, readJson, tail, writeJson } from './util.mjs';

export const BASELINE = 'docs/dlm-baseline.json';
export const ASIS = 'docs/AS-IS.md';

// Things dlm installed itself (not counted as "existing code"). Installs from before 4.12 did not record which seed files dlm created,
// so for them whole folders a template fills (features/, scripts/, contracts/ ...) are skipped by glob.
const DLM_PATHS = [
  'tools/**', 'ledger/**', 'prompts/**', '.claude/**', 'docs/dlm/**', 'docs/adr/**', 'docs/integration/**', 'contracts/**',
  'features/**', 'scripts/**', 'dag.json', 'dlm.config.json', 'STATUS.md', 'DECISIONS.md', 'standalone.json', 'AGENTS.md',
  'AUTONOMY.md', 'CLAUDE.md', '.dlm-install.json', '.gitignore', 'package.json', 'package-lock.json', 'tsconfig.json',
  'vitest*.config.*', 'cucumber.js', 'stryker.config.json', 'docs/ROADMAP.md', 'docs/AS-IS.md', BASELINE,
];
// v4.13: when the install manifest lists every file dlm wrote (managed files + the seed files it created), only dlm's state and
// generated files are skipped by name. The project's own features/steps, scripts/ and contracts/ are its code (real run: a Python
// project's step definitions under features/steps were missing from the code count and the AS-IS draft).
const DLM_STATE_PATHS = ['ledger/**', 'dag.json', 'dlm.config.json', '.dlm-install.json', 'docs/dlm/**', 'docs/ROADMAP.md', 'docs/AS-IS.md', BASELINE];
const SKIP_DIRS = ['.git', 'node_modules', '.dlm', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', 'coverage', 'reports'];
const CODE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.kt', '.rb', '.php', '.cs', '.c', '.cc', '.cpp', '.h', '.swift']);

/** Test file conventions per language (defaults for paths.tests and node.tests). */
export const TEST_PATTERNS = {
  node: ['**/*.test.*', '**/*.spec.*'],
  python: ['**/test_*.py', '**/*_test.py', 'tests/**/*.py'],
  go: ['**/*_test.go'],
  rust: ['tests/**/*.rs'],
  other: [],
};

/** v4.12: folders that may hold a Python virtualenv, in the order they are tried. One counts only if it has bin/python. */
export const VENV_DIRS = ['.venv', 'venv', 'env'];

/** The project's virtualenv folder name (top level), or null. */
export function findVenv(root) {
  return VENV_DIRS.find((d) => existsSync(join(root, d, 'bin', 'python'))) ?? null;
}

function projectFiles(root) {
  const venv = findVenv(root);
  // v4.12: and every file dlm installed itself (.dlm-install.json: managed files and the seed-only files it created, e.g. a stack's
  // src/test_layout.py), so a fresh project from a stack template is not counted as existing code
  const manifest = readJson(join(root, '.dlm-install.json'), null);
  const installed = new Set([...Object.keys(manifest?.files ?? {}), ...(manifest?.seed_files ?? [])]);
  // before the install (no manifest) nothing is dlm's yet; an old manifest without seed_files falls back to the folder globs
  const owned = !manifest ? DLM_STATE_PATHS : Array.isArray(manifest.seed_files) ? [...DLM_STATE_PATHS, ...renderedPaths(root)] : DLM_PATHS;
  return listFiles(root, { skip: venv ? [...SKIP_DIRS, venv] : SKIP_DIRS }).filter((f) => !matchAny(f, owned) && !installed.has(f));
}

function packageJson(root) {
  return readJson(join(root, 'package.json'), null);
}

/** npm's default test script (made by `npm init`) does not count as having tests. */
function realNpmTest(pkg) {
  const t = pkg?.scripts?.test;
  return !!t && !/no test specified/.test(t);
}

/**
 * Look at what the project is like: language, test command, number of code files, suggested mode.
 * test.cmd = null means use the npm script `test` (the gate still runs npm run test).
 */
export function detectProject(root) {
  const files = projectFiles(root);
  const code = files.filter((f) => CODE_EXT.has(extname(f)));
  const count = (exts) => code.filter((f) => exts.includes(extname(f))).length;
  const pkg = packageJson(root);
  const has = (f) => existsSync(join(root, f));
  const read = (f) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return ''; } };
  let language = 'other';
  let test = { cmd: null, how: null };
  let venv = null;
  const py = count(['.py']);
  const js = count(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
  if (has('go.mod')) {
    language = 'go';
    test = { cmd: 'go test ./...', how: 'go.mod' };
  } else if (has('Cargo.toml')) {
    language = 'rust';
    test = { cmd: 'cargo test', how: 'Cargo.toml' };
  } else if (py > js || has('pyproject.toml') || has('setup.py') || has('requirements.txt')) {
    language = 'python';
    // v4.12: an existing virtualenv runs the tests (the system python3 usually has neither pytest nor the project's packages)
    venv = findVenv(root);
    const py3 = venv ? `${venv}/bin/python` : 'python3';
    const pytest = has('pytest.ini') || has('conftest.py') || /\[tool\.pytest/.test(read('pyproject.toml')) || /\[tool:pytest\]/.test(read('setup.cfg'))
      || /^pytest\b/m.test(read('requirements.txt')) || /^pytest\b/m.test(read('requirements-dev.txt'));
    const inVenv = venv ? `(用 ${venv}/ 的 Python)` : '';
    test = pytest
      ? { cmd: `${py3} -m pytest -q`, how: `pytest 設定${inVenv}` }
      : { cmd: `${py3} -m unittest discover -s ${has('tests') ? 'tests' : '.'} -t .`, how: `沒有 pytest 設定,用標準庫 unittest${inVenv}` };
  } else if (pkg || js) {
    language = 'node';
    test = realNpmTest(pkg) ? { cmd: null, how: 'package.json 的 test script' } : { cmd: null, how: null };
  }
  if (!test.how && has('Makefile') && /^test:/m.test(read('Makefile'))) test = { cmd: 'make test', how: 'Makefile 的 test' };
  const tests = files.filter((f) => matchAny(f, TEST_PATTERNS[language] ?? []));
  const isPytest = /-m pytest\b/.test(test.cmd ?? '');
  return {
    language,
    test,
    code_files: code.length,
    test_files: tests.length,
    suggested_mode: code.length ? 'brownfield' : 'greenfield',
    scripts: Object.keys(pkg?.scripts ?? {}),
    venv,
    suites: isPytest ? extraPytestSuites(root, files, test.cmd) : [],
    // v4.13: pytest-bdd step modules under features/steps (they bind .feature files): the stack's accept.py can run them per feature
    bdd_steps: language === 'python' ? files.filter((f) => f.startsWith('features/steps/') && f.endsWith('.py')
      && /pytest_bdd/.test(read(f)) && /\.feature["']/.test(read(f))).length : 0,
    checks: projectChecks(root, { language, venv, scripts: Object.keys(pkg?.scripts ?? {}) }),
  };
}

/**
 * v4.13: pytest's testpaths (pyproject.toml [tool.pytest.ini_options], pytest.ini, setup.cfg [tool:pytest]), or null when none is set.
 * Only the plain forms are read: a TOML array of strings, or an ini value of space-separated paths.
 */
export function pytestTestpaths(root) {
  const read = (f) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return ''; } };
  const section = (text, header) => {
    const i = text.indexOf(header);
    if (i < 0) return '';
    const rest = text.slice(i + header.length);
    const next = rest.search(/^\[/m);
    return next < 0 ? rest : rest.slice(0, next);
  };
  const toml = section(read('pyproject.toml'), '[tool.pytest.ini_options]').match(/^testpaths\s*=\s*\[([^\]]*)\]/m);
  if (toml) return [...toml[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1].replace(/\/+$/, ''));
  for (const [f, h] of [['pytest.ini', '[pytest]'], ['setup.cfg', '[tool:pytest]'], ['tox.ini', '[pytest]']]) {
    const ini = section(read(f), h).match(/^testpaths\s*=\s*(.+)$/m);
    if (ini) return ini[1].trim().split(/\s+/).map((x) => x.replace(/\/+$/, ''));
  }
  return null;
}

/**
 * v4.13: test folders pytest's testpaths leave out (real run: a project's gherkin step modules under features/ never ran in the merge
 * gate, because testpaths was ["tests"] and the gate ran bare pytest). Each top-level folder outside testpaths that has a conftest.py
 * or at least two test files is offered as its own gate `test:<folder>`: its own pytest process, so its conftest cannot clash with the
 * main suite's. One stray test file is not a suite.
 */
function extraPytestSuites(root, files, testCmd) {
  const paths = pytestTestpaths(root);
  if (!paths?.length) return [];
  const inside = (f) => paths.some((p) => p === '.' || f === p || f.startsWith(`${p}/`));
  const isTest = (f) => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(f);
  const byDir = new Map();
  for (const f of files) {
    if (!f.includes('/') || inside(f)) continue;
    const top = f.split('/')[0];
    const cur = byDir.get(top) ?? { tests: 0, conftest: false };
    if (isTest(f)) cur.tests += 1;
    if (basename(f) === 'conftest.py') cur.conftest = true;
    byDir.set(top, cur);
  }
  const py = testCmd.match(/^(\S+) -m pytest\b/)?.[1] ?? 'python3';
  return [...byDir.entries()]
    .filter(([, v]) => v.tests > 0 && (v.conftest || v.tests >= 2))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dir, v]) => ({ name: `test:${dir}`, cmd: `${py} -m pytest -q ${dir}`, dir, tests: v.tests }));
}

/**
 * v4.13: lint and type checks the project already set up (they used to stay out of the merge gate). A check is offered only when it is
 * both configured and installed where the gate can run it: ruff / mypy need their config and the binary in the project's virtualenv,
 * npm needs a `lint` / `typecheck` script, go always has `go vet`. Returns [{ name, cmd (null = the npm script), how }].
 */
export function projectChecks(root, { language, venv, scripts = [] }) {
  const has = (f) => existsSync(join(root, f));
  const read = (f) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return ''; } };
  const out = [];
  if (language === 'python' && venv) {
    const pyproject = read('pyproject.toml');
    if ((/^\[tool\.ruff/m.test(pyproject) || has('ruff.toml') || has('.ruff.toml')) && has(`${venv}/bin/ruff`)) {
      out.push({ name: 'lint', cmd: `${venv}/bin/ruff check .`, how: 'ruff 設定' });
    }
    if ((/^\[tool\.mypy/m.test(pyproject) || has('mypy.ini') || has('.mypy.ini') || /^\[mypy\]/m.test(read('setup.cfg'))) && has(`${venv}/bin/mypy`)) {
      out.push({ name: 'typecheck', cmd: `${venv}/bin/python -m mypy .`, how: 'mypy 設定' });
    }
  }
  if (language === 'go') out.push({ name: 'lint', cmd: 'go vet ./...', how: 'go vet' });
  if (language === 'node') {
    if (scripts.includes('lint')) out.push({ name: 'lint', cmd: null, how: 'package.json 的 lint script' });
  }
  return out;
}

/**
 * Gate setup for brownfield: dlm's own checks + the project's existing scripts + the project's test command.
 * Do not force the template's typecheck / accept (existing projects mostly lack them, and a missing script would keep the gate red forever).
 * v4.13: plus the extra test suites and checks the user picked (detectProject suites / checks), and whatever the user had added to the
 * chain and commands by hand: re-running setup used to replace both, so a hand-added gate silently stopped running.
 */
export function brownfieldGates(detect, testCmd, { prev = null, suites = [], checks = [], accept = null } = {}) {
  const scripts = new Set(detect.scripts);
  const chain = ['check:dlm'];
  const commands = {};
  for (const c of checks) {
    if (chain.includes(c.name)) continue;
    chain.push(c.name);
    if (c.cmd) commands[c.name] = c.cmd;
  }
  if (scripts.has('typecheck') && !chain.includes('typecheck')) chain.push('typecheck');
  chain.push('test');
  if (testCmd) commands.test = testCmd;
  for (const s of suites) {
    if (chain.includes(s.name)) continue;
    chain.push(s.name);
    commands[s.name] = s.cmd;
  }
  // accept = the command for the stack's accept.py (v4.13, setup installed it); otherwise an npm accept script
  if (accept) { chain.push('accept'); commands.accept = accept; } else if (scripts.has('accept')) chain.push('accept');
  // keep the user's own additions: chain names setup does not produce (placed before accept, which stays last), and their commands.
  // A suite or check setup offered and the user left out this time is dropped, not kept as an "addition".
  const offered = new Set([...(detect.suites ?? []), ...(detect.checks ?? [])].map((x) => x.name));
  const kept = (prev?.chain ?? []).filter((n) => !chain.includes(n) && !offered.has(n));
  if (kept.length) {
    const at = chain.includes('accept') ? chain.indexOf('accept') : chain.length;
    chain.splice(at, 0, ...kept);
  }
  for (const [n, c] of Object.entries(prev?.commands ?? {})) if (!(n in commands) && chain.includes(n)) commands[n] = c;
  return { chain, commands };
}

export function failingTests(output) {
  const text = String(output ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const out = new Set();
  const add = (s) => { const v = s.trim(); if (v) out.add(v); };
  // v4.13: a check's file paths are printed absolute by some tools (eslint); dlm runs the baseline and the merge gate in different trees,
  // so the part up to the tree is dropped and the same problem has the same name in both
  const rel = (p) => p.replace(/^.*?\/\.dlm\/(?:baseline-tree|merge-tree|scratch\/[^/]+|sandboxes\/[^/]+|worktrees\/[^/]+)\//, '').replace(/^\.\//, '');
  let eslintFile = null;
  for (const line of text.split('\n')) {
    let m;
    if ((m = line.match(/^(?:FAILED|ERROR) (\S+::\S+)/))) add(m[1]); // pytest
    // v4.13: pytest collection error (the file did not import): `ERROR tests/test_x.py - ImportError ...`, no ::
    else if ((m = line.match(/^ERROR (\S+\.py)(?:\s|$)/))) add(`${rel(m[1])}::<collection>`);
    else if ((m = line.match(/^(?:FAIL|ERROR): (\S+) \(([^)]+)\)/))) add(m[2].endsWith(`.${m[1]}`) ? m[2] : `${m[2]}.${m[1]}`); // unittest (since 3.11 the parentheses already contain the method name)
    else if ((m = line.match(/^\s*--- FAIL: (\S+)/))) add(m[1]); // go
    else if ((m = line.match(/^test (\S+) \.\.\. FAILED/))) add(m[1]); // cargo
    else if ((m = line.match(/^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/))) add(m[1]); // node --test (TAP)
    else if ((m = line.match(/^\s*(?:FAIL|×|✗)\s+(\S+\.(?:test|spec)\.\S+\s+>\s+.+?)(?:\s+\d+ms)?$/))) add(m[1]); // vitest
    else if ((m = line.match(/^\s*●\s+(.+›.+)$/))) add(m[1]); // jest
    else if ((m = line.match(/^\s*\d+\) Scenario: (.+?)\s+#/))) add(m[1]); // cucumber
    // v4.13 checks. A problem is named file:rule, without the line number, so editing lines above it does not make it "new"
    else if ((m = line.match(/^(\S+?\.\w+):\d+:\d+: ([A-Z]{1,4}\d{2,4})\b/))) add(`${rel(m[1])}:${m[2]}`); // ruff / flake8 / pylint
    else if ((m = line.match(/^(\S+?\.pyi?):\d+(?::\d+)?: error: .*?(?:\s+\[([a-z0-9-]+)\])?\s*$/))) add(`${rel(m[1])}:[${m[2] ?? 'error'}]`); // mypy
    else if ((m = line.match(/^(\S+?\.[cm]?[jt]sx?)(?:\(\d+,\d+\):|:\d+:\d+ -) error (TS\d+):/))) add(`${rel(m[1])}:${m[2]}`); // tsc (plain / pretty)
    else if ((m = line.match(/^(\S+?\.go):\d+:\d+: (.+)$/))) add(`${rel(m[1])}: ${m[2].replace(/\d+/g, 'N').trim()}`); // go vet
    else if ((m = line.match(/^(\/\S+|\S+\.[cm]?[jt]sx?|\S+\.vue)$/))) eslintFile = rel(m[1]); // eslint (stylish): a file header line
    else if (eslintFile && (m = line.match(/^\s+\d+:\d+\s+error\s+.+?\s{2,}(\S+)\s*$/))) add(`${eslintFile}:${m[1]}`);
  }
  return out.size ? [...out].sort() : null;
}

/**
 * v4.13: what is wrong with the baseline for the current chain, as [{ gate, kind, detail, fix }]. Each one makes every merge red
 * until it is fixed, so dlm shows them in the inbox and doctor instead of only in docs/dlm-baseline.json:
 *   blind   - red on main and no test or problem names could be read from the output
 *   timeout - stopped at its time limit on main (the output of a stopped run cannot be compared)
 *   missing - in the chain but not in the baseline (a gate added after onboard)
 *   changed - its command is not the one the baseline ran
 */
export function baselineProblems(root, config) {
  if (config.project?.mode !== 'brownfield') return [];
  const b = readBaseline(root);
  if (!b) return [];
  const pkgScripts = packageJson(root)?.scripts ?? {};
  const out = [];
  for (const name of config.gates.chain ?? []) {
    if (name === 'check:dlm') continue;
    const g = b.gates.find((x) => x.name === name);
    const cmd = gateCommand(name, config, pkgScripts);
    if (!g) { out.push({ gate: name, kind: 'missing', detail: `${name} 是基線之後才加的 gate,沒有基線`, fix: 'node tools/dlm.mjs baseline' }); continue; }
    if (cmd && g.cmd && g.cmd !== cmd) { out.push({ gate: name, kind: 'changed', detail: `${name} 的指令換了(基線跑的是 ${g.cmd})`, fix: 'node tools/dlm.mjs baseline' }); continue; }
    if (g.exit === 124) {
      const min = Math.round(gateTimeoutMs(config, name) / 60000);
      out.push({ gate: name, kind: 'timeout', detail: `${name} 在主線上跑超過時限(${min} 分鐘)被停掉`, fix: `把 dlm.config.json 的 gates.timeouts.${name} 設大一點(分鐘),再 dlm baseline` });
      continue;
    }
    if (g.exit !== 0 && !g.failing?.length) {
      out.push({ gate: name, kind: 'blind', detail: `${name} 在主線上就紅,而且看不出是哪些測試或錯誤`, fix: `先修好主線上的 ${name},再 dlm baseline;或把 ${name} 從 dlm.config.json 的 gates.chain 拿掉` });
    }
  }
  return out;
}

export function readBaseline(root) {
  return readJson(join(root, BASELINE), null);
}

/**
 * The gate is red, but every red test was already red in the baseline -> treat as passed (known-red).
 * If no failing names can be found, or any one is not in the baseline -> still red as before.
 */
export function knownRed(baseline, name, output) {
  const base = baseline?.gates?.find((g) => g.name === name);
  if (!base || base.exit === 0 || !base.failing?.length) return null;
  const now = failingTests(output);
  if (!now) return null;
  const fresh = now.filter((t) => !base.failing.includes(t));
  return fresh.length ? { ok: false, fresh } : { ok: true, failing: now };
}

/**
 * Run the project's gate once on a clean copy of main (dlm's own check:dlm does not count: with no nodes yet it is always red),
 * and record which tests are already red. Write to docs/dlm-baseline.json, which the worker cannot change (it is in paths.forbidden).
 */
export function recordBaseline(root, config, { log = () => {}, run } = {}) {
  const main = config.main_branch;
  const sha = headSha(root, main);
  const dir = join(root, '.dlm', 'baseline-tree');
  removeWorktree(root, dir);
  git(root, `worktree add --detach '${dir}' ${main}`);
  const gates = [];
  try {
    linkDeps(root, dir, depDirs(config));
    const exec = run ?? ((cmd, name) => sandboxExec(config, 'gates', cmd, { cwd: dir, timeoutMs: gateTimeoutMs(config, name) }));
    const scripts = packageJson(dir)?.scripts ?? {};
    for (const name of config.gates.chain) {
      if (name === 'check:dlm') continue;
      const cmd = gateCommand(name, config, scripts);
      if (!cmd) { gates.push({ name, exit: 127, failing: null, note: '不是 npm script,gates.commands 也沒有' }); continue; }
      const r = exec(cmd, name);
      const output = (r.stdout ?? '') + (r.stderr ?? '');
      const failing = r.code === 0 ? [] : failingTests(output);
      // a run stopped at its time limit has partial output: names read from it are not a baseline
      const timedOut = r.code === 124;
      const note = timedOut ? `超過時限(${Math.round(gateTimeoutMs(config, name) / 60000)} 分鐘)被停掉;調大 gates.timeouts.${name} 再 dlm baseline`
        : r.code !== 0 && !failing ? '紅了但看不出是哪些測試;這個 gate 在修好之前每次合併都會擋' : null;
      gates.push({ name, cmd, exit: r.code, failing: timedOut ? null : failing, ...(note ? { note, output_tail: tail(output, 800) } : {}) });
      log(`baseline ${name}: exit ${r.code}${failing?.length ? `(${failing.length} 個本來就紅)` : ''}`);
    }
  } finally {
    removeWorktree(root, dir);
  }
  const data = { main_sha: sha, ts: new Date().toISOString(), gates };
  writeJson(join(root, BASELINE), data);
  return data;
}

/** The command that one name in the chain actually runs; null = not found. */
/** v4.13: one gate's time limit: gates.timeouts[name] minutes, else gates.timeout_minutes. */
export function gateTimeoutMs(config, name) {
  const own = config.gates?.timeouts?.[name];
  return (Number.isInteger(own) && own > 0 ? own : config.gates.timeout_minutes) * 60 * 1000;
}

export function gateCommand(name, config, scripts) {
  const mapped = config.gates.commands?.[name];
  if (mapped) return mapped;
  if (name in scripts) return `npm run --silent ${name}`;
  // An existing project's own package.json has no check:dlm (init --existing does not overwrite it), so call dlm directly
  if (name === 'check:dlm') return 'node tools/dlm.mjs check';
  return null;
}

// ------------------------------------------------------------------ characterize defaults

/** Where the characterize test for one existing file goes (by language convention; separate from the node's own test file). */
export function characterizeTestPath(file, language) {
  const dir = dirname(file);
  const ext = extname(file);
  const name = basename(file, ext);
  const at = (p) => (dir === '.' ? p : `${dir}/${p}`);
  if (language === 'python') return `tests/test_${name}_characterize.py`;
  if (language === 'go') return at(`${name}_characterize_test.go`);
  if (language === 'rust') return `tests/${name}_characterize.rs`;
  if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) return at(`${name}.characterize.test${ext === '.tsx' || ext === '.jsx' ? ext.slice(0, -1) : ext}`);
  return null;
}

/** Command that runs only the characterize tests (must be green on the current code). */
export function characterizeCmd(tests, config) {
  const test = config.gates.commands?.test;
  const lang = config.project?.language;
  if (lang === 'go') return `go test ${[...new Set(tests.map((t) => `./${dirname(t)}`))].join(' ')}`;
  if (lang === 'rust') return `cargo test ${tests.map((t) => `--test ${basename(t, '.rs')}`).join(' ')}`;
  if (lang === 'python') {
    // v4.12: the same interpreter as the project's test command (e.g. .venv/bin/python), not always the system python3
    const py = test?.match(/^(\S+) -m (?:pytest|unittest)\b/)?.[1] ?? 'python3';
    if (test?.includes('pytest')) return `${py} -m pytest -q ${tests.join(' ')}`;
    return `${py} -m unittest ${tests.join(' ')}`;
  }
  if (test) return `${test} ${tests.join(' ')}`;
  return `npm test -- ${tests.join(' ')}`;
}

/** Existing files on main that match the globs (test files excluded). */
export function existingFiles(root, globs, config) {
  const r = git(root, `ls-files`, { allowFail: true });
  if (r.code !== 0) return [];
  return r.stdout.split('\n').filter(Boolean)
    .filter((f) => matchAny(f, globs) && !matchAny(f, config.paths.tests) && CODE_EXT.has(extname(f)));
}

// ------------------------------------------------------------------ AS-IS draft

function topDirs(files) {
  const m = new Map();
  for (const f of files) {
    const top = f.includes('/') ? `${f.split('/')[0]}/` : '(根目錄)';
    m.set(top, (m.get(top) ?? 0) + 1);
  }
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

function entryPoints(root, files, pkg) {
  const out = [];
  if (pkg?.main) out.push(`package.json main:\`${pkg.main}\``);
  if (pkg?.bin) out.push(`package.json bin:${typeof pkg.bin === 'string' ? `\`${pkg.bin}\`` : Object.entries(pkg.bin).map(([k, v]) => `\`${k}\` → \`${v}\``).join('、')}`);
  for (const s of ['start', 'dev', 'build']) if (pkg?.scripts?.[s]) out.push(`npm run ${s}:\`${pkg.scripts[s]}\``);
  for (const f of files) {
    if (/(^|\/)(__main__|main|cli|app|server|index)\.(py|go|rs|ts|js|mjs)$/.test(f) && !f.includes('test')) out.push(`\`${f}\``);
  }
  return [...new Set(out)].slice(0, 15);
}

/**
 * Write the parts a machine can write first (file layout, entry points, test command, baseline); leave "what each module does" for Front to fill in after reading the code.
 * If it already exists, do not overwrite it (that is content the user has confirmed).
 */
export function asIsDraft(root, detect, baseline, testCmd) {
  const files = projectFiles(root);
  const pkg = packageJson(root);
  const red = (baseline?.gates ?? []).filter((g) => g.exit !== 0);
  const lines = [
    '# 現況(AS-IS)',
    '',
    `> \`dlm onboard\` 產生的草稿(主線 ${baseline?.main_sha?.slice(0, 8) ?? headSha(root).slice(0, 8)})。標「待補」的段落由 Front 讀程式後補上、跟你確認;之後節點的 intent 以這份為準。`,
    '',
    '## 怎麼跑、怎麼測',
    '',
    `- 語言:${detect.language}`,
    `- 測試指令:\`${testCmd ?? 'npm test'}\`(${detect.test.how ?? '自己填的'})`,
    `- 程式檔 ${detect.code_files} 個、測試檔 ${detect.test_files} 個`,
    ...(entryPoints(root, files, pkg).length ? ['- 進入點:', ...entryPoints(root, files, pkg).map((e) => `  - ${e}`)] : ['- 進入點:待補']),
    '',
    '## 測試基線',
    '',
    ...(baseline
      ? (red.length
        ? red.flatMap((g) => [`- \`${g.name}\` 在主線上本來就紅(exit ${g.exit}):`, ...(g.failing ?? ['(看不出是哪些測試)']).slice(0, 20).map((t) => `  - ${t}`)])
        : ['- 主線上專案的測試全綠。'])
      : ['- 還沒跑(`dlm baseline`)。']),
    '',
    '## 目錄',
    '',
    '| 目錄 | 檔案數 | 在做什麼 |',
    '|---|---|---|',
    ...topDirs(files).slice(0, 20).map(([d, n]) => `| \`${d}\` | ${n} | 待補 |`),
    '',
    '## 模組與資料流',
    '',
    '待補:主要模組各負責什麼、資料從哪裡進來到哪裡出去、外部依賴(資料庫、API、檔案)。',
    '',
    '## 已知的坑',
    '',
    '待補:沒有測試保護的地方、行為奇怪但不能改的地方、改了會連帶壞掉的地方。',
    '',
  ];
  return lines.join('\n');
}

// The planning page reads lines like "- v<n> …" (readRoadmap in dashboard)
export const ROADMAP_V0 = (name, detect) => [
  `# ${name} 路線圖`,
  '',
  `- v0 現況:既有專案(${detect.language},${detect.code_files} 個程式檔),dlm 從這裡接手。現在能做什麼見 docs/AS-IS.md,測試基線見 ${BASELINE}`,
  '- v1 待定:跟 Front 說你要加或改什麼,它會整理成一版(含整合點)給你批准',
  '',
].join('\n');

/** `dlm onboard`: baseline + AS-IS draft + ROADMAP v0. Returns which files were written. */
export function onboard(root, config, { log = () => {}, run } = {}) {
  const detect = detectProject(root);
  const written = [];
  const baseline = recordBaseline(root, config, { log, run });
  written.push(BASELINE);
  const testCmd = config.gates.commands?.test ?? (detect.scripts.includes('test') ? 'npm test' : null);
  if (!existsSync(join(root, ASIS))) { atomicWrite(join(root, ASIS), asIsDraft(root, detect, baseline, testCmd)); written.push(ASIS); }
  if (!existsSync(join(root, 'docs', 'ROADMAP.md'))) {
    const name = packageJson(root)?.name ?? basename(root);
    atomicWrite(join(root, 'docs', 'ROADMAP.md'), ROADMAP_V0(name, detect));
    written.push('docs/ROADMAP.md');
  }
  return { detect, baseline, written };
}
