# W-02 候選提案與未決門檻

版本：0.4.0-candidate｜日期：2026-10-12｜共同基準：v0.2.0-draft。

所有提案狀態均為 proposed；實際 Owner／核准人 TBD。此處只納入候選文件，不修改共享基準、Q 登錄或任何實機。OpenAPI 的 x-proposal／x-proposal-state 不是執行授權。

| 提案 | 候選內容 | Owner 角色／Q | 最晚门檻／未決時限制 |
| --- | --- | --- | --- |
| W02-P001 | RFC 9457／application/problem+json、HTTP 映射；新增 IDEMPOTENCY_CONFLICT、UNAUTHENTICATED、ACCESS_DENIED、SCHEMA_INVALID、SECRET_REFUSED、APPROVAL_CONSUMED | API契約／身分安全；Q-01/02/05 | M0契約review；不能自行加入共同registry。skipped_by_request是既有step reason，不作通用HTTP錯誤 |
| W02-P002 | bearer/JWT、scope型別、服務／使用者分權、versioned SecretRef | 身分與安全；Q-02 | M1真實資料接入前；UI不持OpenStack/BMC/SSH秘密 |
| W02-P003 | ControlDomain資格值／成員證據 | 機群／硬體架構；Q-09 | M2僅已驗證單節點；共享域mutation到M4資格前停用 |
| W02-P004 | Qualification兩個lab標籤及revoked/expired區分 | 合規；Q-04；W01-F007 | M0統一語義；不自動等價、不因enum值存在就授予資格 |
| W02-P005 | JobStep只存admission reference；client key與logical submission claim分開 | API契約／變更治理；Q-05 | M0；不自行更改MVP Job/JobStep合併列 |
| W02-P006 | FenceRelease四種criterion及每項artifact/digest/actor；正常live與stale sender路徑分開 | 平台架構／變更治理；Q-05；W01-F003 | M2 mutation前；idle、撤權、lease到期或人工按確認都不能單獨釋放 |
| W02-P007 | Namespace、admission reservation、approval claim與operation啟動時消耗、各狀態重放 | API契約／變更治理；Q-05 | M2前；sending後不重送，unknown不GC，DBrestore隔離 |
| W02-P008 | 頁數、字串／陣列上限、深度、payload、cursor與數值策略 | API契約／可靠性；Q-01/14 | M0/M1；候選限制不是量產容量資格 |
| W02-P009 | Retention/tombstone數值由policy reference提供，不採90天/30分鐘為默認 | 維運資料治理；Q-11 | M1/M2保存證據前；未知intent與其引用永不TTL清除 |
| W02-P101 | OP-01未綁定asset target；node_id與timeout_profile_ref為null，asset_id必填；其他操作仍需node | 資產管理／API契約；Q-03；G-01/05 | M0契約review；形狀可驗不代表已實作入庫 |
| W02-P102 | 父workflow部分提交與後段gate失敗、停止後續的取消出口 | 變更治理／架構；Q-05；W01-F005/006 | 單父job跨approval持fence候選維持停用；逐操作jobs可依原基準串接 |
| W02-P103 | 合成跨紀錄graph、binding/execution/generation/state-context/evidence投影與固定關聯規則；schema單一來源為RelationshipBundle/Base/Case | 變更治理／身分安全／API契約；Q-02/03/05/09/11 | 僅離線fixtures；不是API新入口、可信身分證明或fence release授權；見RELATIONSHIP-CONTRACT.md |
| W02-P104 | 獨立合成profile/input/snapshot關聯graph：Plan引用Timeout/AcceptanceProfile、TemplateVersion、ImageVersion、InventorySnapshot，經有界registry投影把不透明ImmutableRef對到kind/scope/record；13固定規則、12 case（W02-PC001..012）；schema單一來源為ProfileInputBundle/Base/Case | 變更治理／身分安全／API契約；Q-02/03/05/11/14/15 | 僅離線fixtures；registry是測試投影非可信權威；不改Plan/Job欄位、不聲稱profile已published（core無status）；opaque子ref在closure外；見PROFILE-INPUT-CONTRACT.md |

## 不由此輪決定

實際Owner、技術棧、production bootstrap、purge認證、agent execution grant、共享域資格、真正timer/retention數值，都仍依[M0登錄](../../M0-DECISION-REGISTER.md)。

一次native_erase的固定ordered inspect→RAID delete→六碟erase仍依Runtime §3.4：operation啟動時消耗批准，不在每碟間續批；新operation／新外部dispatch另重驗當下有效批准。不得把本表理解成撤銷已開始sanitize。

## 未關閉事項

- W01-F005/006/007/008/010需要契約或Owner處置；共享baseline不改。
- W02-F101：**工具執行子缺口已處理（addressed candidate，待primary verification）；應用實作驗收仍open。** 歷史（作者於dispatch時，無shell）：當時未執行任何validator。現行parent報告（ROUND4-TOOLS-VALIDATION.json、ROUND4-REGRESSION.json，actor＝primary_agent）：完整OAS 3.1 validator跑過91個schema、0 error；rfc8785真實函式庫跑過24個RFC 8785 B數值向量、4個ASCII subset digest相符、3個語意probe、6個無效輸入拒絕；32個新舊relationship case全部吻合；manifest 680 entry（657 valid／23 invalid）hash不符0。Codex獨立重跑12個case、OAS與680 hash，但**未**重跑JCS向量。這些是函式庫／工具層測試，**不是**完整應用request digest、authz、runtime、DB或certification驗證；函式庫拒絕Python不安全整數與RFC float界線，不應變成被接受的輸入政策（P008／Q-14仍open）。
- W02-F102：現行v2 bundle為一組完整關聯graph＋19個單欄位錯接負例（RC002..RC020）＋1個正例（RC001），離線核對範圍見RELATIONSHIP-CONTRACT.md。第二輪歷史紀錄為15個負例；第三輪（獨立的範圍擴充，經parent指派）新增RC017..RC020四個R016專屬負例（各自預期僅W02-V016），因此「R016沒有負例」的舊說法已不成立。R016覆蓋仍是partial：只涵蓋digest／artifact_ref／intent_id字串關聯，不含artifact真實性、保存持久性、授權或runtime行為。其他fixtures、profile／input-ref／snapshot-ref join與全部權威證據仍待補。保持open；完整ID映射不是所有行為通過。v2的envelope const與cases恰為20使v1 bundle不被v2 validator接受（見RELATIONSHIP-CONTRACT.md）；parent未接受v2，W02-P103仍為proposed。
- W02-F102（第四輪補充）：W02-P104新增一組獨立profile/input/snapshot graph（1正例＋11負例），只對該graph內的ref+version+digest、kind、scope、node/run/runtime、published/frozen（僅core有status者）與registry-record映射作離線核對；其他fixtures（含linked-recovery與plan-frozen-native-erase仍共用單一`ref:synthetic-version`佔位）、opaque子ref、artifact真實性、全部權威證據仍未閉合，W02-F102保持open。W02-P104為proposed，尚未經parent接受。作者dispatch時未執行validator（歷史）；其後parent／primary已執行12 case＋OAS＋manifest驗證，見W02-F101與ROUND4-*.json。PR013僅為固定目標的有界distinct-key檢查（14個ref名不等式＋entry 3/5版本不等式），非通用(ref, version)唯一性演算法。收斂建議與交接見CONTRACT-CLOSEOUT.md。
- W02-F103：provider worker逾時；只有主agent逐項核對的候選內容被整理納入，沒有成功CLI交付聲明。
