# W-18 客戶機檢測：保留原系統跑測（adopt 路線）設計

狀態：已部署至 Demo（`AIDC_CUSTOMER_HOLD=1`、`AIDC_BURNIN_FROM_MANAGEABLE=1`）。獨立的「客戶機檢測」區塊已由 W-18b 取代（第 11 節）。**active 來源已於 2026-11-16 在兩台實機走通**（第 12 節：首次執行卡住、修正後還原成功）；manageable 來源尚無實機驗證回報。

## 1. 目標與情境

客戶回報機器有問題，但機器不一定會歸還。需要在**保留客戶原有 OS 與磁碟資料**的前提下，用 Demo 的 GPU 跑測做檢測，檢測完讓機器回到原本的 active 狀態、從原磁碟開機。

不在本次範圍：rescue 模式（需改控制機設定與重做 IPA 映像，留待日後）、批次檢測。

## 2. 現況與限制（2026-11-11 唯讀查詢）

- 兩台節點（aidchulk03、aidchela01）都是 `active`、開機中、無 maintenance。介面：`redfish` 驅動、`direct` 部署、`ipxe` 開機、`flat` 網路、`rescue_interface=no-rescue`。
- 跑測（`remote.py` `burnin_run`）只能在 **available、direct、關機、停用自動清洗、單一 VIF、無 instance_info／instance_uuid** 的節點執行：先把 deploy interface 改成 `ramdisk` 部署跑測映像，收尾時 undeploy，並還原成 available／direct／關機／instance_info 清空。
- 回收至可管理（`retire`）會停用自動清洗、正常關機、undeploy、manage。undeploy 不擦磁碟，但 Ironic 會清掉 `instance_info`（部署資訊）。退役時預設不解除 VIF。
- Ironic API 最高 1.96，支援 adopt（1.17 起）：節點須為 `manageable`，`instance_info` 須有部署資訊；adopt 不寫磁碟，直接把節點標為 `active`。

## 3. 流程

```
active（客戶 OS）
  │ ① 開始檢測保留（hold_start）
  │    存下部署資訊 → 停用自動清洗 → 正常關機 → undeploy（不擦）→ available
  ▼
available ＋ 「客戶機檢測中」圍欄（擋所有會寫磁碟的步驟）
  │ ② GPU 跑測（沿用現有跑測與收尾，可重複多次）
  ▼
available／direct／關機
  │ ③ 還原客戶系統（hold_restore）
  │    manage → 寫回部署資訊 → adopt → active → （依確認）開機
  ▼
active（原磁碟開機）→ 解除圍欄
```

另有「放棄還原」：客戶同意不保留資料時，由操作者明確解除圍欄，之後走一般生命週期（回收、擦除、重新部署）。

## 4. 各動作設計

### ① hold_start「開始客戶機檢測（保留原系統）」
- **資格**：`active`、閒置（無執行中或結果不明的工作）、非 maintenance、單一 VIF、狀態 1 分鐘內新鮮、沒有未收尾的跑測、硬體操作已啟用、不在任何批次保留中。
- **保存（寫入 Demo 的節點資料庫，不寫 Ironic）**：完整 `instance_info`（排除 `configdrive` 內容，只留其 SHA256）、`disable_power_off`、`deploy_interface`、`boot_interface`、原電源狀態、VIF ID、`instance_uuid`（若有）、保存時間與雜湊。保存在執行前完成並讀回比對，失敗就不動 Ironic。
- **Ironic 動作**：停用自動清洗並讀回 → 正常關機（可勾選 ACPI 無回應時強制關機）→ undeploy → 讀回 available、關機、`automated_clean=false`、VIF 仍在。
- **不做**：擦除、RAID 變更、解除 VIF、刪除 port。
- **確認**：計畫列出保存的部署資訊摘要；需勾選維護窗與「我了解機器會被關機，期間客戶無法使用」。
- **失敗**：保留原紀錄、不自動重試；圍欄一律保持，直到還原或明確放棄。

### ② 檢測期間
- **圍欄**（`customerHold`）存在時，以下全部停用並顯示「客戶機檢測中，不寫磁碟；請先還原或放棄保留」：
  - 單機：回收至可管理、硬體盤點、磁碟核定、擦除與 OS 儲存配置、網路與部署準備、部署作業系統、退役回收、退出並刪除、ConfigDrive 啟用。
  - 批次：所有批次預檢對這台回 `CUSTOMER_HOLD`。
- **允許**：GPU 跑測（開始、收尾）、電源操作、KVM。
- 跑測資格沿用現有條件；完成收尾後節點回到 available／direct，可以再跑或進入還原。

### ③ hold_restore「還原客戶系統」
- **資格**：有圍欄、available、direct、關機、`instance_info` 為空、沒有未收尾的跑測、閒置、VIF 與保存時相同。
- **Ironic 動作**：manage → 讀回 manageable → patch `instance_info`（保存值，不含 configdrive）並讀回比對雜湊 → adopt → 讀回 `active` → patch `disable_power_off` 回保存值 → 依確認選項開機（預設開機，因為客戶機原本是開著的）。
- **完成**：解除圍欄，留下工作紀錄與保存資料（供稽核，不刪）。
- **失敗**：adopt 失敗時 Ironic 會進入 `adopt failed`，Ironic 允許重新 adopt 或 manage。Demo 顯示失敗原因，提供「重新嘗試還原」（同一份保存資料），不自動重試；圍欄保持。

### 放棄還原 `hold_release`
- 只解除圍欄，不動 Ironic；需勾選「我了解客戶原系統將不再保留，之後的步驟可能擦除磁碟」。

## 5. 畫面

「GPU 跑測」頁上方新增「客戶機檢測」卡片：
- 目前狀態：未保留／檢測中（保留時間、保存的映像與 RAID 摘要）／還原失敗。
- 按鈕：開始客戶機檢測、還原客戶系統、放棄保留，各自顯示不可執行的原因。
- 流程說明：三步驟圖與「不擦除、不重新部署」的說明。
- 機器卡片與生命週期頁顯示「客戶機檢測中」標籤；被擋的步驟顯示原因。

跑測卡片本身不變。不能跑時的原因改寫成可行動的提示，例如：active 機器提示「請先開始客戶機檢測」，manageable 提示「請先完成第 5 步網路準備」。

## 6. 實作切分（預計）

| 包 | 內容 | 負責 |
|---|---|---|
| A 後端 | `openstack_api.py` 允許 `adopt`；`remote.py`／`worker.py` 新增 `hold_start`、`hold_restore`；`bridge.mjs` 白名單；`controller.mjs`／`domain.mjs` 圍欄、計畫、資格與步驟阻擋；批次預檢 `CUSTOMER_HOLD`；契約 | codex |
| B 畫面 | 客戶機檢測卡片、標籤、阻擋原因、跑測提示改寫、語系 | agy |
| C 測試 | 合成 Ironic 狀態機的對抗測試（含 adopt failed、中途重啟、保存資料竄改、圍欄繞過）、畫面測試 | codex |
| D 審查 | 唯讀審查 | claude |
| E 實機驗證 | 見第 8 節，需使用者當次授權 | 主 agent＋操作者 |

功能開關 `AIDC_CUSTOMER_HOLD`，預設關閉。

## 7. 風險與待確認

1. **adopt 後的網路**：flat 網路下，undeploy 會解除 port 綁定，跑測部署會重新綁定，跑測收尾又解除；adopt 是否會重新綁定 Neutron port，**未知**。若客戶 OS 用 DHCP 取得 IP，可能受影響；若用 ConfigDrive 寫入的固定 IP，影響可能較小。需實機驗證；必要時在還原後增加「核對並修復 port 綁定」的步驟。
2. **adopt 的驗證項目**：Ironic 在 adopt 時會驗證 boot／deploy 介面，`instance_info` 缺欄位會失敗；保存值是否足夠，要實機驗證。
3. **開機磁碟**：adopt 後 ipxe 開機介面是否把開機裝置設回本機磁碟、OS RAID1 能否正常開機，要實機驗證。
4. **disable_power_off**：部署後這兩台採重啟 workaround（`disable_power_off=true`）。hold_start 會先改回可關機，還原時要恢復，否則之後的電源行為會不同。
5. **跑測映像會不會寫磁碟**：跑測映像為 live／nopersistence，DCGM 診斷不寫磁碟；仍需在實機驗證前後的磁碟標記檔一致。
6. **人為誤操作**：圍欄只在 Demo 有效；直接用 OpenStack CLI 仍可部署覆寫。文件與畫面要寫明。

## 8. 實機驗證計畫（每一步執行前都需使用者當次授權）

1. 選一台客戶資料可遺失的機器（建議 aidchela01 或 aidchulk03 擇一）。在 OS 內寫入標記檔並記下其雜湊，記錄 `lsblk`、IP 設定。
2. hold_start：確認 available、關機、VIF 仍在、`instance_info` 已清、Demo 保存資料正確。
3. 跑測 Level 0 或 1，收尾。
4. hold_restore：確認 active、開機進原 OS、標記檔雜湊一致、網路可用、OS RAID 狀態正常、`disable_power_off` 已恢復。
5. 失敗處理演練（選做）：刻意在 adopt 前停下，確認「重新嘗試還原」可用。

## 9. 使用者決定（2026-11-11）
1. 還原後預設開機，確認時可取消勾選。
2. 允許對已交付驗收（accepted）的機器開始檢測。
3. 「放棄保留」需二次確認：勾選說明即可，不輸入確認碼。

## 10. 實作與驗證紀錄（2026-11-11）
- T67 codex 後端；T68 agy 畫面；T69 codex 對抗測試（F1 blocker：圍欄只看單一 marker；F2 備份可被上一輪替換；F3 marker 損毀時 state 拋錯；F4 最終快照未重核政策）；T70 codex 修正四項；T71 畫面測試（codex 額度用盡，主 agent 接手，修掉 2 個英文殘留 fixme）；T72 claude 審查 blocker 0、should-fix 0、nit 1（`instance_info` 為 `null` 時還原誤擋，已修）。
- 驗證：Node 902 項 901 通過、1 todo（T52-F4）；Python 322 項全過；Playwright 全部通過（customer-hold 24 項）；`vue-tsc`、建置通過。全為合成驗證。
- 部署：14 個 server 檔與 dist；備份 `/root/w18-backup-202611111157.tgz`、`/root/demo.env.before-w18-202611111157`。同批上線 KVM 工作日誌收合、平台改名 AIDC BMaaS。
- 審查補充的實機風險：實機 undeploy 若移除 VIF，還原會卡在 VIF 核對且目前無修復步驟；`disable_power_off` patch 走 system 範圍憑證，需確認權限。
- 限制：只支援本機 worker 模式；圍欄只在 Demo 內有效。

## 11. W-18b：跑測單一入口（2026-11-12）

### 使用者決定
使用者看過獨立的「客戶機檢測（保留原系統）」區塊後否決：不需要顯示背後的邏輯，只要「開始跑測」在任何可行的狀態都能按。結束跑測時由操作者決定是否自動開機回原系統。第 9 節的三項決定仍然有效，但第 3 項的「放棄保留」改為只在自動還原失敗時出現。

### 行為
| 機器狀態 | 開始跑測 | 結束跑測 |
|---|---|---|
| available | 與原本相同 | 與原本相同 |
| active | 先保存部署資訊、正常關機、undeploy（不擦、不解 VIF），再開進跑測；確認時需勾「跑測期間會關機，客戶無法使用」，可選 ACPI 無回應時強制關機 | 跑測收尾後 manage、寫回部署資訊、adopt 回 active、恢復 `disable_power_off`；「結束後開機回原系統」預設勾選，可取消 |
| manageable | 先準備網路（port、VIF、provide；不要求已擦除或盤點 30 分鐘內），再開進跑測 | 收尾後 manage 回 manageable；不解 VIF、不刪 port |
| 其他（部署中、清洗中、failed、maintenance、enroll、有 target） | 不可執行，顯示原因 | — |

- 開始與結束各是一個工作，內部分階段、可續作、不自動重試；來源狀態（origin）在開始計畫時凍結。
- 沒有任何盤點紀錄的機器不能跑（跑測判定需要盤點基準）；盤點過期不擋。
- 跑測未收尾期間，會寫磁碟的單機步驟與所有批次都被擋，原因顯示「跑測進行中，暫停會寫入磁碟的步驟；請先結束跑測」。
- 自動還原失敗時，跑測卡片顯示「回到原系統未完成」，提供「重新嘗試」與「放棄還原」。
- 獨立的 `hold_start`／`hold_restore` 不再對外提供；`hold_release` 只在還原未完成時接受。`state.customerHold` 視圖移除，改由 `state.burnin` 的 `origin`、`startMode`、`restorePending`、`restoreReason`、`releaseEnabled` 表示。

### 開關
- `AIDC_CUSTOMER_HOLD`：控制 active 來源。關閉時 active 機器顯示「已部署的機器暫不開放跑測」。
- `AIDC_BURNIN_FROM_MANAGEABLE`：控制 manageable 來源。關閉時顯示「manageable 狀態的機器暫不開放跑測；請先完成第 5 步網路準備」。
- 兩者關閉都不解除既存的圍欄。

### 實作與驗證
- T74 codex 後端；T75 agy 畫面（刪除 `CustomerHoldPanel.vue` 與其測試）；T76 codex 畫面測試 20 項；T77 claude 審查 blocker 0、should-fix 0、nit 4。
- 主 agent 依審查修正三項：worker 端把清空的 `instance_info` 回傳 `null` 也視為空（原本只認 `{}`，會讓第一次對 active 機器跑測卡在圍欄）；manageable 開關關閉時的原因文字；結束跑測視窗的說明依來源顯示。
- 未處理的 nit：`controller.mjs` 的 `prepareCustomerHold` 已無呼叫端，可清理。
- 驗證（合成）：Node 913 項 912 通過、1 todo；Python 328 項；Playwright 385 項；`vue-tsc`、建置通過。
- 部署：2026-11-12 03:30 UTC，12 個 server 檔與 dist，新增 `AIDC_BURNIN_FROM_MANAGEABLE=1`；備份 `/root/w18b-backup-202611120330.tgz`、`/root/demo.env.before-w18b-202611120330`。使用者決定兩個開關都開著，由操作者自行實機測試。

### 仍待實機確認
- 實機 undeploy 是否保留 VIF（若被移除，流程會停在圍欄內，不會擦除或重新部署）。
- adopt 後能否從原磁碟開機（含 OS RAID1）、網路是否正常。
- 修改 `disable_power_off` 的憑證權限。
- manageable 來源的固定 IP port、provide 與 manage 讀回。
- 建議第一次在資料可遺失的機器上做，並先在 OS 內放標記檔。

## 12. 首次實機執行與修正（2026-11-16）

### 經過
操作者在批次部署並驗收後，對兩台 active、開機中的機器（aidchulk03、aidchela01）按「開始跑測」，並勾選 ACPI 無回應時強制關機。

| 時間（UTC） | 事件 |
|---|---|
| 07:48 | 兩台開始：停用自動清洗 → 要求正常關機 |
| 07:52–07:53 | 約 5 分鐘 ACPI 無回應，依同意改為強制關機 → undeploy |
| 07:55–07:58 | 兩台到達 available、關機，但 **VIF 已被 Ironic 移除**（`vifs: []`）。流程要求「原 VIF 仍在」，核對失敗，跑測工作成為 `unknown`（`BURNIN_STEP_UNCERTAIN`） |
| — | 操作者看到的現象：機器被關機、無法做電源操作、無法結束跑測。機器停在圍欄內，未被擦除或重新部署 |
| 08:37 | orchestrator 部署修正 `df295b0`（備份 `/root/w18-burnin-vif-fix-backup-202611160837.tgz`） |
| 08:43 | 兩台以「結束跑測」還原成功：`hold-reattach-vif` → manage → 寫回 `instance_info` → adopt → 恢復 `disable_power_off` → 開機 |
| 09:16–10:12 | aidchulk03 再跑一次 Level 4 並收尾，再次還原成功；判定 fail（GPU 1 `PCIE_DEGRADED`，其餘 7 張通過） |
| 09:27– | aidchela01 再開一次 Level 0 手動模式，09:35 就緒；操作者刻意保持開啟（手動模式由操作者自行決定何時收尾），截至 15:23 尚未收尾 |
| 09:39 | 修正 `b68cf4c` 生效（服務重啟） |

### 根因
第 7 節與第 11 節列為「待實機確認」的項目成真：在這個環境（flat 網路），**Ironic 對 active 節點 undeploy 時會移除 VIF 參照**。合成測試的 undeploy 預設保留 VIF，所以沒有測到；T72 審查當時已指出「實機 undeploy 若掉 VIF，會卡在 VIF 核對且沒有修復步驟」。

### 修正
- `df295b0`（`server/remote.py`、`controller.mjs`）：
  - undeploy 之後允許 VIF 暫時為空；新增 `hold-reattach-vif` 步驟：先核對保存的 Neutron port 仍屬於這台（network、project、固定 IP、subnet、`device_id`／`binding_host_id` 為空或本節點），且節點只有一張實體網卡、MAC 相符，再把原 VIF 掛回；不符則以 `CUSTOMER_HOLD_VIF_CHANGED` 停下。
  - 還原階段（`hold_restore`）接受「available、VIF 為空」的中斷狀態，讓卡住的機器能以「結束跑測」收尾。
  - `controller.mjs` 的還原資格：跑測來源下，VIF 為空且節點 available 時視為相符。
  - 測試：`tests/test_unified_burnin.py`、`tests/unified-burnin.test.mjs` 新增對應案例；`fake_openstack.py` 的 undeploy 行為調整。
- `b68cf4c`（`controller.mjs`）：`state.jobs` 原本誤用了排除跑測工作後的陣列，畫面看不到 `burnin`／`burnin_finish` 的工作日誌；改為回傳完整工作清單（階段計算仍排除跑測工作）。

### 這次實機確認的事
- undeploy 會移除 VIF：是（已處理）。
- adopt 能回到 active 並開機：兩台、共三次還原都成功。
- `disable_power_off` 還原：aidchulk03 還原後為 true（符合保存值）。
- ACPI 正常關機在這兩台都逾時，靠強制關機備援完成。未勾選備援時流程會停在關機步驟。

### 尚未確認
- 還原後 OS 內資料是否完整、網路是否正常（需操作者登入檢查；本次沒有預先放標記檔）。
- Level 0 手動模式超過截止時間後再收尾的行為。
- manageable 來源的實機流程。

### 遺留
- 兩台各有一筆 07:48 的 `burnin` 工作維持 `unknown`；未擋住後續操作，紀錄保留。
- aidchulk03 GPU 1 的 `PCIE_DEGRADED`：操作者確認與硬體組提供的機器資訊相符（已知有一張卡的通道降級），待操作者核對是否為同一通道。跑測判定正確反映了已知的硬體狀況。
