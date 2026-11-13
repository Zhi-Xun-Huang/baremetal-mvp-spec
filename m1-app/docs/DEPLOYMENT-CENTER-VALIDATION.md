# 部署中心：整體操作與驗證（2026-10-14）

這是第五切片歷史報告。第六切片已把開機失敗復原與重新交付接回中心，最新操作見 [DEPLOYMENT-RECOVERY-VALIDATION.md](DEPLOYMENT-RECOVERY-VALIDATION.md)；以下第五切片「開機失敗需使用進階工作台」的限制已被新功能補上，原測試數字保持歷史。

本輪交付一個較大、可整體試用的功能：部署工作單。從選機器／映像／範本到九階段進度、交付驗收和告警，在同一頁查看與操作。保留原流程工作台供單階段診斷。這是 W-06 同批本地實作，不是正式父 workflow／M0–M3 sign-off 或實機資格。

## 怎麼開始試用

在 m1-app 目錄，先在自己原有的 pnpm offline 終端按 Ctrl+C，再重新執行：

```text
pnpm offline
```

開啟 http://127.0.0.1:5173/deployments，或點側欄「部署中心」。重新啟動載入新的 API；SQLite 舊資料保留，不需要刪 DB。僅 pnpm dev 不會啟動 API；API 缺少新路由時，頁面會提示重啟，不假裝成功。

### 第一輪：正常部署

1. 角色選 operator。新增一台 sim- 開頭的獨立機器，例如 sim-rack-a12；或選沒有其他 active 工作單的既有目標。
2. 填工作單標題，選 OS 映像、四種已發布範本與預設設定。測試情境保持「正常部署」，按「建立工作單」。
3. 按「準備下一階段」，切 approver 按「核准當前階段」，再切 operator 按「執行當前階段」。
4. 依目前階段提示重複到第九階段；每個卡片都有用途説明與收合的任務／核准紀錄。
5. 完成時應顯示 9/9、已交付、驗收通過：是，且 AX-01～12 全部 pass。
6. 重開網頁後從工作單列表選回原單；只重讀既有結果，不自動送出操作。正在執行的子任務若遇 API 程序重啟，則依既有規則隔離，不自動續送。

九階段：納入管理 → 部署前盤點 → 完整擦除 → 擦除後盤點 → 建立 RAID → 可供部署 → 綁定網路 → 安裝 OS → 交付驗收。

這不是按一下自動全程執行：工作單只是彙整九個各自核准的子任務，不持有父資源鎖、不自動核准或開始下一階段。角色選單是本地展示，不是真實雙人 SSO。

### 第二輪：驗收失敗與告警處理

新增另一台目標，展開建立表單的「測試情境」選「驗收失敗」。完成前八階段，第九階段會保留失敗、顯示未通過項目與告警。

- 正常通路：按「送出告警」，收到本地回執後顯示已送達。
- 展開「通知設定與測試」，改 reject 並套用，再送出告警：投遞失敗。改 healthy 後，需明確按「補送告警」；不是自動補送。
- 改 lost-ack 並送出：結果未知。禁止補送，僅能「查詢回執」；查詢不增加嘗試次數。
- 「標示已讀」只記錄人工已查看，不等於送達，也不解除任務隔離。
- 按「重新驗收」後需再次切 approver 核准，再由 operator 執行；原失敗任務／報告保留，新增成功驗收才可交付。

通知通路為 reject/lost-ack 時，新的擦除、RAID、安裝階段不能準備／提交／取得下一步 claim。恢復 healthy 後仍須手動執行，沒有自動 resume；已經 running 的當前步驟允許保存完成證據。

### 其他情境

固定六種：正常部署、擦除不完整、提交結果未知、開機失敗、驗收失敗、驗收結果未知。部分擦除／提交未知停在第三階段並保留隔離，停止工作單不代表硬體已停止、也不解除未知資源鎖。開機失敗停在第八階段：中心展示原失敗；需要獨立復原演示時使用既有流程工作台，不自動在中心重裝。

已完成 collector 但 AX 結果 unknown 的「驗收結果未知」，可以另行準備新的唯讀驗收，仍需新核准；这不會重送原 job。未知 collector intent、仍執行中的任務或未知擦除不得使用這個流程。

## 實作與持久化

- offline/deployment-catalog.mjs：不可變九階段／六情境 catalog；兩次盤點具有不同 stage ID。
- offline/deployments.mjs：獨立 work-order admission namespace、單節點一 active 單、fixed refs/digest、attempt history、server-derived can_*、當前 generation/readiness 才可 accepted。
- offline/notifications.mjs：stable delivery_key、最多十次明確投遞、sending→receiver receipt→result 分短交易；unknown/sending 不可重送，reconcile 只查固定 receiver receipt。
- POST /deployments、/:id prepare/approve/run/stop/retry-acceptance/send-alert/reconcile-alert/ack-alert 與 /notification-sink；沿用 loopback Host、Origin、nonce、role、16KiB JSON 與 strict shape。無任意 URL／command／credential／report 輸入。
- 跨工作單告警返回 404；alert.job_id 必須属于該單全部 attempts。
- run 的 child admission 與 pointer 同交易；每次 advance 在外層交易以外，各自保存。不持交易跨通知 receiver。
- GET projection 保留原失敗；輸入 drift、當前世代／readiness 改變不再顯示已交付。停止只停止後續；已知當前步驟可完成，未知狀態保持隔離。
- 新頁 /deployments，共用 client/types，App/router 本地整合；窄螢幕僅在本頁改為上方導覽，沒有全面改版其他頁。

通知 receiver 是本地固定模型，outbox/receipt 雖然分 commit，仍保存於同一 SQLite，沒有獨立物理故障域、SMTP/webhook/oncall或真外部投遞。畫面的已送達只表示此本地 receiver 已保存匹配回執，不表示外部人員收到。

## 已執行驗證

- Native simulator/HTTP：154/154，含新增 catalog 4、work-order/notification 19、HTTP 1；原有 130 保持通過。
- Vitest：58/58。
- vue-tsc 與 Vite build：通過；既有主 bundle >500kB 警告仍存在。
- 整體操作 browser：21/21＝既有 16＋部署中心 5，使用專屬 5193 memory API／4183 preview；最終 responsive build 已重跑全套。
- 原唯讀展示 browser：13/13，含匯入歷史資料；只在本地跑，不外送。
- Browser 證明：九次独立核准、當前世代十二 AX、零外部 requests、reload 零 POST；AX-fail/unknown 舊失敗不改、拒收補送／回執未知查詢、未知擦除 stop/reload 保留 claim/fence、viewer禁寫、通知在 approval 後降級無首次提交。
- Native 額外涵蓋：真正 isolated SQLite reopen 的 running child 不重送、sending缺／錯匹配回執不能送達、第三 notification commit failure 保留 earlier receipt、第五 run commit failure 保留 earlier completion/artifacts、refs/drift／TTL／関聯改動拒絕。
- 桌面 1440px／窄螢幕 390px 截圖已目視檢查；修正側欄擠壓，沒有橫向 document overflow。

證據：evidence/deployment-center-delivered.png、deployment-center-failed.png、deployment-center-quarantine.png、deployment-center-mobile.png。來源雜湊见 BUILD09-DEPLOYMENT-CENTER.json。這個全 app 本地 manifest 含既有私人 display source，不是 worker 外送白名單。

驗證期間只操作 memory／明確建立的 sim-deployment-restart-* tempdir；清除前檢查絕對路徑父目錄與 owned prefix。未讀寫使用者 .offline-state/platform.sqlite，不啟停其正常 5173/5180，不查／操作任何實機。

## Cowork 驗收

沿用同一 WSL coordinator 0.2.2 和同批 snapshot_paths，沒有擴大白名單：

- codex dc381edb7573：兩個 catalog 候選檔。transport/DNS 中斷，job 狀態仍 failed；主端檢查完整檔案／scope 後手動納入兩檔，沒有自動重試或宣稱 CLI 成功。
- claude db1589cd0537：只新增 DeploymentCenter.vue 候選。主端閱讀完整 513 行，移除暫定重複 DTO/unsafe cast、接入真正共用 client，補 pending 首次送出與 sending 查詢、中文主要狀態、clock/storage禁寫、current action優先与折疊技術紀錄。
- claude_ubi 0368c5d2cb73：review-only 設計與派工當時舊 core，沒有改檔，也沒有看到本輪 final code。F2～F9 對應本地 guards/tests；不冒認 final implementation 已經 UBI 核准。

F1 不採其「禁止所有 OS_ACCEPTANCE_UNKNOWN」建議：第四切片明確区分「collector已完成、驗收項目未知」與「提交／collector claim 未知」。本輪新觀察不是重送原 job；另外加入 completed_at、step succeeded、非 outcome_unknown、released/no-owner、reason白名單與最多十次 attempt。原 job/artifacts 不變、需新核准，已由 native/browser 驗證；未知擦除或 collector claim 不允許這條路徑。

所有 source drift 都逐項檢查為同批主端新增／整合與手動採納，不拿 snapshot 蓋回新程式；沒有自動 source merge。原 snapshots/logs 保存，worker 摘要另存 root outputs/deployment-center-20261014。

## 保留的缺口

不是正式 M1–M3 accepted、量產父 workflow 或實機 deployment；未接 OpenStack/BMC/IPA/SSH/可信 AX collector、SSO/tenant範圍、正式通知／外部 replay、獨立存儲故障域、backup/restore dispatcher、batch/NetBox/GB300。T-28/AC-16 只增加本地模型覆蓋，完整差距仍見 OFFLINE-COVERAGE-GAPS.md。
