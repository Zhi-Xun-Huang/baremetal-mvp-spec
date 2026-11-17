# W-21 全自動批次部署設計

狀態：已部署至 Demo（2026-11-17 00:15 UTC，`AIDC_BATCH_AUTO_DEPLOY=1`），待實機驗證。

## 1. 背景
批次步驟 2–8、批次設定部署 IP、批次網路準備整合 IP（W-20）都已上線，操作者回報實機沒有問題。目前從盤點到部署要開四個對話框、確認四次。使用者要求做成一次確認、自動跑完。

## 2. 使用者已定規則（2026-11-16）
1. **範圍**：盤點到部署。對象是 manageable 的機器；結束在 active、待驗收。已部署的機器不納入，要先另外做批次退役回收與開始新一輪。
2. **磁碟核定**：沿用上一輪的核定。只接受已核定過、且這次盤點到的磁碟集合與核定完全相同的機器；新機或磁碟有變動的機器不能進全自動流程。
3. **確認**：開始時確認一次，之後各段由系統代為確認。
4. **跑測**：第一版不放進流程。
5. 驗收（第 7 步）維持人工，不在流程內。

## 3. 使用者流程
「批次操作 → 全自動部署」：
1. 選機器、同時執行台數、映像、ConfigDrive 範本與命名規則、每台的儲存模式（direct／RAID1 與成員）。可選「同時設定部署 IP」（沿用 W-20 的欄位）。
2. 一次預檢，逐台回報能否進入流程與原因。
3. 確認頁列出每台：已核定的磁碟（型號、序號、顆數）、儲存模式、映像、hostname、IP。操作者勾選維護窗、磁碟覆寫同意；有機器要改 IP 時另勾釋放舊網路。
4. 系統依序執行各段，看板同一張卡片顯示每段進度與每台停在哪裡。

## 4. 各段
| 段 | 動作 | 進入下一段的條件 |
|---|---|---|
| 1 | 批次盤點 | 成功，且**磁碟比對通過**（見 5.1） |
| 2 | 批次擦除（含儲存配置） | 成功 |
| 3 | 批次盤點（條件式，見 5.2） | 成功，且磁碟比對通過 |
| 4 | 批次設定部署 IP（只有要改 IP 的機器） | 成功或不需要改 |
| 5 | 批次網路準備 | 成功 |
| 6 | 批次部署 | — |

每一段都使用現有、已實機驗證的批次動作，預檢、凍結、保留、圍欄、`beforeBegin`、失敗與核對語意不變。本設計只新增「段與段之間由系統判斷並啟動下一段」。

## 5. 需要特別處理

### 5.1 磁碟比對（沿用核定的安全條件）
現況：核定存在機器設定中（`profile.disks` 與 `storageApproval`），退役回收與開始新一輪都不會清除；只有撤銷核定或變更 MAC／BMC 身分才會清除。所以「沿用上一輪的核定」不需要新的核定機制。

但現有批次擦除預檢只比對設定內的磁碟清單，沒有把**這次新盤點到的磁碟**和核定集合比對（IPA 內擦除前仍會逐顆核對 WWN／序號）。全自動流程在第 1 段後、進入擦除前新增檢查，任一不符該台即退出流程、不擦除：
- 新盤點報告屬於這台、磁碟資料完整（沿用 `approvalDisks` 的全部條件）。
- 新盤點的磁碟集合（WWN 與序號）與核定集合**完全相同**，顆數等於核定的 `diskCount`。
- 沒有核定紀錄的機器（`inventoryOnly`）在預檢就排除。

### 5.2 盤點 30 分鐘時效
擦除、網路準備、部署都要求盤點在 30 分鐘內。今天實機的擦除約 12–16 分鐘，多台排隊後會超過。做法：進入網路準備前，若任一成員的盤點距離部署預估完成不足，就插入第 3 段重新盤點（機器此時為 manageable、關機，符合重新盤點條件）。不放寬 30 分鐘規則。

### 5.3 期限
W-20 的串接對整個流程只有一個 30 分鐘期限，不適用於會跑數小時的流程。改為**每一段各自的啟動期限**：上一段到達終態後，下一段必須在 30 分鐘內啟動，逾時不自動啟動並標示。整體另設上限（建議 12 小時），超過即停止。

### 5.4 失敗與結果不明（沿用 W-20 規則）
- 某台在某段失敗：該台退出流程並標示停在哪一段，其他機器繼續。
- 任何一台結果不明：整個流程停下，不啟動下一段，等操作者核對。
- 下一段啟動前重新預檢不合格的機器：退出並標示原因。
- 退出的機器停在該段結束時的狀態，不自動回復；操作者用現有單機或批次步驟接續。

### 5.5 取消與重啟
- 操作者可在任一段之間取消；進行中的那一段依現有批次取消規則處理，不啟動後續段。
- 服務重啟後依持久化的流程紀錄與各段終態繼續判斷；段的建立與流程階段切換在同一個 SQLite 交易完成，不得重複啟動。

### 5.6 代為確認的範圍
操作者在開始時的同意只適用於確認頁凍結的內容。後續任一段的凍結內容與確認頁不符（磁碟集合、儲存模式、映像、hostname、IP、成員）時，該台退出，不以原同意執行。

### 5.7 其他圍欄
- 跑測未收尾、客戶系統保留中的機器不能進入流程。
- 流程進行中，成員機器的單機寫入操作與其他批次維持現有的保留擋下。
- 同一時間只允許一個全自動流程。

## 6. 實作切分
| 包 | 內容 | 負責 |
|---|---|---|
| A 後端 | 把 `batch-chain.mjs` 擴充為多段流程（或新模組共用其機制）、磁碟比對、條件式重新盤點、每段期限、恢復、HTTP、契約 | codex |
| B 畫面 | 全自動部署對話框、確認頁、多段進度卡片 | agy |
| C 測試 | 對抗測試（磁碟增減／更換、盤點過期、段間重啟、重複啟動、結果不明、取消、凍結內容漂移）、畫面測試 | codex |
| D 審查 | 唯讀審查，重點在「不會擦到未核定的磁碟」與「不會重複啟動」 | claude |

開關 `AIDC_BATCH_AUTO_DEPLOY`，預設關閉；需 `AIDC_BATCH_INSPECT`、`ERASE`、`READY`、`DEPLOY`、`DISPATCH` 都開啟，含 IP 時另需 `AIDC_BATCH_IP`。

## 7. 待決定
1. 整體上限 12 小時是否合適。
2. 第 3 段重新盤點會讓每台多開關機一次（約 6–9 分鐘）；是否接受，或改為只在盤點確實過期時才插入（本設計採後者）。
3. 第一次實機驗證建議先用 1–2 台、資料可遺失的機器。

## 8. 實作與驗證結果（2026-11-17）

- **T106 後端（codex）**：新增 `server/batch-auto-deploy.mjs`，流程 `inspect → erase → reinspect → ip → ready → deploy`（第 3、4 段可為 `skipped`），整體狀態 `running／completed／partial／stopped／cancelled`。端點 `/demo-api/batch/auto-deploy/preflight`、`plans`、`execute`、`GET /{chainId}`、`/{chainId}/cancel`。每段批次的建立與流程切換在同一個 SQLite 交易；流程有唯一執行中索引，與 W-20 組合批次雙向互斥。盤點工作完成時記錄工作與盤點摘要的對應，用來確認報告由本段盤點產生。
- **磁碟比對**：盤點後及擦除派發當下（`beforeBegin`）都核對新盤點通過 `approvalDisks` 全部條件，且 WWN／序號配對集合同時等於確認時凍結的內容與目前核定、顆數等於 `diskCount`。
- **重新盤點**：擦除後若任一可繼續成員的盤點不完整、過期或剩餘時效不超過 10 分鐘，插入一次重新盤點。10 分鐘是暫估值，沒有實機時間可校準；改 IP 耗時長時，該台可能在網路準備前被原生預檢擋下退出（不會造成錯誤動作）。
- **期限**：使用者未另行指定，採設計建議值：每段 30 分鐘啟動期限、整體 12 小時。
- **T107 畫面（agy）**：`BatchAutoDeployDialog.vue`（選擇、預檢、確認三步）、`BatchAutoDeployProgress.vue`（六段進度、每台所在段與退出原因、取消），入口只在 `capabilities.batchAutoDeploy` 為真時顯示。
- **T108 唯讀審查（claude）**：blocker 0、should-fix 0、nit 2。11 項判斷全數通過，包含「磁碟集合不符的機器不會進入擦除」「同一段不會啟動兩次」。nit 1（成員完成時間缺失時原因誤標）已於 T109 修正為 `AUTO_STAGE_FAILED`；nit 2 即上述 10 分鐘預留，保留。
- **T109 補測試（codex）**：後端新增 8 項（執行中遇整體上限、unknown、重啟；IP／網路準備／部署段的 unknown），畫面測試 15 項；修正 390px 英文版對話框溢出。
- **驗證（合成）**：Node 1,318 項（1,316 通過、0 失敗、2 既有 TODO，主 agent 重跑確認）；`vue-tsc` 通過（主 agent 重跑確認）；Playwright 完整 UI 492／492、`vite build` 通過（codex 回報）。本批沒有 Python 變更。

### 已知事項
- 合成重啟測試中發現：已關閉的 Controller 收到舊 bridge 回覆時，`Controller.run` 的 `finally` 會讀取已關閉的資料庫（`database is not open`）。屬 Controller 關閉順序的既有行為，未在本批處理。
- 第一次實機驗證建議先用 1–2 台、資料可遺失的機器。

## 9. 部署（2026-11-17 00:15 UTC）
- 使用者指示「部署並打開開關」。
- 部署前核對：主機 `server/` 內容等於上次部署的 `b68cf4c`（其中 7 個未改動的檔只差 CRLF 換行，去除 CR 後與 git 相同）；無執行中工作或批次；aidchela01 的 Level 0 手動跑測仍開著（操作者刻意保留），重啟不影響。
- 新增 `server/batch-auto-deploy.mjs`，更新 `batch-chain.mjs`、`batch-dispatch.mjs`、`batch-store.mjs`、`controller.mjs`、`fleet.mjs`、`server.mjs` 與 `dist`；新增 `AIDC_BATCH_AUTO_DEPLOY=1`。
- 備份：`/root/w21-backup-202611170014.tgz`、`/root/demo.env.before-w21-202611170014`。
- 部署後：服務 active、新檔雜湊核對通過、無錯誤日誌、資料表 `batch_auto_chains`／`batch_auto_reservations` 已建立；跑測與批次狀態不變。

## 10. 加入第 2 步（2026-11-17）

### 實機發現
操作者把兩台批次退役回收、按「批次開始新一輪」後開全自動部署，兩台都被預檢擋下（`INSPECT_STAGE_UNAVAILABLE`、`AUTO_REQUIRES_MANAGEABLE_OFF`）。原因：回收後機器停在 available、關機，開始新一輪會重設第 2 步；而原設計以 manageable 為起點。第 2 節選項說明曾寫「回收後開始新一輪的機器是 manageable」，與實際不符，為主 agent 的設計錯誤。

### 使用者決定
把第 2 步併入流程最前面，只限 available、關機的機器；已部署（active）或開機中的機器仍排除。開始時的一次確認涵蓋此段。

### 實作（T110 codex）
- 段順序改為 `prepare → inspect → erase → reinspect → ip → ready → deploy`。`prepare` 使用現有 `prepareBatchAction`，`forceOffFallback=false`，維護窗與磁碟覆寫同意沿用開始時的確認。
- 可進入 `prepare` 的條件：available、power off、非 maintenance、無 reservation 與目標轉換、無 `instance_uuid`／`allocation_uuid`、instance_info 為空（`instanceInfoHash` 等於 `{}` 或 null 的雜湊）、無 `image_source`／`root_device`（取自 instance_info）／`last_error`／clean step／deploy step；另須通過原生第 2 步預檢。已是 manageable 且第 2 步已完成的成員略過此段；全部略過時整段 `skipped`。
- 凍結每台的起始 provision／power 狀態，於派發與 `beforeBegin` 重核。第 2 步失敗且能證明未寫入→該台退出；缺少證據、寫入不明或 unknown→整個流程停止。
- 舊版進行中流程依記錄的段名接續；升版前未確認的計畫須重新產生。
- 畫面：進度卡七段；確認頁逐台顯示「會先轉回 manageable」或「已是 manageable」。

### 驗證
- Node 1,328 項（1,326 通過、0 失敗、2 既有 TODO）與 `vue-tsc`：主 agent 重跑確認。Playwright 完整 UI 492／492、W-21 專項 15／15、`vite build`：codex 回報。
- T111 唯讀審查（claude）：blocker 0、should-fix 0、nit 2（`clean_step`／`image_source`／`root_device`／`last_error` 四個排除條件缺個別測試；第 2 步執行中逾時路徑未測）。
- 部署前唯讀確認兩台實機快照：available、power off、非 maintenance，instance／allocation／last_error 皆空，`instanceInfoHash` 為 `{}` 的雜湊，`image_source`、`root_device` 為 null，符合進入條件。

### 部署（2026-11-17 04:17 UTC）
- 使用者指示「做完直接部署」。部署前確認主機上的 `batch-auto-deploy.mjs` 等於 `9207c19`、無執行中工作或批次、無全自動流程與保留。
- 更新 `server/batch-auto-deploy.mjs` 與 `dist`，開關不變。備份 `/root/w21b-backup-202611170416.tgz`。
- 部署後服務 active、檔案雜湊核對通過、無錯誤日誌。
