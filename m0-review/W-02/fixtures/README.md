# W-02 合成fixtures

版本：0.4.0-candidate｜基準v0.2.0-draft。全部為合成資料，不含真實帳密、ConfigDrive、OpenRC、driver_info或私鑰。沒有實機成功聲明。

## Manifest使用方式

manifest.json是唯一索引：每entry指定file、json_pointer、schema_ref、expected_valid、OP/T/AX/AL映射、expected_behavior、實際檔案sha256與hash_status。路徑只准此fixtures目錄內的JSON，不跟隨外部ref。manifest不自我hash，其他payload檔都索引。

expected_valid只指JSON Schema結果，不是操作允許、runtime成功或硬體完成。錯誤回應通常expected_valid=true；故意非法request payload才false。expected_behavior是待測預期，execution_status固定not_executed。

主agent使用PyYAML6.0.3與jsonschema4.19.2的Draft2020-12／FormatChecker、拒絕外部refs，結果見VALIDATION-REPORT與ROUND4-REGRESSION.json（680 entry、657 valid／23 invalid、hash不符0）。第四輪工具報告ROUND4-TOOLS-VALIDATION.json（actor＝primary_agent，隔離venv：openapi-spec-validator 0.9.0、jsonschema 4.26.0、rfc8785 0.1.4、PyYAML 6.0.3）已跑完整OAS 3.1驗證（91 schema、0 error）與rfc8785函式庫向量；使用者於初次dispatch後授權隔離安裝與WSL venv支援，本worker未安裝任何東西。這是函式庫層證據，不是應用digest、authz、runtime、DB或certification驗證。hash_status=parent_computed只表示檔案bytes摘要已算，不能證明擦除或身分可信。

## 資料集

| 檔案 | 內容／來源 |
| --- | --- |
| op-cases.json | 19 OP各allowed-shape與blocked/disabled-shape，來源OPS §3.2；不是能力已啟用 |
| test-cases.json | T01～44情境输入与聲明預期；T29含C1～8，T41批准界線，T44restore |
| ax-cases.json、ax-records.json、ax-checks-result-pass.json | Runtime §2.3正式AX；五種check结果＋waiting，required不可N/A；expected来自profile |
| alert-cases.json、events.json | Runtime §1.2/1.4事件與AL01～10；通知行為未執行 |
| timer-cases.json、steptimer-active.json | Timer起點/到期/重啟預期；不generic abort硬體 |
| idempotency-cases.json | replay／expiry／revoked／concurrency／namespace／restore預期 |
| negative-payloads.json | 封閉input、secret/shell/路徑/超限、required/N/A/release证据等負例；含OP01缺asset target |
| records.json | 核心實體schema例子；跨record join不由schema自動驗證 |
| linked-recovery.json | 原failed部署與獨立成功power recovery，原結果不改 |
| relationship-cases.json | W02-P103 v2（round 3相容增量）：完整合成恢復graph＋19個單欄位錯接（RC002..020，含R016專屬RC017..020）＋1個正例RC001；RelationshipBundle/Base/Case schema（YAML單一來源）與16個固定關聯規則；來源linked-recovery.json未修改（仍0.4.0-candidate） |
| profile-input-cases.json | W02-P104（round 4，獨立資料集，不改既有JSON）：合成Plan＋Timeout/AcceptanceProfile、TemplateVersion、ImageVersion、InventorySnapshot＋有界registry投影，13固定規則（W02-PR001..013）／105 clause、12 case（W02-PC001正例＋PC002..012負例，各一個scalar replace）；schema單一來源為ProfileInputBundle/Base/Case；registry只是測試投影、非可信權威；opaque子ref在closure外 |
| error-responses.json及error-*.json | 候選ProblemDetails與registry，敏感detail不回傳 |
| http-accepted.json、job-accepted-202.json、job-submission-valid.json | 202／Location／body及引用输入形狀 |
| plan-frozen-native-erase.json、approval-valid.json、fence-active.json | 固定plan/approval/fence候選；fence檔名保留，但status已held、holder_job_id |
| canonical-subset.json | 四個ASCII/null/integer/array subset向量與SHA256，不代表完整JCS |

## 覆蓋的正確口徑

OP/T/AX/AL IDs均有索引；每OP有成對形狀。但這只證明映射存在與schema符合預期，**不能宣稱44個行为测试通過**。ContractCase的facts是合成声明，record_refs可指共用schema例子，不默認同execution/同node。完整可信鏈、generation/外鍵/scope join與expected行为仍W02-F102待review/simulator。

所有實際runtime、DB併發、上游retry、BMC、collector與硬體測試not_executed；Q沒有accepted。非法HTML/secret/command字串只當資料，絕不執行。

第二輪主agent核對六組ContractCase共219個case，其中217個引用共用plan/fence示例；此數字不是217個行為失敗，也不構成同execution證據。新的relationship資料集則有自足且明列source_copy/enrichment的關聯閉合；每個負例只改一個格式合法scalar。

Manifest只索引schema形狀。第二輪歷史紀錄為bundle/base/16case共18entry；round 3 v2共20 case，manifest的RC017..020四個entry與hash由parent機械補入，本worker未編輯manifest，亦未執行任何validator。關聯驗證設計為重建20份graph，先驗RelationshipBase，再執行全部16規則／170個clause，與expected_violation_ids精確比對（pristine base才做topology唯一性檢查；RC020的重複artifact_ref是資料錯誤，由R016拒絕，不因parser/schema接受就當成功）。第二輪的16/16吻合是歷史結果，不是v2已執行結果，也不代表T系列runtime測試通過。RC017..020補上R016專屬負例；profile/input ref join、其他datasets仍待逐情境review，W02-F102保持open。

### Relationship fixture內的值類型（round 3）

- 規則裡的raw scalar `value`（如`"consumed"`、`"on"`、`true`、`node:…`字面值）是合成規則範例常數，不是artifact內容或雜湊。
- `sha256-v1:` 加64個重複字元（`c…c`、`d…d`）是形狀合法的佔位digest，**不是**真實artifact bytes的雜湊；RC017只證明兩處字串不一致。
- `/base/...` pointer只能指向allowlisted檔案`relationship-cases.json`的base；本地ref（`artifact:synthetic-*`、UUID）只在該graph內解析，不連外部儲存。
- R016的檢查只分兩類：（a）**引用缺漏／重複／不一致**——digest字串不相等（RC017）、artifact_ref在本地graph找不到（RC018）、intent_id未連到本地intent（RC019）、兩筆記錄共用同一artifact_ref（RC020）；這些是離線字串／本地解析關聯檢查。（b）**真實性與保存持久性**——artifact bytes是否存在且雜湊相符、儲存是否耐久、存取授權、來源是否可信——這些**完全未驗證**：佔位digest不是真bytes的雜湊，`artifact:synthetic-*`不指向任何儲存。
- 字串相符只代表本地欄位彼此一致，不證明artifact真實性或保存；不據此推論fence已可釋放，也不構成任何對外送出者的結論。UI／digest證據不等於artifact authenticity，native erase不等於purge證明。這些fixture不做provenance資格認定；R016為partial覆蓋，且不是T-27／T-34／T-41（見RELATIONSHIP-CONTRACT.md）行為測試通過的證明。
- 相容性：v2是fixture資料層的增量（舊16 case資料保留），但envelope const與cases恰為20使v1 bundle不被v2 validator接受；僅限此draft離線fixture，未宣稱runtime或公開API相容性。parent尚未接受v2。
