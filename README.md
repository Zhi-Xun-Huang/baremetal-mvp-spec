# AIDC BMaaS（裸機即服務平台）Demo

**AIDC BMaaS** 是基於 **OpenStack Ironic / Neutron / Glance** 與 **Redfish BMC** 建構的裸機生命週期管理平台 Demo，提供從新機入庫、硬體盤點、磁碟安全擦除與 OS RAID1 配置、作業系統部署、人工交付驗收、隨時中止回收，到批次／全自動部署、GPU DCGM 跑測與內嵌 KVM 主控台的完整網頁操作體驗。

> 本儲存庫聚焦於現行可執行的 Demo 平台（`node-demo-direct/`）與其搭配的三個裸機工具包（`storage-kit/`、`burnin-kit/`、`inventory-kit/`）。所有硬體寫入操作皆採用「**先準備凍結計畫 → 人工確認 → 單次送出**」機制，不會在頁面載入、重新整理或逾時時自動重送。

---

## 儲存庫資料夾結構

| 目錄 | 套件 / 模組 | 職責說明 |
| --- | --- | --- |
| [`node-demo-direct/`](node-demo-direct/) | Web UI + API + Worker | 現行 AIDC BMaaS Demo 主體，包含 Vue 3 + Element Plus 前端介面、Node.js API 伺服器與 LAN Gateway、Python OpenStack SDK Worker、部署範本與完整自動化測試套件。 |
| [`storage-kit/`](storage-kit/) | `aidc_storage` | 磁碟盤點驗證、NVMe / SATA 擦除能力與報告核對、單碟（`direct`）與原生 OS RAID1（`raid1`）規劃與驗證工具包。 |
| [`burnin-kit/`](burnin-kit/) | `aidc_burnin` | GPU DCGM 跑測 live squashfs 映像內執行器、checkpoint 心跳回報與診斷輸出正規化工具包。 |
| [`inventory-kit/`](inventory-kit/) | `aidc_inventory` | IPA（Ironic Python Agent）硬體盤點（CPU、記憶體、GPU、網卡、磁碟）與擦除相容性／進度採集工具包。 |

---

## 核心功能亮點

- **單機 9 步生命週期與隨時中止本輪回收**：完整涵蓋入庫建檔、準備機器、硬體盤點／重新盤點、全機擦除與儲存配置（單碟或原生 OS RAID1）、網路與部署準備、OS 部署、人工交付驗收、退役回收入池與退出刪除；未交付驗收的機器於閒置狀態下隨時可「中止本輪並回收」重新開始。
- **手動分步批次與一鍵全自動部署**：支援逐階段手動批次操作（回收至可管理、盤點、擦除、網路準備、部署、驗收、退役回收、開始新一輪）與「全自動部署」模式（支援混合起始狀態、自動換輪、逐台目標 IP、儲存模式、映像與共用 ConfigDrive 範本，一鍵串接各階段）。
- **三種來源狀態的 GPU 跑測（單一入口）**：支援自 `available`、`active`（自動保存原系統、跑測結束後自動 `adopt` 還原並可選開機）與 `manageable` 三種狀態啟動 GPU 跑測；提供 Level 0 手動模式（KVM 自動登入 `root`）與 Level 1～4 自動 DCGM 診斷、ECC / Xid / PCIe AER 檢視與 JSON 報告下載。
- **內嵌 KVM 主控台與電源控制**：透過同源 WebSocket RFB 代理呈現 noVNC 遠端畫面，支援伺服器端可選保留 BMC 工作階段、特殊按鍵、文字傳送與並列即時工作日誌；獨立提供 Ironic 電源操作（開機、ACPI 正常關機／重啟、強制關機／重啟、核對電源狀態）。
- **動態 Glance 映像核准**：即時掃描 Glance 映像目錄、驗證 `os_distro`／格式／SHA-512 與 `rootfs_uuid`（RAID1 資格），直接於網頁完成核准與撤銷。
- **部署子網網路管理**：檢視 Neutron 部署子網使用量與已分配 Port，預覽並修改 IP 分配範圍（Allocation Pools）、Gateway 與 DNS（自動同步為新建 ConfigDrive 預設值），並安全清理無綁定的殘留 Neutron Port。
- **全局工作完成彈窗提醒與背景分頁提示**：涵蓋單機工作、批次與全自動部署；非跑測成功提醒 10 秒自動消失，失敗／結果不明／需要核對／已停止與所有跑測結果常駐待確認；背景分頁自動加上「`（工作完成）`」或升級為「`（需要處理）`」標題前綴，回前景自動復原。
- **雙語介面與深色模式**：完整支援繁體中文／English 即時切換，以及淺色／深色主題。

---

## 快速開始

進入 `node-demo-direct/` 啟動本機唯讀開發模式（預設不啟用硬體寫入）：

```powershell
cd node-demo-direct
pnpm dev
```

詳細啟動模式（本機／區網／硬體控制）、測試與建置方式請參閱 [`node-demo-direct/README.md`](node-demo-direct/README.md)。

---

## 文件導覽

### 平台與操作文件（`node-demo-direct/`）

| 文件 | 說明 |
| --- | --- |
| [Demo 快速啟動與開發指南](node-demo-direct/README.md) | 模組目錄結構、啟動指令、建置與自動化測試說明。 |
| [AIDC BMaaS 平台操作手冊](node-demo-direct/docs/USER-GUIDE.md) | 完整網頁操作指引：登入、入庫、單機 9 步、隨時回收、GPU 跑測、批次與全自動部署、KVM、ConfigDrive、映像與部署網路。 |
| [系統架構設計](node-demo-direct/docs/ARCHITECTURE.md) | 前後端架構、API 與 Worker 通訊、狀態儲存、鎖定與安全邊界設計。 |
| [部署與維運指南](node-demo-direct/docs/DEPLOYMENT-AND-OPS.md) | 環境變數、容器／服務部署、帳號管理、備份與日常維運程序。 |
| [新機入庫與第一次盤點指南](node-demo-direct/docs/NEW-NODE-ENROLLMENT.md) | 新伺服器入庫、Ironic／Redfish 設定編輯與磁碟集合核定注意事項。 |
| [擦除相容性筆記](node-demo-direct/docs/ERASE-COMPATIBILITY.md) | NVMe / SATA 實體磁碟於 IPA 安全擦除時之硬體相容性與原因碼參考。 |

### 裸機工具包文件

| 工具包 | 文件 | 說明 |
| --- | --- | --- |
| `storage-kit` | [storage-kit/README.md](storage-kit/README.md)、[DISK-CLEAN-CONTRACT.md](storage-kit/DISK-CLEAN-CONTRACT.md) | 磁碟角色規劃、擦除方法契約與單碟／OS RAID1 驗證規格。 |
| `burnin-kit` | [burnin-kit/README.md](burnin-kit/README.md) | GPU DCGM 跑測執行器參數、checkpoint 上傳與 JSON 正規化規格。 |
| `inventory-kit` | [inventory-kit/CONTRACT.md](inventory-kit/CONTRACT.md) | IPA 硬體盤點與磁碟擦除能力探測契約。 |

---

## 安全與使用提醒

- 請勿將任何真實環境設定、憑證、金鑰、`.state/`、`private/` 或 `server/data/` 提交至版本控制。
- 所有硬體控制僅在明確啟用硬體模式並經操作員逐次確認凍結計畫後執行；操作前請確認目標機器處於獨佔維護時段，避免與其他 CLI 或 BMC 操作重疊。
