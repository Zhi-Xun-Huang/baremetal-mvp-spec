# AIDC BMaaS Demo（`node-demo-direct`）

AIDC BMaaS 裸機即服務平台的網頁前端、API 伺服器、LAN Gateway 與 OpenStack SDK Worker 套件。提供單機生命週期管理、批次與全自動部署、GPU DCGM 跑測、內嵌 KVM 主控台、動態映像核准與部署子網管理。

> 若欲查看完整畫面操作步驟，請直接閱讀 [AIDC BMaaS 平台操作手冊](docs/USER-GUIDE.md)；專案總覽與工具包導覽請見 [根目錄 README](../README.md)。

---

## 模組結構

```text
node-demo-direct/
├── contracts/   # 前後端共享的 TypeScript API 契約（demo-api.ts、onboarding.ts）
├── server/      # Node.js API / LAN Gateway / 批次調度 / SQLite 狀態 / KVM 代理，
│                # 以及 Python OpenStack SDK Worker（Ironic / Neutron / Glance / Burn-in）
├── ui/          # Vue 3 + Element Plus 前端介面、元件（components/）、中英雙語（locales/）與全局提醒
├── scripts/     # 啟動腳本（start.mjs、serve.mjs）、帳號管理（add-user.mjs）、備份與唯讀檢查工具
├── deploy/      # 容器化建置與設定範本（Containerfile、compose.yaml、env.example、憑證範例）
├── docs/        # 操作手冊、系統架構、部署與維運、新機入庫與擦除相容性文件
└── tests/       # Node 單元／整合測試（*.test.mjs）、Python 測試（test_*.py）與 Playwright UI 測試（ui/）
```

---

## 環境需求

- **Node.js**：`24.19.x`（依 `package.json` `engines` 設定）與 `pnpm`
- **Python**：`3.12`（執行 Python 單元測試與 OpenStack SDK Worker，搭配 `openstacksdk==4.4.0`）

---

## 快速啟動

請於 `node-demo-direct/` 目錄執行下列指令：

| 指令 | 說明 |
| --- | --- |
| `pnpm dev` | 本機唯讀開發模式（Vite UI 監聽 `127.0.0.1:5373`，API 監聽 `127.0.0.1:5380`）；可檢視狀態與歷史紀錄，停用硬體寫入。 |
| `pnpm dev:hardware` | 本機可操作硬體開發模式；啟用硬體操作入口，但每項動作仍須先準備凍結計畫並由操作員確認才會執行。 |
| `pnpm dev:lan` | 區網唯讀模式；先建置前端靜態檔，並透過 LAN Gateway 於本機私人 IPv4 的 `5373` 埠提供存取（API 仍僅監聽本機 `127.0.0.1:5380`）。 |
| `pnpm dev:lan:hardware` | 區網可操作硬體模式；供受信任區網內瀏覽器操作平台（涉及 BMC 帳密的入庫、設定編輯與 KVM 入口限本機 `localhost` 或經可信任 HTTPS 反向代理存取）。 |
| `npx vite build` | 將前端原始碼打包輸出至 `dist/`（若需同時執行型別檢查可使用 `pnpm build`）。 |

> 注意：
> - 服務重啟前請先確認目前無進行中的單機或批次硬體工作。
> - 正式部署、環境變數配置、帳號建立（`scripts/add-user.mjs`）與備份程序，請詳閱 [部署與維運指南](docs/DEPLOYMENT-AND-OPS.md)。

---

## 測試與驗證

以下測試皆使用合成資料、Fake OpenStack 替身或瀏覽器路由攔截，**不會連線實機、OpenStack 或 BMC，也不會送出任何硬體操作**。

```powershell
# 1. Node 單元與整合測試（API、批次引擎、狀態與安全規則）
node --test tests/*.test.mjs

# 2. Python Worker 與判定模組測試
python -m unittest discover -s tests -p "test_*.py"

# 3. 前端 TypeScript / Vue 型別檢查
npx --no-install vue-tsc --noEmit

# 4. 前端打包驗證
npx --no-install vite build

# 5. Playwright 瀏覽器畫面測試（tests/ui/*.spec.ts）
npx playwright test
```

> 提示：
> - 亦可透過 `pnpm test`、`pnpm typecheck`、`pnpm build`、`pnpm test:e2e` 執行對應腳本。
> - 若於離線環境未下載內建 Chromium，可搭配環境變數或設定檔改用已安裝之瀏覽器 channel（例如 `msedge`）。

---

## 文件索引

| 文件 | 內容摘要 |
| --- | --- |
| [docs/USER-GUIDE.md](docs/USER-GUIDE.md) | 完整網頁操作手冊（登入、入庫、單機 9 步、隨時回收、GPU 跑測、批次／全自動部署、KVM、ConfigDrive、映像與部署網路）。 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 系統架構、API／Worker 介面、SQLite 狀態管理、並行與安全隔離設計。 |
| [docs/DEPLOYMENT-AND-OPS.md](docs/DEPLOYMENT-AND-OPS.md) | 部署方式、環境設定、本機帳號管理、狀態備份與日常維運。 |
| [docs/NEW-NODE-ENROLLMENT.md](docs/NEW-NODE-ENROLLMENT.md) | 新機入庫流程、Ironic／Redfish 設定修改與磁碟核定規則。 |
| [docs/ERASE-COMPATIBILITY.md](docs/ERASE-COMPATIBILITY.md) | 不同 NVMe／SATA 硬碟於 IPA 擦除時的相容性條件與原因碼筆記。 |
| [../README.md](../README.md) | 儲存庫總覽與各工具包（`storage-kit`、`burnin-kit`、`inventory-kit`）導覽。 |
