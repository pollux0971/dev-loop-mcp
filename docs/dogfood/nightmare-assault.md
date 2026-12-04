# 實跑紀錄:用 dlm 接手 nightmare-assault

nightmare-assault 是一個既有的 Python 專案(LLM 驅動的文字恐怖遊戲):追蹤的檔約 3800 個、`tests/` 底下 777 個測試檔(8000 多個測試)、
`features/` 底下 pytest-bdd 的 gherkin 步驟,而且有自己一整套開發流程(自己的 `/decide`、自己的 `standalone.json` 與 gate 工具、
自己的狀態表)。這種「有自己流程的大型既有專案」是 4.12 以前的 dlm 接不住的,所以拿它當 4.13 的實戰測試。

規則:每個卡住的地方都記在這裡。別的既有專案也會碰到的,修進 dlm;只有這個專案才有的,在專案那邊處理。

## 第 0 步:用 4.12.0 在複本上跑一次(2026-12-02)

在 git clone 出來的複本上跑 `dlm init . --existing` → `dlm setup` → `dlm onboard`,真正的專案資料夾沒動。

| # | 碰到什麼 | 別的專案也會碰到? | 結果 |
|---|---|---|---|
| F1 | `init --existing` 一個檔都沒寫就停下來:專案已經有自己的 `.claude/commands/decide.md`(內容不同) | 會:很多專案有自己的 slash command | 4.13 修(`04655a8`):dlm 的裝成 `/dlm-decide`;`init --dry-run` 先列出來 |
| F2 | 把專案的 `.claude/commands/decide.md` 移開再裝:專案自己的 `standalone.json` 被重新產生成 `{}`。主線上因此多了 4 個紅的測試(專案自己的 gate 測試讀這個檔) | 會:`STATUS.md`、`DECISIONS.md`、`standalone.json` 都是常見檔名 | 4.13 修(`04655a8`):專案已有這些檔時,dlm 的產生檔放 `docs/dlm/` |
| F3 | 合併 gate 只有 `check:dlm → test`(`.venv/bin/python -m pytest -q`)。專案的 `testpaths = ["tests"]`,所以 `features/` 的 gherkin 步驟在 gate 裡從來沒跑 | 會:testpaths 只寫一部分很常見 | 4.13 修(`7b803b2`、`4274d07`):setup 問要不要把 testpaths 以外的測試資料夾當成自己的 gate;有 pytest-bdd 步驟時改用 `scripts/accept.py` |
| F4 | `tests/` 和 `features/` 要分兩個 pytest 行程跑(兩邊的 conftest.py 放在同一個行程會打架)。單一 gate 指令做不到 | 會 | 4.13 修(`7b803b2`):每個測試資料夾是自己的 gate、自己的行程 |
| F5 | 重跑 `dlm setup` 會把手加的 gate 洗掉 | 會 | 4.13 修(`7b803b2`) |
| F6 | 專案自己的 `features/steps/*.py`、`scripts/` 不算程式碼(dlm 當成自己的檔),AS-IS 草稿也看不到 | 會 | 4.13 修(`04655a8`) |
| F7 | 基線看不懂的紅、跑超過時限的 gate,只寫在 `docs/dlm-baseline.json` 的 note,要等到合併被擋才發現 | 會 | 4.13 修(`4792592`):收件匣的 `BASELINE` 項、`dlm doctor` |
| F8 | dlm 的 `scripts/accept.py` 認不得用相對路徑綁 feature 的步驟模組(`scenarios("../04-flow/phase-1.feature")`),而且會把 `conftest.py` 當成測試檔交給 pytest | 會:pytest-bdd 的預設寫法 | 4.13 修(`4274d07`) |

量測(同一台機器,ext4 / NVMe):

| 項目 | 時間 |
|---|---|
| `dlm onboard`(基線:跑一次 `tests/` 全套) | 8 分 10 秒,記到 6 個本來就紅的測試(其中 4 個是 F2 造成的) |
| 每一棒的複製與比對(worktree、複製、manifest 兩次、`.venv` 指紋兩次、驗收用的複本) | 加起來不到 1 秒 |
| 595 MB、6900 個檔的 `.venv` 指紋 | 0.06 秒 |

所以原本計畫的「大專案變快」(改複製方式)不做:量出來不慢。花時間的是專案自己的測試。

## 驗證:用 4.13 在新的複本上重跑(2026-12-02)

| | 4.12.0 | 4.13(這次) |
|---|---|---|
| `init --existing` | 撞名停下來,一個檔都沒寫 | `--dry-run` 先列出;dlm 的 `/decide` 裝成 `/dlm-decide`,沒有衝突 |
| 專案自己的 `standalone.json` | 被重新產生成 `{}` | 一個字都沒變;dlm 的產生檔在 `docs/dlm/` |
| 合併 gate | `check:dlm → test` | `check:dlm → test → accept`(`scripts/accept.py` 跑 8 個 pytest-bdd 步驟模組) |
| 主線上本來就紅 | 6 個(4 個是 F2 造成的) | 1 個(`tests/test_i1_marker_gate.py::test_a_typo_marker_selects_nothing`,跟 dlm 無關) |
| `dlm onboard` | 8 分 10 秒 | 13 分 52 秒(多跑了 accept) |
| 收件匣 / doctor | — | 沒有 `BASELINE` 項;doctor 的測試基線 ✓ |

另外:Verifier 改用自架的 27B 模型(`tools/openai-chat.mjs`),真的題目 24 次全對、兩種問法一致,每次約 3 秒。

## 第一版施工(2026-12-02 晚上起)

| # | 碰到什麼 | 別的專案也會碰到? | 結果 |
|---|---|---|---|
| F9 | `dlm setup` 裝 `scripts/accept.py` 時改了 `.dlm-install.json` 卻沒 commit,doctor 說 tick 會拒絕執行 | 會 | 4.13 修(`9d8607f`) |
| F10 | 在專案裡跑專案自己的 `tools/dlm.mjs upgrade`:ENOENT 堆疊(README 也寫成「在專案裡跑 `dlm upgrade`」) | 會 | 4.13 修(`8af9586`) |
| F11 | 每一棒只要跑了專案的測試就被退回:測試寫出 `dev/reports/degraded-witness/*.jsonl` 和一個 symlink,缺設定檔時還自動產生 `config/config.json`,全都在專案的 `.gitignore` 裡。characterize 棒 2 次、test 棒 3 次全是這個原因,之後卡住等使用者 | 會:測試報告、log、快取 | 4.13 修:被專案 ignore、不在 allowed_paths 的檔留在副本,不算越界 |
| F12 | characterize 棒把節點要改掉的舊行為也釘住了(測試名字就叫 `..._yet`、`..._today`,例如「未知的模式不會被拒絕」)。實作棒做完後兩邊不可能同時綠,回報「測試寫錯」;收件匣建議「退回測試棒」,但測試棒不准改 characterize 測試,退回也只會再卡 | 會:只要節點改的是既有行為 | 4.13 修:characterize 棒不釘規格要改掉的行為;test-fix 棒可以改 findings 指出的那幾條 characterize 測試 |
| F13 | 用訂閱帳號跑,CLI 回報的花費(照 API 價估算)被算進每日 $30 上限:半天估到 $13,照這速度下午就會停工,其實一毛錢都沒花 | 會:用月費方案的都會 | 4.13 修(`32ec466`):dlm 帳號跑的記成「月費額度(估)」,不算進上限 |
| F14 | 背景迴圈正跑到一半時 `dlm upgrade`:升級的 commit 收進了那一輪剛重畫的 `STATUS.md`(帳本 #117),帳本卻還是 #115。之後合併前的全 gate 跑 `dlm check` 一直紅,一棒白做被退回 | 會 | 4.13 修(`14f3b34`):upgrade 拿著 tick.lock 把產生檔跟帳本一起 commit;有 tick 在跑就留給它 |
| F16 | 升級後背景迴圈還在跑啟動時的舊程式,修正要手動重開才生效 | 會 | 4.13 修(`14f3b34`):每一輪之間發現 `.dlm-install.json` 變了就用新程式重開自己 |
| F17 | I1 的 worker 發現 headless(`--no-llm`、seed 42)世界的致命規則不在 `horror_endings` 的清單裡、世界也沒有出口和關鍵線索,結局走不到;提了前置子節點 `horror-endings/v1.1`(改 I1 範圍外的檔)。dlm 建議「不加,在原範圍內完成」= 死路 | 會:整合點只擁有自己的腳本,找到的缺口一定在範圍外 | 4.13 修:範圍外的 prereq 建議 yes(還是要使用者批准);followup 照舊建議 no |
| F18 | 使用者開了 L2(原話「照 AI 建議就好」),F17 那個範圍外的前置子節點還是停下來等他按;使用者也要求 Critic 要看得到之前的回答,防鬼打牆 | 會:整合點的缺口都在範圍外,L2 還是天天要人按 | 4.13 修:L2 有 Critic 時範圍外的 prereq 交 Critic(同一個節點只交一次,之後問使用者);每次叫 Critic 都附這個節點的回答紀錄(使用者原話、Critic 判決、指引、退回) |
| F19 | `horror-endings/v1.1` 做完、自己的 3 個場景全綠,卻卡在驗收:worker 的提案沒寫 accept,dlm 抄了 I1 的 `accept.py docs/integration/i1.feature`,那是父節點的場景,子節點不准寫它的步驟,永遠過不了 | 會:提案沒寫 accept 的子節點都會 | 4.13 修:父節點的指令裡有父節點的 gherkin,就換成子節點的 gherkin;已經建好的節點不會自動改 |
| F20 | I1 合併、請使用者試玩:說明只有一句「用 `scripts/run.py <套件>`」,這個專案沒有這個檔(dlm 在既有專案只裝 `accept.py`);worker 這棒只跑了測試,沒留下開程式的指令 | 會:既有的 Python 專案都沒有 run.py | 4.13 修:提示要有 `scripts/run.py` 才給;沒指令時直說,指到 README 和 report |
| F21 | 使用者打開主控台(`dlm dashboard --serve`)要回答 I1 的試用:規劃頁的「請你試用」卡片只有場景、沒有輸入框;底下那行像輸入框的其實是提示,還寫「要新功能在 Front 說」,看起來像沒事等他 | 會:每一版都要人試用 | 4.13 修:等你的試用卡片直接有感想欄和可以/不行按鈕;提示把試用也算成等你 |
| F22 | 主控台只能看和按按鈕,使用者想直接問問題(「我要詢問問題的輸入框」),接著想「截圖詢問」,只能回 Claude Code 問 | 會 | 4.13 加:規劃頁的問答框與 `dlm ask`(可附截圖),借 Critic 的帳號唯讀回答,不進帳本、不算決定 |

## 還沒解決

| # | 是什麼 | 打算 |
|---|---|---|
| O1 | 每次合併都跑一次 `tests/` 全套(8 分鐘)加上 accept(約 6 分鐘)。一版有好幾棒時,光是 gate 就要很久 | 先實際跑一版看總時間再決定(例如只跑受影響的測試) |
| O2 | 兩套流程:專案的 `FEATURE.md` phase 表是它的「唯一狀態來源」,dlm 的是 dag + 事件帳 | 專案這邊處理:新工作的狀態由 dlm 管,phase 表留著當歷史(使用者 2026-12-02 同意) |
| O3 | 專案的規則禁止 `git reset --hard`、`git clean -fd`;dlm 退回一棒時會在**自己的** worktree 裡用這兩個 | 不改 dlm(只動 dlm 自己的 worktree,不碰使用者的工作區);在專案的規則裡寫明這個例外 |
| O4 | 專案的分支命名(`feature/<能力>-phase-N`)與合併訊息格式(`verify: pass`),跟 dlm 的(`dlm/<節點>`、`dlm: accept ...`)不同 | 專案這邊處理:dlm 管的工作照 dlm 的格式 |
| O6 | 下一版的節點一律等上一版的整合點(intake 自動加依賴):v1 是一條鏈時,v2 的 5 條平行線也要等 v1 全部做完、使用者試玩完才開始。parallel 設多大都用不到 | 先記著;之後看要不要讓「不碰上一版檔案」的節點先開工(要使用者決定) |
| O7 | 一次提一整版時,節點 intent 超過 300 字只說「長度 > 300」。實作細節沒地方放,只好塞進 gherkin 的 Feature 說明 | 先記著;看要不要給節點一個放實作備註的欄位 |
| O8 | 2026-12-03 這台機器連 API 時短暫出現 TLS 憑證主機名不符(`tls_cert_invalid`),test 棒連失敗 3 次。dlm 正確判成基礎設施失敗(不算嘗試次數、60/120/240 秒退避),網路恢復後第 4 次正常開跑。但第 1 次已經做了 22 輪($1.78)才斷,工作全丟、從頭再來 | 先記著;看要不要在基礎設施失敗時接續同一個 worker session,而不是重新派工 |
| O5 | 複本也會被 `dlm init` 自動登記進這台電腦的專案清單 | 用完 `dlm project remove`;之後看要不要給 init 一個不登記的選項 |
