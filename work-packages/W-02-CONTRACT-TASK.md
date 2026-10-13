# W-02 任務書：API／資料模型契約草案

文件版本：`0.1.0-draft`｜規格基準：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。任務狀態：not_started；實際承辦人／核准人：TBD。這是可派工的任務書，不是已完成OpenAPI或實作授權。

## 1. 目標與禁止事項

把v0.2的操作／資料／授權／證據語義轉成同一份可審閱的API、邏輯資料模型與合成fixtures，讓後續W-03/04/05/06使用同一契約。補清Error JSON與Idempotency-Key規則，不替安全審查或未定技術棧做默認核准。

允許建立文件、OpenAPI/schema草案、合成JSON、離線schema驗證。**不建立API服務、不寫dispatcher/adapter/collector、不建立真實DB或執行migration、不連線OpenStack/BMC/SSH實機、不安裝／部署服務、不改IPA或任何硬體狀態。** 如驗證需新工具，先提出需求／版本／隔離方式，不自行修改共用環境。

## 2. 必讀輸入與權威

- [MVP規格](../MVP-SPEC.md)、[操作／狀態表](../OPERATIONS-AND-STATES.md)：既有API候選路徑、19操作、job/step／reason codes。
- [Runtime契約](../RUNTIME-CONTRACTS.md)、[架構](../ARCHITECTURE.md)：event/timer/AX/AL、dispatch/fence、SSH／IPA信任邊界。
- [術語](../GLOSSARY.md)、[追溯矩陣](../TRACEABILITY.md)、[Cowork交接](../COWORK-HANDOFF.md)：enum與44測試ID，不重新編號。
- [決策登錄](../M0-DECISION-REGISTER.md)、[W-01任務書](W-01-REVIEW-TASK.md)：Q-01至Q-15的未決限制及安全review協作。

記baseline與輸入digest／版本。W-02可提出enum／schema／status mapping候選，但只有review合併後才成共同契約；不要在另一檔案默默改名。實際Q Owner／approver仍TBD，不把proposal寫成accepted。

## 3. API／schema 的必要範圍

| 範圍 | 必須定義 |
| --- | --- |
| 路徑與操作 | 對應MVP第8節候選路徑與operation_ids；列implemented-in-draft／deferred／unsupported，不建立通用shell/PATCH代理 |
| 認證／scope | actor/role/asset/project/system-scope、服務與使用者權限、重新授權、跨scope拒絕；由Q-02確認，不將OpenStacktoken下發前端 |
| Plan／approval | frozen版本／digest、影響域／輸入refs、expires、requester分離／消耗、改版／撤銷／replay；orderedclean與下一operation界線 |
| Job／step | admission、202與jobref、原始result／linkedrecovery、stop-after-current-step、unknown/reconciling、當次proof，不以active為成功 |
| Events／observations | event_seq/cursor、來源時間與serverreceivedtime、raw/normalized、retention/replay／授權／資料限制；首版polling，不必自動加入SSE服務 |
| Evidence／artifacts | classification、digest、refs／存取權限、redaction、不可覆寫、引用保留；任意URL／路徑／secret不作jobinputs |
| Runtime | Timeout/AcceptanceProfile、resolved StepTimer、AX五種結果＋waiting、hostbinding／collector session、IPA compatibility；未驗證資料標unknown |
| 六維狀態 | asset/provision/power/job/readiness/health各自來源與時效，workload_ready/release_ready只能導出 |
| 資產／網路 | parent/rack/control-domain、BMCsystem binding、管理/provisioning/cleaning/OS用途refs、VIFscope；不硬編IP/VLAN/網卡名/md號 |
| 版本與限制 | OpenAPI/JSONschema版本與validator相容性、UTC/容量單位、nullable/required、大小／深度／分頁與unknownenum策略 |

所有mutationendpoint列前置gates／影響／授權／去重／提交與回應語義；任何lookup先防越權，不能因key或jobid可猜就洩漏其他scope。

## 4. Error JSON 專項契約

可提案採[RFC 9457 Problem Details](https://www.rfc-editor.org/rfc/rfc9457.html)的JSON結構與 `application/problem+json`，但需Owner核准格式／媒體類型／相容性；這不是目前平台已採用的標準。自訂domain reason與安全後續動作是平台設計，RFC格式不能代替它們。

必須在 `ERROR-CONTRACT.md` 決定並示例：

1. 統一格式／版本及穩定machine-readable識別；顯示文字／語系不當enum。若採Problem Details，對應type/title/status/detail/instance與extension位置。
2. HTTPstatus與domainreason分離；body宣告status需與實際response一致。上游404不可直接推論VIF已刪；202是接受排程，不是operation成功。
3. 固定reasonregistry與errorclasses；沿用操作表，新增原因先提案，不在每個adapter造另一套code。
4. request/correlationID、適用且有權才可見的job/operation/gate refs；unauthorized/crossscope不得洩漏node/domain/WWN或存在性。
5. 欄位錯誤只記受限fieldpath／原因，不回顯password、OpenRC、完整user-data、secretref敏感值或rawupstreamstacktrace。
6. 後續動作若有欄位，需有限語義如wait/reconcile/new_plan/contact_operator，並指出只是提示，仍須servereligibility與授權。不能用通用 `retryable=true` 鼓勵重送hardwaremutation。
7. 區分同步請求拒絕、admission成功後非同步job失敗、transportresponse遺失／unknown；GET成功取得failedjob不變成HTTP「灌系統成功」。
8. 上游暫時錯誤與明確拒絕的證據邊界；4xx/5xx不自動等於無副作用，固定adaptermapping需受review。

最少例子：unauthenticated／forbidden／scope不可確認、schema錯誤、gate阻擋、node/domainbusy、approvalexpired、idempotencyconflict、unknownsubmission、deadline／clockuncertain、原failedjob與恢復job。每例引用既有G/OP/AC/T IDs並標合成資料。

## 5. Idempotency-Key 專項契約

這是平台去重，不是Ironic/Redfish exactly-once。`IDEMPOTENCY-CONTRACT.md` 必須逐項定案或留下有Owner／門檻的proposal：

| 題目 | 不可省略的內容／安全底線 |
| --- | --- |
| 適用endpoint | POST/jobs以及approval/publish/reconcile/stop/recovery/console等逐一列是否必填key／為何；不能只定一個全域旗標 |
| Namespace | scope/realm/principal/route如何組合、tokenrotation與同一身份如何判定；crossscope不查見他人job，不只靠globalkey |
| 格式與限制 | key生成責任、長度／字元／大小限制、禁止secret／個資；key本身不是授權token |
| Canonicalrequest | digest算法／版本、JSONcanonicalization、null/default/order/數值、path/operation、immutableplan/approval/版本refs；不包含可見secretbytes |
| 相同key＋相同內容 | 重新核對當下讀取權限後回同一job／已知結果或unknown狀態；**永不再次dispatch原mutation** |
| 相同key＋不同內容 | 明確衝突，定HTTP與reason；不得silentoverwrite原payload或產生第二job |
| 同時提交 | DBuniqueness／admission交易，一個job與approvalconsumption；另一方回原job／受控inprogress回應，不雙派 |
| Approval過期／撤銷 | 取回原結果仍核對當下讀取權限，但不重新取得執行授權／復活／重新消耗批准。原未派工作若已不符授權則保留blocked紀錄 |
| 角色／scope改變 | 每次lookup重授權；失去讀權則拒絕，不泄漏原job；變token不能用來绕過去重 |
| Job各狀態／未知intent | queued/running/reconciling/awaiting_operator/failed/succeeded/cancelled/blocked皆有replay例；unknown保存原fence，不視為可重试 |
| 保存／過期／tombstone | 定key/job/result/intent/approvalclaim引用保留與歸檔；未知intent不可TTLGC，key過期不自動准許重擦／復用批准 |
| Admission失敗 | schema/auth/gate失敗是否占key、何時commit、相同內容重查與新plan/key如何處理；避免暫時錯誤造成意外重派 |
| Crash／response遺失 | DBcommit前後、response保存前後、dispatch前後／backuprestore，回原記錄或quarantine，不猜hardware沒有執行 |
| Parent／child／恢復 | parentworkflow不共用一個key代替每個logicaloperation；linkedrecovery有新plan/approval，原intent與failure不可覆寫 |

必須明列成功與duplicate回應的status/headers/body、202/jobref以及後續GET方式。Authorization、admission、keyclaim、approvalconsumption、intent/fence是不同步驟；畫出資料／交易邊界，不能宣稱DBtransaction涵蓋外部API。

如建議keyTTL數值，說明資料保留、unknown隔離與client重放窗口；未核准數值留proposal，不直接以短TTL讓舊erase在日後再派一次。

## 6. 邏輯資料模型與不可變條件

逐entity列主鍵／scope／關係／nullable／唯一性／版本／mutablefields／保留與deleteconstraint。模型至少涵蓋MVP第7節：Asset、NodeBinding、Observation、InventorySnapshot、ImageVersion、TemplateVersion/TimeoutProfile/AcceptanceProfile、Qualification/IPAReleaseManifest/CompatibilityProfile、Plan、Approval、Job/JobStep、ResourceFence/WorkerLease/DispatchIntent、StepTimer、HostBinding/CollectorSession、EraseEvidence、AcceptanceResult、AuditEvent/Artifact。

需要的新records（如IdempotencyAdmission／outbox／decision）可proposal；不全塞成無schema的Job JSON。LogicalER不要求先選DB；若提出SQL/physicalmigration，先由Q-01與Owner核准，不實際執行。

必須表達：node/domainuniqueactivefence、同logicalstep一次submissionclaim、approval對execution關聯、publishedversion不可變、jobterminalresults append-only、artifact引用保留、erase/use/deploymentgeneration、timer跨restart、rawtime與receivedtime、跨scope查詢界線。

## 7. 交付物與工作區

後續承辦人的輸出只放 `m0-review/W-02/`，路徑相對於 `baremetal-mvp-spec/` 規格包根目錄，不是工作區根目錄；若規格包複製到其他位置，以該處規格包根為準。以下為約定檔案，**本次建立任務書不代表已產生這些輸出**。

| 檔案／內容 | 必須包含 |
| --- | --- |
| `openapi.draft.yaml` | 已列路徑、operationId、security/scope、request/response/error、schema refs、examples；宣告選用版本與validator，不冒充已部署endpoint |
| `API-CONTRACT.md` | auth/scope、非同步／HTTP映射、分頁／eventcursor、版本／limits、不可變輸入與未決proposal |
| `DATA-MODEL.md` | entity／關係／唯一性／交易/CAS／append-only、retention/deletion／migration候選與限制 |
| `ERROR-CONTRACT.md` | 第4節定案／proposal、reasonregistry、安全遮罩與各類合成error |
| `IDEMPOTENCY-CONTRACT.md` | 第5節完整規則、durableadmission／重放／unknown／TTL與crash狀態表 |
| `fixtures/README.md`＋合成JSON | fixtureversion/digest、輸入／期待結果、對應OP/G/AC/T/AX/AL、合成宣告；不含真實credentials |
| `VALIDATION-REPORT.md` | validator/toolchain版本、語法/ref/example驗證、coverage、未執行項目、W-01findings／Q依賴 |

同一enum/schema只有一個sourceoftruth，其他文件／fixtures從其引用或生成；不維護互相矛盾的YAML與JSONschema副本。新增proposal先用 `W02-P001` 等局部識別，不占用共同Q/AC/T ID。

## 8. Fixture 與離線驗證最低覆蓋

- 每個OP至少一個合法／被gate阻擋的shape與預期結果；未支援能力用disabled/blocked例，不假設hardware支援。
- T-01至T-44全部有schema／fixture映射；W-02驗的是契約形狀／示例，不宣稱已實作crashsimulator或通過runtime行為測試。
- AX-01至AX-12各有required/optional條件；五種check結果＋waiting、AL/timer/eventenum、raw/normalized與六維state一致。
- 包含samekey/samepayload、differentpayload、crossscope、concurrentduplicate、approvalexpired/revoked、unknownsubmission、retention／DBrestore案例；dedup必須在實作工作包另有行為測試。
- 原deploymentfailed＋linkedpowerrecovery成功兩筆紀錄並存；terminalfailure不被新observation覆寫。
- secret欄位／惡意HTML／過大JSON／archivepath／任意shell的拒絕或遮罩schema例；不得複製完整OpenRC/ConfigDrive/driver_info。
- validationreport列解析／references／examples／enumregistry一致性與mockcoverage；工具未執行就寫not_executed，不拿人工看過冒充validatorpassed。

## 9. W-01依賴與合併驗收

W-01與W-02可並行draft，遇到安全／語義歧義記Q或finding，不以選框架解决。W-02正式baseline需吸收W-01已核准的contract修正；未核准項保留proposal，不能偷偷變更gates、retry、scope、AX或fence。

交付驗收：既有API路徑有disposition；entities/enums完整；Error與Idempotency每項有定案或具Owner／啟用門檻的proposal；全部fixtures合法且可追溯；沒有secret／外部mutation；W-01阻擋項沒有被忽略。尚未解的P0契約若影響實作則不能以draft標成M0sign-off。

Q-01/02/05/06/07/11/12/13/14/15涉及候選schema／policy時，參照決策登錄，不自行指定人員或把草案升級accepted。Q-04/08/09/10等硬體／合規也要保留能力資格／unknown欄位，不因沒有值就填true。

## 10. 可複製給協作模型的任務

```text
請執行W-02「API／資料模型契約草案」，先完整閱讀work-packages/W-02-CONTRACT-TASK.md及其必讀輸入，基準為baremetal-mvp-spec v0.2.0-draft。
只建立OpenAPI／邏輯schema／文件／合成fixtures及離線驗證，不寫API服務/dispatcher/adapter/collector、不建真實DB、不連線OpenStack/BMC/SSH或部署服務。
輸出到規格包根目錄下的m0-review/W-02/，包含openapi.draft.yaml、API-CONTRACT.md、DATA-MODEL.md、ERROR-CONTRACT.md、IDEMPOTENCY-CONTRACT.md、fixtures/及VALIDATION-REPORT.md。
完整處理Error JSON、scope-awareIdempotency-Key/canonicaldigest/重放/未知結果/保存期限，依共同enum與19OP/11Gates/21AC/44T/12AX/10AL建立對映。
未知選項引用Q-01至Q-15並提交proposal，不自行核准技術棧／trust或安全規則。不要直接修改sharedbaseline或W-01工作區；吸收已核准finding時附相容性diff。
最後列已完成／未完成、驗證工具與證據、未決Owner／門檻以及外部動作（mutation應為none）。fixture/schema通過不等於runtime／lab／production資格通過。
```

這段是供人類自行派工的內容，不代表本聊天已向其他模型送出任務。
