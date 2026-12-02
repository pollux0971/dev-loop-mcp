// v4.13: the merge gate of an existing project runs the project's real checks (real run: a Python game whose pyproject testpaths
// were ["tests"], so its gherkin steps under features/ never ran in the gate; and re-running setup wiped gates added by hand).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { baselineProblems, brownfieldGates, detectProject, failingTests, gateTimeoutMs, projectChecks, pytestTestpaths, recordBaseline } from '../tools/lib/brownfield.mjs';
import { doctor, renderDoctor } from '../tools/lib/doctor.mjs';
import { inboxData, renderInbox } from '../tools/lib/inbox.mjs';
import { loadConfig } from '../tools/lib/config.mjs';
import { init } from '../tools/lib/install.mjs';
import { setup } from '../tools/lib/setup.mjs';
import { readJson, run, writeJson } from '../tools/lib/util.mjs';
import { REPO, cleanup, sh, tempDir } from './helpers.mjs';

after(cleanup);

const PY3 = run('command -v python3').stdout.trim() || null;
const quiet = () => {};

function project(files) {
  const proj = join(tempDir('dlm-bfg-'), 'game');
  for (const [f, t] of Object.entries(files)) {
    if (t === undefined) continue; // undefined = leave this file out
    mkdirSync(dirname(join(proj, f)), { recursive: true });
    writeFileSync(join(proj, f), t);
  }
  return proj;
}

function venv(proj, extra = []) {
  mkdirSync(join(proj, '.venv', 'bin'), { recursive: true });
  symlinkSync(PY3 ?? '/bin/true', join(proj, '.venv', 'bin', 'python'));
  for (const b of extra) writeFileSync(join(proj, '.venv', 'bin', b), '#!/bin/sh\n');
}

const GAME = {
  'pyproject.toml': '[project]\nname = "game"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\naddopts = "-q"\n\n[tool.other]\nx = 1\n',
  'game/__init__.py': '',
  'game/core.py': 'def start():\n    return 1\n',
  'tests/test_core.py': 'def test_start():\n    assert True\n',
  'features/steps/conftest.py': '',
  'features/steps/test_world_scenarios.py': 'def test_world():\n    assert True\n',
  // one stray test file is not a suite
  'dev/test_tool.py': 'def test_tool():\n    assert True\n',
  '.gitignore': '.venv/\n',
};

test('pytest testpaths: pyproject array, pytest.ini / setup.cfg lists, none', () => {
  assert.deepEqual(pytestTestpaths(project({ 'pyproject.toml': GAME['pyproject.toml'] })), ['tests']);
  assert.deepEqual(pytestTestpaths(project({ 'pyproject.toml': '[tool.pytest.ini_options]\ntestpaths = [\n  "tests/",\n  "more",\n]\n' })), ['tests', 'more']);
  assert.deepEqual(pytestTestpaths(project({ 'pytest.ini': '[pytest]\ntestpaths = tests integration\n' })), ['tests', 'integration']);
  assert.deepEqual(pytestTestpaths(project({ 'setup.cfg': '[metadata]\nname=x\n[tool:pytest]\ntestpaths = t\n' })), ['t']);
  // testpaths of another tool's section does not count
  assert.equal(pytestTestpaths(project({ 'pyproject.toml': '[tool.other]\ntestpaths = ["x"]\n' })), null);
  assert.equal(pytestTestpaths(project({ 'README.md': 'x' })), null);
});

test('detect: a test folder outside testpaths with a conftest.py is its own suite; a stray test file is not', { skip: !PY3 && 'no python3' }, () => {
  const proj = project(GAME);
  venv(proj);
  const d = detectProject(proj);
  assert.equal(d.test.cmd, '.venv/bin/python -m pytest -q');
  assert.deepEqual(d.suites, [{ name: 'test:features', cmd: '.venv/bin/python -m pytest -q features', dir: 'features', tests: 1 }]);
  // without testpaths, bare pytest already collects everything: nothing extra to offer
  const plain = project({ ...GAME, 'pyproject.toml': '[project]\nname = "game"\n\n[tool.pytest.ini_options]\naddopts = "-q"\n' });
  assert.deepEqual(detectProject(plain).suites, []);
  // two test files without a conftest.py also make a suite
  const two = project({ ...GAME, 'features/steps/conftest.py': undefined, 'features/steps/test_more.py': 'def test_x():\n    pass\n' });
  assert.equal(detectProject(two).suites.length, 1);
});

test('detect: ruff / mypy are offered only when configured and installed in the virtualenv; go vet; npm lint', () => {
  const ruffCfg = project({ 'pyproject.toml': '[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n' });
  assert.deepEqual(projectChecks(ruffCfg, { language: 'python', venv: '.venv' }), [], 'configured but not installed: nothing');
  venv(ruffCfg, ['ruff', 'mypy']);
  assert.deepEqual(projectChecks(ruffCfg, { language: 'python', venv: '.venv' }).map((c) => [c.name, c.cmd]), [
    ['lint', '.venv/bin/ruff check .'], ['typecheck', '.venv/bin/python -m mypy .'],
  ]);
  const installedOnly = project({ 'pyproject.toml': '[project]\nname="x"\n' });
  venv(installedOnly, ['ruff']);
  assert.deepEqual(projectChecks(installedOnly, { language: 'python', venv: '.venv' }), [], 'installed but not configured: nothing');
  assert.deepEqual(projectChecks(project({ 'go.mod': 'module x\n' }), { language: 'go' }).map((c) => c.cmd), ['go vet ./...']);
  assert.deepEqual(projectChecks(project({}), { language: 'node', scripts: ['lint', 'test'] }), [{ name: 'lint', cmd: null, how: 'package.json 的 lint script' }]);
});

test('brownfieldGates: keeps what the user added by hand, drops an offered suite the user left out, accept stays last', () => {
  const detect = { scripts: ['accept'], suites: [{ name: 'test:features', cmd: 'py -m pytest -q features' }], checks: [{ name: 'lint', cmd: 'ruff check .' }] };
  const first = brownfieldGates(detect, 'py -m pytest -q', { suites: detect.suites, checks: detect.checks });
  assert.deepEqual(first.chain, ['check:dlm', 'lint', 'test', 'test:features', 'accept']);
  assert.deepEqual(first.commands, { lint: 'ruff check .', test: 'py -m pytest -q', 'test:features': 'py -m pytest -q features' });

  const prev = { chain: [...first.chain.slice(0, -1), 'test:slow', 'accept'], commands: { ...first.commands, 'test:slow': 'py -m pytest -q slow', unused: 'x' } };
  const again = brownfieldGates(detect, 'py -m pytest -q', { prev, suites: [], checks: detect.checks });
  assert.deepEqual(again.chain, ['check:dlm', 'lint', 'test', 'test:slow', 'accept'], 'test:features was left out this time; test:slow is the user\'s');
  assert.equal(again.commands['test:slow'], 'py -m pytest -q slow');
  assert.ok(!('test:features' in again.commands) && !('unused' in again.commands), 'a command for a name not in the chain is not kept');
});

test('per-gate time limit: gates.timeouts[name], else timeout_minutes; the baseline run passes the gate name', () => {
  const config = { gates: { timeout_minutes: 30, timeouts: { test: 60 }, chain: ['check:dlm', 'test', 'test:features'], commands: { test: 'a', 'test:features': 'b' } }, main_branch: 'main', deps: { dirs: [] } };
  assert.equal(gateTimeoutMs(config, 'test'), 60 * 60000);
  assert.equal(gateTimeoutMs(config, 'test:features'), 30 * 60000);
  const proj = project({ 'a.py': '' });
  sh(proj, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm x');
  const seen = [];
  const b = recordBaseline(proj, config, { run: (cmd, name) => { seen.push([cmd, name]); return { code: 0, stdout: '', stderr: '' }; } });
  assert.deepEqual(seen, [['a', 'test'], ['b', 'test:features']]);
  assert.deepEqual(b.gates.map((g) => g.name), ['test', 'test:features']);
});

test('setup on an existing Python project: offers the features suite; a rerun keeps a hand-added gate and drops what you leave out', { skip: !PY3 && 'no python3' }, async () => {
  const proj = project(GAME);
  venv(proj);
  sh(proj, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm "existing project"');
  init(proj, { name: 'game', existing: true });
  const asked = [];
  const answer = (answers) => async (q) => { asked.push(q); return answers[q.id] ?? ''; };
  await setup(proj, { ask: answer({ platform: '2', worker_cmd: 'true' }), detect: { claude: false }, log: quiet });
  const q = asked.find((x) => x.id === 'test_suites');
  assert.ok(q, 'setup asks about the extra test folder');
  assert.equal(q.default, 'features');
  assert.ok(!asked.some((x) => x.id === 'checks'), 'no checks detected: not asked');
  let cfg = loadConfig(proj);
  assert.deepEqual(cfg.gates.chain, ['check:dlm', 'test', 'test:features']);
  assert.equal(cfg.gates.commands['test:features'], '.venv/bin/python -m pytest -q features');
  assert.ok(cfg.verify.rerun_allow.includes('.venv/bin/python -m pytest'));

  // add a gate by hand, then rerun setup and leave out the features suite
  const raw = readJson(join(proj, 'dlm.config.json'));
  raw.gates.chain.push('test:slow');
  raw.gates.commands['test:slow'] = '.venv/bin/python -m pytest -q slow';
  writeJson(join(proj, 'dlm.config.json'), raw);
  sh(proj, 'git add -A && git -c user.name=t -c user.email=t@t commit -qm "hand-added gate"');
  asked.length = 0;
  await setup(proj, { ask: answer({ platform: '2', worker_cmd: 'true', test_suites: 'none' }), detect: { claude: false }, log: quiet });
  assert.equal(asked.find((x) => x.id === 'test_suites').default, 'features', 'the default on a rerun is what the chain has now');
  cfg = loadConfig(proj);
  assert.deepEqual(cfg.gates.chain, ['check:dlm', 'test', 'test:slow']);
  assert.equal(cfg.gates.commands['test:slow'], '.venv/bin/python -m pytest -q slow');
});

test('failing names: pytest collection errors and lint / type checks are read; paths are relative to the tree', () => {
  assert.deepEqual(failingTests('ERROR tests/test_x.py - ImportError: no module named y\n'), ['tests/test_x.py::<collection>']);
  assert.deepEqual(failingTests('src/a.py:3:1: F401 [*] `os` imported but unused\nsrc/a.py:9:1: F401 `re` imported but unused\n'), ['src/a.py:F401'],
    'one name per file and rule: the line number is not part of it');
  assert.deepEqual(failingTests('src/b.py:10: error: Argument 1 has incompatible type  [arg-type]\nsrc/c.py:1:5: error: no code here\nFound 2 errors\n'),
    ['src/b.py:[arg-type]', 'src/c.py:[error]']);
  assert.deepEqual(failingTests('web/x.ts(3,4): error TS2322: Type mismatch.\nweb/y.ts:3:4 - error TS2345: bad\n'), ['web/x.ts:TS2322', 'web/y.ts:TS2345']);
  assert.deepEqual(failingTests('# example.com/pkg\n./pkg/a.go:3:2: unreachable code after line 12\n'), ['pkg/a.go: unreachable code after line N']);
  const eslint = (tree) => `\n/home/u/game/.dlm/${tree}/src/app.js\n  3:5  error  'x' is defined but never used  no-unused-vars\n  4:1  warning  Unexpected console  no-console\n\n✖ 2 problems\n`;
  assert.deepEqual(failingTests(eslint('baseline-tree')), ['src/app.js:no-unused-vars'], 'warnings do not count');
  assert.deepEqual(failingTests(eslint('merge-tree')), failingTests(eslint('baseline-tree')), 'the same problem has the same name in both trees');
});

test('baseline problems: timeout, blind, missing and changed gates show in doctor and the inbox with their fix', { skip: !PY3 && 'no python3' }, async () => {
  const proj = project(GAME);
  venv(proj);
  sh(proj, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm "existing project"');
  init(proj, { name: 'game', existing: true });
  await setup(proj, { ask: async (q) => ({ platform: '2', worker_cmd: 'true' })[q.id] ?? '', detect: { claude: false }, log: quiet });
  sh(proj, 'git add -A && git -c user.name=t -c user.email=t@t commit -qm setup --allow-empty');
  const config = loadConfig(proj);
  assert.deepEqual(baselineProblems(proj, config), [], 'no baseline yet: doctor already says to run onboard');

  // the main suite times out, the features suite is red with output nobody can read
  const b = recordBaseline(proj, config, { run: (cmd, name) => (name === 'test' ? { code: 124, stdout: 'FAILED tests/test_core.py::test_start\n', stderr: '' } : { code: 2, stdout: 'Segmentation fault\n', stderr: '' }) });
  writeJson(join(proj, 'docs/dlm-baseline.json'), b);
  assert.equal(b.gates[0].failing, null, 'names read from a stopped run are not a baseline');
  assert.match(b.gates[0].note, /超過時限\(30 分鐘\)被停掉;調大 gates\.timeouts\.test/);
  assert.deepEqual(baselineProblems(proj, config).map((p) => [p.gate, p.kind]), [['test', 'timeout'], ['test:features', 'blind']]);

  // a gate added after the baseline, and a gate whose command changed
  const raw = readJson(join(proj, 'dlm.config.json'));
  raw.gates.chain.push('test:slow');
  raw.gates.commands['test:slow'] = '.venv/bin/python -m pytest -q slow';
  raw.gates.commands['test:features'] = '.venv/bin/python -m pytest -q features -x';
  writeJson(join(proj, 'dlm.config.json'), raw);
  sh(proj, 'git add -A && git -c user.name=t -c user.email=t@t commit -qm gates');
  const now = loadConfig(proj);
  assert.deepEqual(baselineProblems(proj, now).map((p) => [p.gate, p.kind]), [['test', 'timeout'], ['test:features', 'changed'], ['test:slow', 'missing']]);

  const inbox = renderInbox(proj, { markSeen: false });
  assert.match(inbox, /【要你決定的 · 3】/);
  assert.match(inbox, /BASELINE  test 在主線上跑超過時限\(30 分鐘\)被停掉:修好之前每次合併都會擋 → 把 dlm\.config\.json 的 gates\.timeouts\.test 設大一點/);
  assert.match(inbox, /BASELINE  test:slow 是基線之後才加的 gate,沒有基線:.*→ node tools\/dlm\.mjs baseline/);
  assert.equal(inboxData(proj).baseline.length, 3);
  const doc = renderDoctor(await doctor(proj));
  assert.match(doc, /⚠ 測試基線:test:features 的指令換了/);
});

const BDD = {
  ...GAME,
  'features/01-world/phase-1.feature': 'Feature: world\n  Scenario: a night\n    Given a night\n',
  'features/02-flow/phase-1.feature': 'Feature: flow\n  Scenario: a step\n    Given a step\n',
  'docs/integration/i1.feature': 'Feature: i1\n  Scenario: whole game\n    Given a game\n',
  'features/steps/test_world_scenarios.py': 'from pytest_bdd import scenarios\nFEATURE = "../01-world/phase-1.feature"\nscenarios(FEATURE)\n',
  'features/steps/test_flow_scenarios.py': "from pytest_bdd import scenarios\nscenarios('../02-flow/phase-1.feature')\n",
  'features/steps/test_i1_scenarios.py': 'from pytest_bdd import scenarios\nscenarios("../../docs/integration/i1.feature")\n',
};

test('an existing project gets the stack\'s accept.py with dlm (tools/stacks), and nothing else of the template', { skip: !PY3 && 'no python3' }, () => {
  const proj = project(BDD);
  sh(proj, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm x');
  init(proj, { name: 'game', existing: true });
  assert.ok(existsSync(join(proj, 'tools/stacks/python/template/scripts/accept.py')));
  for (const f of ['tools/stacks/python/template/pyproject.toml', 'tools/stacks/python/template/src/test_layout.py', 'scripts/accept.py']) {
    assert.ok(!existsSync(join(proj, f)), `${f} is not installed`);
  }
});

test('accept.py runs the step modules that bind a feature through a path relative to the module', { skip: !PY3 && 'no python3' }, () => {
  const proj = project(BDD);
  mkdirSync(join(proj, 'scripts'), { recursive: true });
  writeFileSync(join(proj, 'scripts/accept.py'), readFileSync(join(REPO, 'stacks/python/template/scripts/accept.py')));
  mkdirSync(join(proj, 'fakepy/pytest'), { recursive: true });
  writeFileSync(join(proj, 'fakepy/pytest/__init__.py'), '');
  writeFileSync(join(proj, 'fakepy/pytest/__main__.py'), 'import sys\nprint("RAN", " ".join(a for a in sys.argv[1:] if a.endswith(".py")))\n');
  const acc = (args) => run(`PYTHONPATH=fakepy python3 scripts/accept.py ${args}`, { cwd: proj });
  assert.equal(acc('features/01-world/phase-1.feature').stdout.trim(), 'RAN features/steps/test_world_scenarios.py', 'through a FEATURE constant');
  assert.equal(acc('features/02-flow/phase-1.feature').stdout.trim(), 'RAN features/steps/test_flow_scenarios.py');
  assert.equal(acc('docs/integration/i1.feature').stdout.trim(), 'RAN features/steps/test_i1_scenarios.py');
  mkdirSync(join(proj, '.dlm'), { recursive: true });
  writeJson(join(proj, '.dlm/pending-features.json'), ['features/02-flow/phase-1.feature']);
  assert.equal(acc('').stdout.trim(), 'RAN features/steps/test_i1_scenarios.py features/steps/test_world_scenarios.py',
    'a module whose (relative) feature is pending is skipped in the full run');
  const none = acc('features/03-none/phase-1.feature');
  assert.equal(none.code, 1);
});

test('setup on an existing pytest-bdd project offers accept.py; accept replaces the features suite', { skip: !PY3 && 'no python3' }, async () => {
  const proj = project(BDD);
  venv(proj);
  sh(proj, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm x');
  init(proj, { name: 'game', existing: true });
  assert.equal(detectProject(proj).bdd_steps, 3);
  const asked = [];
  await setup(proj, { ask: async (q) => { asked.push(q.id); return ({ platform: '2', worker_cmd: 'true' })[q.id] ?? ''; }, detect: { claude: false }, log: quiet });
  assert.ok(asked.includes('accept'));
  assert.ok(!asked.includes('test_suites'), 'features/ is run by accept: no separate suite to offer');
  assert.equal(readFileSync(join(proj, 'scripts/accept.py'), 'utf8'), readFileSync(join(REPO, 'stacks/python/template/scripts/accept.py'), 'utf8'));
  assert.equal(sh(proj, 'git ls-files scripts/accept.py'), 'scripts/accept.py', 'setup commits it');
  assert.ok(readJson(join(proj, '.dlm-install.json')).seed_files.includes('scripts/accept.py'));
  assert.equal(sh(proj, 'git status --porcelain --untracked-files=no'), '', 'setup commits the manifest too (the tick refuses a dirty tree)');
  const cfg = loadConfig(proj);
  assert.deepEqual(cfg.gates.chain, ['check:dlm', 'test', 'accept']);
  assert.equal(cfg.gates.commands.accept, '.venv/bin/python scripts/accept.py');
  assert.ok(cfg.verify.rerun_allow.includes('.venv/bin/python scripts/accept.py'), 'accept is evidence now that the probe passes');
  assert.equal(detectProject(proj).code_files, 8, 'accept.py is dlm\'s, not the project\'s code');
  // a rerun keeps accept without asking again
  asked.length = 0;
  await setup(proj, { ask: async (q) => { asked.push(q.id); return ({ platform: '2', worker_cmd: 'true' })[q.id] ?? ''; }, detect: { claude: false }, log: quiet });
  assert.ok(!asked.includes('accept'));
  assert.deepEqual(loadConfig(proj).gates.chain, ['check:dlm', 'test', 'accept']);
});
