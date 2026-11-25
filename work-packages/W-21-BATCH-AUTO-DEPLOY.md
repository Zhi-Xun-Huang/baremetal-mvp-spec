# W-21 全自動批次部署設計

狀態：已部署至 Demo（`AIDC_BATCH_AUTO_DEPLOY=1`；第 2 步版本 2026-11-17 04:17 UTC）。**2026-11-17 首次實機執行兩台全數完成**（第 11 節）。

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

## 11. 首次實機執行（2026-11-17）

流程 `4e540648`，兩台（aidchulk03、aidchela01），起點為退役回收後的 available、關機，未改 IP。結果：**全數完成**，兩台部署成功，待人工驗收。

| 段 | 開始（UTC） | aidchulk03 | aidchela01 |
|---|---|---|---|
| 1 回收至可管理 | 04:21 | 3 秒 | 3 秒 |
| 2 盤點 | 04:21 | 7 分 51 秒 | 8 分 36 秒 |
| 3 擦除 | 04:30 | 14 分 38 秒 | 16 分 53 秒 |
| 4 重新盤點 | — | 略過 | 略過 |
| 5 設定 IP | — | 略過（未改 IP） | 略過 |
| 6 網路準備 | 04:47 | 6 秒 | 7 秒 |
| 7 部署 | 04:47 | 10 分 48 秒 | 10 分 56 秒 |

- 從確認到完成約 37 分鐘。段與段之間的自動接續約 4–6 秒。
- **重新盤點被略過的原因**：擦除工作本身會更新盤點報告（兩台的盤點時間分別為擦除期間的 04:42、04:44），擦除完成時盤點仍新鮮，所以不需要插入重新盤點。原先擔心的 30 分鐘時效問題，在這個流程中由擦除段自然解決；10 分鐘預留仍保留作為保險。
- 擦除報告交叉比對在此環境為關閉狀態（啟動日誌警告），屬既有設定。

## 12. 全自動／手動模式、代為開始新一輪、clean failed 重試修正（2026-11-17）

### 使用者需求
批次操作加「全自動／手動」開關；全自動模式只留全自動部署、批次驗收、批次退役回收，簡化版面。

### 發現與處理
- 回收（第 8 步）完成後第 2 步在同一輪已標為完成，必須先「開始新一輪」才能再跑第 2 步；全自動模式若只留三個按鈕會卡住。處理：全自動部署接受本輪已回收完成（`canStartNext`）、未退出的機器，於確認的同一個 SQLite 交易內代為開始新一輪（全有或全無、冪等）；後續段失敗不回退新輪次。輪次邏輯抽成 `store.cycleStartChanges` 共用，單機與手動批次語意不變。交易以 ATTACH 各台資料庫完成；跨檔的主機斷電原子性不保證（WAL 限制，已知風險）。（T112 codex；T114 唯讀審查 blocker 0、should-fix 0）
- 畫面（T113 agy）：預設全自動；選擇存在 `localStorage`；執行中的批次進度卡在兩種模式都顯示；未啟用全自動部署時維持原手動版面。確認頁顯示「會先開始新一輪」。
- **實機發現的既有 bug**：aidchulk03 批次回收時 PXE 開機選到 BMC 虛擬網卡，未進 IPA 而開回原系統，Ironic 清洗逾時 → `clean failed`（target 仍為 manageable）。單機重試在前置檢查以 `NEW_NODE_RETRY_REQUIRES_IDLE` 停止（未寫入硬體）。原因：`remote.py` 的 `discovery_ipa_plan` 要求 `target_provision_state` 為空，但 Ironic 失敗後保留 target manageable；`retry_idle` 已接受此狀態，兩者不一致。既有測試的 `clean failed` 樣本 target 為 null，所以沒測到。修正為與 `retry_idle` 相同的 `settled_target` 規則；仍在轉換中的 target 照樣停止。新增 2 項測試（修正前失敗、修正後通過）。

### 驗證
- Node 1,338 項（1,336 通過、0 失敗、2 既有 TODO）、Python 355 項、`vue-tsc`、Playwright 完整 UI 498／498：皆由主 agent 於合併後版本執行。

### 部署（2026-11-17 07:43 UTC）
- 使用者指示「開始部屬」。部署前核對主機 4 個檔（去除 CR 後）等於前一版 git、無執行中工作、無全自動流程。
- 更新 `server/batch-auto-deploy.mjs`、`batch-store.mjs`、`store.mjs`、`remote.py` 與 `dist`；開關不變。`remote.py` 每次工作由 Demo 讀出送往控制機，部署 Demo 即生效。
- 備份 `/root/w21c-backup-202611170717.tgz`。部署後服務 active、檔案核對通過、無錯誤日誌。
- 待辦：aidchulk03 的 BIOS 開機順序（PXE 選到 BMC 虛擬網卡）仍未修正，重試前需先處理，否則可能再次逾時。

### 12a. clean failed 重試的第二、三個問題（2026-11-17 07:59 UTC 部署）
上一項修正部署後，aidchulk03 重試通過前置檢查，但又連續停在兩個地方（皆未擦除）：
- 07:44 工作 400e365f：重試把 `clean failed` 以 `manage` 恢復，Ironic 已到 manageable，但**保留 last_error**（Ironic 對沒有 conductor callback 的直接轉換不清 last_error；clean／provide／deploy 開始時會清）。`wait_state` 因 last_error 存在判為 `CLI_WRITE_RESULT_UNCERTAIN`。
- 07:45 工作 5e6b1c85：節點 manageable、關機但 last_error 仍在；`_RECOVERED_ERROR` 只在同一工作內恢復時設定，新工作 `manageable()` → `REQUIRES_MANAGEABLE_OFF`，之後每次重試都會卡住。
- 修正（commit `ee238dc`）：`wait_state` 將等於本工作已知錯誤的 last_error 標為 `RECOVERED`（不寫入原文），不視為失敗；`recover_retry` 在操作者確認的重試開始時，若節點已是 manageable／available 且帶 last_error，記為本工作的已知錯誤。不同的新錯誤仍停止；再次清洗失敗仍以 `clean failed` 狀態判為失敗。`fake_openstack.py` 改為 manage 保留 last_error（與 Ironic 一致）——合成假物件原本會清掉，是測試沒抓到的原因。
- 驗證：新增 2 項測試（修正前失敗、修正後通過）；Python 357、Node 1,336 通過（0 失敗）；T115 唯讀審查 blocker 0、should-fix 0、nit 1（容許範圍不限於清洗失敗留下的錯誤，已在註解說明）。
- 部署：只替換 `server/remote.py`、`server/fake_openstack.py`（`remote.py` 每次工作開始時讀取，不需重啟）。備份 `/root/w21d-backup-202611170757.tgz`。

## 13. ConfigDrive 重複使用與清理、IP 段 VIF 誤判、自動模式加開始新一輪（2026-11-17 09:26 UTC 部署）

### 全自動模式加入「批次開始新一輪」
使用者要求。全自動模式顯示：全自動部署、(7) 批次驗收、(8) 批次退役回收、批次開始新一輪（commit `c57b64b`）。

### ConfigDrive 版本（T116 codex；T118 唯讀審查 blocker 0、should-fix 0、nit 1）
- 實機觀察：每次批次部署每台都另存 `batch:<id>` 版本，內容相同也照存；每台上限 50 個，滿了批次部署會失敗。
- 使用者決定「重複使用＋被取代時刪除」：批次產生的內容與已存版本 SHA256 相同時改用該版本；使用中版本改變時（另存或啟用，批次或單機），刪除其他名稱以 `batch:` 開頭的版本。手動存、改過名、使用中的版本不刪；客戶系統保留期間不清理；刪檔失敗保留該列、不回滾切換。部署凍結與 verify 的 SHA256 核對不變。
- ConfigDrive 面板加說明：批次版本被取代後自動刪除，改名即可保留。

### 全自動部署 IP 段誤判（T117 codex；T119 唯讀審查 blocker 0、should-fix 0、nit 1）
- 實機（流程 `9ffc86de`，兩台從 available 改 IP .41／.42 → .36／.37）：確認時凍結的網路觀察含舊 VIF（`networkAttached:true`、`releaseNetwork:true`）；第 2 段盤點開始前系統依設計解除舊 VIF（不刪 Neutron port）；到 ip 段觀察不符 → 兩台 `BATCH_MEMBER_DRIFT`，流程 partial（未改 IP、未部署）。上一輪未改 IP、ip 段略過，所以沒發現；第 10 節加入第 2 步時只投影了 state，漏了 VIF，為主 agent 的設計缺口。
- 修正：凍結「盤點之後應有的觀察」（manageable、無 VIF、不需釋放）；網段、pool、gateway、新舊 IP 仍完整比對；盤點後掛上別的 VIF、確認前 VIF 被替換都會擋。投影後不需要「釋放舊網路」同意，也沒有任何路徑在無同意下刪除 port。
- 實機旁證：同日 16:57（UTC+8）操作者在相同狀態下以手動「批次設定 IP → 網路準備」成功（舊 port 未造成 MAC 衝突），17:11／17:13 部署完成。
- 舊 IP 的 Neutron port 在此路徑會保留（既有保留項）。

### 驗證與部署
- Node 1,356 項（1,354 通過、0 失敗、2 既有 TODO）、Python 357、`vue-tsc`、Playwright 完整 UI 498／498：主 agent 於合併後版本執行。
- 使用者指示「可以部屬了」。部署前確認主機 3 個 server 檔（去除 CR）等於前一版、兩台手動部署已完成、無執行中工作或全自動流程。更新 `server/batch-auto-deploy.mjs`、`batch-deploy.mjs`、`controller.mjs` 與 `dist`。備份 `/root/w21e-backup-202611170925.tgz`。部署後服務 active、檔案核對通過、無錯誤日誌。

## 14. 版面簡化與共用 ConfigDrive 範本清單（2026-11-17 提交；2026-11-18 00:08 UTC 部署）

### 版面簡化（使用者核可第 1、2、4 項；T120 agy、T123 唯讀審查 blocker 0、should-fix 0）
- 移除獨立「批次設定部署 IP」按鈕與對話框。
- (5) 批次網路準備回到單純版本；W-20「同時設定部署 IP」與其進度卡自畫面移除。後端 `batch/ip`、`batch/ready-ip` 保留（全自動部署內部使用批次 IP）；升版時若有進行中的 W-20 組合，其子批次仍以一般批次顯示並可核對。
- 全自動模式只顯示全自動卡片；各段可在卡片內展開原生批次看板。不屬於流程的未結束批次兩種模式都可見。
- 第 3、5、6、7 項（開關合併、死碼與舊詞條、pilot 與已登錄節點兩套路徑）留待後續。

### 共用 ConfigDrive 範本清單（使用者選「已存範本清單」；T121 codex、T122 唯讀審查 blocker 0、should-fix 0）
- 原設計：批次範本不保存，每次從系統預設開始，需重填帳號與金鑰。套用結果本來就以 `batch:` 版本存在伺服器，故改為伺服器端保存不增加暴露面。
- fleet 表 `batch_configdrive_templates`（上限 50 份、每份 256 KiB），API `/demo-api/batch-deploy/templates`（清單、取得、新增、改名、以 expectedSha256 更新、刪除），沿用認證、Host／Origin、CSRF；新增與更新跑部署相同的範本驗證。
- 兩個部署對話框共用範本選單，預設帶入上次使用；上次使用只在 execute 被受理且送出內容與某份範本完全相同時更新。範本不進瀏覽器儲存、URL、日誌。資料庫與其備份會保存範本明文（SSH 公鑰、密碼雜湊），刪除後舊備份仍可能保留。

### 整合時發現
- T120 完整 UI 測試有 2 項失敗（`batch-deploy.spec.ts` 05 start／pad）。agy 與審查都判為既有相容性問題；主 agent 以改動前後的 `BatchDeployDialog.vue` 對照驗證，確認是 T121 把選擇頁由 `v-if` 改為 `v-show` 所致：Element Plus 數字欄位啟用後未移除 `aria-disabled`，以前靠重建掩蓋。修正為啟用狀態改變時重建這兩個欄位。

### 驗證（主 agent 於合併後版本執行）
Node 1,362 項（1,360 通過、0 失敗、2 既有 TODO）、Python 357、`vue-tsc`、Playwright 完整 UI 466／466（刪除了兩份已移除功能的測試檔）。

### 部署（2026-11-18 00:08 UTC）
使用者指示「部署」。部署前確認主機 6 個 server 檔（去除 CR）等於 `aaa6c83`、新檔不存在、無執行中工作、批次或全自動流程。部署內容取自提交版本：更新 `batch-auto-deploy.mjs`、`batch-configdrive.mjs`、`batch-deploy.mjs`、`batch-store.mjs`、`fleet.mjs`、`server.mjs`，新增 `batch-configdrive-templates.mjs`，更新 `dist`；開關不變（`AIDC_BATCH_READY_WITH_IP` 仍為 1，但畫面已無入口）。備份 `/root/w21f-backup-202611180007.tgz`。部署後服務 active、檔案核對通過、無錯誤日誌、範本資料表已建立。

## 15. 批次歷程紀錄與 KVM 保留 BMC session（2026-11-18 01:04 UTC 部署；操作者實機確認兩項正常）

### 批次歷程（使用者選三項全做；T124 agy）
- 看板出現沒見過的批次 ID 時自動切換；手動選舊批次後，直到下一筆新批次前不會被切走。
- 選單顯示步驟名稱、時間（UTC+8）、狀態、台數；未結束批次排前並標色；預設最近 20 筆，「顯示更多」展開；可依步驟篩選。嵌在全自動卡片內時不顯示篩選。
- 主 agent 依 agy 的整合備忘補 `App.vue`：所有批次都結束時，30 秒背景更新也重新讀批次清單，使其他瀏覽器發起的批次也能自動切換。

### KVM 保留 BMC session 15 分鐘（使用者選建議方案；T125 codex；T126 唯讀審查 blocker 0、should-fix 0、nit 1）
- 登入成功後，Redfish session token 存在伺服器記憶體，鍵為（Demo 登入者、節點、BMC origin），含 TLS pin；閒置 15 分鐘（relay 開啟中不計）登出；最多 8 筆，超過先登出最久未用；shutdown 全部登出。密碼不保存。
- 端點 `kvm/status`、`kvm/resume`、`kvm/logout`，沿用認證、Host／Origin、CSRF、HTTPS／localhost 規則。節點、BMC origin、CA 或 pin 變更及 BMC 回 401／403 時移除並要求重新登入，不重試。主控台新增「登出 BMC」；「中斷連線」保留 session。
- **越界改動已還原**：codex 把帳密欄位改為 `autocomplete="off"`／`new-password` 並移除登入成功後請瀏覽器保存帳密，會讓操作者依賴的瀏覽器自動填入失效；任務書未要求。審查只描述影響，主 agent 判定為回歸並還原（`username`／`current-password`、`navigator.credentials.store`），對應測試改回原預期。
- 實機風險：BMC 韌體的 session 存活時間或配額可能更小，待實機確認。

### 驗證與部署
- Node 1,367 項（1,365 通過、0 失敗、2 既有 TODO）、`vue-tsc`、Playwright 完整 UI 477 項（還原前跑的那輪 475 通過，2 項 KVM 失敗即為還原相關；還原後重跑兩份 KVM 規格 25／25）。
- 使用者指示「測試通過後直接部署」。更新 `server/kvm-proxy.mjs`、`server/server.mjs` 與 `dist`。部署前確認主機檔案等於 `c6bdd13`、無執行中工作與流程。備份 `/root/w21g-backup-202611180103.tgz`。部署後服務 active、檔案核對通過、無錯誤日誌。

## 16. 清理：單一批次開關、移除 W-20 後端、死碼（2026-11-18 提交；05:50 UTC 部署）

### 使用者決定
- 合併為一個批次總開關 `AIDC_BATCH`（`=1` 開啟，預設關閉）；跑測的 `AIDC_CUSTOMER_HOLD`、`AIDC_BURNIN_FROM_MANAGEABLE` 移除、永遠開啟。
- W-20 後端一併移除。

### 實作（T127 codex 後端；T128 agy 畫面）
- `server/batch-settings.mjs`：只有字串 `1` 會開啟。舊的 12 個 `AIDC_BATCH_*` 被忽略，啟動時若仍存在只印名稱提示。畫面讀取的 capability 欄位名稱不變、全部跟隨總開關（`batchReadyWithIp` 固定 false）。
- 跑測兩種來源固定開放，規則與先前兩個開關皆開時相同。
- 刪除 `batch-chain.mjs` 與 `ready-ip` 路由；`batch_chains` 資料保留。啟動時將未結束紀錄標為 `stopped／W20_RETIRED`（冪等）；只有「已確認且全部成員仍 pending」的 IP 子批次才以取消與結案釋放，已送出的工作交給既有核對圍欄。
- 死碼：`prepareCustomerHold`、`stagesFor` 與 stage helper 未用參數、W-20 契約；畫面刪除 38 個無引用的語系詞條及無引用的程式。主 agent 另以腳本複核 38 個被刪詞條在 `ui/`、`server/` 均無引用（3 個前綴相似的為不同字串，原詞條仍在）。

### 審查（T129 claude）
blocker 0、should-fix 1、nit 1。should-fix：`AIDC_BATCH` 關閉時，批次的查詢／取消／核對／結案也回 404，而未結束批次仍保留機器，會讓那些機器的單機寫入被擋。主 agent 先修正並補測試，之後對照發現**改動前的測試就明確要求 deploy 開關關閉時這些路由回 404**，且畫面在批次關閉時本來就不顯示批次分頁——屬既有設計而非本次回歸，因此撤回修正、維持原行為，改記為操作注意事項：**關閉 `AIDC_BATCH` 前先確認沒有未結束的批次；若已關閉，重新開啟即可核對。**

### 驗證（主 agent 於合併後版本執行）
Node 1,291 項（1,289 通過、0 失敗、2 既有 TODO；較前少是刪除了只為舊開關與 W-20 存在的測試）、Python 357、`vue-tsc`、Playwright 完整 UI 477／477。

### 部署時必須
主機 `/etc/aidc-demo/demo.env` 加上 `AIDC_BATCH=1`（否則批次全部關閉）；舊變數可移除（不移除也只會在啟動時提示）。

### 部署（2026-11-18 05:50 UTC）
使用者指示「部屬」。第一次執行時 aidchela01 的跑測工作正在執行，腳本自動中止、未做任何變更；改為每 2 分鐘重試，跑測工作結束後於 05:50 部署。內容：更新 9 個 server 檔、新增 `batch-settings.mjs`、刪除 `batch-chain.mjs`、更新 `dist`；`demo.env` 移除 14 個舊開關並加上 `AIDC_BATCH=1`。備份 `/root/w21h-backup-202611180539.tgz`、`/root/demo.env.before-w21h-202611180539`。部署後服務 active、檔案核對通過、無錯誤日誌。

## 17. 電源強制操作移除輸入名稱確認（2026-11-18 07:38 UTC 部署）
使用者要求。強制關機、強制重新開機改用與其他電源操作相同的確認視窗（保留資料遺失警告）；後端仍要求 `confirmed:true`。commit `78c8072`。驗證：`vue-tsc`、demo 畫面測試 61／61、KVM 畫面測試 20／20。部署只更新 `dist`，備份 `/root/w21i-backup-202611180738.tgz`；服務 active、檔案核對通過。

## 18. 映像核准（2026-11-18 提交；2026-11-19 02:31 UTC 部署）

### 背景與決定
部署白名單原本寫死在主機設定檔，加映像要改檔並重新部署。使用者選擇：映像照舊由控制機上傳 Glance，Demo 做「映像核准」；不做瀏覽器上傳（映像數 GB、經反向代理不穩、安全責任大）。

### 實作（T130 codex 後端、T131 agy 畫面）
- fleet 表 `approved_images`；有效白名單＝設定檔 `approvedImages` ∪ 未撤銷的資料庫核准（設定檔優先），單機／批次／全自動共用，核准後不需重新部署。
- `GET /demo-api/images/glance`：唯讀列出 Glance 映像與可否核准（active、bare、raw／qcow2、sha512、x86_64 或未標、`os_distro`、whole-disk 相容）；排除 IPA kernel／ramdisk、跑測映像。
- `POST /demo-api/images/approve`：重新讀取並與操作者看到的清單比對；只有映像具合法 `rootfs_uuid` 才可宣告 RAID1。部署時仍重新核對 SHA512、disk_format、RAID 所需 UUID。
- `POST /demo-api/images/{id}/revoke`：有未結束的部署工作、批次或全自動流程使用時拒絕；設定檔內建不可撤銷。
- 畫面：映像分頁新增 Glance 表格、核准與撤銷對話框。主 agent 整合時把「發行版」改為唯讀（後端要求等於 `os_distro`）。
- 範圍偏差（codex 自行回報）：一次全目錄搜尋使 `pilot-config.mjs` 的一行宣告出現在結果，未開啟檔案、未讀值、未修改。

### 審查（T132 claude）
blocker 0、should-fix 1、nit 2。should-fix（全自動流程撤銷圍欄只看 `running`）經主 agent 查證為誤判：全自動流程的 phase 只有 running／completed／partial／stopped／cancelled，`paused_restart`／`needs_reconciliation` 是原生批次狀態，已由批次圍欄涵蓋。nit 不影響安全。

### 驗證（主 agent 於合併後版本執行）
Node 1,298 項（1,296 通過、0 失敗、2 既有 TODO）、Python 全過、`vue-tsc`、Playwright 完整 UI 483／483。

### 相關
- SteamOS 修復映像（`steamdeck-oobe-repair-20260707`，raw 約 8.12 GB）：使用者決定先不上傳；且 SteamOS 幾乎不支援 NVIDIA。
- Windows：可用 Cloudbase-Init 讀 ConfigDrive，需另建含驅動與 sysprep 的整碟映像與 Windows 範本，尚未決定是否進行。

## 19. KVM 版面、登入頁、跑測提醒、報告下載修正、跑測頁版面（2026-11-19 02:31 UTC 部署）
- T133（agy）：KVM 工作日誌改回與主控台同一排、移除收合；保留 BMC 登入時「連線」「登出」與狀態同一行，無保留時不顯示登出；登入頁加入平台介紹（AIDC BMaaS／裸機即服務平台、簡述、四項重點）。認證、CSRF、錯誤訊息、限流不變。
- T134（agy）：任何一台跑測（`burnin`、`burnin_finish`）結束時右上角持續提醒（結果顏色、結束時間、「查看結果」切到該台跑測頁）；Level 0 手動就緒也提醒；他機以 `fleetBlockers` 偵測並唯讀讀取狀態；同一工作只提醒一次；背景分頁標題加前綴。只讀不寫。
- 報告下載修正（主 agent）：使用者回報 aidchulk03 的跑測報告下載 404。原因：下載連結為一般網址、不帶 `X-Demo-Node`，伺服器只在預設節點找。改為先找指定節點、再找所有節點（工作 ID 為 UUID）。新增測試（修正前失敗、修正後通過）。
- 跑測頁版面（主 agent，使用者回報）：工作日誌卡片原本被包在 GPU 跑測卡片內，改為其下方的獨立卡片；GPU 跑測標題改為與其他卡片相同（16px／600）。
- 驗證：Node 1,299 項（1,297 通過、0 失敗、2 既有 TODO）；Playwright 完整 UI 496／496（版面修正前）；版面修正後跑測相關與 demo 規格 104／104；`vue-tsc` 通過。
- 部署：使用者指示「部屬」。更新 8 個 server 檔、新增 `image-approvals.mjs`、更新 `dist`；部署前確認主機檔案等於 `22b50e4`、無執行中工作與流程。備份 `/root/w21j-backup-202611190231.tgz`。部署後服務 active、檔案核對通過、無錯誤日誌、`approved_images` 資料表已建立。

## 20. 跑測報告下載（gateway 路徑）修正（2026-11-19 02:59 UTC 部署）
第 19 節部署後報告仍 404。根因：公開 gateway（`server/lan.mjs`）只轉送 `/demo-api/*`，報告連結為 `/api/burnin/{id}/report`，請求從未到達 API；此下載在正式環境從未成功過（開發測試不經 gateway）。修正：連結改為 `/demo-api/burnin/{id}/report`，伺服器兩種路徑皆接受（commit `1a28dcc`）。驗證：Node 1,300（1,298 通過、0 失敗）、跑測畫面測試 43／43；部署後經 gateway 測試新路徑回 401（已到達 API、需登入），舊路徑在 gateway 為 404。只更新 `server/server.mjs` 與 `dist`，備份 `/root/w21k-backup-202611190259.tgz`。

## 21. 部署網路：顯示與修改分配範圍（2026-11-19 提交；05:59 UTC 部署）
- 使用者決定：在 Demo 顯示部署 IP 所在的 Neutron 子網，並可修改其分配範圍（allocation_pools）；IPA 用的 DHCP 範圍（Kolla 設定）不在 Demo 修改。
- T135（codex 後端）：`GET /demo-api/network/deploy-subnet`；`POST .../pools/preview`（不寫入）與 `POST .../pools`。只能修改設定中那一個子網的 allocation_pools；檢查 CIDR、起訖、重疊、網段頭尾、gateway、BMC、主機位址、不得排除範圍內已使用的 IP（部署 IP 落在範圍外只警告）；批次、全自動、行政工作、任何節點工作未結束時拒絕；digest＋Neutron `if_revision` 條件寫入、讀回一次、不重試；`deploy_subnet_audit` 稽核（送出前持久化）。
- T136（agy 畫面）：側邊欄「部署網路」分頁（摘要、機器表、已用 IP 表、預覽／確認修改對話框）。
- T137 審查（claude）：blocker 0、should-fix 1、nit 2。should-fix（送出修改遇 409 業務拒絕時畫面只顯示籠統訊息）由主 agent 修正並補測試（修正前失敗、修正後通過）。nit：BMC 若為主機名稱不會被擋（目前皆為 IP）；`if_revision` 依賴 Neutron 支援，不支援時安全停止不送出。
- 驗證（主 agent 於合併後版本）：Node 1,303（1,301 通過、0 失敗、2 既有 TODO）、Python 365、`vue-tsc`、語系無重複鍵、Playwright 完整 UI 501／501（修正前）、修正後部署網路規格 6／6。
- 待實機確認：Neutron 權限是否允許修改子網、port 可見度、`if_revision` 支援。部署後第一次使用建議先預覽。
- 部署（2026-11-19 05:59 UTC，使用者指示「可以部屬了」）：更新 `bridge.mjs`、`fleet.mjs`、`openstack_api.py`、`remote.py`、`server.mjs`，新增 `deploy-subnet.mjs`、`deploy_subnet.py`，更新 `dist`。部署前確認主機檔案等於 `1a28dcc`、無執行中工作與流程。備份 `/root/w21l-backup-202611190559.tgz`。部署後服務 active、檔案核對通過、無錯誤日誌、`deploy_subnet_audit` 資料表已建立。主機為 `AIDC_BRIDGE_MODE=local`，`worker.py` 會把 `server/` 加入 `sys.path`，`remote.py` 可載入 `deploy_subnet.py`（SSH 模式則不行，若改回 SSH 模式需另行處理）。實機讀取與修改尚待操作者首次使用確認。

## 22. 部署子網：onboard 憑證、DNS／gateway（同步 ConfigDrive）、刪除殘留 port（2026-11-20 提交；04:58 UTC 部署）
- 實機：兩次修改分配範圍都被 Neutron 拒絕（`SUBNET_UPDATE_REJECTED`）。原因判斷：修改使用 `network` application credential（member、存取規則只開 port）。使用者決定改用 onboard（系統範圍）憑證；錯誤訊息與稽核加入 HTTP 狀態碼（commit `a59bb83`）。若 Neutron 不接受系統範圍憑證，狀態碼會顯示 401／403，需改為新建專用憑證。
- 已用 IP 解讀（使用者詢問）：.25 OVN metadata、.26 DHCP、.31 aidchulk03 改 IP 前的殘留 port、.33／.34 兩台部署 IP；.209／.211／.218 為 Nova 虛擬機、.210／.232 路由器對外介面、.217 浮動 IP——同一 OpenStack 共用此網路的其他資源，不是 Ironic 服務，位於分配範圍外屬正常。另提醒 Kolla `ironic_dnsmasq_dhcp_ranges` 不可與這些位址重疊，以及正式環境宜獨立部署網路。
- T138（codex）／T139（agy）：DNS 與 gateway 可修改並同步 ConfigDrive（Neutron 寫入且讀回成功後存入 fleet SQLite，單機／批次／全自動都改用此值，環境變數為後備）；刪除殘留 port（條件見 commit 訊息）。
- T140 審查（claude）：blocker 0、should-fix 1、nit 2。should-fix（讀回的 gateway 未檢查格式就存成 ConfigDrive 預設值）由主 agent 修正並補測試（修正前失敗、修正後通過）。nit：刪除條件未檢查 `binding_vnic_type`（已由 owner／device／host 皆空＋DOWN 保護）；子網寫入期間另一操作者仍可確認新批次（凍結雜湊吸收）。
- 驗證：Node 1,307（1,305 通過、0 失敗、2 既有 TODO）、Python 372、`vue-tsc`；Playwright 完整 UI 505 項中 502 通過、3 項失敗（`batch-prepare` #24、`batch-ready` #01、`burnin-alert` 查看結果），單獨及所在檔案重跑 146／146 全過，判為整套長時間執行下的不穩定測試，未修改。
- 部署後待確認：onboard 憑證能否列舉所有 Ironic 節點與 VIF、Neutron 是否接受 onboard 修改子網。
- 部署（2026-11-20 04:58 UTC，使用者指示「deploy」）：更新 12 個 server 檔與 `dist`；部署前確認主機檔案等於 `d41efad`、無執行中工作與流程。備份 `/root/w21m-backup-202611200458.tgz`。部署後服務 active、檔案核對通過、無錯誤日誌；`deploy_subnet_audit` 已原地升級（新增 before_settings、after_settings、port_id、expected_ip）。

## 23. 未交付機器隨時可回收（中止本輪）與所有工作完成彈窗提醒（2026-11-25 提交並於 02:01 UTC 部署）
- 使用者決定：
  1. 本輪尚未交付驗收的機器（已入庫、已核定磁碟，處於 `active`、`available`、`manageable` 或 `deploy failed` 閒置狀態），單機與批次皆可提前執行第 8 步回收（「中止本輪並回收」，完整擦除已核定磁碟並可開始新一輪）；已交付（做過驗收）的機器維持必須具備有效驗收紀錄才能回收（曾驗收但缺少驗收紀錄時單機與批次均擋下，提示先重新完成第 7 步驗收）。
  2. 所有單機步驟、批次操作與全自動部署完成或停止時，皆比照跑測在右上角彈窗提醒（非跑測成功 10 秒自動消失；失敗／結果不明／待核對／已停止／跑測不自動消失；批次與全自動抑制內層子批次與單機成員工作不重複彈窗；背景分頁標題加 `（工作完成）` 或 `（需要處理）`）。
- 實作：
  - T141（codex 後端）：`server/domain.mjs`、`server/controller.mjs`、`server/store.mjs`、`server/batch-recycle.mjs`、新增 `server/recycle-acceptance.mjs`、`contracts/demo-api.ts` 與測試。
  - T142（agy 畫面）：`ui/components/FlowPanel.vue`、`ui/App.vue`、`ui/components/BatchRecycleDialog.vue`、新增 `tests/ui/early-recycle.spec.ts`。
  - T143（agy 畫面）：新增 `ui/job-alerts.ts`、`tests/ui/job-alerts.spec.ts`，更新 `ui/App.vue`、`ui/components/BatchProgressBoard.vue`。
- T144 審查（claude）：blocker 0、should-fix 1（3 個與新規則相反的舊測試斷言，已由 codex 更新）、nit 2。
- 驗證：Node 1,314 項（1,312 通過、0 失敗、2 既有 TODO）、`vue-tsc`、`vite build`、Playwright 相關 UI 測試（T142 90／90、T143 152／152）。
- 部署（2026-11-25 02:01 UTC，使用者指示「就由你部屬吧」）：部署前確認主機檔案等於 `b46a663`、無執行中工作與流程；備份 `/root/w21n-backup-202611250200.tgz`；更新 `batch-recycle.mjs`、`controller.mjs`、`domain.mjs`、`store.mjs`，新增 `recycle-acceptance.mjs`，更新 `dist`。部署後服務 active、無錯誤日誌。
