# W-02 契約收斂交接（Owner-ready，有限範圍）

基準 v0.2.0-draft｜W-02 維持 **changes_required**｜本文件是提案，不是 Q 接受、M0 sign-off、共享基準凍結或任何資格認定。實際 Owner／核准人皆 TBD；所有 Q 仍 open／tbd。

## 1. 本輪技術項目：完成 vs 部分

| 項目 | 狀態 | 依據 |
| --- | --- | --- |
| W02-P104 有界 profile/input/snapshot graph（13規則／105 clause／12 case） | 離線 fixture 已完成並經 primary 機械驗證；提案仍 proposed | PROFILE-INPUT-CONTRACT.md；ROUND4-REGRESSION.json（12 case全吻合） |
| W02-F101 工具執行子缺口 | 已處理（addressed candidate，待 primary 確認）：OAS 3.1 驗證 91 schema／0 error、rfc8785 函式庫向量；680 manifest hash 不符 0 | ROUND4-TOOLS-VALIDATION.json；PROPOSALS.md F101 |
| W02-F101 應用實作驗收（request digest、authz、runtime、DB） | **未做**，open | 函式庫測試不等於應用驗證 |
| W02-F102 | **部分**，open：僅涵蓋 P103/P104 兩組獨立 graph；linked-recovery 與 plan-frozen-native-erase 仍共用單一 `ref:synthetic-version` 佔位；opaque 子 ref 在 closure 外 | PROPOSALS.md F102 |
| R4-F001／F002／F003（peer review） | 作者修正已寫入，狀態 addressed candidate，待 primary 驗證 | ROUND4-PEER-REVIEW.md；ROUND4-DELIVERY.md §8 |
| PR012／PR013 專屬負例 | 無（已知缺口，不再擴增 case）；PR013 僅是有界 distinct-key 檢查 | PROFILE-INPUT-CONTRACT.md §2、§4、§6 |
| Core publication status、InventorySnapshot version、formal generation/system metadata、authoritative registry reader | **未來設計缺口**，與 M2 相關；不要求在 UI 前補齊全部 15 個 Q | PROFILE-INPUT-CONTRACT.md §3、§8；DATA-MODEL.md §5–6 |

## 2. 建議：停止 fixture 增長

建議**現在停止**新增 fixture／case／規則。僅當實作或 Owner 決定發現具體缺陷時，才針對該缺陷補一個定向 case。不建立無止境的新任務產物。

## 3. 里程碑所需決定（不暗示已授權）

- **M1 mock UI**：僅為提案，**需要人類先決定範圍與技術棧**（本文件不選框架）；目前沒有任何授權。只用合成 mock 資料並標示 mock 結果；**M1 不做任何 jobs 變更**，直到 M2 測試與授權就緒。明確停用父 workflow、native erase、通用遠端執行與真實 collector。不需先關閉全部 15 個 Q。
- **M1 真實唯讀後端**：需要實際 Owner 與下列 Q 的 Owner 審查（皆 open）：Q-01 技術棧／DB／部署；Q-02 身分與 scope；Q-03 資產權威與綁定；Q-11 保存／存取政策；Q-12 相關維運流程與邊界。依 MVP-SPEC §10.1 M1 列，M1 為唯讀、不呼叫 mutation：**M1 明確不含可變 job 執行、dispatcher 或 native erase**。Q-05 的「父 workflow 停用／cancel 未定義」預設**不足以**作為啟用可變 job 的許可；Q-05 關於 operation／job 語意的脈絡移至 **M2／M3**，屬適用的額外 gate 與實際人類核准（人員 TBD）。不在此選框架、reason enum、角色、TTL 或新狀態。
- **M2／M3**：agent 與 host 信任、合格的 upstream／timer／drain／alerts、erasure 政策，加上 runtime fault 測試與經授權的 lab 測試；Q-05 job 語意（見上）在此階段另需 Owner 實際核准後才可啟用可變 job。
- **M4**：GB300 共享控制域、規模與診斷，後續處理。

## 4. 需 Owner 審查或範圍停用的既有項目

- 既有 W01-F005／F006／F007／F008／F010：完整 finding 清單見 W-01 `FINDINGS.md`（索引表第 17–22 行；詳述 §W01-F005、F006、F007、F008、F010）。W-01 `OWNER-DECISION-PACKET.md`（只讀，未修改）§1 僅就 F005／F006／F007 列出選定替代方案：Q05-CX（F005）、Q05-PW（F006；亦連 W02-P102）、Q04-ENUM（F007；亦連 W02-P004），皆未決。**F008（T-38↔AC-19 追溯）不在該 packet 內，不暗示已有追溯處理；F010（client Idempotency-Key 與 logical step submission claim）亦未被該 packet 的決策涵蓋**，其主張仍 open（FINDINGS.md 列 W-02；Q-05）。
- 本地提案分類（皆為 proposed，須 Owner 審查，或以範圍停用／能力停用處理；無任何已接受的共同 registry 變更，不得自行加入共同 registry）：
  - **只有 W02-P001** 是 reason code registry 提案（六個候選碼：IDEMPOTENCY_CONFLICT、UNAUTHENTICATED、ACCESS_DENIED、SCHEMA_INVALID、SECRET_REFUSED、APPROVAL_CONSUMED）。
  - W02-P005：admission／step 模型提案（JobStep 只存 admission reference；client key 與 logical submission claim 分開），非 reason code。
  - W02-P101：asset-target 提案（OP-01 未綁定 asset target），非 reason code。
  - W02-P102：workflow-state API／model 提案（父 workflow 部分提交與取消出口），非 reason code；父 workflow 能力維持停用。

## 5. 範圍接受方式

此範圍可由人類在本機接受，作為**下一步離線設計**的輸入；這不是 Q 接受，也不是 M0 sign-off。引用的 OP／G／AC／T ID 均沿用既有基準（例如 OP-08、G-05/G-06/G-09、AC-03/06/18/20、T-04/T-14/T-37/T-41），僅為設計連結，不是通過的測試。

## 6. 外部變更

本 worker 無：無 shell、委派、安裝、網路、基礎設施、憑證或實機動作。
