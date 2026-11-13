# W-10 整合驗證紀錄（2026-10-20）

## 範圍

原 m1-app 新增交付驗收與證據中心；不修改獨立 node-demo、既有真實報告或節點。
工作包：`../../work-packages/W-10-DELIVERY-EVIDENCE-TASK.md`。
操作：見 [操作指南](DELIVERY-EVIDENCE-GUIDE.md)。

## Cowork 與採納原則

使用同一 WSL coordinator/config/state，doctor 確認 baremetal-mvp-spec、32 worker、7200 秒。
白名單只有本批指定合成來源；node-demo、真實快照、dist、實機資料和憑證沒有外送。

| 工作 | Worker / job | 審查範圍 |
|---|---|---|
| A 服務與合成測試 | claude-ubi / 65576b48a228 | 超出單次 32000 output token 上限，失敗且零差異；保留快照／logs，不重跑、不採納 |
| B 驗收頁面 | Claude / 7eb9faea4283 | EvidenceCenter.vue |
| C 契約獨立審查 | claude-ubi / 6ce16dd3b877 | 唯讀；發現 GPU 負載／重開機來源及狀態分類缺口 |
| D 整合 UI 審查 | Claude / fa135bb06e1c | 唯讀；過期歷史顏色、未知結果措辭、晚到回覆等 |
| E 服務獨立候選 | Claude / 2aed3725c902 | 單一服務檔，在隔離快照中與 A 比對，不並寫 source |
| F 整合後端審查 | Claude / ec876d402005 | 唯讀；未發現核心簽核阻擋，提出全域完整性／重放回條等裁決 |

所有結果經 cowork_result 檢查差異與 source drift，主 agent 以 apply_patch 採納，沒有自動合併。
source drift 中由主 agent 完成的契約裁決、types/client、UI 整合逐項對照，不以舊快照覆蓋。
Worker 不執行 validator；CLI exit 0 不代表測試通過。

## 已處理的審查裁決

- AX-09／AX-03 只是 GPU／開機的前提，不直接冒充負載／重開機證據。
  獨立合成 collector 回條明示方法與來源，仍不代表真實硬體測試。
- 原始 latest/reports 與 digest 不變，過期狀態放在 effective_checks。
- 原流程未通過、runtime fault、fence、世代或報告改變均不能簽核；歷史簽核保留。
- 歷史結果中性顯示「原始觀測」，不能與目前可交付混淆。
- 網路結果未知不說成確定失敗、不自動重送；先重新讀取紀錄。
- 主 agent 負責本地 API／路由／入口、授權邊界、實機經驗摘要與驗證。
- A 無程式可採納，採 E 服務並由主 agent 補 collector、嚴格完整性檢查及全套合成測試。
  observe 回 request_report_id，避免舊 key 重放時混淆最新報告與該次報告。
- delivery_* 任一損壞全台帳停止新增／簽核；不自動修復，保留供離線檢查。
  這是候選功能的保守可用性取捨，不是正式分散式證據庫。
- 回歸發現既有批次頁初始化讀取列表 404 後，成功讀取 detail 會清掉錯誤；
  主 agent 修正為初始化有錯時不開 detail，不掩蓋舊 API 缺少端點的提示。

## 驗證結果

| 驗證 | 結果 |
|---|---|
| 完整本地後端回歸 | 243／243 通過；其中本批證據服務／API／probe 27 項 |
| 前端單元測試 | 63／63 通過（7 個檔案） |
| TypeScript／正式打包 | 通過；既有大型共用 bundle 警告仍存在，未自動調整依賴 |
| 驗收頁面瀏覽器 | 3 條通過：待同步→完整→分角色簽核、GPU-only／讀取錯誤、晚到工作單回覆 |
| 全部瀏覽器回歸 | 37／37 通過，約 4 分鐘；包括原批次／部署／配方及新驗收中心 |

原先兩次新測試失敗為 Element Plus 隱藏 radio 的測試定位，以及把正常變動的時鐘 watermark
誤列入業務資料相等比對。改成操作可見角色／checkbox 標籤，並只核對業務資料不變，沒有放寬服務端資格。
初次整體回歸揭露批次頁初始化錯誤被清掉，修正後重建並執行整體回歸。
手機版明細無水平頁面溢位，追溯摘要預設摺疊，歷史報告與簽核可展開。
所有端到端測試僅用 5193/4183，HTTP 單元用 5294 與記憶體 Engine。
最終另補 null 台帳損壞的後端回歸，243 項全部通過，避免一般儲存異常掩蓋完整性原因。
MCP cowork 確認 active=0 後正常關閉本批 stdio 會話；沒有取消／重跑未知工作。
測試結束確認 5193/4183/5294 無殘留 listener，未停止其他埠服務。
19 個相關 source 雜湊保存在 `DELIVERY-EVIDENCE-SOURCE-MANIFEST.json`。
本地畫面：`evidence/evidence-center-desktop.png`、`evidence/evidence-center-mobile.png`。

## 不包含的資格

沒有真實硬體 collector/adaptor、正式認證、私鑰數位簽章、GPU 壓測或實機重開機。
沒有執行擦除、RAID、部署、電源、maintenance/VIF 修改或切換 IPA。
既有 5173/5180 與 5273/5280 服務不停止、不接管。
