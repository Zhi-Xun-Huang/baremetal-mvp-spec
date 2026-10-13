# W-01 任務書：契約／安全審查

文件版本：`0.1.0-draft`｜規格基準：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。任務狀態：not_started；實際承辦人／核准人：TBD。建立任務書不代表已分派模型或授權實機操作。

## 1. 目標與工作邊界

將現有MVP草案審查成「哪些契約可接受、哪些必須修改、哪些能力尚未資格驗證」，提供M0可追蹤的finding與決策提案。**審查不是實作，不修改實機、不發送外部變更，不將spec預設為已安全。**

可以讀規格與已遮罩歷史證據、查官方文件、建立威脅模型／合成fault情境／review報告。不做服務程式、DBmigration、IPA重建、OpenStack/BMC/SSH實機查詢、套件／服務部署或硬體測試；需要新行動先提出範圍與授權需求。

## 2. 必讀輸入

| 文件 | 審查用途 |
| --- | --- |
| [MVP規格](../MVP-SPEC.md) | FR-01至FR-18、角色、權威、AC-01至AC-21與里程碑 |
| [操作／狀態表](../OPERATIONS-AND-STATES.md) | OP-01至OP-19、G-01至G-11、job/step、reason codes與恢復 |
| [Runtime契約](../RUNTIME-CONTRACTS.md) | AX-01至AX-12、AL-01至AL-10、timer、SSH信任、IPA／上游行為 |
| [架構](../ARCHITECTURE.md) | durableintent/fence、singlesender、stalesender、DBrestore與失效域 |
| [術語](../GLOSSARY.md)／[追溯矩陣](../TRACEABILITY.md) | enum一致性、Gate↔AC↔Test覆蓋、證據語義 |
| [協作交接](../COWORK-HANDOFF.md)／[決策登錄](../M0-DECISION-REGISTER.md) | D/Q/W/T IDs、責任角色與未決限制 |

記錄所讀baseline、檔案digest或提交版本。已有CLI歷史與使用者截圖只證明當時特定機型／版本，不當作目前實機狀態或量產資格。

## 3. 必須審查的範圍

| 項目 | 必問問題／結果要求 | 關聯 |
| --- | --- | --- |
| 權威與狀態 | 六維是否分開？failed/nonnulltarget/maintenance是否被誤當idle？OS恢復是否篡改原失敗？ | D-01/02/04；OP-08/09/15/18/19；G-04/11 |
| 身分與網路 | node/system/domain/disk/host綁定是否可偽造／替換？Q-12/LAB未決如何停用，不以IP/MAC當信任根？ | G-01/06/09/10；Q-07/09/12 |
| 授權與scope | requester/approver分離、servicecredentials、artifact/console權限、lab例外與原有tenantbroker是否混用？ | G-02/05；Q-02/04/05/10/11 |
| 不可變輸入 | plan/approval/image/IPA/template/timer變化何時失效？批准消耗與orderedcleanscope是否清楚？ | D-05；G-05；Q-05/06/14 |
| Fence與提交 | crash各點、不明sender、DBrowlock/lease/CAS限制、共享域部分取得、DBrestore能否誤派第二次？ | D-06/07；G-03/11；T-07/29/30/38/40/44 |
| 原生擦除 | 全目標preflight、RAIDdelete後views刷新、逐碟inprogress／done、防重放、partial/unknown如何隔離？ | D-08；G-06/07/08；T-03/05/16/22/23/32/42/43 |
| 上游／IPA | conductor retry/callback/powersync/maintenance如何影響安全？runtimegrant與版本資格／撤銷是否可信？ | G-05/06/11；Q-06/08/15；T-04/32/37/43 |
| OS驗收 | SSH host-key初始信任、clientexpiry與既有session、AX缺失/N/A、guestmarker/phone-home是否被錯當attestation？ | G-10；Q-07/14；T-09/26/33/34/35/36/41 |
| 逾時／取消 | deadline起點、fallback/restart/clockjump、heartbeat、approvalexpiry、停止後續能否中斷hardware？ | G-04/11；Q-05/14；T-06/11/16/31/32/41 |
| 可觀測性／證據 | 日誌注入／secret、durableoutbox、metrics基數、alert投遞失效、證據保存失敗是否誤判成功？ | G-05/08/11；Q-11/13；T-20/27/28/38/39 |
| P0邊界／擴展 | 未驗GB300/多system、診斷/firmware、任意shell/JSON/PATCH是否被默默啟用？ | D-12；FR-13至FR-16；Q-08/09/12 |

檢查所有19個OP是否合法、每個mutation的輸入／授權／影響／完成證據／恢復路徑。未列OP預設禁止；發現缺口提交變更提案，不自行增加開機、adopt或cleanup捷徑。

## 4. 交付物（本次只是約定，尚未建立輸出）

後續W-01承辦人的工作區為 `m0-review/W-01/`，路徑相對於 `baremetal-mvp-spec/` 規格包根目錄，不是工作區根目錄；若規格包複製到其他位置，以該處規格包根為準。不直接覆寫sharedbaseline。

| 檔案／內容 | 必須包含 |
| --- | --- |
| `REVIEW-REPORT.md` | 審查baseline／範圍、結論、M0/M1/M2/production分階段限制、19OP與11Gate覆蓋、未執行證據與剩餘風險 |
| `FINDINGS.md` | finding ID、風險、引用file/section/IDs、觸發情境、預期／現況、建議diff、owner角色、duegate、狀態、驗證方法 |
| `THREAT-MODEL.md` | assets/trustboundaries/actors、外部CLI與stalesender、惡意log/guest/report、跨scope洩漏、abusecases與failclosed控制 |
| `DECISION-PROPOSALS.md` | Q-01至Q-15相關提案／依賴；W-02所需error/idempotency/trustschema約束；不冒填人類核准 |

Finding ID先用 `W01-F001` 等工作包命名，不占用既有FR/AC/T/Q號碼。severity使用blocker/high/medium/low；另列`blocks_gate=M0/M1/M2/M3/production`與受影響操作，不把所有未實測資格都誤列成M0不能開始。

結論使用 `changes_required / acceptable_for_next_design_stage / insufficient_evidence`。這是設計審查結論，不叫production-qualified；只要有未解安全blocker，相應能力維持停用。可宣告無finding但不能宣告未驗證硬體已安全。

## 5. 驗收與合併門檻

1. D-01至D-12、OP-01至OP-19、G-01至G-11、AC-01至AC-21、T-01至T-44均有review coverage；AX/AL/timers與reasonenum亦核對。
2. 每個finding有可重現情境／證據引用／owner角色／最晚門檻；不能只寫「注意分散式系統很難」。
3. 保留未知與failure，沒有提出自動ForceOff、nativeerase重送、改IronicDB等安全捷徑。
4. 網路／agentgrant／hostbootstrap等待決有分階段限制；沒有要求所有production細節先定完才能寫M0草案。
5. 文件與建議diff無secret，術語／跨文件連結一致；未執行的mock/integration/lab明列未執行。
6. 提案由召集人協調、owner與相應安全／維運review核准後合併；模型不可自我核准或直接把Q改accepted。

## 6. 與W-02並行的協作方式

W-01先發出「禁止與必須保留」的契約約束；W-02可同步建schema草案。提出改名／新增enum／scope／digest／error行為時，共同記proposal版本，不互相直接編輯對方工作區或baseline。

如果W-01finding尚未解，W-02可以用明示draft假設／mock继續，但不得宣告契約已定稿或派工至W-03實作該危險能力。

## 7. 可複製給協作模型的任務

```text
請執行W-01「契約／安全審查」，先完整閱讀work-packages/W-01-REVIEW-TASK.md及其必讀輸入，基準為baremetal-mvp-spec v0.2.0-draft。
只做文件／威脅模型／合成情境審查，不連線實機、不建服務、不修改OpenStack/BMC/IPA、憑證或任何硬體狀態。
將後續輸出放在規格包根目錄下的m0-review/W-01/，交付REVIEW-REPORT.md、FINDINGS.md、THREAT-MODEL.md、DECISION-PROPOSALS.md。
逐項引用既有D/FR/OP/G/AC/T/AX/AL/Q IDs，區分M0設計問題與M2/lab/production資格門檻。待決選项提出理由／風險，不能自行標成accepted或qualified。
不要直接改sharedbaseline或W-02工作區；契約變更用proposal/diff交召集人合併。最後列出已審／未審、findings、必要決策與實際執行動作（外部mutation應為none）。
```

這段文字是供人類自行派工的內容，不代表本聊天已把訊息送到其他模型。
