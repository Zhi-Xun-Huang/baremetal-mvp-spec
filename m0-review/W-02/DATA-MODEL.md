# W-02 邏輯資料模型候選

版本：0.4.0-candidate｜基準：v0.2.0-draft｜changes_required。
型別、required、nullable、集合/字串界限與enum以openapi.draft.yaml的components.schemas為單一來源；本表補充跨row關係與交易條件，不是SQL/migration或DB選型授權。

## 1. 共同欄位與生命周期

required代表欄位必須出現，不代表nonnull；明示anyOf/null才接受未知／不適用值。未知不填假UUID、1970時間、空秘密或guest自報可信身份。scope／actor／role／epoch都不是硬體fencing token。

版本化實體published/frozen版本不可覆寫；draft可建立新版，retire/revoke是新狀態與audit，不刪仍被job引用的版本。所有跨實體關聯在backend核對scope、asset/node、plan digest、execution/run/generation及當次資格；JSON Schema不能驗DB唯一性或跨檔外鍵。

| Entity/schema | 邏輯PK／scope | 關係與唯一性 | 可變／保留與刪除限制 |
| --- | --- | --- | --- |
| Asset | asset_id；scope | parent/site/rack/U、ControlDomain；多asset可共rack/domain | 位置等metadata版本化；已綁定／引用資產不得靜默刪 |
| ControlDomain | control_domain_id；scope | member_asset_ids＋資格證據；未知共享域只讀 | 資格/成員變動使舊plan需重驗；P003候選 |
| NodeBinding | binding_id；scope | asset↔Ironic node/System URI；current binding的node/asset唯一；endpoint/secret/network refs | 更換binding產生新版与drift，不覆蓋舊執行身分 |
| Node | node_id；scope | asset/ironic uuid/state_vector | authoritative observations更新；導出ready不能手設 |
| Observation | observation_id；scope | node/source/raw artifact與normalized/time/confidence/stale/drift | append-only；source time不作計時權威 |
| InventorySnapshot | snapshot_id；scope | node/job/run/runtime、disk/NIC/GPU、TTL与digest | immutable snapshot；換盤/改runtime不只更新日期 |
| ImageVersion | image_id；scope | Glance uuid/content hash、arch/purpose/version/資格 refs | UUID/bytes身份不由名稱代替；有job引用不刪 |
| TemplateVersion | template_id+version；scope | kind/schema/content digest/input/secret refs | published immutable；新草稿／新版本；secret只ref |
| Qualification | qualification_id+version；scope | hardware/firmware/runtime/method/evidence | lab標籤歧義P004；revoked/expired不得自動放行 |
| IPAReleaseManifest | release_id+version；scope | kernel/ramdisk、source/plugin/tool/SBOM/input/output schema refs | 成品bytes需核對；保留旧jobrefs |
| CompatibilityProfile | compatibility_id+version；scope | SKU/controller/namespace/上游有效配置/資格/profile refs | 修改或撤銷阻新dispatch；已開始不可逆操作只觀察 |
| TimeoutProfile | profile_id+version；scope | policies／適用operation与runtime | published不可改；plan保存resolved版本，不追溯改deadline |
| AcceptanceProfile | profile_id+version；scope | 固定AX checks/required/expected/freshness | optional/N/A由frozen profile決定，不由collector自行跳過 |
| Plan | plan_id+version；scope | target/operation、影響域、refs/snapshots/profile/digest/requester | frozen immutable；OP01 asset target無先前binding（P101）；time/change分開 |
| Approval | approval_id+version；scope | plan_digest/requester/approver、expires/status、consumed_execution_id | admission先唯一reservation，operation啟動消耗；0..1 execution，不可重用 |
| Job | job_id；scope | plan/idempotency、steps/intents/fences/timers、original_result與linked recovery | 十state不改；原terminal result append-only，failure不被恢復覆寫 |
| JobStep | step_id；scope | job、logical step、intent/result／admission ref | 六result值；skipped有理由；client key是否存step仍P005 |
| DispatchIntent | intent_id；scope | job/step/logical_step、payload/plan digest、resource_keys、dispatcher_epoch | 一個logical operation單次submission claim；phase CAS，sending後永不重送 |
| WorkerLease | worker_id+epoch；scope | last_seen/expires，僅程序觀察 | 可renew；不延長硬體deadline、不釋放fence |
| ResourceFence | fence_id；scope | resource_key、holder_job_id；同node/domain最多一個held/quarantined holder | epoch/狀態CAS；released要FenceRelease；不由lease結束 |
| FenceRelease | release_id；scope | fence與外部終止/背景對帳/sender不能再送/無衝突證據 | 每項durable artifact/digest/actor；append-only；人工確認不充分 |
| IdempotencyAdmission | admission_id；scope | realm/principal/route/resources/key/digest、原resource/job/approval claim | namespace unique＋內容固定；unknown保留；TTL不得重設執行歷史 |
| StepTimer | timer_id；scope | job/step/timer key/policy digest、DB start/deadline/start proof | restart續原deadline；expiry事件去重；不generic abort硬體 |
| HostBinding | binding_id；scope | asset/node/generation/fingerprint/enrollment evidence | lab人工bootstrap限定；changed key不能自動accept-new |
| CollectorSession | session_id；scope | host binding/job/generation/credential expiry | 不跨generation複用；host-side readonly helper上限；不是reset入口 |
| EraseEvidence | evidence_id；scope | node/job/plan/run/media identities、method/start/completion/status/hash/runtime/generation | 每碟當次結果含partial/unknown；舊generation不得用於新release |
| AcceptanceResult | result_id；scope | node/job/image/profile/generation/boot、AX observations与artifacts | append-only；mandatory全pass＋無其他gate阻擋才ready |
| StructuredEvent/JobEvent | event_id；scope | job內event_seq unique、correlation/phase/raw&normalized/source time | durable outbox，event_id去重；至少一次通知不叫exactly-once |
| AuditEvent | event_id；scope | actor/action/version refs及結果 | immutable audit；不得放秘密/rawConfigDrive |
| Artifact | artifact_id；scope | digest/classification/storage ref/retention ref/referenced_by | raw敏感資料加密限權；仍被unknown/failure引用不可刪 |
| RoleBinding | role_binding_id；target_scope | actor/role/scope | 授權變更重驗；principal不隨token rotation更換 |
| ScopePolicy | scope_policy_id+version；scope | allowed_actions/resource scope | policy版本化，不覆寫已使用版本 |
| ConsoleSession | session_id；scope | node、短期受控entry_ref | 到期/撤權；不讓client選任意URL/BMC憑證 |

上表PK名稱為邏輯欄位說明；精確序列化名稱與required/nullability需以各schema為準。ControlDomain/HostBinding/ScopePolicy等新增細化均是候選，不能宣稱已建立資料庫。

## 2. 交易與不可變條件

- Admission短交易固定plan/input版本、unique namespace/key、job与approval唯一執行reservation；批准consume在operation啟動，不是queued時。
- dispatcher取得全部resource keys，固定順序且全有或全無；行不存在時先建立受unique约束記錄，不把rowlock誤當硬體隔離。
- prepared→sending使用短交易CAS并commit，再外部提交一次；没有transaction跨Ironic/Redfish。response/completion保存失敗不推定成功。
- same key回同resource；new key／new principal也不能重用consumed批准。恢复另建linked job。
- release需當次外部/背景/sender/衝突/durable證據；failed終態不等於fence可以釋放。
- 參照保留由immutable policy決定；unknown intent、original failures及引用證據禁止TTL回收。

## 3. 世代與信任

保存deployment／erase／use generation，不以hostname、guestmarker、SSH key改變、MD編號或1970日誌當身份／時間權威。frozen refs与actual bytes/asset绑定由可信链核对，不由data中的approved=true放行。

AX五种結果和waiting獨立於Job十種狀態，RAID pending不是pass。Eligibility只提示，actualdispatch重新驗；parentworkflow部分提交狀態歧義仍P102、Q-05，該候選能力停用。

## 4. 未驗證範圍

Schemas可表達的欄位不等於DB/CAS/外鍵/auth已實作。現有ContractCase使用合成facts和示例record_refs；不能把共用示例ref當同一execution的可信證據。跨record equality、完整外鍵／scope／世代join與行為預期仍W02-F102/後續simulator工作，沒有通過runtime測試。

## 5. 第二輪限定關聯候選（W02-P103）

RelationshipBundle/Base/Case是離線fixture schema，不是新增API payload或已接受的DB實體。binding、execution、deployment、state_context與evidence是補足同次關聯的合成投影；其中system/generation等尚未提升成正式Job/Plan欄位。現有實體schema只被引用，不複製。關聯規則、exact pointers與範圍見RELATIONSHIP-CONTRACT.md。

**版本界線（歷史 vs 現行）：** 上段與本節其餘描述的是第二輪16-case v1 bundle（RC001..016）的歷史界線，予以保留。現行綁定版本為`W02-P103-relationship-v2`：20 case（RC001正例＋RC002..020負例；第三輪新增RC017..020四個R016專屬負例）、16規則／170 clause不變。v2的envelope const與cases恰為20，故v1 bundle不被v2 validator接受，不宣稱schema向後相容；僅限離線fixture envelope，不涉runtime或公開API。以下限制對v2同樣成立：Job與Plan仍**沒有**序列化generation或system identity的正式欄位；binding／execution／deployment／state_context／evidence仍只是合成投影，現行YAML已定義Job與Plan schema，並非不存在；尚未做的是：本提案新增的generation／system序列化擴充**尚未加入**既有Job/Plan schema，也**尚未獲Owner接受**；W02-P103為proposed，parent未接受v2。R016仍只驗本地digest／artifact_ref／intent_id字串關聯，不證明artifact真實性或保存持久性。

單純power_on recovery沿用原部署generation，不產生新OS寫入；有新plan/approval/key/job，原failed result完整保留。圖中的歷史released fence只檢查證據所屬job/fence/intent，不判定criterion真實性。未建完整domain acquisition集合、原deployment steps/fences、可信內容／身分與freshness，不能据此放行實機。

## 6. 第四輪限定profile/input/snapshot關聯候選（W02-P104）

ProfileInputBundle/Base/Case是離線fixture schema（YAML單一來源；不是API payload或已接受DB實體）。新增獨立合成graph：Plan（os_deploy）引用TimeoutProfile、AcceptanceProfile、TemplateVersion（configdrive）、ImageVersion、InventorySnapshot，另有一筆較新的draft TemplateVersion作decoy；核心schema全部引用不複製，不改任何既有Plan/Job欄位。

registry只是測試投影：把不透明ImmutableRef{ref,version,digest}對到kind/subkind/scope及`/base`內固定record pointer，並帶record id／version／content digest供一致性比對；既有ImmutableRef本身不編碼kind／UUID／scope，registry也不是可信權威或應用API。評估採固定目標equal/not_equal，不做lookup，不能只靠digest或最新版本解析。

核心實際有status的只有Plan（frozen）與TemplateVersion（published）；TimeoutProfile、AcceptanceProfile、ImageVersion沒有status欄，InventorySnapshot沒有version欄，故不聲稱profile已published，snapshot的record_version為null。snapshot綁定用本地snapshot_context（node/job/run/runtime/digest），不看collected_at／expires_at；時鐘freshness仍unverified。

hardware／runtime／layout／AX expected／boot capability／qualification／input與secret／NIC與GPU／impact domain／node／job／run等opaque子ref不在closure內，並非所有ref皆已閉合。W02-F102僅限部分推進；規則、案例與限制見PROFILE-INPUT-CONTRACT.md。W02-P104為proposed；Q-02/03/05/11/14/15 Owner仍TBD。歷史：作者dispatch時未執行validator；現行parent報告（ROUND4-TOOLS-VALIDATION.json／ROUND4-REGRESSION.json）已執行OAS 3.1驗證（91 schema、0 error）、12 case與680 manifest hash核對。這些只是離線fixture／函式庫層證據，應用digest、authz、runtime、DB與certification仍未驗證。
