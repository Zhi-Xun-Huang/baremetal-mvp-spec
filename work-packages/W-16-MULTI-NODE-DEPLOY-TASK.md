# W-16 多機批量部署（規劃整合稿，2026-11-06）

狀態：**草稿，待使用者決定 §5 問題後才開工**。不代表實機操作授權。

來源：五份 herdr 規劃（`outputs/herdr-tasks/`）
- T28a codex：後端批次模型與執行引擎
- T28b claude：OpenStack／Ironic 並行安全性
- T28c agy（p5）：操作介面與確認流程
- T28d agy（p9）：逐台參數與前置檢查
- T28e agy（pA）：測試、分階段上線、操作手冊

主 agent 已讀全部五份並整合；以下為各份一致的結論、彼此衝突處的建議、以及需要使用者決定的事。

## 1. 共識（五份一致，直接採用）

1. **批次＝逐台既有部署 job 的集合**，不新增 OpenStack 寫入路徑。每台仍走單機部署的全部檢查（snapshot、映像、ConfigDrive、儲存目標、VIF），每台仍有自己的 job、事件、收據。Fleet 層只新增：批次計畫、批次確認、排隊與並行控制、逐台狀態彙總。
2. **首版只做「部署」這一步**，對象是已完成前面步驟、處於 available 的機器。不在批次裡做入庫、盤點、擦除、RAID、跑測、回收、驗收。
3. **同一批共用一個核准映像**；每台各自的 OS 目標碟／RAID1、hostname、固定 IP、ConfigDrive。
4. **不自動重試、不一鍵重送、不整批回滾。** failed／unknown 的機器回到單機頁逐台核對；已部署成功的機器逐台走既有回收流程。
5. **取消只停止還沒開始的機器**；已送出寫入的機器不中止、不關機，等它自己的結果。
6. **人工驗收（第 7 步）不可批量**，仍逐台用 KVM 驗。
7. **服務重啟後**：已送出的機器沿用現有續等／unknown 規則；還沒開始的機器**不自動接續**，需重新確認。
8. **批次期間凍結共用基準**：IPA 基準、映像白名單、ConfigDrive 版本不可在批次中途更換。
9. 批次狀態永遠逐台呈現（完成待驗收／進行中／失敗／待核對 unknown／未啟動），不得以單一「成功」覆蓋。

## 2. 衝突與主 agent 建議

| 議題 | 各方 | 建議 |
|---|---|---|
| 同時部署台數 | codex：預設 1、硬上限 2；claude：預設 2、上限 4；agy-pA：先 1 再 2 | **預設 1，R3a 通過後可調到 2**；上限做成設定、程式硬上限 4，等機器變多再實測調升 |
| 一台 unknown 時其他台 | claude：其他照跑；codex、agy-pA：停止派發新台 | **停止派發尚未開始的機器，進行中的跑完**（unknown 可能代表 Ironic／Neutron 共用資源異常） |
| 不合格機器 | agy-p9：計畫前可剔除、確認時整批原子拒絕；claude：剔除該台 | **計畫階段**列出不合格原因、讓操作者剔除；**確認那一刻**必須全部合格（任一台漂移就整批重準備）；**排隊等待期間**某台重驗不過 → 該台標「未啟動（原因）」、其他台繼續 |
| 批次期間的單機寫入 | codex：暫停同域單機寫入 | 採用：批次派發中，其他寫入入口暫停（唯讀查詢照常），避免繞過並行上限 |
| ConfigDrive 怎麼準備 | agy-p5：沿用每台已存的版本；agy-p9：共用範本＋逐台注入 hostname/IP | 見 §5 問題 3 |
| 跑測門檻 | agy-p5：fail／incomplete 擋、none／warn 警告；agy-p9：只警告 | 見 §5 問題 4 |
| 多台確認的防呆 | agy-p5：≥2 台時輸入確認碼（如 `DEPLOY 2`） | 採用 |

## 3. 已知缺口（規劃中發現，先處理）

- **多個 worker 行程同時寫同一個 `jobengine.sqlite` 目前沒有任何測試**（T28a、T28e 都指出 Fleet 讓各節點共用同一個 DB 與 runs 目錄）。現在兩台並行盤點已經在用這個路徑，應最先補多行程測試。
- `fake_openstack.py` 不能指定故障落在哪一台、沒有中間狀態、不檢查固定 IP／VIF 重複，需擴充（預設行為不變）。
- Ironic conductor 併發上限、忙碌時回 503 還是 409、Glance 併發下載行為：程式碼裡查不到，**只能在 R3 實機階段量測**。
- 現在只有 2 台實機：**≥3 台的並行行為在加機器之前只有合成證據**。

## 4. 實作切片（建議順序）

| 切片 | 內容 | 依賴 | 驗收 |
|---|---|---|---|
| S0 測試基礎 | `tests/helpers/batch-rig.mjs`；擴充 `fake_openstack.py`（指定節點故障、狀態機、IP/VIF 衝突、共用容量、虛擬時鐘）；**多行程共用 jobengine.sqlite 測試** | 無，可立刻做 | 既有測試全過；多行程測試連跑 20 次零失敗 |
| S1 唯讀預檢 | 對每台聚合節點／VIF／映像／IPA／ConfigDrive／儲存目標／跨台 IP 與 hostname 唯一性，回逐台合格與原因碼；零寫入 | S0 | 預檢結論與單機 execute 的檢查一致；零寫入斷言 |
| S2 批次計畫與確認 | 持久化 `batch_plans`／`batch_runs`／`batch_members`；計畫凍結逐台參數與 digest；確認＝兩個勾選＋確認碼；冪等鍵 | S1 | 重複鍵去重、已用計畫重送 409、任一台漂移整批重準備 |
| S3 派發與並行 | slot 排程（預設 1）、逐台派發前重驗、unknown 停止派發、取消、行政互斥、單機寫入暫停 | S2 | 合成場景 S1–S6、S12、S13（T28e §2.4） |
| S4 恢復與證據 | 重啟後核對（admitting 中斷、已提交續等、缺證據保持 unknown） | S3 | 各中斷點零重送 |
| S5 介面 | 批量部署入口、選機與逐台參數表、確認畫面、進度看板、手機與 dark mode | S2（契約）、S3 | Playwright：停用原因、作廢計畫、burn-before-send、看板四類狀態、390px 無溢位 |
| S6 操作手冊 | 批次前檢查、監看、unknown 決策樹、回退 | S3–S5 | 依手冊在合成環境走一次部分失敗與 unknown |

分工建議（沿用 cowork 規則，agents 不連實機）：S0 由 agy／codex 並行、S1–S4 codex、S5 agy、獨立審查 claude；整合、實機與部署由主 agent。

## 5. 需要使用者決定

1. **首版範圍**：只做「已 available 機器的部署」、同批同一映像？（建議：是）
2. **同時部署台數**：先 1 台，R3a 通過後開到 2？（建議：是）
3. **ConfigDrive 準備方式**：
   - A：每台先在單機頁存好自己的 ConfigDrive，批次只核對（現有流程，最快可做）
   - B：批次提供共用範本（帳號／SSH 公鑰），自動為每台注入 hostname／IP 產生新版本（多台時省事，但要多一個寫入步驟）
   - 建議：首版 A，B 列第二階段。
4. **跑測門檻**：最新跑測 fail／incomplete 擋下、沒跑或 warn 只警告？（建議：是）Level 0 手動模式不算通過。
5. **上線順序**：R1 只產生批次計畫與單機比對 → R2 兩台並行盤點 → R3a 兩台逐台部署 → R3b 兩台同時部署；每階段都由你當次核准？（建議：是）

## 6. 上線階段（摘自 T28e）

R0 合成測試＋審查全綠 → R1 影子（只產計畫）→ R2 只讀並行 → R3a 2 台序列部署 → R3b 2 台並行 → R4 加機器後擴量。每階段前：當次核准、Demo 無 running／queued、備份；任一 unknown／failed 即停，不進下一階段；單機流程全程不變，隨時可關閉批次入口回退。

## 7. 使用者決定（2026-11-06）

1. 首版範圍：只做已 available 機器的部署，同批同一映像。**採用。**
2. 並行：**先確認批次部署 1 台沒問題，再開多台**（預設並行 1）。
3. ConfigDrive：**採 B**——批次提供共用範本（帳號／SSH 公鑰／cloud-config），自動為每台注入 hostname／固定 IP／MAC 產生新版本；不再要求每台先手動建立。
4. 跑測門檻（2026-11-09 使用者決定）：**跑測結果不擋批次部署**，跑測是客戶回報問題時才使用。預設 none／Level 0 不提示，warn／fail／incomplete 僅顯示警告；門檻仍可設定。跑測尚未收尾（`BURNIN_OPEN`）代表機器被占用，仍會擋下。
5. 上線順序 R1→R2→R3a→R3b，每階段當次核准。**採用。**

## 8. 第一批派工（T29，2026-11-06）

- T29a codex（w1:p1）：S1 唯讀批次預檢（後端＋API，零寫入）。
- T29b agy（w1:pA）：S0 測試基礎（batch-rig、fake_openstack 擴充、多行程共用 jobengine.sqlite 測試）。
- T29c agy（w1:p9）：ConfigDrive 共用範本產生器（純函式＋測試，不接儲存與 API）。
- 待 S2 契約定案後：S5 介面交 agy（w1:p5）；各切片獨立審查交 claude（w1:p6）。

## 9. S2 批次計畫與確認（2026-11-09，未部署）

- 前置（主 agent）：`jobengine.py` 首次開檔競速修正（WAL 切換重試、一般開啟不寫 meta、v1 遷移容忍 duplicate column）；多行程測試收緊為零錯誤。
- T34 codex：`batch-plan.mjs`、`batch-store.mjs`、Fleet／server／contracts；`POST plans`、`POST execute`、`GET batches/:id`。功能開關 `AIDC_BATCH_DEPLOY` 預設關閉。確認後 batch＝`confirmed`、成員＝`pending`，**不派發、不呼叫 bridge、不寫節點 Store**。範本與渲染內容只存批次計畫，寫入節點 ConfigDrive 版本留給 S3。
- T35 agy：36 項對抗測試（並行確認、中途漂移、digest、輸入形狀、密碼回顯、過期、開關、零寫入）。T36 claude：七重點通過。兩者 blocker 0、should-fix 0。
- 主 agent 已修：`concurrency:null`、`namingRule` 型別、v1 遷移競速。保留不修：私網 IP 的逐台原因碼（目前整批 400，fail-closed）、確認重驗所有錯誤統一 409（fail-closed，診斷精度較低）。
- 測試邊界：並行測試為同行程多 SQLite 連線，非真多行程；S3 需補實際 Fleet 重建與多行程情境。

## 10. S3 批次派發與並行（2026-11-09，未部署）

- T37 codex：`batch-dispatch.mjs`；兩階段 claim（pending→admitting→running）、逐台重驗、輪到才寫 ConfigDrive、重用單機 prepare／execute。`remote.py`／`worker.py`／`bridge.mjs` 未改；`controller.mjs` 僅新增 `jobWriteOutcome:<jobId>`。開關 `AIDC_BATCH_DISPATCH` 預設關閉，另需 `AIDC_BATCH_DEPLOY` 與 hardwareEnabled。
- 審查：T39 claude blocker 0／should-fix 0／nit 3；T38 agy（額度用盡後改 Gemini 3.8 Flash）新增 24 項對抗測試，blocker 0／should-fix 0／nit 2。
- 主 agent 修：`BATCH_CONFIGDRIVE_VERSIONS_FULL`、`BATCH_LIVE_READ_FAILED` 專屬原因碼（各加測試）、`drive?.text`、`claim` 回傳狀態同步。保留：計畫建立後收尾跑測會造成該台 `BATCH_MEMBER_DRIFT`，由 S6 手冊說明。
- 開放給 S4：`paused_restart`／`needs_reconciliation` 只能靠取消釋放未啟動成員，unknown 成員的保留與互斥要靠 S4 reconcile 解除；目前沒有解除入口。

## 11. S4 恢復、核對與解除（2026-11-09，未部署）

- T40 codex（第一次只讀任務書就停止，確認無改動後重派）：`batch-recovery.mjs`、`POST reconcile`（逐台核對，single-flight，僅呼叫既有 `resumeJob`）、`POST close`（`acknowledgeUnknown`＋`CLOSE <n>`，轉交單機圍欄，新終態 `closed_unresolved`）。`remote.py`／`worker.py`／`bridge.mjs` 未改。
- 審查：T42 claude blocker 0／should-fix 0／nit 2／observation 2。T41 agy（Gemini 4 Argon）新增 17 項對抗測試，6 項重現缺陷。主 agent 逐項讀碼確認皆為真，claude 未抓到；皆不會重複部署，但會卡住批次或占住保留。
- 主 agent 修：F-1／F-5／claude N-1（cancel 對 paused_restart 不再進 draining，改 needs_reconciliation，全部終態即收斂）；F-1b（共用 `finalize` 一律釋放 reserved）；F-2（入場中斷的讀取失敗保留可判定未送出的依據）；F-3（job 與子計畫須符合凍結節點與輪次）；F-4（`Store.jobByPlan`、子計畫 consumed 皆納入未送出判定）。6 項 todo 已轉正式測試。
- 已知語意：`queued` job 不會被 reconcile 續等，靠 close 或重啟收斂；reconcile 逐台序列，resumeJob 無額外逾時，依賴 bridge 60 秒。

## 12. S5 批次部署介面（2026-11-09，未部署）

- 主 agent 前置：`GET /batch-deploy/batches`（最新 20 批＋預設範本）、`capabilities.batchDeploy／batchDispatch`。
- T43 agy（Gemini 4 Argon）：`BatchDeployDialog.vue`、`BatchProgressBoard.vue`、`client.ts`、`App.vue`、在地化。`batchDeploy` 非 true 時無入口、無批次請求；同時部署固定 1 台不可調；確認碼手動輸入；無重試／重送按鈕。
- T44 codex：55 項 Playwright 測試，抓到 F1（5xx 原文回顯）、F2（清單失敗無提示）。主 agent 修復：批次 5xx 固定訊息、`batch-list-error` 提示，兩項 `test.fail` 轉正式測試；codex 標 F1 為 blocker，但後端本來只回固定文字，屬縱深防禦。
- T45 claude：blocker 0／should-fix 0／nit 2／observation 2，F1／F2 修復核實。主 agent 另修 T45-1（preflight 與 GET 清單的意外例外不回顯、不造成未處理 rejection）。T45-2（批次請求無逾時）未修，屬體驗問題。
- 未驗證：真實後端故障、實機互動；介面僅 Edge 測試。
- 下一步：S6 操作手冊；上線前需要使用者逐階段核准 R1→R2→R3a→R3b。

## 13. R1 影子階段上線（2026-11-09 06:09 UTC，使用者核准）

- 部署前：四個節點無 open／pending。備份 `/root/w16-r1-backup-202611090609.tgz`、`/root/demo.env.before-w16-r1-202611090609`。
- 部署：`server/batch-*.mjs`（6 個新檔）、`controller.mjs`、`fleet.mjs`、`jobengine.py`、`server.mjs`、`store.mjs`、`dist`。未帶 `fake_openstack.py`（測試替身）與 `pilot-config.mjs`。
- `demo.env` 新增 `AIDC_BATCH_DEPLOY=1`；**未設定 `AIDC_BATCH_DISPATCH`**，程序環境已核對。服務 active，11 個檔案雜湊與本機一致，首頁指向 `index-DpceOceU.js`，未登入呼叫 plans 回 401。
- 回退：還原上述 tgz、刪除 `server/batch-*.mjs`、還原 `demo.env`、重啟服務。
- R1 待使用者實際操作畫面：建立計畫、確認與取消。確認後的批次停在 `confirmed`，不派發；保留機器直到取消。

## 14. 開啟派發並直接進入同時多台（2026-11-09 07:56 UTC，使用者決定）

- 使用者決定**跳過 R3a 逐台階段**，直接同時部署多台；R2 併行盤點由使用者自行跑過。取代 §5／§7 的「先 1 台、R3a 通過後開到 2」。
- 介面：`BatchDeployDialog.vue` 新增同時部署上限 1–4，預設 2，變更即作廢舊計畫；`BatchProgressBoard.vue` 新增「派發開啟但停在 confirmed」提示（`BatchDispatcher.start` 在確認當下遇到其他工作或查詢會不啟動，且不會補開始）。後端未改。UI 58 項、vue-tsc 通過。
- 部署：只換 `dist`（`index-CBsibvG8.js`），`demo.env` 新增 `AIDC_BATCH_DISPATCH=1`。部署前五個節點無 running／queued／未解決 unknown，11 個 server 檔雜湊與本機一致。備份 `/root/w16-r3b-backup-202611090756.tgz`、`/root/demo.env.before-w16-r3b-202611090756`。
- 回退：還原 tgz 的 `dist`、還原 `demo.env`、重啟服務。
- 未驗證：批次派發尚未在實機跑過；併行僅合成測試；≥3 台僅合成測試。

## 15. 首次實機批次與介面修正（2026-11-09）

- 實機結果：批次 299b27c2，aidchulk03→worker01、aidchela01→worker02，同時 2 台，16:22 UTC+8 開始，16:32／16:33 完成，兩台均到登入畫面。W-16 流程首次在實機走通；驗收仍由操作者逐台進行。
- 使用者回饋修正（09:02 UTC 部署，備份 `/root/w16-polish-backup-202611090902.tgz`）：
  - `Fleet.batchRefresh`／`batchBeforeConfirm`：預檢、產生計畫、確認前先唯讀重讀相關節點，60 秒新鮮度檢查未放寬；確認前等待所有節點進行中的查詢，避免 `BatchDispatcher.start` 拒絕而停在 confirmed。
  - 移除同時部署上限選項，改為 `min(所選台數, 2)`，取代 §14 的 1–4 選擇。
  - 映像選單與重新讀取按鈕固定同一行；新增「重新檢查機器狀態」。
- 測試：node 388、UI 批次 60、vue-tsc 通過。
- 註：aidchulk03 的 MAC `00:11:22:33:44:55` 為員工實際燒錄，非佔位值。
- 後續順序（使用者）：先完成各步驟批次作業 → 寫一次文件（含 S6 操作手冊）→ 更換介面風格。
