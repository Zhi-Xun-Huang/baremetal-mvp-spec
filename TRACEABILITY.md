# Gate ↔ Acceptance Criteria ↔ Test 追溯矩陣

版本：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。連結代表規格覆蓋，不是測試已通過。所有 test 在本次文件交付中都只有設計／未執行狀態；歷史lab證據不能自動替代。

定義來源：[FR/AC功能規格](MVP-SPEC.md)、[G/OP操作表](OPERATIONS-AND-STATES.md)、[T測試情境](COWORK-HANDOFF.md)、[AX/AL執行契約](RUNTIME-CONTRACTS.md)。AX 是 OS check，AC 是平台驗收要求，兩者不能共用enum。

## 1. Gate 主矩陣

| Gate | 主要 AC | 測試 T | 操作／檢查範圍 | 必要驗證證據 |
| --- | --- | --- | --- | --- |
| G-01 Identity | AC-01/03/10/17 | T-03/08/25/30/33/34/40/41 | 入庫／全部實機操作；AX-01/02 | node/system/domain映射、trusted host binding、原始身份與世代 |
| G-02 Authority | AC-10/12/17/18 | T-08/15/24/25/33/35/41 | mutation、console/artifact、collector scope | actor/scope、批准digest/consumption、排空證據、拒絕紀錄 |
| G-03 Lock | AC-09/10/14/19 | T-06/07/08/16/17/29/30/38/40/44 | 全mutation／shared domain | durable fences、intent、epoch與sender隔離，模擬器提交次數 |
| G-04 State | AC-01/08/09/10/18 | T-06/10/17/21/29/31/32/44 | preflight／每次dispatch／恢復 | fresh raw state/time、failure target解釋、外部background證據 |
| G-05 Inputs | AC-03/06/13/18/20 | T-04/12/14/18/20/21/34/37/41 | plan／templates／image／IPA／timeouts | immutable refs/digests、實際bytes比對、scope/arch/schema、版本diff |
| G-06 Inventory | AC-02/03/20 | T-01/02/03/04/37/42/43 | inspection／erase／RAID | fresh inventory、controller/namespace/runtime、qualified組合 |
| G-07 MediaSafe | AC-04/10/14/20 | T-01/32/42/43 | RAID delete前／後、逐碟native erase | 全目標mount/swap/holders/signatures、kernel refresh前後證據；任何一顆不符不得先擦別顆 |
| G-08 EraseProof | AC-04/14/20 | T-05/22/23/32/34/37/42/43 | erase完成／RAID／資料釋放 | 每碟方法/開始/完成、job/run/generation/runtime關聯，非console字串 |
| G-09 Deployment | AC-05/06/08/13/17 | T-10/12/18/19/21/34/36/37 | provide/VIF/deploy/reinstall；AX-02/03/06/07 | 當次image/recipe/write/volume/VIF關聯與fixedprofile |
| G-10 Acceptance | AC-05/07/11/15/17/18 | T-09/11/18/19/26/31/33/34/35/36 | OP-19；AX-01至AX-12 | trustedSSH、fixedchecks、freshness／storage gate與明示N/A，原始結果 |
| G-11 Reconcile | AC-08/09/10/11/14/18/19 | T-06/07/10/11/16/17/29/30/31/32/38/43/44 | 所有unknown／drift／failure recovery | 可信terminal/idle＋舊sender已不能送＋無衝突後續，保留原失敗 |

G-08是erase完成門檻，不是開始erase前必須已有本次完成證據。G-07分段要求不能錯置成「RAID尚在就要求完全無holder」。G-10不直接把Ironic deploy failed改active。

## 2. 新增 P0 橫向契約

| 要求 | 功能／AC | 設計位置 | Tests | Owner工作包 |
| --- | --- | --- | --- | --- |
| Structured events／遮罩與關聯 | FR-09/11/17；AC-16/21 | Runtime §1.1/1.2 | T-20/26/27/28/38 | W-02/03/05/06/09 |
| Metrics／cardinality／告警鏈路 | FR-17；AC-16/21 | Runtime §1.3/1.4；AL-01至AL-10 | T-27/28/39 | W-09/06 |
| 固定SSH／host enrollment／check profile | FR-10；AC-17 | Runtime §2；AX-01至AX-12 | T-09/18/19/26/33/34/35/36/41 | W-04/06/10 |
| Timer起點／重啟／expiry不abort | FR-08/11；AC-18 | Runtime §3 | T-06/11/16/31/32/41 | W-03/04/06/09 |
| Durable fence／stale sender／backup restore | FR-11；AC-19/21 | Architecture §3/4 | T-07/08/29/30/38/40/44 | W-01/02/03/06 |
| IPA／driver／上游配置資格／回退 | FR-18；AC-20 | Runtime §4；Architecture §3.3 | T-04/32/37/42/43 | W-01/04/06/11 |

## 3. AC 反向覆蓋索引

| AC | Tests | 主要證據種類 |
| --- | --- | --- |
| AC-01 | T-13/25/33 | UI raw sources＋eligibility拒絕 |
| AC-02 | T-01/02 | adapter選擇、readonly step allowlist |
| AC-03 | T-01/03/04/14/37/41 | plan/approval/version變更與拒絕 |
| AC-04 | T-05/21/22/23/32/34/42/43 | 當次逐碟完整報告＋未派下一步 |
| AC-05 | T-19/36 | qualified容量／UUID/member，不依md編號 |
| AC-06 | T-18/20/34/37 | immutablebytes／遮罩／recipe關聯 |
| AC-07 | T-09/33/35/36 | readiness不因active放行 |
| AC-08 | T-10/29 | write/boot分離、linked recovery、原failed保留 |
| AC-09 | T-06/07/29/30/31/38/44 | crash point矩陣、unknown不重送 |
| AC-10 | T-08/17/21/24/25/30/40 | domain鎖、外部drift、排空 |
| AC-11 | T-11/31/32 | softexpiry不force、不宣稱OSready |
| AC-12 | T-08/15/20/33/35/41 | RBAC/scope/secret與hosttrust |
| AC-13 | T-12 | 認證scope診斷、無重複port |
| AC-14 | T-06/16/32/43 | stopaftercurrent、erase不中斷 |
| AC-15 | T-18/26/34 | 世代／來源時間／image evidence |
| AC-16 | T-27/28/39 | structuredschema、metrics、投遞確認 |
| AC-17 | T-33/34/35/36/41 | AX逐項測試、hostkey與collector資格 |
| AC-18 | T-31/32/41 | persistedtimer／policy、重啟／clockfault |
| AC-19 | T-29/30/40/44 | fence/durableintent、stalesender、恢復證據 |
| AC-20 | T-32/37/42/43 | compatibilitymatrix、upstreamretry、安全回退 |
| AC-21 | T-27/28/38/44 | outages/replay後證據不丟、不誤成功 |

## 4. 每個測試的證據包

最小內容：test ID、schema/adapter/IPA/profile版本、fixture digest、fault位置、expected/observed、DB/job/event/fence快照、外部模擬器呼叫次數／payload digest、artifacts、alerts投遞／去重結果、pass/fail/unknown、mock/integration/lab分類與actor。

不得只截UI綠燈或貼metrics：至少驗證job/evidence/fence與實際提交次數。每个AX必選項都須獨立注入fail/unknown；每個AL須測觸發、去重、投遞失敗與恢復後不改原job結果。Crash matrix不以單一happy-path unit test代替。

P0 merge gate：AC-01至AC-21均有已review的覆蓋，所有mandatory mock/integration tests通過；是否lab通過另看正式證據，不能從表格推論已完成。M2 lab仍需另行操作者授權，禁止為測試自行擦除現機。
