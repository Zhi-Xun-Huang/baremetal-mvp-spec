# W-17 各生命週期步驟的批次作業

使用者決定（2026-11-09）：每個步驟各做一個批次，不做一條龍。完成後寫一次文件（含 W-16 S6 操作手冊），再更換介面風格。

## 順序
| 階段 | 內容 | 狀態 |
|---|---|---|
| S1 | 批次動作框架（部署為第一個轉接器） | 已部署，操作者實機驗證通過（2026-11-16） |
| S2 | 硬體盤點（一併處理「盤點完要等其他機器沒任務才能核定硬碟」） | 已部署，操作者實機驗證通過（2026-11-16） |
| S3 | 網路與部署準備（第 5 步） | 已部署，操作者實機驗證通過（2026-11-16） |
| S4 | 回收至可管理 | 已部署，操作者實機驗證通過（2026-11-16） |
| S5 | 磁碟擦除與 OS 儲存配置 | 已部署，操作者實機驗證通過（2026-11-16） |
| S6 | 退役與回收入池（含第 7 步批次驗收與開始新一輪） | 已部署 2026-11-16，待實機驗證 |

維持單台：入庫建檔、開機與交付驗收、退出並刪除機器、GPU 跑測。

## S1 結果（2026-11-09）
- T46 codex 實作；T47 agy 對抗測試；T48 claude 審查；T49 claude 複查修正。
- 新檔：`server/batch-core.mjs`、`batch-actions.mjs`、`batch-deploy.mjs`。修改：`batch-plan`、`batch-dispatch`、`batch-recovery`、`batch-store`、`fleet` 批次區段。HTTP、畫面、資料庫結構不變；原有批次測試檔未改。
- 轉接器介面見 `outputs/herdr-tasks/T46-codex-W17-S1-batch-action-framework-REPORT.md`。

### 審查發現與處理
- **Blocker（T47 F-B1／T48 B-1）**：`execute` 在建立工作前被拒絕時，成員判 `unknown`，之後核對、取消、結案都解不開，全域批次鎖永久占用。起因是任務書「executing 之後一律不可判未開始」過於絕對。修正：查無 `child_idem` 且子計畫未使用 → `blocked`（`store.begin` 在同一交易寫入工作、冪等鍵、計畫使用，可證明未開始）；子計畫已使用但查無紀錄 → `unknown`；無 `job_id` 的 `BATCH_LOCAL_RESULT_UNCERTAIN` 可由 reconcile 收斂。
- Should-fix：`failureOutcomeOf` 隔離轉接器失敗判定；`actionFields`／`actionMessage` 隔離顯示投影；轉接器消失時 `reconcile` 先轉 unknown、`close` 僅驗通用綁定；`confirmation` 收複本且必須非空字串。
- Nit：`privateFields` 保留鍵補齊；`unknownAction` 保留原 `stop_reason`。

### 已知保留
- `matchesChild` 不符的成員（證據矛盾）在轉接器仍註冊時無 API 可解，與重構前相同，屬需人工介入的設計取捨。
- `controller.mjs:430` 的 `jobWriteOutcome` 只有 deploy 會寫；新轉接器的 `failureOutcome` 無證據時要回 unsafe。
- HTTP／UI／contracts 仍為部署專屬，S2 決定如何開放其他動作。沒有逐動作的功能開關，S2 需補。
- 未在實機驗證重構後的部署流程；部署框架到 Demo 後要實機再跑一次批次部署。

## S2 結果（2026-11-09）

2026-11-10 00:25 UTC 與 S1 一起部署至 Demo 主機（備份 `/root/w17-s2-backup-202611100025.tgz`、`/root/demo.env.before-w17-s2-202611100025`；服務 active、無錯誤日誌）；2026-11-10 操作者回報批次盤點實機操作沒有問題；重構後的批次部署尚未重跑實機驗證。旗標：已加 `AIDC_BATCH_INSPECT=1`（需同時有 `AIDC_BATCH_DEPLOY=1`；實際派發另需 `AIDC_BATCH_DISPATCH=1`）。

- 新增 `server/batch-inspect.mjs`、`ui/components/BatchInspectDialog.vue`；路由 `POST /demo-api/batch/inspect/preflight`、`/plans`，確認沿用 `POST /demo-api/batch-deploy/execute`。
- 磁碟核定改為逐節點保留（`BATCH_NODE_RESERVED`）：批次仍保留的機器不可核定，其他機器可以。其他單機寫入仍全域暫停。
- 驗證：Node 554 項，553 通過、1 項 todo（下述 T52-F4）、0 失敗；`vue-tsc` 通過；Playwright 115 項全過（部署 60、盤點 55）。全為合成驗證，未上實機。

### 審查發現與處理
- 對抗測試 T52（原派 agy，額度用盡改由 codex 執行）：F1 預檢未核對 `Controller.checkedAt`、F2 Content-Type 前綴比對、F3 帶 status 的 5xx 回顯內部訊息，三項已修並轉為一般測試。
- 獨立審查 T54（claude，唯讀）：blocker 0、should-fix 1、nit 3。should-fix 為下述決策紀錄；nit 不影響行為，未改。
- 畫面測試 T53：F2 英文看板殘留中文已修。F1 判定為主 agent 任務書寫錯。

### 決策
- 「批次盤點」入口的停用條件與「批次部署」相同，不因單機工作進行中而停用；入口只觸發唯讀預檢，忙碌機器由 `JOB_IN_PROGRESS` 逐台擋下。

### 已知保留
- T52-F4：單機 API 通用 catch（`server/server.mjs` 末段）回顯未識別例外的 message。舊行為，且畫面的中文錯誤訊息都走這裡，要修須先盤點所有錯誤來源。測試以 todo 保留。
- 另一動作派發中，仍可把不同節點的第二批確認為 `confirmed`；該批會保留自己的節點，但不會派發、不動硬體。是否允許排隊待定。
- 盤點失敗後 Ironic 狀態的實際轉換時序只能在實機觀察。
- 重構後的部署與批次盤點尚未在實機驗證；部署後需重跑一次批次部署。

## S3 結果（2026-11-10）

2026-11-11 02:14 UTC 部署至 Demo 主機（備份 `/root/w17-s3-backup-202611110214.tgz`、`/root/demo.env.before-w17-s3-202611110214`；服務 active、無錯誤日誌），尚未實機驗證。已加 `AIDC_BATCH_READY=1`（需同時有 `AIDC_BATCH_DEPLOY=1`；實際派發另需 `AIDC_BATCH_DISPATCH=1`）。

- T55 codex 後端（含 T55a）；T56 agy 畫面；T57 codex 對抗測試（含 T57a）；T58 codex 畫面測試；T59 claude 唯讀審查。
- 新增 `server/batch-ready.mjs`、`ui/components/BatchReadyDialog.vue`；路由 `POST /demo-api/batch/ready/preflight`、`/plans`，確認沿用 `POST /demo-api/batch-deploy/execute`。確認碼 `READY N`，只需維護窗同意。
- 「批次網路準備」入口在「批次操作」分頁，位於盤點與部署之間。
- 不讀、不改、不凍結 ConfigDrive；`network_ready` 要求 `automated_clean` 為 false，不擦除、不部署。
- 失敗 `BATCH_READY_FAILED`，`unsafe:false`：只影響該台，其他機器繼續；重試回單機頁（`READY_RETRY_SINGLE_NODE`）。

### 審查發現與處理
- T55a：任務書要求入場逐欄比對凍結 warnings，但 `INVENTORY_EXPIRING` 的分鐘數每分鐘都變，接近過期的機器會被誤判 drift。改為入場不比對 warnings，盤點真的過期仍由 `controller.prepare` 擋下。
- T57a：確認時也有同樣問題（對抗測試 T57 第 2 點）。框架新增可選的 `driftView`，只有 ready 實作，確認時移除成員 warnings；deploy／inspect 不變，digest 仍涵蓋 warnings。
- T59 N-1：唯讀模式的停用說明改為泛稱「批次寫入動作」。N-2（`stagesFor` 未使用的 `quarantine` 參數）沿用 S2，不改。
- 其餘：T57 新增 93 項、T58 新增 62 項，無新缺陷。

### 已知保留
- ready 失敗後，只有同一台的批次 ready 被擋；這台 available 且閒置時，仍可建立單機的重新盤點計畫，或被納入新的批次盤點。預檢不即時讀取 Neutron port 屬性。claude 審查判斷可接受（只涉及網路，無磁碟風險）。
- 批次經 `Controller.state()` 時會順帶讀取 ConfigDrive 供顯示，但不寫入、不凍結、不傳給 worker。
- 實機 `network_ready` 半完成時的修復行為尚未觀察。

## S4 進度（2026-11-11）

- T60 codex 後端：`server/batch-prepare.mjs`；確認碼 `PREPARE N`，需維護窗與磁碟覆寫兩項同意；`forceOffFallback` 整批凍結並傳給子工作。單機 prepare 不記錄 `jobWriteOutcome`，所以任一台失敗都停止新派發（保守分支）。
- T62 codex 對抗測試：81 項，發現 T62-F1 blocker（框架層，四種動作皆受影響）：批次停止後，已入場、正在準備子計畫的成員仍會呼叫 `execute`。
- T63 修正：`batch-dispatch.mjs` 在子計畫回傳後與呼叫 `execute` 前，同步重讀批次與成員；批次已停止或取消時成員記為 `blocked／BATCH_STOPPED_BEFORE_EXECUTE`、釋放保留，不消耗子計畫。既有測試 S13「claim wins cancellation」依新定案改為「取消在 execute 前會擋下已入場成員」。剩餘時間窗：`Controller.execute` 內等待快照（deploy 另等映像目錄）到寫入工作之間，未改 controller。
- Node 854 項，853 通過、1 todo（T52-F4）。
- 2026-11-11 05:53 UTC 部署 server 檔至 Demo（備份 `/root/w17-t63-backup-202611110553.tgz`），未加 `AIDC_BATCH_PREPARE`，S4 功能維持關閉；T63 修正即時生效於既有批次部署／盤點／網路準備。
- T64 agy 畫面（`BatchPrepareDialog.vue`，按鈕順序依生命週期：回收、盤點、網路準備、部署）；T65 codex 畫面測試 69 項（F1 英文倒數、F2 手機溢出，主 agent 已修）；T66 claude 審查 blocker 0、should-fix 0、nit 1（停用說明改為「批次操作已停用」）。
- 同批上線 T61 介面改版（TailAdmin 風格左側邊欄，Outfit 字型由主機提供）。
- 驗證：Node 854 項 853 通過、1 todo；Playwright 363 項全過；`vue-tsc`、建置通過。
- 2026-11-11 07:55 UTC 部署 dist 並加 `AIDC_BATCH_PREPARE=1`（備份 `/root/w17-s4-backup-202611110755.tgz`、`/root/demo.env.before-w17-s4-202611110755`），尚未實機驗證。

## S5 結果（2026-11-12）

- T78 codex 後端 `server/batch-erase.mjs`：每台必選儲存方式（無預設），RAID1 必選兩顆成員；凍結模式、目標與完整核定 WWN 集合；確認碼 `ERASE N`，需維護窗與磁碟覆寫同意；單機 erase 不記錄 `jobWriteOutcome`，任一台失敗即停派。
- T79 agy 畫面 `BatchEraseDialog.vue`；按鈕順序：回收、盤點、擦除、網路準備、部署。
- T80 codex 對抗測試：F1（blocker）停派後正在等快照的成員仍會送出；F2（blocker）等快照期間核定範圍變更會進入子工作；F3（blocker）同批兩台指向同一 BMC System；F4 同批 WWN 重疊。
- T81 claude 審查：should-fix 為 active 機器能通過預檢、到 worker 才擋並使整批停派。
- T82 codex 修正：`controller.execute` 加入可選的同步 `beforeBegin` 掛勾（所有 await 之後、`store.begin` 之前），五種批次動作都用它重讀批次與成員；擦除另以同一份 liveState 重比凍結範圍。新原因碼 `BATCH_DUPLICATE_BMC_SYSTEM`、`BATCH_DUPLICATE_DISK_WWN`、`ERASE_REQUIRES_MANAGEABLE_OFF`。這也關閉了 T63 記錄的剩餘時間窗。
- T84 claude 複查：通過；should-fix 為 maintenance 也應在預檢擋下（主 agent 已改）。T83 codex 畫面測試 20 項，4 個英文／原因碼 fixme 由主 agent 修正。
- 同批上線版面修改：頂部列不顯示頁面名稱、側欄收合改為底部圓形按鈕、跑測頁移除虛線並加回標題。
- 驗證：Node 1073 項 1072 通過、1 todo（T52-F4）；Python 328 項；Playwright 405 項；`vue-tsc`、建置通過。
- 2026-11-12 09:30 UTC 部署，加 `AIDC_BATCH_ERASE=1`（備份 `/root/w17-s5-backup-202611120930.tgz`、`/root/demo.env.before-w17-s5-202611120930`）。實機擦除與 RAID 建立尚未以批次驗證。

## 實機驗證紀錄（2026-11-16）

操作者回報：批次回收至可管理（第 2 步）、批次盤點（3）、批次擦除（4）、批次網路準備（5）、批次部署（6）在實機操作沒有問題。批次設定部署 IP（W-19）已於同日稍後由操作者驗證：與批次部署搭配沒有問題。S6 批次退役回收、批次驗收與開始新一輪（及 W-20 整合）已於 2026-11-16 05:57 UTC 部署至 Demo 主機，待實機驗證。
- 另記：aidchulk03 以 boot override 開機時會選到 BMC 的虛擬網卡，需進 boot menu 手動指定 PXE 網卡；屬 BIOS 開機順序設定，待操作者在 BIOS 調整。

## S6 結果（2026-11-16）

- **後端實作**：T92（codex）新增 `server/batch-recycle.mjs`（第 8 步 `batch_recycle` 轉接器，含預檢、計畫凍結、`forceOffFallback`、重複 BMC/WWN 檢查、`beforeBegin` 同步核對與輪次核對）；T94（codex）新增 `server/batch-local.mjs`（第 7 步 `POST /demo-api/batch/accept/*` 批次驗收與 `POST /demo-api/batch/cycle/*` 批次開始新一輪，本機循序執行、不進看板）。旗標 `AIDC_BATCH_RECYCLE`、`AIDC_BATCH_ACCEPT`、`AIDC_BATCH_CYCLE` 預設關閉，需各自與 `AIDC_BATCH_DEPLOY` 同時開啟。
- **前端介面**：T95（agy）新增 `ui/components/BatchRecycleDialog.vue`、擴充 `BatchProgressBoard.vue` 支援 `batch_recycle`，並於按鈕列加入步驟數字徽章；T96（agy）新增 `ui/components/BatchAcceptDialog.vue` 與 `ui/components/BatchCycleDialog.vue`，按鈕列最終順序為「批次設定部署 IP、(2) 回收至可管理、(3) 盤點、(4) 擦除、(5) 網路準備、(6) 部署、(7) 驗收、(8) 退役回收、開始新一輪」。
- **對抗測試、審查與修正**：
  - T97（claude）唯讀審查 S6 與本地批次後端：blocker 0、should-fix 0、nit 1（驗收備註後綴以請求台數為準）。
  - T98（codex）對抗測試新增 76 項，發現 1 個 blocker（F1：未綁定驗收紀錄本身摘要與時間下限）與 3 個 should-fix（F2–F4：驗收等待快照期間的保留／行政圍欄、跨成員輪次鎖定、RAID1 模式重核）。
  - T100（codex）修正 F1–F4（`server/batch-recycle.mjs`、`server/batch-local.mjs`、`server/controller.mjs` 新增 3 行／移除 1 行），T101（codex）補齊既有回收測試合成驗收紀錄 fixture 並新增缺紀錄回歸測試。
  - T104（claude）唯讀審查 W-20 串接與 T100 修正：blocker 0、should-fix 0、nit 1（`batch-chain.mjs` 取消時未命中條件可加錯誤碼），9 項全過。
  - T103（codex 寫測試與實跑，由 claude-glm5.3 完成唯讀核對與報告）新增 `batch-recycle-flow.spec.ts`、`batch-local.spec.ts`、`batch-ready-ip.spec.ts` 共 37 項 UI 測試，發現 2 項英文語系缺漏（T103-F1、T103-F2）；T105（agy）修正兩項英文翻譯並由臨時主協調者修正 `batch-local.spec.ts:285` 切換語言與開啟對話框順序後複測全綠。
- **最終合成驗證（2026-11-16）**：
  - `node --test tests/*.test.mjs`：**1,286 項，1,284 通過、0 失敗、2 既有 TODO（T52-F4、T87-F4）**。
  - `python -m unittest discover -s tests`：**351 項全過**。
  - `npx --no-install vue-tsc --noEmit` 與 `npx --no-install vite build` 通過。
  - Playwright Edge（`tests/ui/batch-*.spec.ts` 與 `tests/ui/demo.spec.ts`）：**403 項全過**（新增 3 檔 37 項＋既有批次與單機 366 項，0 失敗、0 fixme）。
  - **2026-11-16 05:57 UTC 部署至 Demo 主機（與 W-20 一併上線）**：確認無執行中工作後，新增 3 個、更新 5 個 `server/` 檔並換上新 `dist`（`assets/index-UcOLDq9q.js`），備份 `/root/w17-s6-w20-backup-202611160557.tgz`、`/root/demo.env.before-w17-s6-w20-202611160557`；已開啟 `AIDC_BATCH_RECYCLE=1`、`AIDC_BATCH_ACCEPT=1`、`AIDC_BATCH_CYCLE=1`、`AIDC_BATCH_READY_WITH_IP=1`；服務 `active`、無錯誤日誌，新路由未登入皆回 `401`。實機退役回收／批次驗收／批次開新一輪／組合網路準備待部署後小批驗證。
