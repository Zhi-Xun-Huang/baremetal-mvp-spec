# AIDC 本地工作台

2026-10-22 新增「機器生命週期」：Demo 風格八步驟、目前工作提示、獨立核准、重新盤點、退役與下一輪，歷史紀錄保留。重新啟動自己的 `pnpm offline` 後開啟 [生命週期](http://127.0.0.1:5173/lifecycles)。[操作及移植界線](docs/LIFECYCLE-GUIDE.md)。本輪先移植本地流程，不搬入 Demo 實機控制、指定磁碟、自由 ConfigDrive 或 KVM。

2026-10-20新增「交付驗收與證據中心」：從部署工作單查看八項證據、RAID 同步中／GPU 僅辨識等情境、獨立簽核及不可變歷史報告。原流程完成不再等同交付證據已簽核。重新啟動自己的 `pnpm offline` 後開啟 http://127.0.0.1:5173/evidence 。[操作指南](docs/DELIVERY-EVIDENCE-GUIDE.md)／[驗證紀錄](docs/DELIVERY-EVIDENCE-VALIDATION.md)；243 後端／63 前端單元／37 瀏覽器流程及 typecheck/build 通過。此功能使用合成 simulator，不操作正在測試的單機 Demo。

2026-10-14第八切片完成「批次部署中心」：客戶／機櫃多選、同一固定配方、每櫃試跑、審查放行、分輪交付與個別故障處理。重啟自己的 `pnpm offline` 後開啟 http://127.0.0.1:5173/batches 。[試用指南](docs/BATCH-CENTER-GUIDE.md)／[驗證與界線](docs/BATCH-CENTER-VALIDATION.md)；216 native／58 unit／34流程browser通過。不是正式FR-14/M4或真正並行／實機資格。

2026-10-14第七切片完成「部署配方中心」：建立草稿、審查發布、帶入部署、複製新版與停用舊版，既有工作單仍固定原版本。重啟自己的 `pnpm offline` 後開啟 http://127.0.0.1:5173/recipes 。[操作指南與驗證](docs/RECIPE-CENTER-VALIDATION.md)；本輪 native 188／unit 58／流程 browser 28／展示 browser 13 通過，BUILD11 保存 85 個本地 source 雜湊。

2026-10-14第六切片已補部署中心的「開機失敗復原 → 新核准 → 新驗收 → 重新交付」，原失敗證據保留；未知復原保持隔離。需要重啟自己的 pnpm offline 載入新API，詳見 [復原操作指南](docs/DEPLOYMENT-RECOVERY-VALIDATION.md)。

2026-10-14新增「部署中心」：建立部署工作單後，在同一頁完成九階段、12項交付驗收，以及告警送出／補送／回執查詢。每階段仍獨立準備、核准與執行，不自動串派。請重新啟動自己原有的 `pnpm offline`，開啟 http://127.0.0.1:5173/deployments 。操作指南與本輪驗證見 [部署中心](docs/DEPLOYMENT-CENTER-VALIDATION.md)。

2026-10-14第四切片新增AX-01～12逐項失敗／未知情境與驗收矩陣明細；在「流程工作台」選基本驗收／正常重開，再選對應AX故障。每次新plan/approval/job保留舊結果；詳見[驗收矩陣](docs/ACCEPTANCE-MATRIX-VALIDATION.md)。

Vue＋TypeScript＋Vite＋Element Plus，保留四畫面本地唯讀展示（合成資料／aidchulk03歷史快照），另有 [W-06 離線流程工作台](docs/OFFLINE-IMPLEMENTATION.md) 和本地 Node／SQLite simulator。歷史匯入驗證見 docs/LOCAL-IMPORT-REPORT.md；BUILD01/BUILD02 為前兩批歷史版本。**不是正式 M1–M3／實機資格。**

W-06 第二切片新增凍結 profile 與時鐘／資料保存故障的唯讀保護、重啟 regression。結果見 [可靠性驗證](docs/OFFLINE-RELIABILITY-VALIDATION.md)，完整基準差距見 [T/AC 覆蓋表](docs/OFFLINE-COVERAGE-GAPS.md)。不提供清除 fault／force unlock／DB restore 的捷徑。

後續依使用者要求，離線模擬已移除節點狀態／觀測过期的禁止，見 [sandbox gate調整](docs/OFFLINE-SANDBOX-GATES.md)。仍保留必要輸入、fence、approval與未知job隔離；重新啟動pnpm offline套用API更新。

新增[隔離故障實驗室](docs/OFFLINE-CRASH-LAB.md)：C1～C8共14個memory模型，展示unknown／DBrollback／晚到sender與不重送／不解除隔離，不回復真實DB。重新開網頁只重讀報告，不重跑。離線browser測試現使用5193/4183，不需要停止正常5173/5180服務。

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
