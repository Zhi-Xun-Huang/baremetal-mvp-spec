# W-02 Error 契約候選

版本：0.4.0-candidate｜changes_required｜共同基準：v0.2.0-draft。
RFC 9457及application/problem+json是W02-P001提案，不是平台已部署標準。

## 1. 統一格式與安全欄位

唯一shape為OpenAPI schemas.ProblemDetails：required type/title/status/reason/instance；optional detail/action_hint/gate/authorized_job_ref/invalid_params。HTTP status必須與body.status一致；instance為當次request correlation，不是可執行URL。title是顯示文字，不作machine enum。

action_hint只允許wait/reconcile/new_plan/contact_operator，只是提示；仍要server eligibility與授權。無通用retryable=true。欄位錯誤只回受限field path與原因，不回顯輸入值、OpenRC、完整user-data、driver_info、私鑰、秘密或rawstacktrace。

unauthenticated/forbidden/跨scope／keylookup先拒絕，不洩漏資源存在、node/domain/WWN或其他job。authorized_job_ref只有當下有讀權才可見；detail由backend產生及遮罩，不用UI過濾作控制。Content-Type、HTTP映射、error schema版本與numeric/depth限制仍須Owner接受。

## 2. Registry與上下文

schemas.ReasonCode為此候選包單一enum來源；其他文件只引用，不自行改名。

沿用OPS §6的24碼：
IDENTITY_MISMATCH、STATE_NOT_ALLOWED、NODE_BUSY、DOMAIN_BUSY、WORKLOAD_NOT_DRAINED、APPROVAL_REQUIRED、APPROVAL_EXPIRED、PLAN_CHANGED、INVENTORY_STALE、QUALIFICATION_CHANGED、UNQUALIFIED_MEDIA、MEDIA_NOT_IDLE、ERASE_EVIDENCE_INCOMPLETE、CAPABILITY_UNVERIFIED、CAPABILITY_UNSUPPORTED、RESOURCE_SCOPE_UNVERIFIED、SUBMISSION_OUTCOME_UNKNOWN、BOOT_FAILED_AFTER_WRITE、OS_ACCEPTANCE_FAILED、OS_OBSERVATION_UNKNOWN、STORAGE_SYNC_PENDING、EXTERNAL_STATE_DRIFT、CLOCK_UNCERTAIN、DEADLINE_EXCEEDED。

局部W02-P001新增候選：IDEMPOTENCY_CONFLICT、UNAUTHENTICATED、ACCESS_DENIED、SCHEMA_INVALID、SECRET_REFUSED、APPROVAL_CONSUMED。共同registry尚未修改。既有skipped_by_request屬step reason，不能拿來當HTTP refusal。

| 情況 | 候選輸送與domain含義 |
| --- | --- |
| 未認證／禁止／跨scope | 401/403/不揭露存在性的404；不得包含resource refs |
| JSON/schema/secret欄位 | 400/422候選；SCHEMA_INVALID/SECRET_REFUSED；不保存或回顯原秘密 |
| 同key不同digest | 409候選；IDEMPOTENCY_CONFLICT，不是PLAN_CHANGED |
| node/domain busy | 409候選；NODE_BUSY/DOMAIN_BUSY；仅有權才提供相衝突job |
| expired/consumed/gate不符 | 候選4xx按route宣告；APPROVAL_EXPIRED/APPROVAL_CONSUMED或既有gate reason |
| 尚未接納的請求被拒 | 同步ProblemDetails；不能等同已送外部命令 |
| durable admission後operation failure | Job.original_result／state／reason；GET200只是取回failed job |
| transportresponse遺失／sending未知 | SUBMISSION_OUTCOME_UNKNOWN＋reconciling/fence；同key讀原job，不重送 |
| deadline／clock uncertain | 保存timer/事件，對帳或阻擋新mutation，不宣称hardware stopped |
| write完成但boot失敗 | BOOT_FAILED_AFTER_WRITE在原job上；新恢復plan可補開機，原失敗保留 |

4xx/5xx或Ironic manageable都不能單獨證明未執行、已成功或可釋放。需要可信當次上游request/phase/evidence；adapter固定mapping與side-effect邊界需獨立review，不能直接透傳上游404/500。

## 3. 合成例與最低覆蓋

fixtures/error-responses.json包含registry候選error shapes；error-409-domain-busy.json與error-412-inventory-stale.json為有權可見情境；未授權scope案例另在idempotency-cases/negative-payloads。error-schema-invalid.json是合法error response，不能誤標成schema-invalid request；真正無效payload由manifest expected_valid=false表示。

fixtures/linked-recovery.json保留原failed部署與獨立成功power recovery；http-accepted.json有202/Location/body關聯。unknown與deadline例是聲明预期，不是runtime測試；完整對映與schema ref見manifest.json。

## 4. 尚未驗收

Status-policy／auth遮罩／完整RFC相容性／跨record權限和關聯仍未測。新增reason僅proposed；沒有通過全OpenAPI validator、adapter tests或實機驗證。本輪移除舊DIFFERENT_PAYLOAD/INVALID_FIELD自造碼及以PLAN_CHANGED代替冪等衝突的做法。
