# AIDC 本地工作台

Vue＋TypeScript＋Vite＋Element Plus，保留四畫面本地唯讀展示（合成資料／aidchulk03歷史快照），另有 [W-06 離線流程工作台](docs/OFFLINE-IMPLEMENTATION.md) 和本地 Node／SQLite simulator。歷史匯入驗證見 docs/LOCAL-IMPORT-REPORT.md；BUILD01/BUILD02 為前兩批歷史版本。**不是正式 M1–M3／實機資格。**

W-06 第二切片新增凍結 profile 與時鐘／資料保存故障的唯讀保護、重啟 regression。結果見 [可靠性驗證](docs/OFFLINE-RELIABILITY-VALIDATION.md)，完整基準差距見 [T/AC 覆蓋表](docs/OFFLINE-COVERAGE-GAPS.md)。不提供清除 fault／force unlock／DB restore 的捷徑。

後續依使用者要求，離線模擬已移除節點狀態／觀測过期的禁止，見 [sandbox gate調整](docs/OFFLINE-SANDBOX-GATES.md)。仍保留必要輸入、fence、approval與未知job隔離；重新啟動pnpm offline套用API更新。

## 本地命令

在此目錄執行（有 pnpm 的環境）：

```text
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm dev
pnpm build
pnpm preview
pnpm test:e2e
pnpm offline
pnpm test:offline
pnpm test:e2e:offline
```

本機既有 bundled pnpm 可用：
C:/Users/98098/.cache/codex-runtimes/codex-primary-runtime/dependencies/bin/fallback/pnpm.cmd
不必安裝全域工具。Node 24.19.0、pnpm 11.25.0；精確版本見 package.json／pnpm-lock.yaml。TypeScript 5.9.3 維持已驗證的 compiler API 組合；registry 的 latest 7.0.2 未自動套用。

dev http://127.0.0.1:5173；打包 preview http://127.0.0.1:4173；strictPort，衝突不改埠、不殺別人的程序。test:e2e 先 build，再以 Playwright 啟動其專屬 preview；若 4173 已有人使用會退出，不接管既有 server。Browser binary 缺少時由主 agent 執行 pnpm exec playwright install chromium，遵守當时權限。

本次驗證 server 由主 agent 記錄與停止；使用者自行啟動以 Ctrl+C 停止。沒有發布、LAN/tunnel、CDN、真實 adapter或SSO。W-06新增僅本地API proxy、SQLite和模擬job操作，限獨立sim-*目標。

完整離線版請先停止自己原先的 pnpm dev，再執行 `pnpm offline`，開啟 http://127.0.0.1:5173/offline 。同一terminal啟動前端5173與API5180；按Ctrl+C停止，SQLite資料保留。API不存在會顯示連線錯誤，不fallback成假成功。每階段都需operator凍結plan→approver批准→operator提交job；角色是展示，不是真實登入。

## 接手

頁面上方「資料集」可切換本地匯入快照；也可直接開啟 http://127.0.0.1:5173/machines?dataset=snapshot 或 http://127.0.0.1:5173/catalog?dataset=snapshot 。快照為 2026-09-30 OS／2026-10-07 BMC 與 Glance，不代表目前狀態。未匯入版本化範本／任務、未上傳映像本體、不提供部署或下載。

**隱私範圍已變更：app source／dist／測試及匯入截圖現在含真實歷史 metadata，不可沿用 W-05 合成資料的 worker 外送授權。僅本地保存，不發布；後續 cowork 需先另行確認資料外送範圍。**

先讀 docs/PROJECTION-MAP.md、docs/VALIDATION-REPORT.md 及上層 work-packages/W-05-M1-MOCK-UI-TASK.md。B/C 已由受控 worker 實作，router／共用介面由主 agent 整合；pages 禁止 import data/records。Vue 快照支援／重載已驗證，舊 app cowork stdio 需重新連線；本批會話已正常關閉。

fixed mock clock 不代表目前實機狀態；所有資格／缺證據／原 failed 保留。V-01～V-08 已有本地完整 UI flow 斷言；不把它們當後端安全驗證。
