# M1 規劃入口

日期：2026-10-13（Asia/Taipei）。

本目錄承接 m0-review 的設計與審查成果，保存 M1 的範圍收斂；不代表 M0 已核准或正式 M1 已完成。

人類已選定先做 **mock UI／合成資料**。第一版四個主要畫面為機器列表、機器詳情、映像／範本目錄、歷史任務詳情。

請先讀 [M1 mock UI 範圍收斂](M1-MOCK-SCOPE.md) 與 [前端技術棧／本地預覽選型](M1-FRONTEND-STACK.md)。已完成範圍規劃、驗收設計與人類前端改選：Vue＋TypeScript＋Vite＋Element Plus，路由採 Vue Router；改選原因為成員偏好 Vue。Windows loopback dev 5173／build preview 4173 維持不變。本批已完成四畫面／八個合成 provider，本地 50 個 unit/component 與 12 個 browser tests 通過（含 V-01～V-08）。只限 mock_ui_verified，不是正式 M1；測試預覽已停止。

[W-05 M1 mock UI 實作任務書](../work-packages/W-05-M1-MOCK-UI-TASK.md) 已建立，明列切片依賴、四畫面／八個本地讀取函式、V-01～V-08、版本鎖定與預覽證據。人類已授權本批 M1 指定切片與三個服務資料範圍；三個 worker 的 review 已回收，修正及證據見 [Mock UI 驗收紀錄](../m1-app/docs/VALIDATION-REPORT.md)。Vue 快照支援／重載已驗證，B/C edit 與 D/D2 review 已回收、修正並整合；舊 app stdio 仍需重連，本批 MCP 會話已正常關閉。下一步由團隊檢視 mock，再另定真實唯讀接入工作包。

m0-review 的 finding／原始回傳／驗證紀錄保留；shared baseline、Q 登錄與實際 Owner 狀態未被本目錄改寫。mock 不接入 SSH／BMC／OpenStack／IPA，也不提供提交或執行任務。

