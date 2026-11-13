# W-09 本地整合驗證 · 2026-10-19

範圍：固定 aidchela01 的三分頁試點；不是通用性／量產／新一輪實機生命週期簽核。

## 已完成

| 檢查 | 結果 |
| --- | --- |
| Node／SQLite／HTTP 保護測試 | 14 通過；fake transport，零硬體指令；含映像明確選定、計畫凍結與不改變操作目標 |
| Python adapter 單元測試 | 14 通過；mock CLI／SSH，零硬體指令；含 IPA 排除、白名單 hash 與部署前 drift |
| Playwright 合成 UI 測試 | 最新批次結果見下方「多 worker UI 跟進」；先前 9 項通過紀錄保留於該批次 |
| 既有 storage-tools 完整回歸 | 90 通過；包含 13 項 OS deployment controller 測試，預設仍拒絕缺少映像架構與衝突架構 |
| Vue strict typecheck＋Vite build | 通過；Element Plus 全量 bundle 約 1 MB，有非阻擋 chunk 警告 |
| 真實唯讀橋接查詢 | 成功；節點 `deploy failed / power off`，未修改節點 |
| 真實資料 UI smoke | 三分頁、四個 live Glance 選項、兩台資產與歷史資產禁止編輯均確認；KVM iframe 自動帶入獨立 URL，BMC 請求由測試攔截，沒有真實登入；操作端點亦全部攔截 |
| 工具包發布 | 9 個工具檔以新 v2 目錄上傳至 Kolla，SHA／receipt 保留；原 v1 不覆寫，沒有發布新 IPA 或切換節點 |

## Worker 驗收

- `f756a0e0f2ba` / claude-ubi：App、共用 CSS、流程及 KVM 分頁。變更僅指定四檔。Dispatch 後 drift 只有另一 worker 所屬的 AssetPanel，已逐檔核對，未覆蓋它。
- `e6dcf7d0fc97` / Claude：只有 AssetPanel；source drift 空。
- 主 agent 讀取 result／完整源碼後，以受控 patch 納入，非自動合併。修正儲存未成功就清掉 dirty、排除磁碟驗收語意、備註必填、時間區、queued 型別、傳送後不可重送、執行中不顯示虛構百分比。主 agent 負責全部測試及實機 adapter。
- Worker 快照限已授權去識別 UI／契約／任務書。沒有提供 server、真實硬體記錄、SSH／BMC 設定、日誌或憑證。沿用單一 WSL config/state，完成後關閉本批 stdio 會話；結果、快照及 logs 保留。

## 尚未驗證／限制

後續依使用者指正改為 `https://192.168.1.243/`。HTTPS 有回應，Windows curl 回報自簽憑證鏈未受信任，不能沿用先前 HTTP 80 失敗就認定 BMC 不可達。未登入 KVM、繞過憑證／iframe 安全或代理 BMC 憑證；畫面說明使用與 Redfish 相同帳密由操作者自行登入。

沒有執行任何新一輪開關機、clean、擦除、部署、退役或 RAID。OS RAID1 同步與開機仍待另外實測。實際 walkthrough 須由操作者啟用硬體模式、確認維護窗並逐步核准。

歷史硬體資料時間與即時 Ironic 狀態分開標示，`active` 不代表 GPU／OS／交付驗收自動通過。服務中斷／結果未知保留隔離，沒有強制解鎖或自動重試。

## 後續修改：HTTPS／歷史資產／四映像白名單

此輪由主 agent 本地處理，沒有外送真實資料或新增 worker 快照。使用者明確指定 Rocky／Ubuntu 的純 OS 及 driver-ready 四映像；以各 UUID＋live SHA512 建本 Demo 白名單，沒有擅自設 Glance 全域認證屬性，也不把 active 當成認證。映像在準備計畫、送出與遠端入口皆重驗；計畫保留所選名稱、UUID、SHA512，不能沿用舊版未指定映像的部署計畫。

Ubuntu 純 OS 的 Glance 架構缺值採明示的本 Demo x86_64 選用設定，非內容檢測證據；controller 只有收到相同 UUID／hash 的顯式記錄才可填補缺值，不能覆蓋衝突值，預設路徑未放寬。遠端 receipt 保留此架構設定來源。

aidchulk03 僅使用既有 localSnapshot 的白名單歷史欄位：Linkwing HULK-R1、2 SATA＋4 NVMe，CPU／記憶體／GPU／序號等缺失保留未知。歷史 IP 已被 aidchela01 沿用，不建立舊機器控制入口。ConfigDrive 僅唯讀確認欄位形狀與無 apt／dnf 專屬執行命令，不顯示其內容或 SSH key。

## 後續補充：正式化呈現／KVM 自動載入／既有 Ironic 資產

依使用者要求改用 `https://192.168.1.243/#/console/kvm`，切入 KVM 分頁自動建立 iframe，保留跨分頁工作階段；重新載入需手動按鈕，不循環重試或推定已登入。主畫面移除示範、唯讀等重複文案，必要的資料來源／憑證說明折疊呈現，未啟用任何硬體控制或放寬確認／隔離門檻。

2026-10-19 主 agent 唯讀核對 Ironic 的固定 aidchulk03 UUID／名稱、properties、port 與既有 inventory 是否存在：128 邏輯處理器、773184 MiB＝755.0625 GiB、x86_64、UEFI、MAC 94:c9:b7:79:4d:ac、manageable／power off、maintenance=true；Ironic 更新時間為 2026-10-15，沒有保留完整 inventory。據此補齊資產，未觸發新盤點、電源或 BMC 連線。管理 IP 顯示設為 192.168.1.29，屬本平台設定，沒有變更 Ironic／實機網路。

使用者隨後提供 GPU 為 8 × NVIDIA GeForce RTX 5090，照實列入並保留「使用者提供」來源，不當成 Ironic 採集或實機驗收結果。上述紀錄補充取代前輪缺失欄位的空值；其餘未知資訊仍不臆造。此輪沒有外送真實資料給 worker。

## 多 worker UI 跟進 · 2026-10-19

本節取代上方舊版「選取歷史資產不切換頂部預覽／流程頁外部映像選單」的呈現說明。單機實機 adapter 目標仍未改變。

### 交付

- 頂部規格、CPU／GPU／記憶體／IP／狀態、節點 ID、來源與 KVM URL 隨資產選擇切換。其他資產不借用操作節點的連線成功標籤、工作日誌或驗收紀錄；流程狀態顯示未知。aidchulk03 尚未提供 BMC URL，清除前一台 iframe 而不猜 URL。
- aidchulk03 依使用者本次提供補入 2 × AMD EPYC 9334 32-Core Processor、2 × 960 GB SATA、4 × 1.92 TB U.2 NVMe，以及六個完整 WWN。OS RAID1／data RAID5 是使用者提供的 target_raid_config，不是本次建立或驗證結果。GPU 沿用使用者提供的 8 × RTX 5090；aidchela01 顯示 1 × NVIDIA RTX PRO 6000 Blackwell。未知品牌與序號仍保留未知。只修改本地資產資料，沒有回寫 Ironic。
- 部署映像選擇移入同一操作彈窗，每次開啟不預選；先選映像再準備計畫，變更映像使舊計畫失效。即使未啟用硬體服務，也能先開啟設定畫面，但不送出硬體計畫。凍結後比對名稱、映像 UUID／SHA、可操作狀態及確認；不同資產不能誤送到單機 adapter。
- 依要求移除舊固定目標／暫停操作／非即時探測等重複提示。來源放入折疊內容；保留覆寫確認、防重送、未知隔離及操作目標綁定。讀取失敗後僅 GET 對帳，不自動重送 execute；對帳 epoch 防止舊輪詢回覆提前解除等待。
- KVM：2026-10-19 02:09 UTC 未帶登入憑證的根頁 GET 實測 `X-Frame-Options: DENY`、CSP `frame-ancestors 'none'`。診斷 receipt 留在 private，不外送 worker。此為瀏覽器禁止嵌入的直接證據，不是單純更換 URL fragment 可解決。已提供手動獨立視窗／新分頁／直接連結，保留要求的首次自動 iframe 與手動重載，但**沒有宣稱頁內 KVM 已成功**。沒有登入 BMC、代理 session、移除標頭或開發真實 RFB relay；獨立視窗的實際登入與影像由操作者驗收。自簽憑證需在獨立分頁核對。

### Cowork 驗收

沿用原 WSL coordinator／state，doctor 確認 baremetal-mvp-spec、max_workers=32、timeout=7200；沒有第二套 coordinator。共 7 個有界工作項目，沒有 Codex worker：

| Job | Worker | 範圍／主 agent 驗收 |
| --- | --- | --- |
| 062adaf6aa5a | claude-ubi | App.vue；已讀完整源碼／result，核對擁有路徑無 drift 後 patch 納入；另補非同步回覆、計畫／資產失效、GET 對帳與確認核對 |
| f0f79ddc8823 | Claude | AssetPanel.vue；擁有路徑無 drift 後 patch 納入；修正 GPU 列表筆數不等於 GPU 張數、raw 容量／時間來源標示 |
| cc5f0dd0f720 | claude-ubi | KvmPanel.vue；擁有路徑無 drift；採納框架持續性與獨立入口，未採用 about:blank/doc.write 彈窗技巧，改 noopener/noreferrer＋中性提示，另加 HTTPS／無帳密 URL 與 sandbox |
| 7ab441e46fad | claude-ubi | 純 UI 靜態審查，零修改；父端對照並增加測試 |
| 856607eb8213 | Claude | 純 KVM 設計審查，零修改；獨立視窗可交付，真正頁內 viewer／relay 是另一整合，未假稱完成 |
| c0609fc7df39 | Claude | 整合靜態審查，零修改；處理對帳 epoch、計畫狀態／hash、資產儲存來源、關閉動畫與手機彈窗。CSS 已有 max-width，另明確用 min() 寬度驗證 |
| 29c304e694e9 | Claude | styles.css 最小規格排版修正；核對擁有路徑無 drift 後採納，390px 驗證由主 agent 執行 |

每份 result 的 source drift 逐路徑對照；互斥切片外的另一 worker 變更未被覆蓋。後續審查回報的 App／CSS drift 是主 agent 在派出後的已知整合，依現況判讀，不視其快照為最終 source。全部改動以 apply_patch 本地整合，無自動合併。Worker 未取得 server、private、state、dist、實機日誌／設定／憑證，未派實機任務。

### 主 agent 本地驗證

- Playwright 15 項通過：包含四映像彈窗、更換映像／hash 使計畫失效、歷史狀態禁送、切機器頂部與 KVM 同步、晚到 plan 不重開、execute 後 GET 失敗仍只讀對帳、未知重開不重送、草稿保留、彈窗／三分頁 390px、KVM 自動載入一次與安全彈出入口。
- Node 後端測試 14 項通過，fake transport；沙箱 loopback 首次 EACCES 後，獲准環境重跑通過，不是程式失敗。
- Vue strict typecheck／Vite build 通過，仍有 Element Plus 全量 bundle 非阻擋 chunk 大小警告。
- 真實資料唯讀 smoke 通過：三分頁、兩資產、四個核准映像在部署彈窗內、六碟／WWN／CPU／GPU、頂部選取切換。初次增補彈窗 smoke 在目錄載入中就點選 disabled 選單而逾時；補上等待映像目錄完成後重跑通過。Ironic／Glance refresh 唯讀，BMC 請求與全部硬體操作端點攔截，瀏覽器 runtime error 為 0。
- Python adapter 與 storage-tools 本輪未改變執行邏輯，沿用前批測試紀錄；本輪沒有重作整條實機生命週期，也沒有新增發布、電源、clean、擦除或部署。
- 部署設定可開啟不等於可執行。API 目前以預設 hardwareEnabled=false 跑在 5380、UI 5373。實機動作仍需操作者另行啟用並逐步核准。

靜態審查另提出多使用者資產版本衝突／API 逾時與非 JSON 錯誤友善處理，未在這個單操作者 UI 批次擴成通用服務改版。現有後端原樣儲存 metadata，不做 trim 正規化；外部版本控制與 production RBAC 仍非本試點能力。

## 入庫 gating 修正 · 2026-10-19

原因：後端已把 enroll 宣告為 local，硬體控制停用／無即時 snapshot 時仍允許本地建檔；前端 onAct 與 confirmReady 卻把過期連線及 hardwareEnabled 要求套用到全部動作。修正只豁免 enroll 的這兩項門檻，沒有豁免 accept、inspect、ready、deploy 或任何其他動作。操作目標、busy、stage enabled、文字／維護窗確認、計畫到期、執行一次與防重送均保留。

Claude worker `dd152e3db4bd` 只改 App.vue，result 與完整 diff 已讀，source drift 空；主 agent 比對來源／baseline SHA 相同才用 patch 納入。claude-ubi `73a73ee87400` 以相同去識別 UI 範圍獨立審查。沒有擴充 snapshot、外送 server／實機資料，沒有 Codex worker。

claude-ubi result 已讀，零修改；其快照仍為修正前 App，source drift 僅已知的 Claude 修正，主 agent 對照實際 diff 確認三處例外均只限 enroll、stage enabled 檢查保留。另提既有 metadata 儲存語意及外部 running job 的重複前端檢查，未在此最小修正擴成共用流程改版；後端 stage／單 intent 限制未更動。

本地驗證：Node 後端 15 項、Playwright 18 項及 typecheck／build 通過。新增硬體控制停用、歷史連線、兩者同時存在的三項入庫 UI 回歸，必須確認文字／維護窗後才可送出；重開不重送。新增真實 Controller＋暫存 SQLite 的合成後端測試，入庫及同 key 去重全程 bridge 呼叫為 0，硬體控制維持 false。實際操作節點與資產資料庫沒有替使用者做入庫或執行硬體動作。

RAID＋Rocky 檢查：Demo 契約 storageMode 仍是 direct／raidEnabled=false，controller 與 remote 仍固定單碟，remote 明確拒絕已有 RAID config。既有 storage-kit/os_deploy 支援經驗證的預建 RAID1，不代表 Demo 已接好建立與部署路徑。未把旗標改 true 或繞過檢查；未執行 RAID、擦除、部署、電源或遠端發布。本輪交付是入庫修正，不是 RAID＋Rocky 端到端可用聲明。

## 原生 OS RAID1／映像無關編排接入 · 2026-10-19

本節取代上方舊版 direct-only 的當時限制；不把歷史 CLI 成功推定成這台機器的新一輪實機通過。

### 範圍與語意

- 擦除 modal 明確選 `direct` 或 `raid1`，不預選、不帶 image；計畫固定模式，更換模式重設計畫與確認。部署只跟隨成功保存的模式，不接受部署端覆蓋。後端在執行前核對 mode drift。
- `raid1` 原生 CLI 路徑：先既有完整 disk-clean 及新盤點／報告，再 `agent`＋指定兩 WWN/serial 的 software RAID1 MAX，`erase_devices_metadata` → `create_configuration` → 新盤點；回讀 `raid_config`／`target_raid_config`。沒有使用受候選鎖保護的自訂 `aidc_storage_os_raid`，沒有刪除舊鎖或修改 IPA。
- Native RAID deployment 是独立 `aidc-demo-native-raid-deploy/v1` 編排：重新核對盤點、兩成員原生 RAID 配置、VIF、whole-disk 映像 UUID／SHA512／root filesystem UUID、ConfigDrive bytes，清除已核對的舊實體 root hint，使用 IPA 原生 RAID 根裝置選取，避免寫死 md 編號；讀回 reboot workaround，設定 instance_info、驗證 boot/deploy/management/network/power/raid/storage，再由私人 FD 送出 ConfigDrive。所有寫入先有本次 receipt/intent，無自動 retry 或降級直寫。
- 此路徑沿用 CLI「建立配置再部署」語意，明確**沒有**聲稱預部署 md 健康或同步已驗證。沒有合成 md UUID／健康 observation，既有 prebuilt-verified RAID 契約及 90 項回歸未放寬。`syncVerified` 固定 false；實際 md 成員、非降級、同步與重啟由最後的 OS 人工驗收確認。Ironic active 仍非 OS 驗收。
- 原生設定只限這個雙 NVMe 試點的單一 OS software RAID1；不建立 data RAID。額外／更換磁碟、非預期既有 RAID、外部 root hint 均不自動清理。回收先 retire → RAID 上盤點 → 刪除本流程已核對的 RAID → 完整擦除 → provide，並清除本地 RAID mode／summary。
- 支援相容的已核准映像，不以 distro 名稱決定部署程式。四映像 root filesystem UUID 取自既有 Rocky image inspection/build／GPU SELinux v2／Ubuntu GPU 與原生 runbook 紀錄，綁定各自批准 UUID＋SHA512；live metadata 衝突會阻擋。已指定本次操作選 Rocky driver-ready，UI 仍由人明確選取，未自動部署。參考 https://docs.openstack.org/ironic/2025.1/admin/raid.html#software-raid ：不保證任意 OS／LVM root／未含 mdadm 的映像可開機。

### Cowork

- `1ab47bf68f7a`／Claude：只改 App.vue；已讀完整 diff、補讀源碼，result scope 單檔、dispatch 後無 drift。來源與 baseline SHA 相同後 patch 納入；父端另收緊缺失 RAID-ready 標記及部署 mode echo，顯示每映像 root UUID。
- `2337c2e7162f`／claude-ubi：去識別 UI／契約靜態 review，零改動。對照 mode drift、錯誤的 excluded-disk 文案、image/rootfs 綁定與 creation≠sync 的提案，父端實作及測試。其建議將 window.open null 視為 blocked 未採納，noopener 的 null 不可用作判斷。
- 沿用同一 WSL coordinator/state，doctor 確認 max32/7200。僅已授權 W09 UI／contracts／任務書快照，server／private／state／dist／真實資料／憑證未外送；所有實機 adapter 與映像記錄映射由主 agent 本地處理。

### 主 agent 驗證

- Node 後端 20 項通過；含顯式 mode、成功才持久化、RAID 在擦除後失敗仍 unknown、舊 direct 部署計畫不能跨 mode、RAID 映像 metadata 與人工驗收。
- Python remote adapter 22 項通過（Rocky／Ubuntu 原生部署兩組 subtest）；含原生 clean JSON、exact member/config、readback 失敗不 clean、不混用 root UUID、不寫死實體／md 名稱、只用私人 ConfigDrive FD、回收順序。全部外部呼叫 mock。
- Playwright 22 項通過；新空值儲存選單、模式變更使計畫失效、RAID mode 重開保存、選 Rocky driver-ready 不改 mode、缺相容記錄不可準備 RAID、RAID 人工驗收必填。舊晚到回覆測試因現在先開 modal 而點擊遮罩後頁面失敗，修正測試先關 modal，再切資產後重跑通過，非移除 race 檢查。
- 既有 storage-tools 90 項通過。最初環境漏了模組路徑；補齊 storage-kit／inventory-kit／storage-tools／inventory-tools 後全部通過。未修改該工具包或舊契約。
- Strict typecheck／Vite build 通過；仍有 Element Plus 大 chunk 警告。真實資料唯讀 smoke 通過，四映像、三分頁、兩資產、零 browser runtime error；BMC 與操作端點全攔截。
- Python 首次 sandbox temp 權限失敗，於獲准環境重跑通過。沒有因測試啟動 SSH、BMC、OpenStack 硬體寫入、clean、RAID、deploy 或電源操作。既有已入庫資料與 SQLite 保留，沒有清空／重設流程。
- 沿用既有 remoteKit v2 的已驗證依賴，不覆寫遠端套件；新編排來源由本機 bridge 按次傳入。沒有發布／切換 IPA 或觸發實機 lifecycle。實際 canary 全流程、OS RAID1 同步／開機、Rocky GPU／網路需操作者驗收。
- 交付時本機 5373/5380 已切為 `--enable-hardware` 的逐次確認模式。切換前確認 queued/running/unknown=0；切換後 GET state 確認 hardwareEnabled=true、raidEnabled=true、既有 enrolled=true、仍為 direct，running/unknown=0。這只是本機服務啟用，不是實機動作授權或執行；沒有替操作者按下任何生命週期步驟。既有資料庫及入庫紀錄保留。
