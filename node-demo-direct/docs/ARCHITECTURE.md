# AIDC BMaaS Demo 系統架構

操作者在網頁選取機器，Node.js 控制層決定此輪可執行的工作，Python 執行層負責送出 OpenStack 操作及核對結果。Ironic 的 `active` 表示部署已交接；OS 開機、網路、根磁碟、GPU 及 RAID 狀態由第 7 步另外驗收。部署入口與備份程序見[部署與維運手冊](DEPLOYMENT-AND-OPS.md)。

## 元件及信任邊界

| 路徑 | 執行位置與責任 |
|---|---|
| `node-demo-direct/ui/`、`contracts/demo-api.ts` | Vue 操作介面以及狀態、預檢、計畫、確認、工作與證據的 TypeScript 契約。畫面按鈕反映後端計算的可執行狀態。 |
| `server/lan.mjs`、`server/server.mjs` | LAN gateway 提供靜態檔、代理 API 與 KVM WebSocket 升級；API 驗證登入、Host、來源及變更請求的 CSRF，依節點交給 Fleet。報告上傳另以每次執行專用的 token 驗證。 |
| `server/fleet.mjs`、`controller.mjs`、`domain.mjs`、`store.mjs` | Fleet 協調節點、批次保留與行政操作；Controller 重讀快照、建立工作及整理證據；domain 計算步驟與確認規則；Store 持久化輪次、計畫、工作及事件。 |
| `server/bridge.mjs`、`worker.py`、`remote.py` | LocalWorkerBridge 啟動本地 Python worker。worker 注入 SDK、工作引擎與報告來源；remote 實作盤點、清洗、網路、部署、跑測等流程。 |
| `storage-kit/aidc_storage/` | 核對核定磁碟集合與盤點身分。單碟部署綁定指定實體碟；原生軟體 RAID1 部署綁定陣列與 OS 成員。以 WWN 等穩定身分核對，避免依賴每次開機可能改變的 Linux 裝置編號。 |
| `inventory-kit/aidc_inventory/` | 在 IPA 收集 CPU、記憶體、GPU、網卡與磁碟，產生帶 node/run 的盤點資料；progress 與 erase 模組提供進度及擦除報告。 |
| `burnin-kit/aidc_burnin/` | 整合進跑測 live squashfs 的 runner、收集器、上傳器與 DCGM 結果解析器。映像建置端須另外備齊核心、initrd、驅動與 DCGM；Demo 載入已建成映像的描述檔。 |

## 一項工作從確認到收據

1. 選取節點後，後端依本輪工作、最新 Ironic 快照、盤點、儲存核定及保留狀態計算可用步驟。單機生命週期操作的 prepare 建立有效兩分鐘的計畫，凍結節點、輪次、`snapshotHash`、`profileHash` 與該動作的磁碟、映像或其他參數。
2. 執行請求提交計畫識別、確認文字、`idempotencyKey` 與所需同意，例如獨佔維護窗及覆寫磁碟。Controller 重讀狀態，核對過期、漂移與工作圍欄；通過後才消耗計畫及建立工作。同一識別碼重送同一計畫可取回原工作，不能挪給另一個計畫。
3. Python 的 `jobengine.py` 對受管步驟依序保存 `intent → submit → await → verify → receipt`。先將意圖寫入 SQLite，再呼叫 API；等待階段輪詢觀測值，達到條件後保存收據。明確遭拒、已送出後觀測失敗、寫入結果未知，對操作者有不同意義。
4. 寫入結果未知時，節點進入 `unknown` 隔離。重啟時 `resumeSubmittedJobsOnStartup` 以工作 ID 對照 JobEngine 的 submit／await 證據，續作可核對的等待及讀回；只有 intent 的未知寫入不能據此重送。保留釋放、跑測確認另有專用恢復分支。逐台資料庫與保留讓不同節點可並行，同台工作、跨台批次與需獨佔的行政寫入仍受圍欄約束。

## OpenStack 執行權限

`onboarding_remote.py` 處理入庫、設定與網路身分，`deploy_subnet.py` 處理子網及殘留 port，均透過 `openstack_api.py` 的具名操作。由 `os_credentials.py` 建立 Keystone session。Ironic 使用 microversion **1.95**，包含 `disable_power_off` 等需要該版本的欄位。

| 身分 | 適用範圍 |
|---|---|
| `daily` | Demo 專案的 application credential。一般節點讀取、電源、一般屬性及 Glance 映像查詢。 |
| `network` | 選配，由 provisioning network 所屬專案提供 application credential，負責 Neutron network/subnet 清單與設定讀寫（含次要子網建立、更新、刪除）及 port 查詢、建立、刪除（Neutron 2025.1 SRBAC 對 `system_scope=all` 隱藏專案子網，故子網讀寫走專案憑證）。未配置時相應操作回到 daily，其實際可見範圍仍由 Keystone 決定。 |
| `onboard` | 依操作重新取得 system-scoped session。節點建立／刪除、涉及佈建網路的狀態轉換、VIF attach／detach、更新受限的電源策略，以及跨節點 VIF 關聯核對（清理 port 或刪除次要子網前核對不同專案可能持有的關聯）走此路徑。 |

## IPA 回報與跑測映像

`ipa_reports.mjs` 為每組 `node_uuid / run_id / kind` 核發限時 bearer token，預設兩小時，資料庫只存 token 的雜湊。同次執行可以上傳多個 checkpoint；結束可撤銷 token。IPA 向 `POST /ipa-reports/v1/<node>/<run>/<kind>` 傳 JSON 與 `X-AIDC-Report-SHA256`。接收端驗證綁定、大小及內容雜湊，相同內容去重，報告與版本索引分別落盤。上傳本身不觸發下一步。

`report_source.py` 讀回時再算 SHA-256 並核對 JSON 的 node/run。啟用 conductor 交叉核對時，擦除報告還須與第二來源的正規化雜湊吻合；欠缺 reader 會回 `REPORT_CROSS_CHECK_UNAVAILABLE`。傳輸層可配置 HTTPS 及 `AIDC_REPORT_CA_SHA256` 釘選所見憑證。報告的 bearer 綁定、傳輸對端驗證與第二來源比對各自解決不同問題。專用報告 listener 也串流供應配置好的 `/burnin-images/` squashfs；佈建網路需能到達該入口。

## 單機生命週期

| 步驟 | 操作者可依據的結果 |
|---|---|
| 1 入庫建檔 | 登錄節點身分、BMC 與 PXE 資料。 |
| 2 回收至可管理 | 準備節點並核對 manageable 狀態。 |
| 3 硬體盤點 | 啟動 IPA、收集本機報告並核定完整磁碟集合。 |
| 4 磁碟擦除與 OS 儲存配置 | 擦除全機核定磁碟，依明確選擇保留單碟或建立 OS RAID1。 |
| 5 網路與部署準備 | 核對固定 IP、VIF 與 available，準備部署使用的 ConfigDrive。 |
| 6 部署作業系統 | 使用核准映像、指定儲存目標及凍結的 ConfigDrive 版本。 |
| 7 開機與交付驗收 | 操作者確認 OS、網路、系統碟、GPU、排除磁碟及適用的 RAID 證據。 |
| 8 退役與回收入池 | 退役、重新盤點、完整擦除並恢復部署網路，成功後可開始新輪。 |
| 9 退出 | 核對可退出狀態後移除網路與 Ironic 登記，保留歷史工作。 |

第 8 步也可中止尚未交付的輪次。已核定磁碟且閒置的 active、available、manageable 或 deploy failed 節點可取得 `earlyRecycle` 計畫；active 會結束現有 OS。仍有目標狀態、reservation、maintenance、執行中或未知工作、跑測或客戶系統保留時須先處理。clean failed 回到原步驟恢復；尚未核定磁碟的新機可考慮第 9 步。已有交付證據時須核對本輪驗收，憑據缺失會要求重做第 7 步。

## 批次與其他子系統

- **批次**：`batch-*.mjs` 依動作預檢，凍結各成員與摘要，確認後保留節點，再依並行度逐台派發；入場與建立子工作前都可因狀態漂移而停止。`batch-auto-deploy.mjs` 可代已結束的輪次開新輪，串接準備、盤點與核定磁碟、擦除、按需重新盤點、選配設定 IP、網路準備及部署。交付仍經第 7 步。
- **GPU 跑測**：單一入口按起始狀態選 available、manageable 或已部署的 active。active 先保存原系統資訊及 VIF，收尾時核對同一份備份，按需執行 `hold-reattach-vif` 並 adopt 回原系統。Level 0 啟動手動環境，待操作者收尾；Level 1～4 依所選級別執行 DCGM，從逐項報告判讀結果。工作完成與 GPU 通過是兩個獨立欄位。
- **映像、多子網與 ConfigDrive**：`image-approvals.mjs` 將操作者核准與 Glance 識別、映像雜湊關聯，部署前重新核對。`configdrive.mjs` 驗證節點身分與內容，版本可選用、重用及在符合條件時清理。部署計畫綁定版本與 SHA。同一 flat 佈建網路下支援多個 IPv4 L3 子網：新建次要子網標記 `service_types=['compute:aidc-static', 'network:distributed']`（相容 ML2/OVN metadata port 並隔離無固定 IP 的動態分配），避免 Ironic 動態建立 IPA 清洗／盤點 port 時誤抽次要子網，同時保留部署 VIF 靜態固定 IP 的 DHCP。`deploy-subnet.mjs` 依 `subnetId` 分別維護各子網回讀核實的 netmask、gateway、DNS 預設值，供單機與混合網段批次產生各自對應的 ConfigDrive；既存版本與已開機 OS 不會因後續修改即時更新。
- **KVM**：`kvm-proxy.mjs` 由伺服器建立 BMC session；瀏覽器持短效單次 ticket，以 WebSocket 傳送 RFB。後續連線固定比對建立 session 時的憑證指紋。相同操作者與節點可重用閒置 session 最長 15 分鐘，BMC session token 留在後端。
