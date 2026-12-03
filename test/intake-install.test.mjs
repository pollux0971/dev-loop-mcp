import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { loadDag } from '../tools/lib/dag.mjs';
import { decide } from '../tools/lib/inbox.mjs';
import { init, upgrade } from '../tools/lib/install.mjs';
import { applyProposal, proposeFeature } from '../tools/lib/intake.mjs';
import { append, readEvents } from '../tools/lib/ledger.mjs';
import { tick } from '../tools/lib/orchestrator.mjs';
import { renderAll, renderedPaths, writeRendered } from '../tools/lib/render.mjs';
import { replay } from '../tools/lib/state.mjs';
import { readJson, sha256, writeJson } from '../tools/lib/util.mjs';
import { CALC, CALC_GHERKIN, cleanup, makeProject, sh, tempDir } from './helpers.mjs';

after(cleanup);
const put = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };

describe('dlm init / upgrade', () => {
  test('非空目錄沒加 --existing 拒絕;--existing 遇到內容不同的受管檔就一個都不寫', () => {
    const dir = tempDir();
    put(join(dir, 'README.md'), 'mine');
    assert.throws(() => init(dir), /不是空目錄/);
    put(join(dir, 'prompts/worker.md'), '我自己的 worker prompt');
    assert.throws(() => init(dir, { existing: true }), /prompts\/worker\.md/);
    assert.ok(!existsSync(join(dir, 'tools')), '衝突時一個檔都沒寫');
  });
  test('--existing:你的 package.json 等 seed 檔保留不動', () => {
    const dir = tempDir();
    put(join(dir, 'package.json'), '{"name":"legacy"}');
    const r = init(dir, { existing: true });
    assert.ok(r.kept.includes('package.json'));
    assert.equal(readFileSync(join(dir, 'package.json'), 'utf8'), '{"name":"legacy"}');
  });
  test('upgrade:沒改過的受管檔可更新、刪掉的補回;你改過的 → 衝突、一個都不寫', () => {
    const proj = join(tempDir(), 'p');
    init(proj, { name: 'x' });
    assert.deepEqual(upgrade(proj).update, [], '同版本升級什麼都不用動');
    rmSync(join(proj, 'docs/dlm/ROLES.md'));
    assert.deepEqual(upgrade(proj).create, ['docs/dlm/ROLES.md']);
    // Simulate "installed with the old content, then dlm was updated": change both the files and the manifest to the old version
    const manifest = readJson(join(proj, '.dlm-install.json'));
    writeFileSync(join(proj, 'prompts/worker.md'), 'old version');
    manifest.files['prompts/worker.md'] = sha256('old version');
    writeJson(join(proj, '.dlm-install.json'), manifest);
    sh(proj, 'git add -A && git -c user.name=t -c user.email=t@t commit -qm old');
    assert.deepEqual(upgrade(proj, { dryRun: true }).commit, undefined, 'dry-run 不寫也不 commit');
    const up = upgrade(proj);
    assert.deepEqual(up.update, ['prompts/worker.md']);
    assert.ok(up.commit, '升級完就 commit(tick 才不會因為有未 commit 的變更停下來)');
    assert.equal(sh(proj, 'git status --porcelain'), '');
    assert.match(sh(proj, 'git log -1 --format=%s'), /^dlm upgrade /);
    // The user changed it themselves → conflict
    writeFileSync(join(proj, 'prompts/critic.md'), '我改過的 critic');
    writeFileSync(join(proj, 'docs/dlm/VERIFIER.md'), 'changed too');
    assert.throws(() => upgrade(proj), (e) => /prompts\/critic\.md/.test(e.message) && /docs\/dlm\/VERIFIER\.md/.test(e.message));
    assert.equal(readFileSync(join(proj, 'prompts/critic.md'), 'utf8'), '我改過的 critic', '衝突時不覆蓋');
  });
  test('upgrade while the background loop is mid-tick: the commit never pairs fresh generated files with an older ledger', () => {
    // the last seq a committed generated file says it was rendered from, and the last seq of the committed ledger
    const headSeqs = (proj) => {
      const status = renderedPaths(proj).find((p) => p.endsWith('STATUS.md'));
      const rendered = Number(/from ledger seq (\d+)/.exec(sh(proj, `git show HEAD:${status}`))[1]);
      const ledger = sh(proj, 'git show HEAD:ledger/events.jsonl').trim().split('\n').map((l) => JSON.parse(l).seq).at(-1);
      return [rendered, ledger];
    };
    // a tick appends events and re-renders in the working tree, and commits both at its end
    const midTick = (proj) => {
      append(proj, 'orchestrator', 'note', { text: 'mid-tick' });
      const dag = loadDag(proj);
      const events = readEvents(proj);
      writeRendered(proj, renderAll(proj, dag, replay(events, dag), events));
    };
    // a project whose ledger and generated files are already committed
    const started = () => {
      const proj = makeProject();
      midTick(proj);
      sh(proj, 'git add -A && git -c user.name=t -c user.email=t@t commit -qm state');
      return proj;
    };

    // tick.lock free: generated files go in together with the ledger they came from
    const idle = started();
    midTick(idle);
    upgrade(idle);
    const [r1, l1] = headSeqs(idle);
    assert.equal(r1, l1, 'committed generated files match the committed ledger');
    assert.equal(sh(idle, 'git status --porcelain -- ledger'), '', 'the ledger went into the upgrade commit');

    // a tick holds tick.lock: leave the generated files and the ledger to that tick's own commit
    const busy = started();
    const before = headSeqs(busy);
    mkdirSync(join(busy, '.dlm'), { recursive: true });
    writeFileSync(join(busy, '.dlm', 'tick.lock'), String(process.pid));
    try {
      midTick(busy);
      const up = upgrade(busy);
      assert.deepEqual(headSeqs(busy), before, 'HEAD keeps a consistent pair');
      assert.match(up.note ?? '', /tick/);
    } finally {
      rmSync(join(busy, '.dlm', 'tick.lock'), { force: true });
    }
  });
  test('已經有 git 的既有專案:init --existing 把 dlm 的檔 commit、.gitignore 補 .dlm/,不碰使用者 staged 的東西;沒 commit 的舊專案 doctor 指出、upgrade 補上', async () => {
    const dir = tempDir();
    put(join(dir, 'app.py'), 'print(1)\n');
    put(join(dir, '.gitignore'), '__pycache__/\n');
    sh(dir, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm legacy');
    put(join(dir, 'notes.txt'), 'mine, staged but not committed\n');
    sh(dir, 'git add notes.txt');
    const r = init(dir, { existing: true });
    assert.equal(r.git, 'existing');
    assert.ok(r.committed, 'dlm 的檔 commit 了');
    const tracked = sh(dir, 'git ls-tree -r --name-only HEAD');
    for (const f of ['tools/dlm.mjs', '.dlm-install.json', 'dag.json', 'dlm.config.json', 'AGENTS.md', 'STATUS.md']) assert.match(tracked, new RegExp(`^${f.replace('.', '\\.')}$`, 'm'), f);
    assert.doesNotMatch(tracked, /^notes\.txt$/m, '使用者 staged 的東西不會被 dlm 的 commit 帶走');
    assert.match(sh(dir, 'git status --porcelain'), /^A  notes\.txt$/m, '還在 staged');
    assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^__pycache__\/\n# dlm[^\n]*\n\.dlm\/\n/);
    assert.match(sh(dir, 'git log -1 --format=%s'), /^dlm init --existing$/);

    // How it looked before 4.7.3: installed but not committed
    const old = tempDir();
    put(join(old, 'app.py'), 'print(1)\n');
    sh(old, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm legacy');
    init(old, { existing: true, commit: false });
    const { doctor } = await import('../tools/lib/doctor.mjs');
    const before = (await doctor(old)).results.find((x) => x.name === 'dlm 的檔');
    assert.equal(before.status, 'fail');
    assert.match(before.detail, /tools\/dlm\.mjs/);
    assert.match(before.fix, /upgrade/);
    const up = upgrade(old);
    assert.ok(up.commit, '同版本也會把沒進 git 的 dlm 檔 commit');
    assert.match(sh(old, 'git ls-files'), /^tools\/dlm\.mjs$/m);
    assert.equal((await doctor(old)).results.find((x) => x.name === 'dlm 的檔').status, 'ok');
  });
  test('init 產生的新專案:placeholder 已填、產生檔一致', () => {
    const proj = join(tempDir(), 'p');
    init(proj, { name: 'hello-app' });
    assert.match(readFileSync(join(proj, 'AGENTS.md'), 'utf8'), /^# hello-app/);
    assert.equal(readJson(join(proj, 'package.json')).name, 'hello-app');
    assert.equal(sh(proj, 'git status --porcelain'), '');
  });
});

describe('intake', () => {
  test('提案沒被批准前,tick 不會寫進 DAG;被拒絕也不會', async () => {
    const proj = makeProject();
    const p = proposeFeature(proj, CALC, CALC_GHERKIN);
    await tick(proj);
    assert.equal(loadDag(proj).nodes.length, 0);
    decide(proj, `node:${p.id}`, 'no', '先不要');
    await tick(proj);
    assert.equal(loadDag(proj).nodes.length, 0);
    assert.throws(() => applyProposal(proj, p.id), /被拒絕/);
  });
  test('提案不合法直接擋:沒有 gherkin、整合點沒有 @e2e、懸空依賴', () => {
    const proj = makeProject();
    assert.throws(() => proposeFeature(proj, CALC, null), /沒有 gherkin 不寫程式/);
    assert.throws(() => proposeFeature(proj, { id: 'I1', kind: 'integration', title: 't', intent: 'i', owns: ['packages/app/**'] }, 'Feature: x\n  Scenario: y\n'), /@e2e/);
    assert.throws(() => proposeFeature(proj, { ...CALC, depends_on: ['ghost/v1'] }, CALC_GHERKIN), /ghost\/v1/);
  });
});
