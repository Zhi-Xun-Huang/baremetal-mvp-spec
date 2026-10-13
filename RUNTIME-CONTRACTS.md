# P0 執行契約：可觀測性、OS 驗收、逾時與 IPA 維護

版本：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。提議工程契約；數值是 lab 配置種子，不是已設定的實機值或量產保證。

本文件補足 FR-09/10/11 與 OP-19；不改 Ironic 狀態語義。Fence 的實作／限制見[架構](ARCHITECTURE.md)，驗收追溯見[矩陣](TRACEABILITY.md)。

## 1. Observability（可觀測性）

### 1.1 三類資料不能互相冒充

| 資料 | 用途 | 是否能單獨放行 |
| --- | --- | --- |
| Durable job／audit events＋可信 artifacts | 保存提交／結果／對帳證據、故障重建時間線 | 仍須滿足 gates；COMPLETED 字串不能單獨當證據 |
| Structured operational logs | 除錯、搜尋、來源關聯、adapter 錯誤 | 否；普通 log 可延遲／遺失，不能代替 durable intent |
| Metrics／alerts | 聚合趨勢、停滯與異常通知、服務健康 | 否；counter 增加或告警解除不等於擦除成功／可以釋放 fence |

原 spec 已有 verbose、timeline、heartbeat、audit；本版補的是監控／事件契約，不是宣稱原本完全沒有觀察能力。Metrics 不等於 M2 的全部驗收證據，M2 必須同時驗 DB/fence、外部模擬器提交次數、artifact 和通知結果。

### 1.2 Structured event 最小 schema

必要欄位：`schema_version, event_id, event_type, severity, component, received_at_utc, source_observed_at, source_clock_quality, duration_ms, operation_id, job_id, step_id, deployment_generation, node_id, control_domain_id, plan_digest, correlation_id, external_request_id, state_before, state_after, reason_code, submission_phase, artifact_ref`。

不適用值使用 null，不虛构來源時間／上游 request ID。durable events 另有每 job 遞增 `event_seq`；來源時間不作唯一排序。secret／raw cloud-config／OpenRC／password／完整 driver_info 不可進一般 event/log；raw artifacts 依分類加密限權。

固定核心事件種類：`JOB_STATE_CHANGED, GATE_BLOCKED, DISPATCH_INTENT_SAVED, DISPATCH_ACKNOWLEDGED, SUBMISSION_OUTCOME_UNKNOWN, PHASE_STARTED, PHASE_COMPLETED, HEARTBEAT_RECEIVED, DEADLINE_EXCEEDED, EXTERNAL_STATE_DRIFT, RECONCILIATION_DECISION, FENCE_QUARANTINED, FENCE_RELEASED, ACCEPTANCE_RESULT, ARTIFACT_PERSISTENCE_FAILED, TELEMETRY_DEGRADED`。啟用optional phone-home時另允許 `OS_BOOT_SIGNAL_RECEIVED`，不是必填成功事件。可新增需 schema review，不以自由文字取代 reason_code。

控制事件與狀態更新在同一 durable transaction 中記錄；artifact 先確認受保護存放及 digest，再引用。Operational log／告警透過 durable event outbox 補送，採至少一次投遞、event_id 去重，不宣稱通知 exactly-once。

日誌 UTF-8 JSON、大小／深度限制、HTML escape、欄位 allowlist；adapter 的非結構化 stdout 先遮罩並放 raw artifact，不能直接拼進 web HTML。IPA tty1 verbose 是人看用摘要，可映射成 phase event；不能只抓 tty 字串推斷逐碟可信完成。

### 1.3 P0 metrics

| Metric | 類型／允許的低基數 labels | 用途 |
| --- | --- | --- |
| `aidc_jobs_current` | gauge：operation、state | queued／running／reconciling／awaiting_operator 數量 |
| `aidc_jobs_completed_total` | counter：operation、outcome | 累計結果；不將人工恢復改成原成功 |
| `aidc_step_duration_seconds` | histogram：operation、step、outcome | 階段耗時；未結束階段由 current age 觀察 |
| `aidc_oldest_active_step_age_seconds` | gauge：operation、step | 同類最老階段 elapsed；不使用 job label |
| `aidc_fences_current` | gauge：status | held／quarantined 數量 |
| `aidc_unknown_submission_outcomes_current` | gauge：operation | 未確定提交結果數量 |
| `aidc_reconciliation_pending` | gauge：reason_class | 待對帳／人工隔離數量 |
| `aidc_external_drift_events_total` | counter：source、reason_class | 外部偏移次數 |
| `aidc_adapter_requests_total` | counter：adapter、action、response_class | GET／mutation 數與失敗類型 |
| `aidc_adapter_request_duration_seconds` | histogram：adapter、action | API 觀察／提交延遲 |
| `aidc_acceptance_results_total` | counter：profile_class、check_id、result | 固定 AX checks 結果 |
| `aidc_artifact_persistence_failures_total` | counter：kind | durable 證據保存失敗 |
| `aidc_observation_gaps_current` | gauge：source_class | stale／缺報告對象聚合數 |
| `aidc_component_last_success_timestamp_seconds` | gauge：component、loop | dispatcher/reconciler/collector/outbox 的健康 |
| `aidc_telemetry_delivery_failures_total` | counter：channel | log／告警輸送失敗 |

Labels 只允許固定 enums／有限 profile_class；禁止 job/node/domain UUID、WWN、serial、IP、user、image UUID、完整 URL、任意錯誤文字、trace ID。高基數關聯放受控 events／logs。Metrics 若由 DB 匯出，每次 scrape 以 durable 狀態重建 gauges，不以程序記憶體臆測已空閒。依[Prometheus 命名／基數指引](https://prometheus.io/docs/practices/naming/)制定 series 預算；部署數量與 scrape interval 另由容量測試決定。

### 1.4 必要 alerts／runbooks

| Alert ID | 條件／lab 種子 | 必要處理 |
| --- | --- | --- |
| AL-01 UnknownSubmission | 當次 unknown mutation intent，立即建立 durable incident | 禁止重送／釋放；連到 job、domain、對帳 runbook |
| AL-02 DispatcherLostWithFence | lease 60s 未續且有 held fence | 停新提交，核對舊 sender；不啟用第二 sender |
| AL-03 ExternalDrift | 當次可信 observation 偏離 plan | 停後續，保存來源，不自動 reset |
| AL-04 EraseIncomplete | partial／unknown／資格變動 | 隔離，禁止 RAID/release；不依「clean已結束」解除 |
| AL-05 DeadlineExceeded | 已保存 deadline 到期 | 依 §3 對帳；soft power 不轉 ForceOff |
| AL-06 EvidencePersistenceFailure | audit／intent／artifact 必要保存失敗 | 不開始新 mutation；已開始者只觀察與保留 fence |
| AL-07 ReconcilerUnavailable | loop last success 超過 120s 種子 | 通知平台 owner，不能自動釋放隔離 |
| AL-08 TelemetryUnavailable | 必要告警投遞／監控探針持續失敗 120s 種子 | 顯示降級，停止新破壞派工；由獨立探針觀察告警鏈路自身 |
| AL-09 AgentObservationLost | 最後可信 heartbeat 超過 profile 門檻 | 標 stale／進對帳；不推論 hardware 已停 |
| AL-10 BootFailedAfterWrite | 本次 image write 完成且 boot phase 失敗 | 附 write evidence，提供核准恢復 plan，不自動 rebuild |

severity、owner、dedupe key、觸發／解除條件、maintenance window、通知路徑、runbook link 均需版本化。job 細節可在受權 incident 中引用，不能為方便通知把 node/WWN 塞進無限制 metrics labels。以 event_id/incident_id 去重，告警解除只代表症狀消失，不改原 job 結果。正常 resync pending 不逐次通知；到 sync deadline 才觸發 AL-05。[Prometheus alerting 原則](https://prometheus.io/docs/practices/alerting/)。

`critical` 為需立即人工處理的服務／未知破壞狀態，不等於硬體 health critical。沒有選定 Slack/email/on-call 系統也須完成可測試的通知 sink／投遞確認；接入產品由 Q-13 定稿。

## 2. Acceptance Check：首版採受限 SSH pull

### 2.1 執行機制與啟用條件

P0 基準為：可信 host-key 綁定 → SSH pull → 映像內已審核的固定 readonly collector → bounded JSON → 平台核對 profile／世代／可信部署證據。這是新增的實作需求，現有已部署映像不因此自動具備 collector；缺失回 unknown，不能現場上傳任意程式作 root fallback。

只連到 frozen plan 的管理 IP／VIF／MAC 所屬資產及受控 SSH port；禁止 UI 提供任意 host／URL／shell。專用帳號使用 forced command、禁止 PTY、port/agent/X11 forwarding；可用 sudo 的項目只能是 root-owned、不可由 collector 帳號修改的固定 helper，不准 wildcard command 或一般 shell。查詢參數只接受 schema-valid check IDs、期待值 refs、generation 與 challenge，不接受任意檔案路徑。[OpenSSH restricted keys](https://man.openbsd.org/sshd.8)。

client credential 只在 backend secret store；資格模式必須做到目標主機也強制到期／撤銷，例如已審核的短期 user certificate 與受限 principal。僅將私鑰從平台刪掉不等於客戶 OS 已撤權。不提供全機群永久 root key；交付客戶前的 collector 權限到期／撤銷也要有證據，不在 readonly check 中偷偷修改授權。

certificate到期／撤銷是拒絕新的authentication，不自動終止既有SSH session。已認證collector session／固定helper另須host-side執行上限（lab候選300s），禁止跨deployment_generation複用SSH連線；client等待結束不當作helper已停止的證據。終止限定readonly helper不是power/reset入口。

### 2.2 首次 host-key 信任

- SSH 必須 `StrictHostKeyChecking=yes`，pin 本次 host key 或使用已審核 host CA；禁止自動刪 known_hosts、accept-new 或忽略 mismatch。[OpenSSH host-key checking](https://man.openbsd.org/ssh_config.5)。
- 首版 lab 可由已核對 asset/system 的受認證 BMC KVM／獨立可信管道取得本次 host-key fingerprint，人工批准綁定 asset＋deployment_generation。這是明示人工 enrollment，不冒充全自動驗收。
- 量產自動 host CA 的簽發仍需可信 bootstrap；單靠 IP、MAC、nonce 或 guest 自報 public key 不足。未完成信任契約時不能 production 自動放行。
- host-key 改變可符合重装預期，但本身不證明 image。SSH 身分與 collector 自報資料也不是 TPM attestation；客戶惡意 OS 可以偽造 guest 觀察，本驗收適用受控部署／基本運作範圍。

cloud-init phone-home 是 optional `OS_BOOT_SIGNAL_RECEIVED`，可觸發後續 SSH 查驗，不能通過 G-10；沒有 phone-home 也不能直接判安裝失敗。nonce 只作關聯／重放防護，不能代替 host 信任或驗證磁碟內容。

### 2.3 Frozen acceptance profile 與固定 check 清單

| Check ID | 固定內容 | 必選／通過條件 |
| --- | --- | --- |
| AX-01 Identity/Generation | 已批准 host binding、asset/node/job/plan/generation、fresh challenge、boot ID、collector release | 全 profile 必選；wrong/replayed correlation 不放行 |
| AX-02 Image/Recipe | 當次 Glance content hash／immutable image ref、可信部署 write evidence、recipe digest、OS marker | 全 profile 必選；OS 自報 marker/hash 只是佐證，不代替當次部署鏈 |
| AX-03 OS/Boot | os-release、arch、running kernel、cmdline、boot mode | 必選，符合版本資格；未核准的 recovery/init shell 不通過 |
| AX-04 CloudInit | done、errors/recoverable_errors、ConfigDrive datasource／instance ID、本次 run | 有 cloud-init 的 profile 必選；未審核 error 不可吞掉；不輸出完整 user-data |
| AX-05 Host/Access | hostname、預期帳號及 authorized public-key digest、collector 授權期限 | 必選；不回傳 password/shadow/private keys；撤權另有合法步驟與證據 |
| AX-06 Network | 依 NIC MAC/PCI 身分比對 IP/prefix、route/gateway、DNS | 必選；不固定 enp 名稱；不以 internet ping 作通用必選；探測 endpoint 只可用預先 allowlist |
| AX-07 Mount/Layout | root/boot/EFI UUID、filesystem、rw、容量與目標盤映射 | 必選；MAX 用 qualified layout 的容量／alignment 容差；不只比較文字 880G/892G |
| AX-08 RAID | level/member WWN/serial、degraded、sync_action／進度、EFI mirror、背景操作 | 有 software RAID 的 profile 必選；預設全部同步完成、無缺盤；pending 顯示 waiting，不給 pass |
| AX-09 NVIDIA | GPU count/UUID/PCI 身分、driver/kernel module 版本、nvidia-smi 基本查詢 | GPU driver_ready 必選；pure_os 可 frozen not_applicable；不代表 CUDA stress/FieldDiag 通過 |
| AX-10 DOCA/RDMA | package/driver 版本、NIC/port 身分、預期 Ethernet/IB mode | 有 DOCA 的 driver_ready profile 必選；IB fabric Active/LID 只在明確 fabric_required 時要求，否則 Down 不單獨判 image 失敗 |
| AX-11 Security/Runtime | OS profile 的 SELinux/AppArmor 模式、必要服務、本次 boot bounded blocking errors | 必選；不為通過而停用安全机制；corrected PCIe 等按資格政策 warning／阻擋，不默默刪除 |
| AX-12 Time/Freshness | server received_at、OS clock quality、boot/generation、報告 TTL、來源時鐘偏差 | 必選；cloud-init 1970 log 時間不能作計時權威；缺世代／可信來源則 unknown |

pure_os／driver_ready 都引用已發布 profile；optional/not_applicable 由 frozen profile 決定，collector 不能自行跳過。RHEL/Debian、新GPU/SKU／GB300 profile 須另驗證。DCGM／FieldDiag、fabric 帶寬／CUDA 壓力不屬於 P0 基本驗收。

每 check 最小輸出：`check_id, check_version, required, expected_ref, observed, result, waiting, reason_code, artifact_ref, deployment_generation, boot_id, received_at_utc, source_clock_quality`。結果固定 `pass/fail/unknown/stale/not_applicable`；正在 resync 使用 `unknown + waiting=true + STORAGE_SYNC_PENDING`，完成再產生新 observation，不額外發明 job state `pending`。

整份 response 限 1 MiB／JSON depth 16 的 lab 種子；bounded raw logs 放 artifact、不能塞滿回應。Transport/auth/host-key error、工具缺失／schema 不合法是 unknown；有可信讀取且不符合期待才是 fail。保存原結果，後續 check 是新 observation。AX-12 預設 5 分鐘 report TTL，boot/generation改變立即 stale；時鐘容差與服務項目依 profile 定稿，不直接採通用數字放行。

`workload_ready` 還須 Ironic active、無未解決 fence／管理分歧、必選 checks pass、資格適用及 storage gate 通過。SSH 可登入、callback、hostname 正確或 nvidia-smi 可用都不能單獨成立。人工 enrollment／恢復在 history 明示，不改原 deployment job 的失敗。

## 3. Per-step timeout：設定位置、起點與到期語義

### 3.1 設定與保存

TimeoutProfile 是獨立 immutable template，含 `schema_version, profile_id, version, content_digest, applicable_operation/hardware/runtime, queue/transport/phase/heartbeat/reconcile budgets, start_event, fallback_start, expiry_action`。管理員草稿→review→publish；recipe/qualification 選指定版本，resolved 值與 digest 納入 frozen plan 及每 step。

UI 只能查看或建新版本，不能修改已執行 job 的 deadline。缺 qualified native-erase/device 或 sync budget 的硬體組合，在對應操作前阻擋；不從某次六顆 22 秒成功猜所有盤的最長時間。這些是平台預算，不自動改 `ironic.conf`／BMC watchdog／工具 timeout；adapter 必須記錄並驗證實際上游有效值與副作用。

### 3.2 分層 timer 表

| Timer key | Lab 配置種子 | Persisted 計時起點 | 到期結果 |
| --- | --- | --- | --- |
| queue_wait | 900s | queued_at | 尚未 dispatch 可 blocked；不影響硬體 |
| approval_validity | 無通用值；policy 必填 | approval.expires_at | 禁止新的 operation dispatch；既有不可逆命令繼續觀察 |
| http_connect / http_total | 10s / 60s | 當次 adapter request 開始；mutation 的 sending intent 先保存 | GET bounded retry；mutation 讀逾時／不明結果進 reconciling，不重送 |
| worker_lease / renew_interval | 60s / 15s | 平台 lease 記錄 | 只判程序健康；不釋放 fence／不自動 failover sender |
| ipa_online | 1800s | 觸發該次維護開機的 sending intent | 未收到可信同 run agent → reconciling，不重開／另選PXE |
| inventory_observation | 1800s | inspect operation sending intent | 對帳；無當次報告就 unknown，不更改inventory日期 |
| raid_build_observation | 5400s | raid build sending intent | 對帳；不任意 delete 重建；完成不等於sync完成 |
| deploy_observation | 5400s | deploy/reinstall sending intent | 對帳；區分image write與boot結果，不自動rebuild |
| native_erase_operation | qualified profile 必填；本機候選觀察預算可 review 57600s | erase operation sending intent | 只告警／對帳，不終止sanitize；既有 CLI --wait值不等於硬體中止時間 |
| native_erase_device | qualified method/media 必填，無通用種子 | 當次可信逐碟start事件 received_at | 不停命令／斷電；保留 fence 與逐碟結果 |
| phase_execution | 依profile／階段必填 | 可信phase-start received_at；缺失回退該operation sending_at | 沒有phase事件也有外層deadline；對帳不盲重試 |
| agent_observation_gap | 可預期15s heartbeat的profile候選120s，其他來源另定 | 最後可信 heartbeat received_at | stale／AL-09／對帳；不代表device idle |
| graceful_power | 300s，須核對Ironic/BMC實際行為 | 當次 soft request sending intent | 不轉 ForceOff；對帳；OS／reboot驗收另計 |
| power_on_observation | 300s 候選，driver實值另記 | power-on sending intent | 不明則對帳；不能把boot驗收包括在On成功裡 |
| os_boot_ready | 1200s | 本次可信BMC On observation；缺失回退對應boot intent | OS不可驗收則 unknown／對帳，不自動重寫映像 |
| collector_session | 300s | 當次collector_session_started保存後 | 結束SSH等待，不終止OS；結果unknown，可限定重查 |
| acceptance_observation | 900s，storage同步另有budget | 当次acceptance_started保存後 | 非同步問題仍缺證據則unknown／awaiting_operator |
| raid_sync_wait | qualified layout/media 必填；無通用種子 | 本次acceptance first_sync_observed；無事件回退acceptance_started | storage blocked＋告警；不abort resync／重建 |
| active_reconcile_window | 900s | 本次reconciling_entered，後續cycle不重置 | awaiting_operator；可繼續低頻GET，fence保留 |

readonly 重查預設最多3次、帶退避／jitter、受該step外層預算約束；不得因429/500/read timeout等由SDK透明重送mutation。不能證明請求未送達時也視為unknown；保守false-negative可以人工對帳，不以自動重試換可用性。

### 3.3 Clock、重啟與到期事件

每 timer 保存 `timer_id, policy_digest, started_at_db_utc, deadline_at_db_utc, start_evidence_ref, expiry_action, expired_event_id`。跨程序用持久化 DB UTC；單程序等待用 monotonic。重啟使用原始 deadline，heartbeat、worker lease renew、GET成功都不能重置 execution deadline。

主機/IPA source time只保存，不拿1970或guest時間起算。DB/platform clock大幅跳變則 `CLOCK_UNCERTAIN`、禁止新mutation、對帳／保留fence；用受控時鐘與monotonic差分測試，不能以改時鐘延長approval。整體workflow期限只能停止尚未提交的後續，不撤銷已送hardware命令。

到期以 durable `DEADLINE_EXCEEDED` 保存 policy／timer／step、觀察時間、已知外部狀態，去重後告警。事件輸送失敗可補送，不改deadline；已有可信failure照原結果保存，unknown不直接宣稱hardware failed/stopped。

### 3.4 Ordered clean 的核准界線

一次 `native_erase` 外部 dispatch 可以包含已 frozen、已批准的 inspect→RAID delete→六碟erase ordered steps。approval在該 operation 啟動時消耗，覆蓋**該次限定操作**的固定目標／順序；不等於允許後續RAID/deploy或任意新增step。已接受執行後 approval expiry 不中斷sanitize，也不在同operation的每碟之間要求人工續批。

這不免除每個IPA子step／逐碟當下的身分、scope、media idle、in-progress與版本gates。若runtime/目標改變，未開始的步驟停止、現行不可逆命令觀察到安全終點；新操作需新plan。平台新dispatch（含下一phase、retry、power recovery）仍重驗當時有效approval。尚未實作可信agent execution grant的現有JSON政策只能維持lab資格，不能宣稱量產防重放已完成。

## 4. 自訂 IPA 相容性與維護

### 4.1 最小 release／compatibility manifest

| 記錄 | 必填範圍 |
| --- | --- |
| IPAReleaseManifest | immutable kernel/ramdisk hashes／大小／Glance refs、source commit、build recipe、plugin／IPA／tool版本、dependency/SBOM reference、input/output schema、release owner |
| CompatibilityProfile | Ironic有效版本／microversion/interfaces、driver與有效retry/callback/power/maintenance配置、arch/SKU/firmware/controller/namespace/method、timeout/acceptance profiles、lab/production資格與證據／expiry/revocation |
| RuntimeReport | 當次node/run、agent/plugin/tools能力與版本、可驗證成品身份、source evidence；符合plan，不缺欄就以unknown代替 |

runtime自報hash只能佐證，與可信成品庫／bootstrap身份關聯一起驗證。未知schema、改IPA/plugin/tool、firmware或namespace不在資格範圍、manifest hash與bytes不一致均阻擋；不自動填新hash通過。

上游 HardwareManager 與 steps dispatch 是既有擴充點，但自訂方法／優先級／返回schema需固定版本回歸；不以接口同名推論所有新版相容。[IPA hardware managers](https://docs.openstack.org/ironic-python-agent/2025.1/admin/hardware_managers.html)。

### 4.2 升級、撤銷與回退

流程：offline contract/regression＋fault tests → 明確授權lab檢查／qualification → canary → owner批准publish → 後續新plan使用。running／unknown jobs維持原refs；不得替換相同Glance UUID的bytes或原路徑內容。升級Ironic/IPA須分版本核對，不盲追latest；上游升級流程另見[Ironic upgrade guide](https://docs.openstack.org/ironic/2025.1/admin/upgrade-guide.html)。

- 任務／recovery／audit仍引用的舊成品不可GC；保留本地／成品庫可還原版本與hash。
- rollback只改未來dispatch至仍qualified版本，重新檢查適用範圍／輸入與approval；不能復原資料或重送partial erase。
- revocation禁止新dispatch；不可逆操作已進行時繼續安全觀察，停止尚未提交後續。需要緊急安全例外須獨立事件與人工授權，不能腳本自動reset。
- compatibility owner、supported matrix、上游變更追蹤與成品重現／修復流程是FR-18的P0責任，不把維護留給無owner的臨時image。
- qualification測試包含上游command retry／dedup、相同intent重放、device in-progress／已完成判斷、callback timeout／cleanup、maintenance與power-sync；未驗證組合不得破壞派工。

## 5. 本版啟用門檻

M0先核准上述schemas／enums與信任界線；M1完成readonly觀察／host enrollment設計與monitoring mock；M2必須通過新增AC-16至AC-21及fault tests，才能授權lab mutation。原有Ironic/IPA測試資產可重用，但不因本文件寫完就成為production-ready。
