# Intake:新功能、既有專案

不管哪種來源,同一個入口,同一個規則:**先提案,你批准,dlm 才寫進 DAG**。提案在 `ledger/proposals/`,決定 ref 是 `node:<提案id>`。

## bundle(一整個版本,v4)

`dlm intake bundle --spec v2.json`。檔案格式:

```json
{ "release": "v2", "goal": "這一版使用者能做什麼", "roadmap": "# 路線圖\n…(選填,存成 docs/ROADMAP.md)",
  "nodes": [ { "id": "ledger/v2", "...": "同 feature 的 spec", "gherkin_file": ".dlm/intake/ledger-v2.feature" },
             { "id": "I2", "kind": "integration", "depends_on": ["ledger/v2"], "gherkin_text": "…@e2e…" } ] }
```

- 一定要有一個整合點,而且依賴這一版所有其他節點(真的不需要就寫 `no_integration_reason`)。
- 這一版裡沒有內部依賴的節點,自動加上「上一版的整合點」當依賴。
- 一個提案、一個決定:使用者一次批准整版。

## feature(單一節點)

`dlm intake feature --spec spec.json --gherkin x.feature`。spec 欄位:`id`(`<能力>/v1`、整合點 `I1`、共用 `shared/<名字>`)、
`title`、`intent`(≤300 字)、`owns`、`depends_on`、可選 `standalone`、`release`、`accept`(預設是技術棧的 `accept_cmd`,node-ts 是 `npm run accept -- <gherkin>`,python 是 `.venv/bin/python scripts/accept.py <gherkin>`;技術棧沒有預設時必填)、`tier`、`pipeline`。
`owns` 放在技術棧的 layout 規定的位置(`stack.json` 的 `layout.hint`;node-ts:`packages/<能力>/**`,python:`src/<能力>/**`),不在裡面時提案會帶 warning(新專案才檢查)。
python 專案的 intent / gherkin 寫執行方式時用 `.venv/bin/python scripts/run.py <套件> [參數]`(在根目錄直接 `python -m <套件>` 不行)。
`shared` 節點沒有預設的 gherkin 路徑:要機器驗收就自己寫 `gherkin` 與 `accept`,不然不要附 gherkin。

## 既有專案(brownfield,v4.5)

`dlm setup` 選 Brownfield 後,`project.mode = "brownfield"`,gate 跑專案自己的測試指令(`gates.commands`,例 `{"test": "python3 -m pytest -q"}`)。
接手時跑一次 `dlm onboard`:測試基線(`docs/dlm-baseline.json`)、`docs/AS-IS.md` 草稿、ROADMAP v0。之後的規則:

- **測試基線**:合併前的 gate 紅了,但失敗的測試全都在基線裡 → 算通過(主控台顯示 ≈)。多一個不在基線的紅就擋。
  看得懂的輸出:pytest(含 collection error)、unittest、go test、cargo test、node --test、vitest、jest、cucumber,
  以及 ruff / flake8 / pylint、mypy、tsc、eslint、go vet(名字是「檔案:規則」);看不懂的一律當紅。基線有看不懂、超過時限、
  之後才加、指令換了的 gate 時,收件匣會出現 `BASELINE` 一項並附修法(通常是修好後 `dlm baseline`)。
- **characterize 棒**:節點的 `owns` 涵蓋主線上已有的程式檔時,提案自動加
  `"characterize": { "targets": [既有檔], "tests": [釘住它們的測試檔], "cmd": "只跑這些測試的指令" }`,pipeline 變成
  `characterize → test → dev`。characterize 棒只能寫 `tests`、不能改任何原始碼,`cmd` 必須在現在的程式上綠;
  之後每一棒都不能改這些測試,實作棒還要讓 `cmd` 維持綠。一次最多 10 個檔;`"skip": "理由"` 可以不釘。
- **accept 與 tests**:技術棧沒有預設驗收指令(或既有專案沒有它要的東西,node-ts:`accept` script,python:`scripts/accept.py`)時,節點要自己寫 `accept`(專案的測試指令,只跑這個節點的測試),
  建議也寫 `tests`(這個節點的測試檔 glob)。gherkin 仍是規格,測試棒照每個場景各寫一個測試。
- 既有專案 `dlm init --existing` 不裝任何技術棧範本(package.json、tsconfig、scripts/*.ts…),gate 跑專案自己的測試。
- **跟專案自己的流程共存(v4.13)**:先用 `dlm init . --existing --dry-run` 看會寫哪些檔。專案已經有同名的指令(例如自己的 `/decide`)時,
  dlm 的版本裝成 `.claude/commands/dlm-<名字>.md`(`/dlm-decide`),記在 `.dlm-install.json` 的 `relocated`。專案已經有自己的
  `STATUS.md`、`DECISIONS.md` 或 `standalone.json` 時,dlm 的產生檔放在 `docs/dlm/`(`dlm.config.json` 的 `paths.generated_dir`),根目錄的檔是專案的,worker 可以照工單改。

匯入別的 repo(import)在 v4.1 拿掉了(實跑沒用到),v4.5 也沒有加回來。
