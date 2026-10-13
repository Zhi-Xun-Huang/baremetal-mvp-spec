# W-01 契約／安全審查報告

文件版本：`0.3.0-draft（第三輪候選，待主agent／召集人驗收）`｜規格基準：`baremetal-mvp-spec v0.2.0-draft`｜日期：2026-10-12。

起草：受人類派工的委派模型worker（drafting assignee）；Accountable Owner／reviewer／核准人：TBD。本檔是待驗收候選，**不是M0 sign-off、不是production-qualified或lab資格聲明**；CLI正常結束也不代表驗收。

## 1. 審查基準與輸入

工具執行情況：本輪只用檔案讀取／搜尋工具；**未執行shell、hash計算、validator、mock、integration或lab測試**，故所有digest記`not_calculated`。外部官方連結未取用。

| 檔案 | 檔頭版本 | 讀取範圍 | digest |
| --- | --- | --- | --- |
| MVP-SPEC.md | 0.2.0-draft | 全文 | not_calculated |
| OPERATIONS-AND-STATES.md | 0.2.0-draft | 全文 | not_calculated |
| ARCHITECTURE.md | 0.2.0-draft | 全文 | not_calculated |
| RUNTIME-CONTRACTS.md | 0.2.0-draft | 全文 | not_calculated |
| GLOSSARY.md | 0.2.0-draft | 全文 | not_calculated |
| TRACEABILITY.md | 0.2.0-draft | 全文 | not_calculated |
| COWORK-HANDOFF.md | 0.2.0-draft | 全文 | not_calculated |
| M0-DECISION-REGISTER.md | 0.1.0-draft（基準0.2.0-draft） | 全文 | not_calculated |
| work-packages/W-01-REVIEW-TASK.md、W-02-CONTRACT-TASK.md | 0.1.0-draft | 全文 | not_calculated |
| README.md、CHANGELOG.md | — | 只搜尋相關行（部分） | not_calculated |
| W-02：API-CONTRACT、DATA-MODEL、ERROR-CONTRACT、IDEMPOTENCY-CONTRACT、VALIDATION-REPORT、fixtures/README、fixtures/ax-checks-result-pass.json、fixtures/fence-active.json | W-02草稿 | 全文（唯讀） | not_calculated |
| W-02：openapi.draft.yaml及其餘8個fixture | — | **not_reviewed** | not_calculated |

## 2. 審查方法與結果定義

審查種類：**DR**＝逐條讀source、核對語義與安全底線；**XR**＝跨文件一致性比對；**TR**＝追溯矩陣雙向比對（T↔AC、Gate↔T）；**SC**＝合成情境推演（見[THREAT-MODEL](THREAT-MODEL.md)）。

文件審查結果：`consistent`＝本輪以上述方式審過、文件層未發現問題（**不代表已實作或已測試**）；`finding`＝有缺口，見finding ref；`not_reviewed`＝本輪未實際審查。

驗證狀態與審查結果分開：所有T、AX、AL、timer在本輪的驗證狀態都是`not_tested`（mock／integration／lab皆未執行）。`not_tested`不等於`not_reviewed`。

## 3. 結論

**`changes_required`**。依據：blocker W01-F003（fence release證據）、W01-F004（prepared／sending與DBrestore）未關閉；high W01-F001/F002/F005/F006/F011未關閉。W-01與W-02草稿都維持changes_required，直到驗收項目有證據。

能力停用（直到對應finding關閉並經review）：所有lab mutation（F003/F004，M2前）；單一父job跨approval gate持fence（F006）；未驗證共享控制域mutation（F001，baseline既有規則）；production自動SSH放行（Q-07）；以JSON policy作量產授權（Q-06）。

## 4. 分階段限制

| 階段 | 範圍 | 本輪判定／限制 |
| --- | --- | --- |
| M0 合約／安全規格 | review、operation IDs、state／roles／gates定稿、mock snapshots | **出口未滿足**：Q-01～Q-15實際Owner全為TBD（登錄表§2只填角色不算）；W-01/W-02仍changes_required；F005/F006/F007/F009/F010/F011/F013需在M0處理或明示停用。W-01不填Owner、不核准Q |
| M1 唯讀平台 | assets／inventory／images／history／KVM入口 | 不呼叫mutation；F002（secret／allowlist）須在真實資料接入前關閉（Q-02）；host enrollment只設計（Runtime §5） |
| M2 受控單階段任務（授權lab） | plan／approval／job／fence／audit、inspect與單階段mutation | 需AC-16～AC-21與fault tests（mock／integration）通過＋操作者逐次授權；F003/F004必須關閉；只啟用已驗證單節點控制域 |
| M3 單機全流程lab | qualified erase、RAID、deploy、acceptance、恢復 | lab政策（Q-04）明示；SSH驗收只用Runtime §2.2人工host-key enrollment；父workflow依F006決定，未決前逐操作串接；BMC workaround標示 |
| M4 擴展 | NetBox、Ansible、batch、GB300／共享域 | 各自資格；共享域mutation需Q-09資格（F001） |
| lab資格 | 特定實驗機／版本的驗證結果 | 術語`lab_validated`／`lab_qualified`未統一（F007、Q-04）；lab結果不得顯示為production |
| production | 量產 | 下列**未決，留proposal**：production host信任根（Q-07，主機安全Owner）、purge／合規要求與保存年限（Q-04，資料安全／合規Owner）、可信agent execution grant（Q-06，安全架構Owner）、保留數字（Q-11，維運資料治理Owner）；門檻依登錄表§3。W-01不把TPM或獨立purge認證寫成既定條件 |

## 5. 逐ID review coverage

### 5.1 決策原則 D-01～D-12（來源：COWORK-HANDOFF.md §2）

| ID | 交叉來源 | 種類 | 結果 | finding |
| --- | --- | --- | --- | --- |
| D-01 | MVP §4；OPS §1 | DR,XR | consistent | — |
| D-02 | OPS §1；GLOSSARY §2 | DR,XR | consistent | — |
| D-03 | OPS §2；AC-02；T-02 | DR,XR | consistent | — |
| D-04 | OPS §2、OP-05/09/10；GLOSSARY §1 | DR,XR | consistent | — |
| D-05 | MVP §5.2(5)(7)；Runtime §3.4；AC-03 | DR,XR | finding | F006、F010 |
| D-06 | ARCH §3.2；MVP §8 | DR,XR | finding | F004、F010 |
| D-07 | ARCH §3；OPS §4.2 | DR,XR | finding | F003 |
| D-08 | MVP §5.3；OPS §7；Runtime §3.4 | DR,XR | consistent | — |
| D-09 | MVP §5.4；Runtime §1.2 | DR,XR | finding | F002 |
| D-10 | MVP §5.1、§7；登錄表§2 | DR,XR | finding | F007 |
| D-11 | Runtime §2.2、AX-02；AC-15 | DR,XR | consistent | — |
| D-12 | MVP §1.3；T-25 | DR,XR | finding | F001（baseline有唯讀規則；W-02承接缺口） |

### 5.2 操作 OP-01～OP-19（來源：OPERATIONS-AND-STATES.md §3.2）

欄位為逐項檢查：輸入／起點、授權、影響、完成證據、恢復路徑；「ok」＝文件有定義。

| ID | 輸入／起點 | 授權 | 影響 | 完成證據 | 恢復 | 種類 | 結果 | finding |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| OP-01 asset_register | ok（唯一性） | ok（G-02） | ok | ok | ok | DR | consistent | — |
| OP-02 node_manage | ok | ok | ok | ok | ok | DR | consistent | F001（域資格欄） |
| OP-03 inventory_inspect | ok | ok | ok（中斷電源） | ok | ok | DR,XR | consistent | — |
| OP-04 native_erase | ok | ok（Runtime §3.4單次消耗） | ok | ok（G-08） | 依賴fence／intent規則 | DR,XR,SC | finding | F003、F004 |
| OP-05 raid_build | ok | ok | ok | ok | ok | DR | consistent | — |
| OP-06 node_provide | ok | ok | ok（automated_clean） | ok | ok | DR | consistent | — |
| OP-07 vif_bind | ok | ok | ok | ok | ok（404先核scope） | DR | consistent | — |
| OP-08 os_deploy | secret輸入規則不足 | ok | ok | ok | ok | DR,XR | finding | F002 |
| OP-09 os_reinstall | secret輸入規則不足 | ok | ok | ok | ok | DR | finding | F002 |
| OP-10 deployment_release | ok | ok | ok | ok（不是erase證據） | ok | DR | consistent | — |
| OP-11 power_on | 「hardware idle」需G-11補足 | ok | ok | ok | ok | DR,XR | finding | F003 |
| OP-12 power_off_graceful | ok | ok | ok | ok | ok | DR | consistent | — |
| OP-13 reboot_graceful | ok | ok | ok | ok | ok | DR | consistent | — |
| OP-14 power_force | ok | ok（新核准） | 共享域需資格欄 | ok | ok | DR,SC | finding | F001 |
| OP-15 failure_reconcile | ok | ok | ok | ok | 結論後狀態出口不完整 | DR,XR | finding | F005 |
| OP-16 maintenance_set | ok | ok | ok | ok | ok | DR | consistent | — |
| OP-17 maintenance_clear | ok | ok | ok | ok | release證據不足 | DR,XR | finding | F003 |
| OP-18 failure_manage | ok | ok | ok | ok | §5.3 idle措辭 | DR,XR | finding | F003、F005 |
| OP-19 acceptance_check | ok | ok | ok | ok（AX） | ok | DR,XR | consistent | F011（W-02 fixture偏離，非baseline） |

未列OP：§3.3暫不啟用表已審（DR，consistent）；未提出新增開機／adopt／cleanup捷徑。

### 5.3 Gates G-01～G-11（來源：OPERATIONS-AND-STATES.md §3.1；TRACEABILITY.md §1）

| ID | 種類 | 結果 | finding | 註記 |
| --- | --- | --- | --- | --- |
| G-01 Identity | DR,XR,TR | finding | F001 | 共享域成員需schema承接 |
| G-02 Authority | DR,XR | finding | F002、F006 | secret_ref授權；父workflow approval |
| G-03 Lock | DR,XR,TR | finding | F003、F004 | |
| G-04 State | DR,XR | consistent | — | failure非null target說明完整 |
| G-05 Inputs | DR,XR | finding | F002 | allowlist |
| G-06 Inventory | DR,XR | consistent | — | |
| G-07 MediaSafe | DR,XR,TR | consistent | — | 分段要求與TRACE §1註一致 |
| G-08 EraseProof | DR,XR,TR | consistent | — | 完成門檻非開始門檻 |
| G-09 Deployment | DR,XR | consistent | — | |
| G-10 Acceptance | DR,XR | consistent | — | |
| G-11 Reconcile | DR,XR,TR | finding | F003、F004、F005 | |

Gate↔T檢查（TR）：T-13、T-27、T-28、T-39不在§1 Gate矩陣，但分別由AC-01或§2橫向契約覆蓋，判consistent。

### 5.4 AC-01～AC-21（來源：MVP-SPEC.md §10.2；反向索引TRACEABILITY.md §3）

| ID | 種類 | 結果 | finding |
| --- | --- | --- | --- |
| AC-01 | DR,TR | consistent | — |
| AC-02 | DR,TR | consistent | — |
| AC-03 | DR,TR | consistent | — |
| AC-04 | DR,TR | consistent | — |
| AC-05 | DR,TR | consistent | — |
| AC-06 | DR,TR | consistent | F002（輸入面） |
| AC-07 | DR,TR | consistent | — |
| AC-08 | DR,TR | finding | F005（原失敗不覆寫的出口） |
| AC-09 | DR,TR | finding | F004 |
| AC-10 | DR,TR | finding | F001 |
| AC-11 | DR,TR | consistent | — |
| AC-12 | DR,TR | finding | F002、F009 |
| AC-13 | DR,TR | consistent | — |
| AC-14 | DR,TR | consistent | — |
| AC-15 | DR,TR | consistent | — |
| AC-16 | DR,TR | consistent | — |
| AC-17 | DR,TR | consistent | F011（W-02 fixture） |
| AC-18 | DR,TR | consistent | F012（低） |
| AC-19 | DR,TR | finding | F003、F004、F008 |
| AC-20 | DR,TR | finding | F004（上游重試） |
| AC-21 | DR,TR | consistent | — |

### 5.5 T-01～T-44（來源：COWORK-HANDOFF.md §4；TR對照TRACEABILITY.md §3）

全部`驗證狀態=not_tested`。「TR」欄＝T所列AC在§3反向索引中是否也列該T。

| ID | TR | 種類 | 結果 | finding |
| --- | --- | --- | --- | --- |
| T-01 | 一致 | DR,TR | consistent | — |
| T-02 | 一致 | DR,TR | consistent | — |
| T-03 | 一致 | DR,TR | consistent | — |
| T-04 | 一致 | DR,TR | consistent | — |
| T-05 | 一致 | DR,TR | consistent | — |
| T-06 | 一致 | DR,TR | consistent | — |
| T-07 | 一致 | DR,TR | finding | F010 |
| T-08 | 一致 | DR,TR | consistent | — |
| T-09 | 一致 | DR,TR | consistent | — |
| T-10 | 一致 | DR,TR | consistent | — |
| T-11 | 一致 | DR,TR | consistent | — |
| T-12 | 一致 | DR,TR | consistent | — |
| T-13 | 一致 | DR,TR | consistent | — |
| T-14 | 一致 | DR,TR | consistent | — |
| T-15 | 一致 | DR,TR | consistent | — |
| T-16 | 一致 | DR,TR | consistent | — |
| T-17 | 一致 | DR,TR | consistent | — |
| T-18 | 一致 | DR,TR | consistent | — |
| T-19 | 一致 | DR,TR | consistent | — |
| T-20 | 一致 | DR,TR,SC | finding | F002 |
| T-21 | 一致 | DR,TR | consistent | — |
| T-22 | 一致 | DR,TR | consistent | — |
| T-23 | 一致 | DR,TR | consistent | — |
| T-24 | 一致 | DR,TR | consistent | — |
| T-25 | 一致 | DR,TR,SC | finding | F001 |
| T-26 | 一致 | DR,TR | consistent | — |
| T-27 | 一致 | DR,TR | consistent | — |
| T-28 | 一致 | DR,TR | consistent | — |
| T-29 | 一致 | DR,TR,SC | finding | F004（切點0／1／最多1） |
| T-30 | 一致 | DR,TR,SC | finding | F003、F004 |
| T-31 | 一致 | DR,TR | consistent | — |
| T-32 | 一致 | DR,TR | consistent | — |
| T-33 | 一致 | DR,TR | consistent | — |
| T-34 | 一致 | DR,TR | consistent | — |
| T-35 | 一致 | DR,TR | consistent | — |
| T-36 | 一致 | DR,TR | consistent | F011（W-02 fixture） |
| T-37 | 一致 | DR,TR | consistent | — |
| T-38 | **AC-19不一致** | DR,TR | finding | F008 |
| T-39 | 一致 | DR,TR | consistent | — |
| T-40 | 一致 | DR,TR | consistent | — |
| T-41 | 一致 | DR,TR | consistent | — |
| T-42 | 一致 | DR,TR | consistent | — |
| T-43 | 一致 | DR,TR,SC | finding | F004（上游重試量測） |
| T-44 | 一致 | DR,TR,SC | finding | F004 |

### 5.6 AX-01～AX-12（恢復baseline原名稱／含義；來源：RUNTIME-CONTRACTS.md §2.3）

結果enum依baseline：`pass/fail/unknown/stale/not_applicable`＋`waiting`旗標（RAID resync＝`unknown＋waiting=true＋STORAGE_SYNC_PENDING`）。必選／可選與期待值一律來自frozen AcceptanceProfile（`expected_ref`），不固定GPU數量或型號，不硬編md編號。上一版W-01的AX表名稱／含義錯置，本版撤回。

| ID | baseline名稱 | 必選條件（摘要） | 種類 | 結果 | finding |
| --- | --- | --- | --- | --- | --- |
| AX-01 | Identity/Generation | 全profile必選 | DR,XR | consistent | — |
| AX-02 | Image/Recipe | 全profile必選；OS marker只是佐證 | DR,XR | consistent | — |
| AX-03 | OS/Boot | 必選 | DR | consistent | — |
| AX-04 | CloudInit | 有cloud-init的profile必選 | DR | consistent | — |
| AX-05 | Host/Access | 必選 | DR | consistent | — |
| AX-06 | Network | 必選；不固定介面名 | DR | consistent | — |
| AX-07 | Mount/Layout | 必選；MAX用資格容差 | DR,XR（AC-05） | consistent | — |
| AX-08 | RAID | 有software RAID的profile必選；pending＝waiting | DR,XR | consistent | — |
| AX-09 | NVIDIA | driver_ready必選；GPU count期待值來自profile；pure_os可frozen N/A | DR | consistent | F011（W-02固定數量） |
| AX-10 | DOCA/RDMA | 有DOCA的profile必選；fabric_required才要求Active | DR | consistent | — |
| AX-11 | Security/Runtime | 必選；不停用安全機制 | DR | consistent | — |
| AX-12 | Time/Freshness | 必選；TTL種子5分鐘 | DR | consistent | — |

輸出欄位（check_id…source_clock_quality）、1 MiB／depth 16種子、transport錯誤＝unknown的規則：DR，consistent。

### 5.7 AL-01～AL-10（恢復baseline原名稱；來源：RUNTIME-CONTRACTS.md §1.4）

| ID | baseline名稱 | 種類 | 結果 | finding |
| --- | --- | --- | --- | --- |
| AL-01 | UnknownSubmission | DR,XR | consistent | F004（相關） |
| AL-02 | DispatcherLostWithFence | DR,XR（timer worker_lease 60s一致） | consistent | F003（相關） |
| AL-03 | ExternalDrift | DR | consistent | — |
| AL-04 | EraseIncomplete | DR | consistent | — |
| AL-05 | DeadlineExceeded | DR | consistent | — |
| AL-06 | EvidencePersistenceFailure | DR | consistent | — |
| AL-07 | ReconcilerUnavailable | DR | consistent | — |
| AL-08 | TelemetryUnavailable | DR | consistent | — |
| AL-09 | AgentObservationLost | DR,XR（agent_observation_gap） | consistent | — |
| AL-10 | BootFailedAfterWrite | DR,XR（BOOT_FAILED_AFTER_WRITE） | consistent | — |

上一版W-01的AL表名稱錯置（如「Hardware Erase Timeout」「BMC Unreachable」），本版撤回。W-02 fixtures/README把AL-09關聯到domain busy，屬錯置（F011）。

### 5.8 Timers（來源：RUNTIME-CONTRACTS.md §3.2/§3.3）

| Timer key | 種類 | 結果 | finding／依賴 |
| --- | --- | --- | --- |
| queue_wait | DR | consistent | — |
| approval_validity | DR,XR | consistent | Q-05（無通用值） |
| http_connect / http_total | DR,XR | consistent | F004（mutation不重送） |
| worker_lease / renew_interval | DR,XR | consistent | F003（lease不放行） |
| ipa_online | DR | consistent | — |
| inventory_observation | DR | consistent | — |
| raid_build_observation | DR | consistent | — |
| deploy_observation | DR | consistent | — |
| native_erase_operation | DR | consistent | Q-14 |
| native_erase_device | DR | consistent | Q-14（缺值即阻擋） |
| phase_execution | DR | consistent | — |
| agent_observation_gap | DR,XR（AL-09） | consistent | — |
| graceful_power | DR,XR（AC-11） | consistent | — |
| power_on_observation | DR | consistent | — |
| os_boot_ready | DR | consistent | — |
| collector_session | DR,XR（Runtime §2.1 300s） | consistent | Q-14 |
| acceptance_observation | DR | consistent | — |
| raid_sync_wait | DR | consistent | Q-14 |
| active_reconcile_window | DR,XR（OPS §4.3） | consistent | F005（出口） |
| （缺）awaiting_approval reservation | DR | finding | F012 |

### 5.9 Reason codes與共同enum（來源：OPERATIONS-AND-STATES.md §1/§4/§4.1/§6；Runtime §1.2/§2.3；ARCH §3.1；MVP §7）

| 項目 | 種類 | 結果 | finding |
| --- | --- | --- | --- |
| §6的24個reason（IDENTITY_MISMATCH … DEADLINE_EXCEEDED）逐碼讀過 | DR | consistent（語義） | — |
| registry缺idempotency衝突／authn／authz／schema／secret拒絕 | DR,XR | finding | F009 |
| step reason `skipped_by_request`未列入§6 registry | DR,XR | finding | F009 |
| job_state 10值 | DR,XR | finding | F005、F006 |
| step result `not_started/running/succeeded/failed/unknown/skipped` | DR | consistent | F005（與reconciling對應未定） |
| check result 5值＋waiting | DR,XR | consistent | F011（W-02用`passed`） |
| readiness 6值、health 4值 | DR,XR | consistent | — |
| DispatchIntent `prepared/sending/acknowledged/rejected/outcome_unknown` | DR,XR | finding | F004 |
| ResourceFence `held/quarantined/released` | DR,XR | consistent | F011（W-02用`active`） |
| Qualification `lab_validated` vs `lab_qualified` | XR | finding | F007 |
| event types（16＋optional OS_BOOT_SIGNAL_RECEIVED） | DR | consistent | — |

### 5.10 not_reviewed清單

- 外部官方文件內容（Ironic、OpenSSH、PostgreSQL、Prometheus、RFC 9457）：not_reviewed（未連網）。
- 歷史lab證據／使用者截圖：未提供，not_reviewed。
- W-02 openapi.draft.yaml與8個未讀fixture：not_reviewed。
- NetBox欄位映射細節（Q-03）：not_reviewed。

## 6. 本輪修正（相對上一版W-01）

- F001改為W-02承接缺口，撤回「baseline未規定未知共享域唯讀」；分M0文件／M2能力／M4共享域。
- F002改為backend allowlist／secret_ref／授權與遮罩，撤回「UI強制過濾」。
- F003改為跨operation的R1～R5證據；撤回「撤銷憑證即保證」與「人工對帳為必要充分條件」；正常完成不要求reset／全域撤權。
- 新增F004～F013；AX／AL表恢復baseline原名稱；移除固定GPU數量要求。
- 移除「production必須TPM／CA、獨立purge認證、全量產Q核准」的既定寫法，改為proposal＋Owner角色。
- 撤回「Job和Step Schema必須包含idempotency_key」；不採「所有下一phase都要新批准」的擴大解讀（W01-P003）。
- 勾選式「[x]通過」改為逐ID結果表，含finding與not_reviewed。

## 7. 未執行證據與剩餘風險

1. T-01～T-44、AX、AL、timers：全部not_tested；本報告只做文件審查。
2. 平台DB與Ironic／Redfish不可能有跨系統原子交易；平台不重送不等於全鏈路exactly-once（F004、TB4）。
3. 上游retry／dedup實際行為無證據（Q-15、T-43）。
4. Q-12/LAB網路artifact不存在；Q-01～Q-15全部open、Owner TBD。
5. W-02草稿有多處偏離（F011），W-01不能代為修改。
6. 外部mutation：**none**。未連線OpenStack／BMC／SSH／IPA，未讀取憑證、OpenRC、driver_info或ConfigDrive，未安裝或部署任何東西。

## 8. 主 agent 文件接收核對（2026-10-12）

已核對候選差異及來源漂移，僅納入m0-review候選；不接受Q或能力資格。修正blocked release不能只依R4、fixture未讀數量及外部CLI情境措辭。文件表中12 D／19 OP／11 G／21 AC／44 T／12 AX／10 AL均有條目；這是文件覆蓋，不是功能測試。

主agent以離線程式再次核對T↔AC，確認只有T-38↔AC-19反向缺漏（F008），sharedbaseline未修改。下表是主agent計算的基準檔案bytes SHA256；§1的not_calculated仍描述worker當時未計算，兩者不混用。

| 基準檔案 | SHA256 |
| --- | --- |
| ARCHITECTURE.md | 4c95901414a3f316d479bc104e4f74de4ea81db3fe114d07e55d4b90776bbec4 |
| CHANGELOG.md | 1a47a3ddddde03c55bfb06e294166674323ae592d899d741682d1938fea2e94a |
| COWORK-HANDOFF.md | ca6cabf1ec0be83c04ee8c3ffb51e517270ba2c26dea3cd50e26f53a1494824f |
| GLOSSARY.md | e3700a17e5efc2691854d8f989d7f1bace420af2787c956afab9ed1de43db217 |
| M0-DECISION-REGISTER.md | 82989aeaf67381e2675a1b550fbd9f01107d8abc6ecc551af4c9213e3ea81389 |
| MVP-SPEC.md | 87470c15707b5c45a488050e6bb5f7c9882ea9587a388297d531015e7c4f242c |
| OPERATIONS-AND-STATES.md | a39d64308069393ddfc1892df15078b64930e24a6f36d5383e24824114b57df0 |
| README.md | 76163e7685f9fc1fdfb141217e5f69031936a22d63bd2cdcf23d56f5e4bad539 |
| RUNTIME-CONTRACTS.md | 6b02a060f55d555edb26c6194570b99d88386e704a6aa9513cae9383cfce0cfa |
| TRACEABILITY.md | e8cae8768e08a2eee24b9065606bda60c4c1398e03f55df183b3ae3deb2d9671 |

W-02本輪另有新候選與主agent補正，狀態及實際schema檢查見../W-02/VALIDATION-REPORT.md。原F001～F013仍open，需owner/契約review，不能把此接收紀錄當M0 sign-off。

## 9. 第二輪 edit 的主 agent 接收核對（2026-10-12）

Claude cowork job `2cce0625e997` 完成指定兩檔候選：DECISION-PROPOSALS.md、OWNER-DECISION-PACKET.md。cowork_result 的越界修改與source drift均為0；主agent逐檔核對dispatch baseline與當前來源後，才納入候選，非自動合併或Owner接受。

主agent修正：安全停止不能自動推定operation failed；登錄表not_started是舊草案當時記錄，不能證明現在沒有持久資料或不需migration；W-02目前Approval模型不是舊版1..1 Job。四組決策選項皆proposed，Q仍open，F005/F006/F007未關閉。

FINDINGS.md的Current欄保留前次審查時點：F011的90天／30分鐘、passed／active等W-02候選問題已有局部修正，不能當作新候選仍未改；目前剩餘限制依W-02/VALIDATION-REPORT.md與PROPOSALS.md。F005原方案A較寬（含awaiting_operator），新版packet另列僅running的窄邊候選；尚未選定，不默改原finding或共同狀態表。

建議下一輪先由Owner審Q05-CX/PW與Q04-ENUM/PURGE，再提交明確版本化baseline diff。未核准前只做離線候選，父job跨approval持fence能力維持停用。新packet的閱讀／no-shell敘述描述worker當時；主agent另外執行的離線檢查與hash見W-02報告。無mock/runtime/實機驗證、無Q接受或M0 sign-off。

## 10. 第三輪有界文檔同步校正（2026-10-13）

本節接續§8／§9，記錄一次**有界文檔修正批次**：只核對並更正FINDINGS.md F004／F005／F011與DECISION-PROPOSALS.md Q-11列中已過時的W-02草稿描述，**不是**新一輪完整W-01安全review。§1～§9歷史文字不改寫，本節只新增說明。

**本輪實際重讀**：FINDINGS.md、DECISION-PROPOSALS.md、OWNER-DECISION-PACKET.md（全文）；ARCHITECTURE.md §4；W-02 IDEMPOTENCY-CONTRACT.md §1/§4；W-02 PROPOSALS.md；W-02 VALIDATION-REPORT.md §3/§8；RUNTIME-CONTRACTS.md §1.4/§2.3；W-02 fixtures/README.md、fixtures/ax-checks-result-pass.json（全檔）、fixtures/fence-active.json（全檔）。只用檔案讀取工具，**未執行shell、validator、mock、integration或lab**；未連線OpenStack/BMC/SSH；未安裝任何套件；只編輯m0-review/W-01下FINDINGS.md、DECISION-PROPOSALS.md、本檔三個檔案。

**更正內容**：(1) FINDINGS.md F004、F005、F011的「Current」／「建議diff」欄**原文逐字保留**，標為歷史描述；各加一列獨立的「2026-10-13同步校正」標註說明現況，不整段改寫、不假裝改寫處下方存在另一段原不存在的描述。(2) F011校正中不新增`AX-14`（baseline僅有AX-01～AX-12），改用「AX-01～AX-12與Runtime §2.3欄位完整性仍未驗證」的措辭。(3) 明確區分fixtures/ax-checks-result-pass.json頂層的`overall_readiness`欄（**AcceptanceResult物件層級的彙總readiness欄位**）與Job的`job_state`；兩者enum與值域不同，本輪未變更任一值域、未混用。(4) F004校正中引用ARCHITECTURE.md §4已有的通用DB備份回復quarantine規則，澄清缺口是baseline尚未針對`prepared`狀態intent在restore窗口的污染／首次送出規則給出明文，而非ARCH §4缺乏通用restore quarantine行為。(5) 90天／30分鐘、`passed`／`holder_worker_id`／`active`等舊描述的更正，provenance統一指向W-02/VALIDATION-REPORT.md §3「主agent額外修正」，不做「僅由W-02 worker獨立完成」或「從未經主agent處理」的歸因聲明。

**未變動事項**：F004／F005／F011狀態維持`open`，不升級為closed；FINDINGS.md原13個finding的count、ID與既有enum皆未變；OWNER-DECISION-PACKET.md所列Q05-CX／PW、Q04-ENUM／PURGE選項仍全部未決，本輪未新增、未刪除、未代Owner選定任一方案；未新增job_state或其他enum的轉移；未宣稱任何tools執行、mock、integration、lab或M0 sign-off。W-02與shared baseline本輪未被編輯。外部mutation：**none**。

