// v4.13: installing dlm into an existing project that has its own process (real run: a Python game with its own /decide command,
// its own standalone.json read by its own gate, and step definitions under features/steps).
// dlm must not stop the whole install over one command name, must never overwrite a file it did not create, and must count the
// project's own features/ and scripts/ as code.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { detectProject } from '../tools/lib/brownfield.mjs';
import { loadConfig } from '../tools/lib/config.mjs';
import { doctor, renderDoctor } from '../tools/lib/doctor.mjs';
import { init, initPlan, upgrade } from '../tools/lib/install.mjs';
import { renderedPaths } from '../tools/lib/render.mjs';
import { readJson, run } from '../tools/lib/util.mjs';
import { REPO, cleanup, sh, tempDir } from './helpers.mjs';

after(cleanup);

const OWN = {
  'game/__init__.py': '',
  'game/core.py': 'def start():\n    return "night"\n',
  'features/steps/game_steps.py': 'def given_a_night():\n    return 1\n',
  'scripts/check_board.py': 'print("ok")\n',
  '.claude/commands/decide.md': 'Write an ADR into docs/decisions.md (the project\'s own /decide).\n',
  'standalone.json': '{\n  "game": { "cmd": "python3 -m game", "expect": "exit 0" }\n}\n',
  'STATUS.md': '# the project\'s own board\n',
};

function existingProject(extra = {}) {
  const proj = join(tempDir('dlm-coexist-'), 'game');
  for (const [f, t] of Object.entries({ ...OWN, ...extra })) {
    if (t === null) continue; // null = leave this file out
    mkdirSync(dirname(join(proj, f)), { recursive: true });
    writeFileSync(join(proj, f), t);
  }
  sh(proj, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm "existing project"');
  return proj;
}

const dlmDecide = () => readFileSync(join(REPO, 'payload/.claude/commands/decide.md'), 'utf8');

test('init --dry-run: lists the moved command and the generated folder, writes nothing', () => {
  const proj = existingProject();
  const p = initPlan(proj, { name: 'game', existing: true });
  assert.equal(p.profile, 'existing');
  assert.deepEqual(p.conflicts, []);
  assert.deepEqual(p.relocated, [{ from: '.claude/commands/decide.md', to: '.claude/commands/dlm-decide.md' }]);
  assert.equal(p.generated_dir, 'docs/dlm');
  assert.deepEqual(p.own_generated, ['STATUS.md', 'standalone.json']);

  const r = run('node ' + join(REPO, 'tools/dlm.mjs') + ' init . --existing --dry-run', { cwd: proj });
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /dry-run,什麼都沒寫/);
  assert.match(r.stdout, /dlm 的版本改裝成 \.claude\/commands\/dlm-decide\.md\(指令名稱 \/dlm-decide\)/);
  assert.match(r.stdout, /dlm 的產生檔改放 docs\/dlm\//);
  assert.equal(sh(proj, 'git status --porcelain'), '', 'dry-run must not write anything');
  assert.ok(!existsSync(join(proj, '.dlm-install.json')));
});

test('init --existing: the project\'s own command and generated files stay byte for byte; dlm\'s go beside them', async () => {
  const proj = existingProject();
  const r = init(proj, { name: 'game', existing: true });
  assert.ok(r.committed, 'init commits dlm\'s files');
  assert.equal(sh(proj, 'git status --porcelain --untracked-files=no'), '');
  for (const f of ['.claude/commands/decide.md', 'standalone.json', 'STATUS.md']) {
    assert.equal(readFileSync(join(proj, f), 'utf8'), OWN[f], `${f} is the project's and must not change`);
  }
  assert.equal(readFileSync(join(proj, '.claude/commands/dlm-decide.md'), 'utf8'), dlmDecide());
  // the commands with no clash keep their plain names
  assert.ok(existsSync(join(proj, '.claude/commands/inbox.md')));
  const manifest = readJson(join(proj, '.dlm-install.json'));
  assert.deepEqual(manifest.relocated, { '.claude/commands/decide.md': '.claude/commands/dlm-decide.md' });
  assert.ok(manifest.files['.claude/commands/dlm-decide.md'] && !manifest.files['.claude/commands/decide.md']);

  assert.equal(readJson(join(proj, 'dlm.config.json')).paths.generated_dir, 'docs/dlm');
  assert.deepEqual(renderedPaths(proj), ['docs/dlm/STATUS.md', 'docs/dlm/DECISIONS.md', 'docs/dlm/standalone.json']);
  for (const f of renderedPaths(proj)) assert.ok(existsSync(join(proj, f)), `${f} is rendered`);
  assert.equal(sh(proj, 'git ls-files docs/dlm/standalone.json'), 'docs/dlm/standalone.json', 'and committed');

  // workers may not touch dlm's generated files; the project's own root files are ordinary project files again
  const cfg = loadConfig(proj);
  assert.ok(cfg.paths.forbidden.includes('docs/dlm/standalone.json'));
  assert.ok(!cfg.paths.forbidden.includes('standalone.json') && !cfg.paths.forbidden.includes('STATUS.md'));

  // check / render agree with the new place, and never touch the root files
  const check = run('node tools/dlm.mjs check generated', { cwd: proj });
  assert.equal(check.code, 0, check.stdout + check.stderr);
  const rend = run('node tools/dlm.mjs render', { cwd: proj });
  assert.equal(rend.code, 0, rend.stdout + rend.stderr);
  assert.match(rend.stdout, /docs\/dlm\/STATUS\.md/);
  assert.equal(readFileSync(join(proj, 'standalone.json'), 'utf8'), OWN['standalone.json']);

  // doctor names the inbox command that is really there (setup has not run, so doctor itself is not ok yet)
  assert.equal((await doctor(proj)).inbox_cmd, '/inbox');
});

test('upgrade keeps the moved command where it is and never writes over the project\'s own one', () => {
  const proj = existingProject();
  init(proj, { name: 'game', existing: true });
  const dry = upgrade(proj, { dryRun: true });
  assert.deepEqual(dry.create, []);
  assert.deepEqual(dry.remove, []);
  const r = upgrade(proj);
  assert.deepEqual(r.remove, []);
  assert.equal(readFileSync(join(proj, '.claude/commands/decide.md'), 'utf8'), OWN['.claude/commands/decide.md']);
  assert.equal(readFileSync(join(proj, '.claude/commands/dlm-decide.md'), 'utf8'), dlmDecide());
  assert.deepEqual(readJson(join(proj, '.dlm-install.json')).relocated, { '.claude/commands/decide.md': '.claude/commands/dlm-decide.md' });

  // the user then edits dlm's moved copy: that is a conflict (as for any managed file), not a reason for a third copy
  writeFileSync(join(proj, '.claude/commands/dlm-decide.md'), 'my own notes\n');
  const m = readJson(join(proj, '.dlm-install.json'));
  m.files['.claude/commands/dlm-decide.md'] = 'stale';
  writeFileSync(join(proj, '.dlm-install.json'), JSON.stringify(m));
  assert.throws(() => upgrade(proj, { dryRun: true }), /dlm-decide\.md\(你改過/);
});

test('a project with its own /inbox: doctor tells you to type /dlm-inbox', async () => {
  const proj = existingProject({ '.claude/commands/inbox.md': 'the project\'s own inbox\n' });
  const r = init(proj, { name: 'game', existing: true });
  assert.ok(r.relocated.some((x) => x.to === '.claude/commands/dlm-inbox.md'));
  const report = await doctor(proj);
  assert.equal(report.inbox_cmd, '/dlm-inbox');
  assert.match(renderDoctor({ ...report, ok: true, fails: 0, warns: 0, results: [] }), /打 \/dlm-inbox,說你想做什麼/);
});

test('both names taken: init stops and says so, nothing written', () => {
  const proj = existingProject({ '.claude/commands/dlm-decide.md': 'also taken\n' });
  assert.throws(() => init(proj, { name: 'game', existing: true }), /decide\.md\(你的專案已有同名指令,改裝成 \.claude\/commands\/dlm-decide\.md 也撞名\)[\s\S]*--dry-run/);
  assert.ok(!existsSync(join(proj, '.dlm-install.json')));
  assert.equal(sh(proj, 'git status --porcelain'), '');
});

test('a project without its own generated files keeps them at the root (no generated_dir)', () => {
  const proj = existingProject({ 'standalone.json': null, 'STATUS.md': null });
  const r = init(proj, { name: 'game', existing: true });
  assert.equal(r.generated_dir, '');
  assert.equal(readJson(join(proj, 'dlm.config.json')).paths?.generated_dir, undefined);
  assert.ok(existsSync(join(proj, 'standalone.json')) && existsSync(join(proj, 'STATUS.md')));
  assert.ok(loadConfig(proj).paths.forbidden.includes('standalone.json'));
});

test('after install, the project\'s own features/steps and scripts count as code; dlm\'s files do not', () => {
  const proj = existingProject();
  const before = detectProject(proj).code_files;
  init(proj, { name: 'game', existing: true });
  const d = detectProject(proj);
  // game/__init__.py, game/core.py, features/steps/game_steps.py, scripts/check_board.py
  assert.equal(before, 4);
  assert.equal(d.code_files, 4, 'tools/dlm.mjs and the rest of dlm are not the project\'s code');
});

test('the dlm copy inside a project cannot install: upgrade says to use dev-loop-mcp\'s, no stack trace', () => {
  const proj = existingProject();
  init(proj, { name: 'game', existing: true });
  const r = run('node tools/dlm.mjs upgrade', { cwd: proj });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr + r.stdout, /這是專案裡的 dlm\(tools\/dlm\.mjs\),沒有可以安裝的檔/);
  assert.doesNotMatch(r.stderr + r.stdout, /ENOENT|at plannedFiles/);
});
