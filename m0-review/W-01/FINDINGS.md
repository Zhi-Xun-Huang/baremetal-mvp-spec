# W-01 審查發現（Findings）

文件版本：`0.3.1-draft（候選，待主agent／召集人驗收；2026-10-13有界同步校正）`｜規格基準：`baremetal-mvp-spec v0.2.0-draft`｜工作包狀態：changes_required。

本檔只提出finding與**建議diff（proposal文字，未套用到sharedbaseline或W-02）**。所有finding狀態皆為`open`；「驗證方法」是後續應執行的方法，**本輪全部未執行**（no mock／integration／lab）。情境中的ID、名稱一律合成（`*-syn-*`），不含真實硬體識別或secret。

**2026-10-13有界同步說明**：本輪只在F004、F005、F011後方各加一列獨立的「2026-10-13同步校正」標註，說明其中已過時的W-02草稿描述現況；**原Current／建議diff欄位文字全部逐字保留、不刪改**，標明為歷史描述，不整段改寫、不假裝改寫處下方存在另一段原不存在的描述。不新增finding ID、不變更任何既有enum或狀態、不關閉或升級任何finding，原13個finding的count不變。詳細重讀清單見REVIEW-REPORT.md新增第10節。

欄位說明：severity＝blocker/high/medium/low；`blocks_gate`＝最晚須關閉的門檻（M0/M1/M2/M3/M4/production），不代表M0 review不能開始；owner角色取自[M0決策登錄](../../M0-DECISION-REGISTER.md)§3/§6的建議責任角色，實際Owner皆TBD。

## 索引

| ID | 標題 | severity | blocks_gate | 狀態 | 主要依賴 |
| --- | --- | --- | --- | --- | --- |
| W01-F001 | 共享控制域資格：baseline已規定唯讀，W-02 schema／mock尚未承接 | high | M0（契約）；M2（單節點能力）；M4（共享域） | open | Q-09；W-02 |
| W01-F002 | Secret／輸入須由backend allowlist＋secret_ref＋授權／遮罩強制拒絕 | high | M0（契約）；M1（真實資料） | open | Q-02；W-02 |
| W01-F003 | Fence release跨operation證據（G-03/G-11）定義不足 | blocker | M2（M0須有已review文字） | open | Q-05；W-02 |
| W01-F004 | prepared／sending界線、prepared接手、DBrestore與上游重試 | blocker | M2（M0須有已review文字） | open | Q-05/15；W-02 |
| W01-F005 | blocked／reconciling／awaiting_operator進出口與fence處置未完整；running→cancelled隱含 | high | M0 | open | Q-05；W-02 |
| W01-F006 | 父workflow前段已提交、後段gate失敗時job狀態歧義 | high | M0（契約）；M3（全流程） | open | Q-05 |
| W01-F007 | Qualification術語`lab_validated`與`lab_qualified`不一致 | medium | M0 | open | Q-04 |
| W01-F008 | 追溯矩陣T-38↔AC-19單向缺漏 | low | M0 | open | 召集人 |
| W01-F009 | Reason registry缺idempotency衝突／authz／schema／secret拒絕等碼 | medium | M0 | open | W-02；Q-02 |
| W01-F010 | client Idempotency-Key與logical step submission claim未分離；JobStep是否存key不明 | medium | M0 | open | W-02；Q-05 |
| W01-F011 | W-02草稿偏離baseline（AX/fence/idempotency/error） | high | M0（W-02交付review） | open | W-02 |
| W01-F012 | awaiting_approval reservation／fence等待無timer | low | M2 | open | Q-05 |
| W01-F013 | MVP §10.1 M0出口「有owner」比登錄表寬鬆，可能被誤讀 | low | M0 | open | 召集人 |

---

## W01-F001 共享控制域資格：baseline已規定唯讀，W-02 schema／mock尚未承接

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | high／M0（W-02契約須能表達）；M2（只啟用已驗證單節點控制域mutation）；M4（共享域mutation資格，Q-09） |
| 受影響操作 | OP-02/03/04/05/06/08/09/10/11/12/13/14/16/17/18（所有影響電源／控制域的mutation） |
| 引用 | MVP-SPEC.md §1.3（未釐清多節點／共享電源域只能唯讀）、§7 NodeBinding（首版一對一控制域）；OPERATIONS-AND-STATES.md §3.1 G-01/G-03；ARCHITECTURE.md §3.1（跨node/domain全部取得或全部不取得）；D-12；AC-01/10；T-08/25/40；Q-09；W-02 DATA-MODEL.md §2、fixtures/fence-active.json、ERROR-CONTRACT.md §3範例2 |
| 觸發情境（合成） | `asset-syn-0101`綁定`node-syn-0101`，位於`cd-syn-07`；該域是否另含`node-syn-0102`尚無資格證據。operator對`node-syn-0101`提交OP-14或OP-12。 |
| Expected | baseline既有語義：未驗證共享域維持唯讀；eligibility以`CAPABILITY_UNVERIFIED`拒絕（T-25），不是`DOMAIN_BUSY`；fence必須涵蓋整個已知影響域且全有或全無（T-40）。契約須能表達控制域資格狀態、成員證據refs與拒絕原因。 |
| Current | **baseline本身已有「未知共享域唯讀」規則，上一版W-01稱baseline缺此機制屬誤判，本版撤回。**實際缺口在W-02承接：DATA-MODEL只寫parent/rack/control-domain關聯，無控制域資格狀態／成員證據欄位；fence fixture只有單一`control_domain_id`且以`holder_worker_id`持有；錯誤範例只有`DOMAIN_BUSY`；無T-25 fixture。 |
| 建議diff（proposal，未套用） | W-02 DATA-MODEL新增候選欄位（以W02-P編號提交）：`ControlDomain.qualification_status ∈ {verified_single_node, unverified, shared_qualified}`（候選值，需W-02/Q-09 review）、`member_evidence_refs[]`、`evidence_digest`；Eligibility規則：`qualification_status≠verified_single_node`且非M4資格時，所有mutation回`CAPABILITY_UNVERIFIED`；新增T-25 blocked fixture。分階段：M0＝schema／fixture／reason；M2＝僅`verified_single_node`可mutation；M4＝`shared_qualified`需Q-09資格與域級授權。 |
| owner角色 | API／資料契約Owner（W-02承接）；機群／硬體架構Owner（Q-09，域資格） |
| due gate | M0（契約欄位）；M4（共享域啟用） |
| 狀態 | open |
| 驗證方法（未執行） | W-02離線schema／fixture review：T-25 fixture預期`CAPABILITY_UNVERIFIED`且無intent；後續W-03 mock：未驗證域提交mutation→0次外部呼叫。 |

## W01-F002 Secret／輸入須由backend allowlist＋secret_ref＋授權／遮罩強制拒絕

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | high／M0（契約）；M1（真實資料接入前，Q-02） |
| 受影響操作 | OP-01/02（BMC secret_ref）、OP-07、OP-08/09（ConfigDrive）、OP-19（collector credential）；POST plans/jobs/template-drafts |
| 引用 | MVP-SPEC.md §5.4、§6.4、§8（只接受operation ID與版本refs）；OPERATIONS-AND-STATES.md §8(3)（UI disabled不是安全邊界）；RUNTIME-CONTRACTS.md §1.2（secret不進event/log）、§2.1；D-09；G-02/05；AC-06/12；T-20/35；W-02-CONTRACT-TASK.md §4(5)、§5 Canonical request |
| 觸發情境（合成） | client對`POST /api/v1/plans`送出額外欄位`configdrive.user_data`含明文`password: syn-not-a-secret`，或`bmc_endpoint_url: http://syn.invalid/`，或`step_args: "rm -rf /"`；另一viewer讀取該plan預覽。 |
| Expected | backend依operation schema做**input allowlist**（未知欄位拒絕，不忽略後保存）；secret只能以`secret_ref`（版本化reference）出現，明文secret形狀欄位以4xx拒絕且**不持久化／不寫log／不回顯**；`secret_ref`的引用與解析各自授權（誰可在plan中引用哪個ref、只有dispatcher／adapter服務身分可解析）；回應／event／artifact依classification由server端遮罩；進階user-data編輯視同程式執行權，獨立角色與審核；idempotency canonical digest只含ref不含secret bytes。 |
| Current | baseline原則完整，但無schema層allowlist、secret_ref授權／解析規則或拒絕reason；上一版W-01建議「UI顯示plan草稿時強制過濾」——UI過濾不是安全控制，本版撤回。W-02 ERROR-CONTRACT只說detail「自動遮罩」，未定拒絕碼；openapi.draft.yaml本輪not_reviewed。 |
| 建議diff（proposal，未套用） | W-02 API-CONTRACT新增「Input allowlist」節：每個mutation request schema `additionalProperties:false`；`SecretRef{ref, version}`型別；禁止欄位名／值模式（password/token/private key/OpenRC形狀）被拒絕；新增authz規則表（reference權、resolve權分離）；ERROR-CONTRACT經W02-P提出拒絕reason（見F009）；所有遮罩在API序列化層與event writer層執行。 |
| owner角色 | 身分與安全Owner（Q-02）；API／資料契約Owner（W-02承接） |
| due gate | M0（契約）；M1（真實secret接入前） |
| 狀態 | open |
| 驗證方法（未執行） | W-02合成fixture：明文secret request→4xx、response／event例無原值；後續W-03 mock：log／DB搜尋合成secret字串為0筆；T-20/T-35對應。 |

## W01-F003 Fence release跨operation證據（G-03/G-11）定義不足

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | blocker／M2（lab mutation前必須關閉）；M0須有已review的契約文字 |
| 受影響操作 | 所有持fence的mutation：OP-02～OP-14、OP-16～OP-18；恢復分支OP-11/17/18；OP-15對帳結論 |
| 引用 | ARCHITECTURE.md §3.1 FenceRelease、§3.1末段（durable artifact ref＋digest）、§3.2(5)、§3.2末段（吊銷憑證不能撤銷已接受請求）、§4；OPERATIONS-AND-STATES.md §4（awaiting_operator／blocked fence欄）、§4.2、§5.3（「只有確認hardware idle後才能manage／maintenance_clear」）、OP-11/17/18；TRACEABILITY.md §1 G-03/G-11；AC-09/19；T-07/29/30/44；AL-02/07 |
| 觸發情境（合成） | (a) `job-syn-21`對`node-syn-0201`送出native_erase後dispatcher暫停，lease過期；observer看到BMC power off與Ironic manageable（idle），管理員在UI按「確認」。(b) 父workflow `wf-syn-03`在undeploy完成、erase開始前，Ironic conductor仍有automated_clean背景任務。(c) 正常完成：`job-syn-22`的單一dispatcher收到acknowledged並觀察到可信manageable終點。 |
| Expected | 每次fence release（無論單一operation結束、父workflow段間或恢復後）同時具備：**R1**此fence下每個intent的當次外部終止證據，或「可信未接受」證據（rejected且證明無副作用）；outcome_unknown必須先對帳到可信結論。**R2**背景操作已對帳（conductor自動clean／power sync／callback cleanup、IPA in-progress command、BMC task）。**R3**任何曾可能持有此資源intent的sender已**不能再送新請求**的資格證據：正常路徑＝同一個仍有效epoch、無lease中斷的單一dispatcher自己記錄了所有intent終點（不要求重設硬體或撤全域憑證）；stale路徑（lease遺失／crash／DBrestore／epoch變更）＝舊程序已終止或送出路徑已隔離的證據；**撤銷credential只阻止新認證，不撤銷已接受或在途請求**，在途窗口須由R1對帳關閉。**R4**此resource key上無prepared／sending未決intent、無已claim的待提交衝突後續（含子job、父workflow下一段）。**R5**R1～R4每項皆有durable artifact ref＋digest＋actor（元件身分或人），`FENCE_RELEASED`事件引用之。人工確認只是R5的補充證據，不能取代R1～R4；hardware idle、lease到期、DBrestore後「沒有job」都不足以放行。 |
| Current | ARCH §3.1 FenceRelease列出項目，但未定義「舊sender不再能送出」可接受的證據類別、未區分正常完成與stale路徑、未逐項要求digest＋actor；OPS §5.3可被讀成idle即足夠；未說明父workflow段間fence保留時，段落結束要先滿足R1/R2才可派下一段。上一版W-01四條件把「撤銷憑證」當足以保證、把「人工對帳紀錄」列為必要且充分條件之一，本版撤回。 |
| 建議diff（proposal，未套用） | ARCHITECTURE.md §3.1 FenceRelease列改為：「`release_evidence[]`：每項`{criterion∈R1..R4, artifact_ref, digest, actor, observed_at}`；R3須標`path=normal_live_sender|stale_sender_isolated`；人工確認僅可作附加項。」§3.2(5)補：「hardware idle、lease expiry、credential revocation、人工確認各自不足以釋放；正常完成不要求reset硬體或撤全域憑證。」OPS §5.3改為「G-11（含舊sender與背景操作對帳）成立後」。父workflow段間：下一段dispatch前，前段intents須R1/R2成立（屬G-04/G-11重驗，不另增gate）。 |
| owner角色 | 安全／平台架構review Owner；變更治理Owner（Q-05 fence等待） |
| due gate | M2 |
| 狀態 | open |
| 驗證方法（未執行） | T-30/T-44 fault-injection（W-03/W-06）：各合成情境下release被拒，直到R1～R5齊備；檢查FenceRelease紀錄每項有ref＋digest＋actor；情境(c)正常路徑不觸發reset或全域撤權。 |

## W01-F004 prepared／sending界線、prepared接手、DBrestore與上游重試

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | blocker／M2；M0須有已review文字 |
| 受影響操作 | 所有外部mutation（OP-02～OP-14、OP-16～OP-18） |
| 引用 | ARCHITECTURE.md §3.1 DispatchIntent、§3.2(1)～(4)、§3.3、§4（DBrestore）；OPERATIONS-AND-STATES.md §4.2；RUNTIME-CONTRACTS.md §3.2 http_total、§4.2；MVP-SPEC.md §5.2(7)、§8；D-06；G-03/G-11；AC-09/19/20；T-07/29/30/38/43/44；AL-01/02；W-02 IDEMPOTENCY-CONTRACT.md §6 Phase 2 |
| 觸發情境（合成） | (a) `intent-syn-a`已commit為`sending`，HTTP尚未寫出socket時dispatcher crash。(b) `intent-syn-b`停在`prepared`，dispatcher crash後重啟。(c) DB從備份回復到`intent-syn-c`仍是`prepared`的時點，但實際上回復前它已`sending`且上游已接受。(d) Ironic conductor／IPA對同一command自重試；外部CLI另送同類請求。 |
| Expected | **sending界線**：intent一旦durable commit為`sending`，同intent永不重送，即使可能根本未送達；結果進outcome_unknown＋reconciling；可信證明未接受則記`rejected`，再執行需新intent並按MVP §5.2(7)取得新核准（destructive retry）。**prepared接手**：只有在(1)舊sender無提交資格已有R3證據（見F003）、(2)可證明該intent未曾進入sending（含DB未經restore、上游無對應request／correlation）、(3)gate與approval當下重新核對（未過期、未被其他execution消耗、plan digest不變）、(4)無stop旗標時，單一dispatcher才可**首次**dispatch；否則取消（T-29「prepared安全取消」）或quarantine。未知一律對帳／隔離，不依硬體idle猜測。**DBrestore**：回復窗口內所有prepared或不存在的intent都可能曾sending，全部domain quarantine，禁止prepared接手，外部對帳後才恢復（ARCH §4）。**平台不重送≠全鏈路exactly-once**：conductor／IPA重試、外部CLI／BMC Web、其他排程器不受平台fence控制，只能以CompatibilityProfile資格與drift偵測處理。 |
| Current | ARCH §3.2(4)涵蓋sending後不重送；prepared接手條件只隱含於T-29與OPS §4.2，未明文；DBrestore對prepared的污染未明文。W-02 IDEMPOTENCY §6 Phase 2寫「確認實機未發送後，重新執行派發」，以硬體觀察決定，未區分prepared／sending，與baseline衝突（見F011）。 |
| 2026-10-13同步校正（上列Current原文保留為歷史，不刪改） | 上方「W-02 IDEMPOTENCY §6 Phase 2…」一句對應更早一版W-02草稿。本輪重讀確認：現行IDEMPOTENCY-CONTRACT.md §4「Crash切點」已改為C1～C8逐切點表；C2（prepared、未sending）明文「舊sender不能再送、未曾sending、無rollback窗口、批准/gates重驗且無stop，才可首次dispatch；不符合則取消或隔離」；C7（DBrestore回到sending前）明文「domain quarantine、舊sender隔離、外部對帳；不得重派prepared」，方向與W01-P002一致。此修正provenance見W-02/VALIDATION-REPORT.md §3「主agent額外修正」；該修正是現行W-02候選內容的一部分，不作「僅由W-02 worker獨立完成」或「從未經主agent處理」的歸因聲明。另須澄清：ARCHITECTURE.md §4「部署與失效策略」表已有通用規則（「DB備份回復／快照倒退→全部未確定intent/domain quarantine，對帳後才能重新派工」），本finding所稱「DBrestore對prepared的污染未明文」**不是**指ARCH §4缺乏通用restore quarantine行為，而是指baseline正文尚未把`prepared`狀態intent在restore窗口內「視同可能已sending、禁止首次接手」的明文規則寫入ARCH §3.2／§4本身（目前只有W-02候選C1～C8表達此規則）。**本finding維持open**：C1～C8為W-02候選文字，尚未經Owner／契約review核准為定稿契約；ARCH §3.2仍未新增(2a)明文規則；本輪未執行任何fault/crash測試，T-29/T-30/T-44仍not_tested。 |
| 預期提交次數（按切點，平台對同一logical step的外部mutation呼叫數） | C1 intent commit前crash：0。C2 prepared已commit、sending未commit：crash時0；恢復後**最多1**（取消＝0；接手條件成立＝1）。C3 sending已commit、HTTP未寫出：實際0，但記outcome_unknown且永不重送，最終0。C4 HTTP進行中：0或1（未知），**絕不為2**。C5 上游已接受、回應未保存：1。C6 acknowledged已保存：1。C7 DBrestore回到sending前：仍**最多1**（原次），不產生第二次。硬體實際command次數可能因上游重試>平台次數，由T-43量測；未有可信dedup證據的組合不得qualified，不得算成平台重送通過。 |
| 建議diff（proposal，未套用） | ARCHITECTURE.md §3.2新增(2a)：「`prepared`接手僅限：舊sender R3證據、intent未進sending且DB未經restore、gate／approval當下重驗、無stop旗標；否則cancel或quarantine。」§4 DBrestore列補「回復窗口內prepared intent視同可能已sending」。W-02 IDEMPOTENCY §6改為逐切點表並標0／1／最多1。 |
| owner角色 | 平台架構Owner；IPA／裸機供應Owner（Q-15，上游重試資格） |
| due gate | M2 |
| 狀態 | open |
| 驗證方法（未執行） | T-29逐切點fault matrix、T-30、T-44（W-03 mock simulator）：外部模擬器呼叫次數符合上列；T-43（M2/M3 lab，需另行授權）量測上游重試。 |

## W01-F005 blocked／reconciling／awaiting_operator進出口與fence處置未完整；running→cancelled隱含

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | high／M0（M0出口要求state定稿） |
| 受影響操作 | 全部job；OP-15/17/18 |
| 引用 | OPERATIONS-AND-STATES.md §4表、§4.1（「父job可cancelled；否則awaiting_operator／reconciling」）、§4.3、§8(1)/(5)；RUNTIME-CONTRACTS.md §3.2 active_reconcile_window；MVP-SPEC.md §10.1 M0；AC-08/09/21；T-29/31/38 |
| 觸發情境（合成） | (a) `job-syn-31` stop-after-current-step後，現行step安全完成且結果已知。(b) `job-syn-32`在awaiting_operator，操作者新證據顯示外部已成功。(c) `job-syn-33` deploy failed後，新observation顯示OS可用。 |
| Expected（依baseline整理，不新增state或轉移） | **blocked**：進入＝awaiting_approval／queued／preflight的提交前gate不符，且證明本job無intent進入sending；出口＝終態，另建新plan/job；fence＝僅在已證明無外部工作、舊sender無法再送、無衝突後續，並保存F003所需release證據後可釋放；不能只憑本job未dispatch或R4放行；不是operation failure。**reconciling**：進入＝回應遺失、逾時、worker恢復、外部drift、DBrestore；出口＝running（同一外部執行繼續）／succeeded／failed（皆需可信證據）／awaiting_operator（active_reconcile_window到期或無法推論）；fence＝保留，sender資格不明則quarantined；不重送。**awaiting_operator**：進入＝running或reconciling無法安全推論、需新plan／恢復授權；出口＝reconciling（OP-15唯讀對帳）或證據充分後failed；fence＝保留，僅依F003 R1～R5釋放，job狀態不因fence釋放改變。**原終態failure不得覆寫**：failed／succeeded為append-only終態，後續observation（如OS可用）只新增紀錄或linked recovery job。 |
| Current | §4表已有大部分語義；但(a)：§4.1允許父job「cancelled」，而running／awaiting_operator的允許下一狀態未列cancelled，兩處不一致；(b)awaiting_operator無直接到succeeded，須經reconciling，未明說；step result `unknown`與job `reconciling`的對應未定；blocked的fence釋放條件未引用release證據。 |
| 建議diff（proposal，未套用） | 不由W-01新增轉移；提交契約review兩選項：(A) §4表running／awaiting_operator列補「cancelled（僅當§4.1條件成立）」；(B) 刪§4.1「父job可cancelled」改為留在awaiting_operator待人決。W-01傾向先以(B)保守處理直至Q-05/契約review決定。另補每state的fence處置欄引用F003。 |
| 2026-10-13同步校正（上列建議diff原文保留為歷史，不刪改） | [OWNER-DECISION-PACKET.md](OWNER-DECISION-PACKET.md) §2已將選項(A)**收窄為僅`running`列**（不含`awaiting_operator`／`reconciling`），列為Owner可選草案之一（Q05-CX-A），並未建立新邊、未選定A/B/C。上列建議diff原文的(A)措辭較寬（含awaiting_operator），本輪**不回填覆寫**原文，僅在此註記兩版措辭並存、選項仍待Owner核准；本finding維持open。 |
| owner角色 | 平台架構Owner；變更治理Owner（Q-05） |
| due gate | M0 |
| 狀態 | open |
| 驗證方法（未執行） | W-02每state replay fixture（W-02任務書§5「Job各狀態」）；W-03 state-transition表單元測試（未來）；檢查無fixture產生未列轉移。 |

## W01-F006 父workflow前段已提交、後段gate失敗時job狀態歧義

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | high／M0（契約須明示停用或解法）；M3（full_reprovision全流程） |
| 受影響操作 | `full_reprovision`父workflow（MVP §9.1）；OP-03/04/05/06/07/08 |
| 引用 | MVP-SPEC.md §8末段（awaiting_approval可由父workflow產生）、§9.1；OPERATIONS-AND-STATES.md §4（blocked需「已證明無外部mutation」、failed需「操作已明確失敗」）、§5.1末段；RUNTIME-CONTRACTS.md §3.4；W-02 DATA-MODEL.md §2（Approval 1..1 Job）；Q-05 |
| 觸發情境（合成） | `wf-syn-04`父job：undeploy與native_erase已提交且成功；post-erase inventory發現`disk-syn-6`的firmware字串改變，G-06不符，子plan需重新批准或不可繼續。 |
| Expected | 父job狀態能無歧義地表達「前段已有外部mutation且成功、後段未開始而gate失敗」，且前段結果保留。 |
| Current | blocked不適用（已有外部mutation）；failed不適用（無operation失敗）；awaiting_approval只在queued之前；running→awaiting_operator可用但語義是「無法安全推論」。歧義。 |
| 建議diff（proposal，未套用） | W-01不新增state或轉移。記為Q-05候選（W-01端狀態`proposed`，登錄表仍open）：選項(A)父workflow為獨立orchestration紀錄，不使用job_state enum（需契約review）；(B)父workflow＝連結的單操作jobs，fence以已有ResourceFence在jobs間交接（需定交接證據）；(C)P0只用逐操作jobs（MVP §9.1「首版也可逐操作執行」）。**在決定前，W-01建議停用「單一父job跨approval gate持有fence」能力，M2/M3以逐操作jobs＋證據依賴串接**。 |
| owner角色 | 變更治理Owner（Q-05）；平台架構Owner |
| due gate | M0（停用聲明）；M3（若要啟用父workflow） |
| 狀態 | open |
| 驗證方法（未執行） | 契約review：W-02 fixture不得出現父job在前段成功後轉blocked／failed；eligibility對父workflow提交回能力停用原因。 |

## W01-F007 Qualification術語`lab_validated`與`lab_qualified`不一致

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | medium／M0（enum單一sourceoftruth） |
| 受影響操作 | OP-04（lab資格標示）、OP-19、所有能力顯示 |
| 引用 | MVP-SPEC.md §7 Qualification（`lab_validated/production_qualified/expired`）；COWORK-HANDOFF.md §2 D-10（lab_validated）；M0-DECISION-REGISTER.md §2能力資格（`not_assessed / lab_qualified / production_qualified / revoked`）；GLOSSARY.md §4（支援請求／實測行為／量產資格分開）；Q-04 |
| 觸發情境 | W-02依MVP §7建schema，W-05依登錄表顯示；同一能力出現兩種lab值，或`expired`與`revoked`被混用。 |
| Expected | 單一enum來源，或明示兩者是不同概念（Qualification實體 vs 決策紀錄的資格欄）。 |
| Current | 兩份共同文件用不同值；未說明是否同一概念。 |
| 建議diff（proposal，未套用） | **不默改共同enum**。記Q-04待決：(a)全面採`lab_qualified`；(b)保留兩者並在GLOSSARY區分「實體資格狀態」與「決策紀錄資格欄」；(c)其他命名。決定前W-02 schema兩值皆標`proposal`並引用本finding。 |
| owner角色 | 資料安全／合規Owner（Q-04） |
| due gate | M0 |
| 狀態 | open |
| 驗證方法（未執行） | enum registry一致性檢查（W-02 VALIDATION-REPORT離線比對，未執行）。 |

## W01-F008 追溯矩陣T-38↔AC-19單向缺漏

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | low／M0 |
| 引用 | COWORK-HANDOFF.md §4 T-38（AC-09/19/21）；TRACEABILITY.md §3 AC-19（T-29/30/40/44） |
| 觸發情境 | 以AC-19反查測試時漏掉T-38（DB/secret/audit/artifact失效），AC-19的「DBrestore／程序crash」驗收少一個失效情境。 |
| Expected | 雙向一致。 |
| Current | 其餘43個T與AC雙向一致（本輪逐列比對，見REVIEW-REPORT §5.5）；僅此一處不一致。 |
| 建議diff（proposal，未套用） | TRACEABILITY.md §3 AC-19改為`T-29/30/38/40/44`；或若T-38不屬AC-19，則改HANDOFF T-38關聯。由召集人決定。 |
| owner角色 | 產品／平台協作召集人 |
| due gate | M0 |
| 狀態 | open |
| 驗證方法（未執行） | 文件交叉比對（本輪已人工比對；修正後需重比）。 |

## W01-F009 Reason registry缺idempotency衝突／authz／schema／secret拒絕等碼

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | medium／M0 |
| 引用 | OPERATIONS-AND-STATES.md §4.1（`skipped_by_request`）、§6；W-02-CONTRACT-TASK.md §4(3)、§4最少例子；W-02 ERROR-CONTRACT.md §3範例1（以`PLAN_CHANGED`表示idempotency衝突） |
| 觸發情境（合成） | 同key不同payload重送`POST /jobs`；adapter自創`IDEMPOTENCY_MISMATCH`，另一adapter用`PLAN_CHANGED`。 |
| Expected | 固定registry；新增碼走proposal，不在adapter各造一套；`PLAN_CHANGED`保持「plan輸入改變需重批」語義。 |
| Current | §6無idempotency衝突、unauthenticated/forbidden/scope不可確認、schema invalid、secret欄位拒絕之domain reason；W-02以PLAN_CHANGED代用，語義錯置。 |
| 建議diff（proposal，未套用） | 由W-02以`W02-P`編號提出候選碼（W-01不指定名稱），經review併入§6；registry同時列入`skipped_by_request`（step reason）。 |
| owner角色 | API／資料契約Owner；身分與安全Owner（authz類） |
| due gate | M0 |
| 狀態 | open |
| 驗證方法（未執行） | W-02 ERROR fixture逐碼對照registry（離線，未執行）。 |

## W01-F010 client Idempotency-Key與logical step submission claim未分離；JobStep是否存key不明

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | medium／M0 |
| 引用 | MVP-SPEC.md §7 Job / JobStep列（idempotency_key列於合併列）、§8；ARCHITECTURE.md §3.1 DispatchIntent（同logical step只能有一次submission claim）；OPERATIONS-AND-STATES.md §4.2；GLOSSARY.md §3 idempotency key；W-02-CONTRACT-TASK.md §5、§6；T-07/29 |
| 觸發情境（合成） | client以新key`key-syn-2`重送與`key-syn-1`相同plan＋approval；或W-03把client key直接當DispatchIntent唯一鍵。 |
| Expected | client key＝admission層同scope去重，回原job；submission claim＝平台內部`(job, step, logical_step)`唯一，與client key無關；新key不能產生第二個claim（由approval consumption唯一性與claim唯一性阻擋）。 |
| Current | MVP §7把idempotency_key放在「Job / JobStep」合併列，是否每step保存key不明；上一版W-01要求「Job和Step Schema必須包含idempotency_key」屬擅自擴大，本版撤回。 |
| 建議diff（proposal，未套用） | W-02 DATA-MODEL：`IdempotencyAdmission`（client key、scope、canonical digest、job_ref）與`DispatchIntent.submission_claim`分表；JobStep是否保存key列為W02-P proposal（兩選項：不存、或只存admission ref），不修改baseline。 |
| owner角色 | API／資料契約Owner；變更治理Owner（approval consumption） |
| due gate | M0 |
| 狀態 | open |
| 驗證方法（未執行） | W-02 fixture：新key＋同approval→拒絕或回原job，claim數1；W-03 mock T-07。 |

## W01-F011 W-02草稿偏離baseline（AX／fence／idempotency／error）

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | high／M0（W-02交付review） |
| 引用 | RUNTIME-CONTRACTS.md §2.3（AX名稱、輸出欄位、結果enum＋waiting）；OPERATIONS-AND-STATES.md §1 readiness；ARCHITECTURE.md §3.1 ResourceFence；W-02 fixtures/ax-checks-result-pass.json、fixtures/fence-active.json、IDEMPOTENCY-CONTRACT.md §5/§6、ERROR-CONTRACT.md §2/§3 |
| 觸發情境 | W-03/W-05依W-02 fixture實作，AX-05被當成RAID、`passed`被當check result、GPU數固定為某實驗機數量。 |
| Expected | AX-01～AX-12名稱／含義依Runtime §2.3；check result `pass/fail/unknown/stale/not_applicable`＋`waiting`；expected值取自frozen AcceptanceProfile（`expected_ref`），不硬編GPU數或md編號；fence用`holder_job_id`與`held/quarantined/released`；prepared／sending依F004；idempotency衝突不用PLAN_CHANGED；非同步unknown不以同步HTTP 504表達job結果。 |
| Current | ax fixture沿用上一版W-01錯置AX表、結果`passed`、固定GPU型號數量、md編號、無waiting／expected_ref；fence fixture `holder_worker_id`、`status: active`；IDEMPOTENCY Phase 2以「確認實機未發送」重派；retention 90天／tombstone 30分鐘為未核准數字（Q-11）。 |
| 2026-10-13同步校正（上列Current原文保留為歷史，不刪改） | 上列文字對應更早一版W-02草稿，屬歷史描述。本輪重讀fixtures/ax-checks-result-pass.json、fixtures/fence-active.json確認現況：(1) 每筆check的`result`欄為`pass`（非`passed`），含`waiting`、`expected_ref`等Runtime §2.3欄位；AX-09為`not_applicable`，無固定GPU型號數量、無md編號。檔案頂層另有獨立欄位`overall_readiness: "passed"`——**這是AcceptanceResult物件層級的彙總readiness欄位，不是Job的`job_state`**；兩者enum與值域不同，本輪未混用、未變更任一值域。(2) fence-active.json現為`holder_job_id`、`status: "held"`（非`holder_worker_id`／`active`）。(3) IDEMPOTENCY-CONTRACT.md §6 Phase 2舊描述已由§4 C1～C8切點表取代，詳見F004同步校正。(4) retention 90天／tombstone 30分鐘已由W02-P009取代為policy reference提供數值，`90天/30分钟不是默認政策`；Q-11仍`open`，無新預設數值。以上修正provenance見W-02/VALIDATION-REPORT.md §3「主agent額外修正」；現行W-02候選內容含此修正，不作「僅由W-02 worker獨立完成」或「從未經主agent處理」的歸因聲明。**本finding維持open，不升級為closed**：以上只是文字層已過時部分的核對確認；**AX-01～AX-12與Runtime §2.3欄位完整性仍未驗證**（不存在AX-14，不新增ID）；ControlDomain資格授權真實性、idempotency衝突reason註冊、fence release R1～R5完整性亦未關閉；本輪未執行任何validator、mock、shell或網路。 |
| 建議diff（proposal，未套用） | 由W-02自行修正（W-01不編輯W-02）；W-01在DECISION-PROPOSALS §3列為WD-01～WD-12承接依賴。 |
| owner角色 | API／資料契約Owner |
| due gate | M0 |
| 狀態 | open |
| 驗證方法（未執行） | W-02 fixture對baseline enum離線比對；W-01下一輪review。 |

## W01-F012 awaiting_approval reservation／fence等待無timer

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | low／M2 |
| 引用 | OPERATIONS-AND-STATES.md §4 awaiting_approval（不把等待批准長期當硬體已鎖住）；RUNTIME-CONTRACTS.md §3.2（queue_wait有、awaiting_approval無）；Q-05（持有fence等待時限） |
| 觸發情境（合成） | `job-syn-41`在awaiting_approval持reservation數日，阻擋同域其他維護。 |
| Expected | reservation有版本化等待時限與到期動作（blocked，因未派工）。 |
| Current | timer表無對應key。 |
| 建議diff（proposal，未套用） | Q-05決定是否新增timer key（例如`approval_wait`，候選名）；W-01不提數值。 |
| owner角色 | 變更治理Owner（Q-05） |
| due gate | M2 |
| 狀態 | open |
| 驗證方法（未執行） | 後續T-31類timer測試延伸（未執行）。 |

## W01-F013 MVP §10.1 M0出口「有owner」比登錄表寬鬆

| 欄位 | 內容 |
| --- | --- |
| severity / blocks_gate | low／M0 |
| 引用 | MVP-SPEC.md §10.1 M0列（待決事項有owner）；M0-DECISION-REGISTER.md §2（只填角色／TBD不滿足Owner指派）、§6 |
| 觸發情境 | 有人以登錄表已預填「建議責任角色」宣稱M0出口已滿足。 |
| Expected | M0出口以登錄表§2為準：每個Q有已接受責任的實際Owner或明示團隊。 |
| Current | 登錄表已較嚴格，但MVP §10.1未引用；目前Q-01～Q-15實際Owner全為TBD，**M0出口條件未滿足**。 |
| 建議diff（proposal，未套用） | MVP §10.1 M0出口補「依M0決策登錄§2」。 |
| owner角色 | 產品／平台協作召集人 |
| due gate | M0 |
| 狀態 | open |
| 驗證方法（未執行） | 文件交叉比對。 |
