# W-06 第三切片：重開網頁與故障實驗室驗證

2026-10-13。此為本地純離線 simulator 的交付記錄，不是 M0 sign-off、正式 44T/21AC 驗收、可連接硬體的 dispatcher 或真正的 platform.sqlite 備份還原。

## 結果

- 使用者當時的 `127.0.0.1:5173/offline` 做了唯讀 reload、關 tab 後重開及 jobs pane 檢查：1/1 通過；沒有 JS error、5xx、非 GET/HEAD 請求，關鍵集合的前後狀態未變。這次未讀寫其 API 資料庫。後續最後一次再測時，原 5173 服務已不回應（ECONNREFUSED）；不能宣稱最後仍在線，也沒有停止或接管它。
- 用隔離記憶體 API／預覽埠 5193／4183，測得 queued、running、awaiting_operator 任務及已批准未提交的計畫，在 reload／重開後只重讀既有狀態，不自動重送或重提。
- 故障實驗室有固定 14 個 C1～C8 情境；每次獨立建立兩個記憶體 SQLite store，模擬平台 checkpoint 與外部已提交呼叫。情境報告的檢查均通過。新報告存成 `crash_run` 診斷紀錄，不能替主工作台任務提供證據或解除 fence。
- 在原展示頁面通過 13 個瀏覽器測試；離線工作台通過 13 個瀏覽器測試。原有機器／映像展示及本地匯入資料未被修改。

## 驗證記錄

| 檢查 | 結果 | 範圍 |
| --- | --- | --- |
| Native Node／SQLite／HTTP | 89/89 | 原 70、catalog 5、harness 12、API 2 |
| Vue Vitest | 58/58 | 原元件與資料邊界 |
| Playwright 離線工作台 | 13/13 | 包含重新開頁、14 情境 API/UI、viewer 唯讀、歷史重讀 |
| Playwright 原展示頁 | 13/13 | 最後序列重跑通過 |
| TypeScript typecheck／Vite build | 通過 | build 保留既有大 chunk 警告 |
| 原 5173 唯讀重新開頁 | 最初 1/1 通過 | 最後原服務已離線，未以新埠冒稱原服務複驗 |
| 自有 4173 preview／5180 memory API | HTTP 200／14 catalog | 手動確認，非持續部署 |

最終原展示測試曾與另一套 Playwright 共用預設結果目錄，導致兩個 context close 的 trace 檔 ENOENT；三套結果目錄分開後，原展示頁序列重跑 13/13 通過。先前離線 fixture 使用不合法底線，被現有合成節點命名檢查拒絕；改為連字號並加嚴選取斷言後通過。這兩項是測試隔離／fixture 問題，沒有放寬產品 gate。最初 5180 被既有服務占用時未接管；瀏覽器測試改用獨立 5193／4183。

`BUILD06-OFFLINE-CRASH-LAB.json` 保存 63 個本地程式／測試來源雜湊供本批比對。它含原唯讀展示和本地 live-page 測試檔，**不是**給 worker 的分享白名單；既有 W-06 四個 snapshot_paths 沒有擴大。BUILD03～05 歷史報告保留。

## Cowork 與主 agent 驗收

沿用同一 WSL coordinator、單一 config/state，三位 worker 合計不超過上限：

- Codex `0654bace3538`：只產 catalog 與 5 個測試；主 agent 閱讀 diff／drift 後手動納入。
- Claude `ca9d962dcb6d`：只產 crash harness 與測試候選。初版在主 agent C2 探測及逐檔審查中有 correlation、C7 late cut、無 job 的 C7-empty 及 replay 問題，先標 `changes_required`。主 agent 修正 receipt 完整關聯、外部 restore registry、舊 sender capability 時序、read-only replay、先落 release evidence，再完成驗證。不能把目前通過的版本歸因為 worker 初稿已驗收。
- Claude Ubi `52dd75eed9d1`：只讀模型設計審查，提出 F1～F6；其快照不含後來完成的 harness，故不宣稱它審過最終程式。主 agent 對照檢查 C3 零呼叫仍拒絕首次重送、C7 無 job 的隔離、C7-late 記憶體 sender、完整 receipt binding、獨立外部 ledger、必備 checks 與專屬報告種類。

未自動合併 worker 輸出，worker 原快照／logs 保留。分享範圍限本批既授權純離線任務書、合成程式與必要候選文件；真實 `localSnapshot.ts`、相關測試／截圖／dist、憑證與實機資料均未派送。

## 模型界線與下一步

故障實驗室的「通過」是模型內部不變量結果：每次外部呼叫、release proof、舊 sender 撤銷及還原窗都在獨立記憶體 store 中檢查。它沒有殺真 process、真 socket/SDK、實際 platform.sqlite restore 或正式舊 sender fencing；主 Engine 的 effect 仍是本地模擬。C7 無 job 時，報告顯示隔離診斷，不在主 Engine 偽造一筆 job。

下一個有界離線切片建議補完整 12AX 的 fail／unknown 矩陣，再做告警 sink degraded／replay。T-29/30/44 所需真正外部 I/O crash cut、restore 檢測與正式 dispatcher 仍列缺口，不因本次模型檢查通過而視為完成。介面改版依使用者要求延後。

## 本地使用

在 `m1-app` 重新啟動自己的 `pnpm offline`，開 `http://127.0.0.1:5173/offline`，點「故障實驗室」選固定情境；operator 可執行，viewer 可讀歷史。重新整理只重讀報告。新增 API 需重啟 Node；不要刪 `.offline-state/platform.sqlite` 來消除既有任務狀態。
