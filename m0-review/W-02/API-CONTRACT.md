# W-02 API 契約候選

版本：0.4.0-candidate｜基準：v0.2.0-draft｜狀態：changes_required。

唯一schema／enum來源為[OpenAPI](openapi.draft.yaml)，新增選項見[提案登錄](PROPOSALS.md)。沒有服務實作、實機資格或M0 sign-off。

## 1. 權威與授權

Ironic維持provision/power權威；平台保存plan/approval/job/fence/evidence；資產與位置不覆蓋實測inventory。六維state vector保留raw、normalized、source時間、received時間與stale，workload_ready/release_ready只能導出。

候選bearer/JWT方案由Q-02核准。讀取者需asset/project/system當下讀權；修改者另有operation與完整影響域權限；approver與requester分離，lab例外單獨audit。dispatcher、observer、collector服務身分分離；不沿用tenant GPU broker member權限。每次lookup／replay／artifact／console均重新授權；知道ID或key不是權限。

backend先防越權再查可見資源；403/404不得洩漏存在性、node/domain/WWN或他人job。secret_ref的引用權與解析權分離，只有受限backend服務解析，前端／一般log永不收到秘密或完整ConfigDrive。

## 2. 全部17個候選method/path

server已含/api/v1；下表不重複前綴。implemented-in-draft只表示契約形狀，不代表能力啟用。

| Method/path | operationId | disposition／回應 |
| --- | --- | --- |
| GET /assets | listAssets | implemented-in-draft；200 AssetPage |
| GET /nodes/{id} | getNodeDetails | implemented-in-draft；200 Node |
| GET /nodes/{id}/eligibility | getNodeEligibility | implemented-in-draft；200 NodeEligibility |
| GET /nodes/{id}/inventory | getNodeInventory | implemented-in-draft；200 InventorySnapshot |
| GET /images | listImages | implemented-in-draft；200 ImagePage |
| GET /template-versions | listTemplateVersions | implemented-in-draft；200 TemplatePage |
| POST /template-drafts | createTemplateDraft | deferred/disabled；無建立或排程副作用 |
| POST /template-drafts/{id}/publish | publishTemplateDraft | deferred/disabled；無發布或批准消耗 |
| POST /plans | createPlan | implemented-in-draft；201 Plan，不dispatch |
| POST /plans/{id}/approvals | approvePlan | implemented-in-draft；201 Approval，不dispatch |
| POST /jobs | submitJob | implemented-in-draft；首次202，重放200原Job候選 |
| GET /jobs/{id} | getJobDetails | implemented-in-draft；200 Job，包括failed/unknown |
| GET /jobs/{id}/events | getJobEvents | implemented-in-draft；200 EventPage |
| POST /jobs/{id}/stop-after-current-step | stopJobAfterCurrentStep | implemented-in-draft；200 Job，不能中止sanitize |
| POST /jobs/{id}/reconcile | reconcileJob | implemented-in-draft；202排入唯讀對帳，不重派 |
| POST /jobs/{id}/recovery-plans | createRecoveryPlan | implemented-in-draft；201新Plan，原失敗保留 |
| POST /nodes/{id}/console-sessions | createConsoleSession | implemented-in-draft；200受控短期entry_ref |

HTTP status與error shape都是W02-P001候選；disabled先授權／scope核對，再拒絕，不consumekey/approval，不建Job。501候選不能被理解為忽略授權。

## 3. 輸入、凍結与適用gate

所有mutation request為封閉schema：拒絕額外欄位、明文秘密、任意URL／shell／實機password／rawdriver_info。JobSubmission只接受plan_id/approval_id；runtime payload由backend從已授權immutable refs組成，不拼接shell。

Plan保存scope、target、operation、完整input/snapshot/profile refs及digest、影響域、requester、到期、gates結果。eligibility只是提示；dispatch前重驗G-01～05與操作適用的G-06～11。沒有映像的metadata不要求映像资格；OP-01是未綁定asset候選，不要求node binding先存在。W02-P101的asset_id必填、node_id和timeout_profile_ref為null；physical操作仍需已核對node及適用profile。

| 操作群 | 额外門檻／邊界 |
| --- | --- |
| OP-03 | 已資格readonly preset；啟動IPA有中斷風險，不是線上GET |
| OP-04 | G-06/07/08，核准目標全集；刪RAID前後分段核對；部分/unknown禁止RAID與release |
| OP-05/06/10 | 擦除世代證據、layout及automated_clean有效設定；undeploy不是erase |
| OP-07/08/09 | VIF/Glance scope与G-09；錯scope404不重建／detach資源 |
| OP-11～14 | 排空、硬體idle與G-11、已驗證soft行為；不自動ForceOff |
| OP-15/17/18 | 可信外部對帳／sender隔離／新恢復plan；deploy failed不強改manageable |
| OP-19 | G-10、可信host binding與受限collector；AX mandatory全pass才導出ready |

多control-domain取得全部或全不取得；未知共享域只讀。fence跨worker crash，lease只是程序健康。FenceRelease需外部終止／可信未接受、背景對帳、sender不能再送、無衝突後續及durable evidence。撤權不能撤銷已接受命令。

## 4. 非同步、重放與恢復

首次submit的202/Location/body.job_id只代表durable排程。Location與job_id一致、作用於同一授權scope；GET成功取得failed或reconciling仍是200讀取成功，operation結果在Job內。

reconcile只做GET／保存觀察；停止後續只能skip未開始步驟。復原是新plan/approval/job，linked_original_job_id／linked_recovery_job_ids保存關聯；原結果append-only。父job跨approval gate的未定狀態處置維持停用（W01-F006、W02-P102）。實際去重交易邊界見[去重契約](IDEMPOTENCY-CONTRACT.md)。

## 5. 分頁、事件与限制

首版polling；候選limit=1～100、after為exclusive opaque cursor；after_seq不作默默別名。cursor只在同scope與查詢版本可用，過期／缺口明示，不忽略事件。每job event_seq排序，source時間不是排序權威。

StructuredEvent依Runtime §1.2必填欄位，不適用值null，不捏造上游request_id或guest時間。outbox可補送且event_id去重，不宣稱通知exactly-once。事件／artifact分类与遮罩在backend。

字串/陣列/page限制及Runtime的1MiB、depth16是W02-P008/lab種子；depth、跨refs一致性、auth、HTML escape、raw解析與JCS仍須backend enforcement，不能只看JSONschema通過。UTC／容量bytes；數值不以float裝UUID/WWN，未知enum不得默認放行。

## 6. 本輪證據與限制

W-02B CLI逾時，配套文件由主agent補齊；只納入獨立檢查的候選。YAML/schema/fixture結果見[驗證報告](VALIDATION-REPORT.md)。所有worker快照與logs保留，未自動重派；沒有OpenStack/BMC/SSH、migration、dispatcher或實機行為。

W01相關finding有文檔承接但未獲Owner／能力核准；所有Q仍open。範例fields的存在不證明可信身份、scope、資格或資料真正已擦除。
