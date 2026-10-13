# W-01 決策提案（Decision Proposals）

文件版本：`0.4.1-draft（候選，待主agent／召集人驗收；2026-10-13有界同步校正）`｜規格基準：`baremetal-mvp-spec v0.2.0-draft`。

**v0.4.0變更**：(1) 新增[OWNER-DECISION-PACKET.md](OWNER-DECISION-PACKET.md)，把W01-F005／F006／F007、Q-05、Q-04整理成Owner可選的A/B/C方案（皆為proposed，未套用、未核准）；(2) 更新Q-11與WD-10：W-02已移除90天／30分鐘預設，Q-11仍open；(3) W01-P004／P005／Q-04列補上指向packet的交叉引用。本輪沒有修改FINDINGS.md、其他W-01檔案、W-02或shared baseline。

**v0.4.1變更（2026-10-13，有界同步校正）**：本輪重讀W-02 IDEMPOTENCY-CONTRACT.md §1/§4、PROPOSALS.md、fixtures/ax-checks-result-pass.json、fixtures/fence-active.json、fixtures/README.md後確認：FINDINGS.md W01-F011「Current」欄中關於90天／30分鐘、`passed`、`holder_worker_id`／`active`的文字對應更早一版W-02草稿，屬歷史描述；現行W-02候選已含相應修正，provenance見W-02/VALIDATION-REPORT.md §3「主agent額外修正」（不作「僅由W-02 worker獨立完成」或「從未經主agent處理」的歸因聲明）。FINDINGS.md該finding本輪已追加一列獨立的「2026-10-13同步校正」標註，**原過時文字保留於原Current欄不刪改**，finding狀態、ID與原13個finding的count均未變動；FINDINGS.md F004、F005亦各加一列同性質標註。下表Q-11列同步更新一處措辭。本輪沒有新增或修改FINDINGS.md其他finding、W-01其他檔案內容（除REVIEW-REPORT.md新增第10節記錄本批次）、W-02或shared baseline。

**狀態聲明**：[M0決策登錄](../../M0-DECISION-REGISTER.md)中Q-01～Q-15的`decision_status`仍為`open`，實際Owner／核准人皆`TBD`；本檔不修改登錄表。下列為W-01起草的候選（W-01端標`proposed`），不是accepted，不代表任何人類批准、實作、驗證或資格。未決時的停用範圍依登錄表§3「最晚門檻／未決時限制」。

## 1. Q-01～Q-15 處置

欄位：Accountable角色取自登錄表§3；「W-01處置」＝`proposal`（本檔提出候選）／`dependency`（只列約束與依賴，不提選項）／`none`（本輪無W-01內容）。

| Q | Accountable角色（實際Owner） | W-01處置 | 候選內容／約束 | 未決時限制（依登錄表） | 相關finding |
| --- | --- | --- | --- | --- | --- |
| Q-01 技術棧 | 平台架構Owner（TBD） | dependency | 不選stack。約束：durable DB需支援短交易unique／CAS；單一mutation dispatcher；Redis／記憶體lock不能代替ResourceFence（ARCH §2/§3.2） | 不阻擋OpenAPI／邏輯模型；M1實作前定案 | F004 |
| Q-02 認證／scope | 身分與安全Owner（TBD） | proposal | 服務身分三分：dispatcher（mutation）、observer（唯讀）、collector（受限SSH）；每次lookup（含idempotency replay）重授權；secret_ref引用權與解析權分離；不沿用tenant broker member角色；authz拒絕reason由W-02提案 | M1真實資料接入前 | F002、F009 |
| Q-03 資產權威 | 資產管理Owner（TBD） | none | 本輪無；僅重申衝突隔離、不雙向盲覆蓋 | M1手動入庫需有權威 | — |
| Q-04 擦除標準 | 資料安全／合規Owner（TBD） | proposal | (1) 資格術語：`lab_validated`（MVP §7、D-10）與`lab_qualified`（登錄表§2）先判定是否同一概念，選項見F007，不默改enum；(2) native完成≠purge認證（MVP §2）；量產是否需要獨立purge認證、保存年限，由Owner決定，W-01不提數字。**選項與migration含意見OWNER-DECISION-PACKET §4（Q04-A/B/C、狀態值正規化）** | M2/M3 lab擦除前明示lab政策；production擦除前另具資格 | F007 |
| Q-05 approval／TTL／fence等待 | 變更治理Owner（TBD） | proposal | 見§2 W01-P001～P005 | M2新mutation前；expiry不解除fence、不中斷已派sanitize | F003、F004、F005、F006、F010、F012 |
| Q-06 IPA執行授權 | 安全架構Owner（TBD） | proposal | 候選方向（未選定）：平台簽發的execution grant綁定plan_digest、node、runtime manifest digest、intent_id、nonce、到期，每intent單次使用，由已資格IPA plugin驗證；key管理與bootstrap另定。JSON boolean不作可信授權 | production防偽／防重放未驗證則不啟用；lab例外需限定資格 | — |
| Q-07 OS host信任bootstrap | 主機安全Owner（TBD） | proposal | **lab**：只採Runtime §2.2人工host-key enrollment（已核對asset/system的受認證BMC KVM或獨立可信管道取得本次fingerprint，人工批准綁定asset＋deployment_generation，history明示人工）。**production**：自動host CA、TPM類量測或其他信任根均**未決**，W-01不指定；未定前production不得自動放行。不要求TPM為既定條件 | M2/M3 SSH驗收啟用前驗證模式 | — |
| Q-08 BMC修復／workaround | 硬體／BMC整合Owner（TBD） | dependency | 指定NIC BootNext維持`pending_vendor`停用；soft power標`request_supported / behavior_unverified`；workaround需記錄啟用／退出 | M2/M3前限定已驗證profile | — |
| Q-09 GB300／多system | 機群／硬體架構Owner（TBD） | dependency | 控制域資格欄位與成員證據由W-02承接（F001）；共享域mutation僅M4資格後 | GB300／共享域mutation於M4資格前禁止 | F001 |
| Q-10 排空／所有權 | 雲平台／工作負載Owner（TBD） | dependency | 讀不到排空證據即阻擋；人工attestation僅明確lab例外並audit | 每次影響實體主機的操作前 | — |
| Q-11 artifact／image保留 | 維運資料治理Owner（TBD） | dependency | 不提保留數字。約束：未知intent、引用未知intent的idempotency紀錄、FenceRelease證據artifact、失敗證據不可GC。**更新（v0.4.0）**：W-02已於W02-P009／IDEMPOTENCY-CONTRACT §1「保存/tombstone」移除「90天」「tombstone 30分鐘」預設，改由policy reference提供數值；先前W-01稱「W-02提出90天／30分鐘候選」的敘述已過時並撤回。**Q-11維持open**，保留／tombstone實際數值仍待Q-11 Owner決定，W-01與W-02皆不提供預設 | M1真實artifact前基本政策；M2前durable保存 | F011（**2026-10-13**：90天／30分鐘預設已由W02-P009／policy reference取代為current，provenance見W-02/VALIDATION-REPORT.md §3；FINDINGS.md該finding本輪已追加同步校正段落，原過時文字保留為歷史描述，未改動finding狀態或ID） |
| Q-12 容量／網路隔離 | DC網路／容量Owner（TBD） | dependency | collector來源／目標網路須在frozen plan中；Q-12/LAB artifact前不填未驗證port／VLAN | M1真實接入前確認管理flow | — |
| Q-13 監控／通知 | 可觀測性／SRE Owner（TBD） | dependency | AL-01/02/06/08為破壞派工前必要告警；投遞確認可測 | M2新破壞派工前必要告警可用 | — |
| Q-14 timer／AX值與撤權 | OS驗收／可靠性Owner（TBD） | dependency | 不提數值；native_erase_device／raid_sync_wait缺值即阻擋；AX expected值與容差來自frozen AcceptanceProfile；collector session上限lab候選300s為baseline種子 | M2/M3對應操作前 | F011 |
| Q-15 IPA／adapter維護 | IPA／裸機供應Owner（TBD） | dependency | CompatibilityProfile須含上游command retry／dedup、callback、power sync、automated_clean、maintenance副作用證據；未驗證組合不得native_erase | M2用自訂IPA前核對資格 | F004 |

## 2. W-01局部提案（不占用Q／AC／T編號）

| ID | 內容（候選） | 依附Q | 對應finding | W-01端狀態 |
| --- | --- | --- | --- | --- |
| W01-P001 | Fence release證據R1～R5（外部終止或可信未接受；背景操作對帳；舊sender無送新請求資格；無待提交衝突後續；每項artifact ref＋digest＋actor）。hardware idle、lease到期、credential撤銷、人工確認皆不單獨充分；正常完成路徑不要求reset硬體或撤全域憑證 | Q-05（fence等待）；架構契約review | F003 | proposed |
| W01-P002 | prepared／sending規則：sending永不重送；prepared首次dispatch只在舊sender無資格、未曾sending且DB未restore、gate／approval當下重驗、無stop旗標時；DBrestore窗口內prepared視同可能已sending | Q-05；架構契約review | F004 | proposed |
| W01-P003 | Approval界線（依Runtime §3.4原文，不擴大）：一次批准覆蓋該次`native_erase`固定ordered inspect→RAID delete→逐碟erase，在該operation啟動時消耗，不在每碟之間續批；每個子step與逐碟的身分／scope／media idle／版本gate仍照常；下一個新operation或平台新外部dispatch（含下一phase、retry、power recovery）依原基準重驗當時有效approval。**不採「所有下一phase都要重新取得新批准」的擴大解讀**；是否需要另一份approval，依Approval實體「consumed execution_id」與plan是否改變判斷 | Q-05 | —（baseline一致，作為W-02約束） | proposed |
| W01-P004 | 父workflow部分提交歧義：不新增state；選項A／B／C見F006與OWNER-DECISION-PACKET §3（Q05-PW-A/B/C）；決定前**預設停用**單一父job跨approval gate持fence，以逐操作jobs串接 | Q-05 | F006 | proposed |
| W01-P005 | running／awaiting_operator→cancelled隱含轉移：選項A（補列）／B（刪§4.1語句），見OWNER-DECISION-PACKET §2（Q05-CX-A/B）；W-01傾向B直至review | Q-05；契約review | F005 | proposed |
| W01-P006 | client Idempotency-Key（admission去重）與logical step submission claim分離；JobStep是否保存key維持proposal（不存／只存admission ref），不改baseline | Q-05（approval consumption） | F010 | proposed |

## 3. W-02承接候選依賴（W-01不編輯W-02）

| ID | W-02需處理 | 依據 | finding |
| --- | --- | --- | --- |
| WD-01 | IDEMPOTENCY §6改為逐切點C1～C8表，刪除「確認實機未發送後重新派發」；prepared接手依W01-P002 | ARCH §3.2；T-29 | F004 |
| WD-02 | ResourceFence用`holder_job_id`、`held/quarantined/released`；FenceRelease `release_evidence[]`（criterion、artifact_ref、digest、actor）；WorkerLease分開 | ARCH §3.1 | F003、F011 |
| WD-03 | AX fixture依Runtime §2.3名稱與欄位（check_id、check_version、required、expected_ref、observed、result、waiting、reason_code、artifact_ref、deployment_generation、boot_id、received_at_utc、source_clock_quality）；result用`pass/fail/unknown/stale/not_applicable`；不固定GPU數、型號或md編號；RAID pending用`unknown＋waiting=true＋STORAGE_SYNC_PENDING` | Runtime §2.3 | F011 |
| WD-04 | 為idempotency衝突／authn／authz／schema／secret拒絕以W02-P提出reason候選；不以PLAN_CHANGED代用；job非同步unknown以job state／reason表達，不以GET的HTTP 504表示 | OPS §6；W-02任務書§4 | F009、F011 |
| WD-05 | IdempotencyAdmission與DispatchIntent claim分表；JobStep key為proposal | ARCH §3.1；MVP §7 | F010 |
| WD-06 | 控制域資格狀態、成員證據refs；T-25 fixture回CAPABILITY_UNVERIFIED | MVP §1.3；T-25 | F001 |
| WD-07 | input allowlist（additionalProperties:false）、SecretRef、引用／解析authz、server端遮罩 | MVP §5.4/§8 | F002 |
| WD-08 | blocked／reconciling／awaiting_operator進出口replay fixture；不新增state；父workflow依W01-P004停用 | OPS §4 | F005、F006 |
| WD-09 | Qualification enum兩值皆標proposal並引用Q-04 | MVP §7；登錄表§2 | F007 |
| WD-10 | 保留／tombstone數值由policy reference提供，不設預設（W-02已於W02-P009採此方向；Q-11仍open，需Owner決定實際值） | 登錄表Q-11；W02-P009 | F011 |
| WD-11 | T-01～T-44全部有fixture映射；提交次數預期依C1～C8（0／1／最多1），不概括為全1次 | W-02任務書§8 | F004 |
| WD-12 | Approval↔Job關係不寫死1..1，需容納orderedclean單次消耗與父workflow選項 | Runtime §3.4；MVP §9.1 | F006 |

## 4. W-01不決定的事項

技術棧、實際Owner／核准人、任何TTL／保留／timer數值、production host信任根、purge認證要求、新enum名稱、新state或合法轉移、lab或production資格。以上都留給登錄表Owner與契約review。
