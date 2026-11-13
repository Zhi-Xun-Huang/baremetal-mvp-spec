# 平台介面文案與第三切片續作驗證

2026-10-13。使用者要求移除「離線／假資料」開發提示、接近正式平台呈現，並完成上輪中斷的驗證與收尾。本輪完成呈現調整及第三切片交付；完整MVP的尚欠項仍以OFFLINE-COVERAGE-GAPS.md為準。

## 介面變更

- 導覽改為「流程工作台」，移除全站Mock／合成資料橫幅、LOCAL/OFFLINE標章、開發footer與瀏覽器標題的Mock。
- 工作台改為「操作角色」「操作可用性」「重新觀測」「驗收證據」「告警佇列」「故障驗證」，移除Candidate API／非SSO等開發提示。
- 資產列表、機器詳情、目錄、歷史任務及證據抽屜使用一般平台文案；原樣本的名稱、來源標籤與文字摘要同步整理。匯入紀錄的來源時間及未知欄位保留，localSnapshot.ts內容沒有修改。
- 新增src/offline/presentation.ts：僅對畫面做精確字串別名，不更動API／SQLite／mode／id／digest。原資格值simulator-only顯示「未驗證」；告警local-outbox-only顯示「尚未投遞」。唯讀證據摘要省略simulated開發metadata，來源資料保持原值。
- 情境檢查的passed仍只代表該驗證情境。unknown、未驗證、隔離、未投遞沒有被改成成功、已認證、已解除或已送達。role selector仍無SSO接入；實際執行仍為既有本地simulator，開發文件如實保留此界線。
- 內部sim-*命名、固定模板原值、既有/offline與/offline-api/v1路由及pnpm offline命令保留。raw JSON編輯器仍顯示實際契約值，不用顯示別名回寫輸入。

## 驗證

| 項目 | 結果 |
| --- | --- |
| Vue Vitest | 58/58，含服務mode拒絕、結果未知不自動重送、未解析證據及唯讀 |
| TypeScript／Vite build | 通過；既有chunk警告保留 |
| 原資產／映像／任務瀏覽器測試 | 13/13 |
| 工作台瀏覽器測試 | 13/13，包含九階段流程、未知隔離、角色限制、重開不重送與14個C1～C8情境 |
| 後端來源比對 | 18/18與BUILD06 SHA256一致，零drift；本輪沿用該版本89/89後端驗證，未冒稱再次執行 |
| BUILD07來源清單 | 65檔，最後比對零drift |
| 上輪BUILD06報告匯出 | docs與outputs交付副本SHA256一致 |
| 自有預覽檢查 | 4173/offline HTTP 200、新版title、代理catalog 14筆；已目視故障頁截圖 |
| 收尾 | 自有52995 preview、上輪22061 memory API已停止；5173/5180/4173/5193/4183沒有listener；cowork active=0 |

兩個舊測試文案斷言曾失敗：Vitest仍期待「非qualified」長標籤，工作台Playwright仍期待raw offline-candidate-only。修正為新版顯示文案後重跑通過；後者另以API斷言原qualification值不變。沒有用移除未知／資格／profile檢查來讓測試通過。

最終Playwright工作台對14個情境逐一斷言畫面不含離線／模擬／合成／mock／simulator／SQLite提示，並再次確認歷史重讀不新增run、workbench jobs/nodes不受lab影響。原5173 live頁面在BUILD06初次唯讀重開1/1通過；後來原服務離線，本輪沒有把隔離預覽冒稱原live服務複驗。

## Cowork驗收

既有WSL coordinator 0.2.2、同一config/state、max3、四個snapshot_paths均維持。分享只在既授權W-06純離線白名單內；App.vue、一般展示資料與含真實匯入資訊的tests/screenshots/dist由主agent本地處理，沒有擴大外送。

- Claude d1ab51b6af0c：單頁文字diff，無source drift／越界。主agent手動納入後再移除殘留的mode渲染、示範提示、動態qualification與開發limitations；不視為worker宣稱完成即驗收。
- Codex c0990a116f10：沒有非shell Read工具，在初次no-shell限制下無修改。主agent檢查結果後，主動以隔離快照內bounded只讀shell重派195b1abf9c3f，僅改client四個錯誤字串。drift為主agent已修改的page與新增presentation.ts，目標client未漂移；逐行核對mode/nonce/URL/roles與request邏輯後手動納入。
- claude_ubi 7b724e6960c8：唯讀backend→UI文字／誤導風險審查，未改檔、未跑測試。主agent採用未驗證／未投遞等精確顯示映射。其報告對policy/harness「不在白名單」的說法不正確，doctor明列m1-app/offline/，因此未依此擴大allowlist。未把其建議當成owner批准或最終程式已驗收。

worker快照、diff、logs與本地摘要保留於既有state及outputs/platform-wording-20261013，沒有自動merge／retry。上輪因自動核准審查用量不足而中断的Ctrl+C收尾，本輪透過原session成功完成，沒有改用廣域kill或刪資料庫。

## 上輪交付與下一步

BUILD06的63檔清單、crash驗證報告及byte-identical輸出副本已保存；BUILD07的65檔清單描述目前平台文案版本。C1～C8／14情境功能與重新開頁測試完成，不代表真正platform.sqlite restore或實機dispatcher資格。

下一個有界實作可補完整12AX fail/unknown矩陣，再處理告警sink degraded/replay。介面外觀重設計仍依使用者要求延後，本輪只整理文案與開發提示。

## 啟動

在m1-app執行 `pnpm offline`，開 `http://127.0.0.1:5173/offline`。入口現在叫「流程工作台」，新分頁叫「故障驗證」。既有SQLite資料會保留；此輪測試使用獨立記憶體服務，不開啟或修改使用者platform.sqlite。測試服務已收尾，需自行啟動持續使用的服務。
