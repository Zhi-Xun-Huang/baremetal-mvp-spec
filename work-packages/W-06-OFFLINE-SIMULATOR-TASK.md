# W-06 完整離線平台第一輪實作

## 第七切片：部署配方中心（2026-10-14，同批延續）

使用者同意下一個整體功能為「配方建立→approver審查發布→選固定配方版本建立部署單→原9階段／復原／驗收」，並將worker上限提升32，claude未恢復limit故避開。doctor已確認同一WSL state/coordinator0.2.3/max32，snapshot_paths仍原四項；本輪先5個claude_ubi，有界各切片，不再發包。不接實機、發布網站、真實快照/tests/dist/credentials或正式M0 sign-off；沿W-06純本地與服務接收方授權，不擴allowlist。

### 定案候選契約（parent/client/types先補，worker依此實作）

RecipeChoice={image_id,template_ids:string[4],timeout_profile_id,acceptance_profile_id}；五欄都必填，只允許sim-*字串ID（字母數字連字號、<=120），四templates唯一且各raid/configdrive/erase/acceptance已發布；profiles沿內建不可變12AX限制，不開自訂低標準。name為1..80普通文字、description為0..500普通文字，不允許<>／控制字元（描述可LF），無URL/command/secret欄位。choice使用既有Engine.refs但需另外核對每個template current content hash與ref digest。

新增offline/recipes.mjs export class RecipeService(engine)，不改Engine檔。以現有records/tx/audit存recipe_draft、recipe_version、recipe_admission，無新DB/migration/real input。methods：
- draft(actor,{name,description,choice,base_id?},key)：operator；actor+key+payloadhash去重（key8..100英數連字號，獨立recipe_admission namespace），同key同payload回原draft view（即使後來已發布），不同payload409；完整短tx。base_id若有是recipe_version ID（可已停用），family_id沿base；否則新sim-recipe-family-UUID。create固定refs與choice，不自動follow latest。
- edit(actor,id,{name,description,choice,revision})：operator、creator、draft狀態、revision正整數等於現值；重新固定refs、revision+1，digest更新；revision不符RECIPE_DRAFT_CONFLICT409，不能編published版本。
- draft digest=digest({family_id,name,description,choice,refs})。draftView(id)返回draft加diff:{before:baseSemantic|null,after:currentSemantic}；semantic同digest輸入；published draft保留digest/revision及published_id，不被刪除。
- publish(actor,draftId,{digest,revision})：approver與creator不同、精確digest/revision；再驗refs與template內容／profile未drift、都是published。family下一version在tx算max+1。recipe_version的digest=digest({family_id,version,name,description,choice,refs})（與draftdigest不同）；copy immutable輸入，state published、creator/publisher/time。更新draft published/published_id同tx，不自動建job。完全相同重放若draft已published回原version（即使該版後來retired，不revive）；不同revision/digest拒絕。
- version(id)：返回歷史version且驗semantic digest/正整數version；可retired，不能因新版本、退役或目前refs狀態而修改／重指。usableVersion(id)：version＋必須published＋當下Engine.refs及template current content digests匹配，不可retired。retire(actor,id)：approver、僅改state（重放不重新發布），不刪證據或version內容。
- list()={drafts:RecipeDraft[],versions:RecipeVersionView[],runtime:SimRuntime}，versions含usable:boolean/blocked_reason:string|null；分類輸入失效不讓整頁假空／false success，runtime fault保留唯讀。draftView/version不暗自派送／改refs。

RecipeDraft={id,family_id,name,description,choice,refs,state:'draft'|'published',revision,digest,base_id:null|string,created_by,created_at,published_id?:string,diff?:{before:unknown,after:unknown}}。
RecipeVersion={id,family_id,name,description,choice,refs,state:'published'|'retired',version,digest,created_by,published_by,published_at}；View extends Version {usable,blocked_reason}。
錯誤碼：RECIPE_CHANGED／RECIPE_NOT_PUBLISHED／RECIPE_INPUT_CHANGED／RECIPE_DRAFT_CONFLICT=409；shape/無效ID/enum/revision格式=SCHEMA_INVALID422；角色ACCESS_DENIED403；base/notfound=404；idempotency沿既有codes。不要未分類bad input變成STORAGE_UNAVAILABLE。全部固定strictshape，拒絕額外keys/非plain JSON，不接受URL或實機資料。

API GET /recipes list、GET /recipe-drafts/:id、GET /recipes/:id歷史view；POST /recipe-drafts create需idempotency-key；POST /recipe-drafts/:id/edit input如上；/:id/publish {digest,revision}；POST /recipes/:id/retire {}。原nonce/Host/Origin/role/16KiB JSON不变。
client recipes(),recipeDraft(id),createRecipeDraft(input,key),editRecipeDraft(id,input),publishRecipeDraft(id,{digest,revision}),retireRecipe(id)。parent補shared DTO/client。

DeploymentInput新增recipe_id?；手動mode沿舊image_id/template_ids，recipe mode僅{title,node_id,scenario,recipe_id}，禁止額外image/template/profile覆蓋。parent service在create短tx先idem replay再選usableVersion，複製version.choice與refs，持久record.recipe={id,family_id,name,version,digest}。workorder自己的digest在recipe有值時另含recipe，不破壞舊無recipe單digest。record/get以version(id)歷史校驗provenance與immutable choice/refs，不要求recipe仍published（退役只擋新create，原workorder可繼續）；current template/profile/image drift仍照既有gate阻擋，不繞退休template。draft/newversion不改舊workorder，新recipe版本不得拿來默默刷新舊單。

### 5個worker切片

S=UBI-service edit只新增m1-app/offline/recipes.mjs（完整上述service，不修改server/deployments/Engine）。filetools only，no shell/tests/服務/網路/再派工，parent驗service。
R=UBI-recipe-UI edit只新增m1-app/src/offline/RecipeCenter.vue：完整普通平台介面沿Vue/現有色系，onmount connect+GET dashboard/recipes；operator建draft（name/desc/image/四templates/內建profiles）和revision-controlled編輯，可選已发布版本做base複製新版；displaydiff（escaped/text），approver按當次digest+revision發布，version history/retire、role/busy/runtime/SESSION失效禁寫，不自動submit，stable createkey只成功後rotate；頁內link /deployments?recipe=<version.id>僅navigation不POST。testids recipe-center/role/name/description/image/template-<kind>/timeout/acceptance/create/drafts/versions/editor/save/publish/retire/diff/error。具體動作測試可依DOM列表定位。缺API清楚重啟pnpm offline，不fallback；不要修改App/router/types/client或其他檔，不用shell/tests/再派工。
D=UBI-deploy-UI edit只改src/offline/DeploymentCenter.vue：onconnect GET recipes（舊API404可保留手動mode並提示）；select testid deployment-recipe（manual value空字串或recipe version.id、onlyusable）。URL recipe query從location/search或既有route讀但不自動POST，GET列表取到有效版才預選。recipe mode顯固定inputs/版本，manual控制不得override；create payload只title/node/scenario/recipe_id，手動沿舊payload。selected workorder顯recipe來源name+vN；create後改選單不改舊單。role/busy/ref.value/guard保持，不動R的檔/App/router/backend。no shell/tests/再派工。
T=UBI-native edit只新增offline/tests/recipes.test.mjs，讀本章與core仿fixture，約10個tests：draft同key/衝突、editrevision/digest、role、publish唯一重放/不可編版、base family v2與v1 immutable、retire可歷史不可usable、新pub不建job、refs/template內容/profile drift、strictshape/IDs/runtime/storage commit rollback/唯讀reload。RecipeService方法依本章，parent稍後整合，不跑tests/服務/安裝/shell/再派工。
V=UBI-review review-only本章與既有core/service（新檔派工時未存在，說明限設計review）：refs vs bytes、immutable版本/provenance、retire vs舊單繼續、idemnamespace/replay、revision ABA、scope/credentials/private快照排除、未知/clock/storage、UIrole/ref/不自動POST。無改檔/shell/tests/再派工，不冒稱final review。

### Parent驗收

完整讀各diff/檔案，驗scope/drift才手動納入；backend/server/recipe→workorder來源、shared DTO/client、router/App、HTTP/browser/isolated DB reopen由parent負責。只在同批new synthetic UI新增/既有offline切片，未擴worker snapshot_paths。正常配方v1發布→配方mode新單→9stage/accepted；改draft發布v2不影響v1單；停用v1擋新單但原v1單仍可繼續；approval/role/revision/key/provenance/refs tamper與原unknown no resend都驗。程序重啟/read/reload不發POST、不自動升版。前輪168native/58unit/24workflow/13display保留回歸；不宣稱完整正式M1–M3 accepted或映像bytes已上傳／verified。

## 第六切片：部署失敗復原與重新交付（2026-10-14，同批延續）

使用者已試用部署中心並同意operator申請→approver核准→operator繼續的流程，要求下一個較大功能；Claude接近session limit，本輪2個claude_ubi＋1個codex，合計3，不用claude訂閱、不另開coordinator、不改snapshot_paths。沿用W-06純本地範圍／接收方授權，不含真實快照／其tests/screenshots/dist／憑證。

新增中心內「開機失敗復原」：原第8階段os_deploy failed/BOOT_FAILED_AFTER_WRITE且fence released、無owner、當次recipe/write_completed/generation/image/plan關聯一致、refs未drift、未stop、runtime健康，才可operator申請獨立power_on recovery plan；固定fault=success或unknown-submit（測試情境）。新plan必須original_job_id=該單第8階段原失敗job，refs保持原單選擇。approver另核准，operator執行bounded loop只完成此recovery job，不自動開始第9階段或自動重新驗收。

父端整合確認：既有power_on只更新電源，不把provision deploy failed改active。第9新核准的固定本地collector在12AX全部pass、電源on、非maintenance，且original write/boot-after-write完整證據、matching generation/recipe/refs與已完成獨立recovery一致時，才保存boot-recovery-observation並更新active/ready；不能僅憑電源ack變ready。這是本地模型的新觀察，不是SSH或可信實機collector資格。主端已加此相關驗收邏輯；進階API原power_on本身仍不改active。

workorder存boot_recovery_attempts（舊單缺欄位視為[]）；每attempt={plan_id,approval_id:null|string,job_id:null|string,fault:'success'|'unknown-submit'}，append-only且最多10，只有未派送plan失效可重新準備。任何已派送recovery（unknown/cancelled等）不能另派第二個；原os_deploy失敗的state/original_result/reason/steps/artifacts/events保持原證據，core只新增recovery_job_ids關聯。recovery成功才使第8階段被視為已復原（不是把原job改成成功），可手動prepare第9驗收；completed_count包含此被復原stage，原job仍在phase.job，phase.resolved_by_recovery=true/state=recovered。accepted仍需當前generation的第9驗收12pass/node.workload_ready，power_on成功不等於ready。

未知recovery保持quarantined/no retry；stop操作現在須指向實際recovery child，而不是已failed的原install job，known running currentstep可完成後skip後續，未知不unlock。通知degraded gate視power_on recovery為須暫緩的新變更：prepare、approve、submit與每新claim前檢查；已running currentstep可完成。GET/reload/重啟不派送，refs/drift/clock/storage照舊拒絕。

parent實作service/core/HTTP/client/types。新API POST /deployments/:id/prepare-recovery input={fault:'success'|'unknown-submit'}；POST /deployments/:id/approve-recovery、run-recovery input={}；stop仍原端點，依實際child停。client prepareDeploymentRecovery(id,fault)、approveDeploymentRecovery(id)、runDeploymentRecovery(id)；沒有自動核准/提交/跨階段。

DTO DeploymentView新增can_prepare_recovery:boolean（false for舊server缺欄位），recovery:DeploymentRecoveryView|null（缺欄位null）。DeploymentRecoveryView={original_job_id,plan:SimPlan,approval:SimApproval|null,job:SimJob|null,state:string,blocked_reason:string|null,can_prepare:boolean,can_approve:boolean,can_run:boolean,attempts:[{plan_id,job_id:null|string,state,reason:null|string}]}；phase新增optional resolved_by_recovery:boolean。can_*由server派生；只有此workorder第8失敗的关联可讀/寫告警與恢復，不接任意original_job_id。

Worker UBI-UI edit只src/offline/DeploymentCenter.vue：接shared DTO/client；在中心顯示完整復原區、原失敗/新任務狀態、分別申請(準備)/核准/執行、收合scenario正常/未知、busy/role/runtime锁、reload GET-only。current action中stage recovered顯示「已復原」，原失敗仍能查看job詳情。testid deployment-recovery（section在可申請或有recovery時visible）/deployment-recovery-fault/select/deployment-recovery-prepare/button/deployment-recovery-approve/button/deployment-recovery-run/button。不要改App/router/types/client/service，不執行shell/tests/安裝/再派工。將註解/文案描述為平台流程，不新增離線/fake提示。

Worker UBI-review review-only審查本章／既有core及center：具體最小反例（跨單original、未知重送、原失敗覆寫、proof綁定、stop目標、degraded各gate、accepted/restore/source drift）。無改檔/shell/tests/再派工；不得宣稱看過parent final implementation。建議與實際觀察分開。

Worker codex輕度edit只新增offline/tests/deployment-recovery.test.mjs。先按契約寫6~8小測試：boot-failed第8復原新核准/成功後手動第9與原證據保留（原job唯一允許recovery_job_ids新增），viewer/operator批准越權、新prepare不跨phase、非boot failure/stop/unknown禁派、unknown recovery stop保留fence、不重送、refs/recipe drift拒絕、degraded afterapproval不consume、oldworkorder缺boot_recovery_attempts可讀。service方法名字prepareRecovery(actor,id,{fault}),approveRecovery(actor,id),runRecovery(actor,id)；父端稍後補，可閱讀snapshot既有tests仿fixture。只讀shell/apply_patch寫指定檔，不執行tests/安裝/服務/網路/再派工，不猜最後的精確錯誤碼（驗HTTP與parent final code時定案）。主agent收完整diff/來源並驗scope/drift後手動納入，補API/browser/restart/storage測試。

驗收大功能：boot-failed新单走前8→中心原失敗→operator復原申請→approver新核准→operatorpower_on→仍不ready→手動第9驗收→已交付；原失敗及歷史證據保留、新關聯可檢查。未知復原/stop/reload/實際isolated DB restart保留隔離、零新claim；notifydegraded、refs/recipe/time/storage不能繞過；新HTTP nonce/role/shape保持。舊單與正常9階段不破壞。先整體交付再等使用者意見，不接實機或全面改版。

## 第五切片：可整體試用的部署中心（2026-10-14，同批延續）

使用者要求一次完成較大的可體驗功能。本輪做「部署工作單」九階段與告警處理一頁串接；現有單階段plan/approval/job語義保留，每階段人工核准，不批准正式父workflow/父fence/自動批准。工作單只記錄階段attempt關聯，不持有hardware-like fence；未知仍停住。全為既授權本地純合成範圍，原四個snapshot_paths不改；src/offline/下新增Vue在既有allowlist內，不傳真實snapshot/tests/dist/憑證，主agent本地整合router/App。

固定deployment-catalog.mjs exports deploymentStages=深freeze9[{id,label,operation,description,destructive}]：manage/納入管理/node_manage/false，inspect_before/部署前盤點/inventory_inspect/false，erase/完整擦除/native_erase/true，inspect_after/擦除後盤點/inventory_inspect/false，raid/建立RAID/raid_build/true，provide/可供部署/node_provide/false，network/綁定網路/vif_bind/false，install/安裝OS/os_deploy/true，acceptance/交付驗收/acceptance_check/false。description用普通平台語言說明本階段用途，不說假資料或已認證。deploymentScenarios=深freeze6[{id,label,fault_stage,fault}]：success/正常部署/null/success，erase-partial/擦除不完整/erase/partial-erase，submit-unknown/提交結果未知/erase/unknown-submit，boot-failed/開機失敗/install/boot-failed，ax-fail/驗收失敗/acceptance/ax-04-fail，ax-unknown/驗收結果未知/acceptance/ax-12-unknown。

DeploymentInput={title:string<=80,node_id,image_id,template_ids:string[4],scenario:上述id,timeout_profile_id?,acceptance_profile_id?}；workorder選擇refs在create固定，不可任意換；每階段prepare重新驗原refs與現狀，產新plan，approver approve當次digest，operator run提交同一phase的一個job後bounded40tick只完成此階段，不跨階段自動派送。prepare下一階段仍手動；expired/unsubmitted plan可另prepare保留舊attempt；未知/已派送不能另prepare。只允許驗收已知終態失敗且fencereleased時「重新驗收」，新plan fault=success且新批准，原失敗artifact保留。stop只停止工作單後續／呼叫當前job stop，不clear未知fence。create有actor/key/payload去重、一節點一active工作單與NODE_BUSY檢查；無parent resource lock。

NotificationQueue在本地DB保存delivery attempt與receiver receipt：每個alert_id有穩定delivery_key，已delivered不能再次送；reject明確未接受可人工補送；lost-ack外部本地receiver先記receipt再丟回執，狀態unknown只能查receipt不可再次送；sending/unknown都不得以reset或換key繞過。sink enum=healthy/reject/lost-ack，operator設定，全持久化且沒有URL/credential輸入。新破壞階段prepare/新submit在sink非healthy時NOTIFICATION_DEGRADED阻擋；此gate限部署中心；已running currentstep可完成，下一claim停住，不取消硬體或影響原advanced API。人工ack只標告警已讀，不當delivery/fence證據。receiver是本地model，不宣稱真email/通知投遞資格。

主agent在types/client定案DTO並實作backend/tests。API /deployments GET list/POST create(idempotency-key)；GET /deployments/:id detail；POST /deployments/:id/(prepare|approve|run|stop|retry-acceptance) input={}；POST /deployments/:id/(send-alert|reconcile-alert|ack-alert) input={alert_id}；POST /notification-sink input={mode}。共享nonce/origin/role/strictshape保留。

DeploymentView={id,title,node_id,node_name,scenario,state,blocked_reason,current_index:number|null,completed_count:number,phases:DeploymentPhase[],node:SimNode,runtime:SimRuntime,alerts:DeploymentAlert[],sink_mode,accepted:boolean,can_prepare,can_approve,can_run,can_stop,can_retry_acceptance,created_at,updated_at}；state=ready/awaiting_approval/approved/running/needs_attention/delivered/stopped。DeploymentPhase={id,label,description,operation,destructive,state,plan:SimPlan|null,approval:SimApproval|null,job:SimJob|null,attempts:[{plan_id,job_id:string|null,state,reason:string|null}]}。DeploymentAlert={id,code,job_id,reason,delivery:'pending'|'sending'|'failed'|'unknown'|'delivered',acknowledged:boolean,attempt_count:number,delivery_key:string,receipt_id:string|null}。DeploymentList={items:DeploymentView[],stages:stagecatalog,scenarios:scenariocatalog,sink_mode}。

client offlineApi methods: deployments(), deployment(id), createDeployment(input,key), prepareDeployment(id), approveDeployment(id), runDeployment(id), stopDeployment(id), retryDeploymentAcceptance(id), sendDeploymentAlert(id,alert_id), reconcileDeploymentAlert(id,alert_id), acknowledgeDeploymentAlert(id,alert_id), setNotificationSink(mode)。沒有自動refresh mutation或自動重送。

workers：Codex輕度只新增offline/deployment-catalog.mjs及offline/tests/deployment-catalog.test.mjs，允許只讀shell，apply_patch寫指定檔，不執行tests/服務/網路。Claude中度只新增src/offline/DeploymentCenter.vue，完整可試用頁；使用上述DTO/client（父端稍後補），onmount connect+GET dashboard/list，只有明確button會mutation；title/機器/映像/四範本/預設profiles/六情境選擇、可用offlineApi.register新增sim-*目標、workorder列表、九階段進度及用途、当前plan與核准／run／prepare/stop/retry驗收、驗收12AX、job reason/events（可呼叫details）、告警ack/send/reconcile與sink狀態控制，role/busy/runtime鎖、連線未知不重送。視覺沿用灰藍/teal ElementPlus，但給非開發者正常語言；testids deployment-center/deployment-role/deployment-node/deployment-title/deployment-scenario/deployment-create/deployment-list/deployment-prepare/deployment-approve/deployment-run/deployment-stop/deployment-retry/deployment-phases/deployment-checks/deployment-alerts/deployment-sink/deployment-error。選擇workorder和reload GET only；不要router/App/其他檔、shell/test/再發包。claude_ubi較重review-only依本章/舊core評估workorder非parentfence、admission/refs/phase proof、unknown/restart/stop、alertstablekey/receipt/lostack/degraded作用域與誤認真投遞，列具體反例；不改檔、不跑shell/tests、不假稱finalcode已review。

驗收整體：正常新workorder從入庫→九stage獨立核准→交付；AX失敗→告警failed補送/unknown查回執/人工ack→新驗收不覆寫旧failed→交付；partial/unknown→工作單與原fence保留、stop/reload不解除；sink degraded禁止新破壞提交但currentstep對帳可完成；同createkey/submitplan不能重复job；跨工作單alert不能讀寫；active duplicate/order空白/refdrift拒絕；oldAPI頁面errors不假成功。每份workerdiff/source drift由父端驗收，未來完整正式信任差距保留。

## 第四切片：12AX fail/unknown矩陣（2026-10-14，同批延續）

沿用本批已授權純離線範圍與四個snapshot_paths，不新增外送資料。畫面維持正常平台文案，實際仍是本地simulator；不變更SSO、真collector、正式profile/Q或44T/21AC核准。

固定新增24個fault ID：ax-01-fail/ax-01-unknown～ax-12-fail/ax-12-unknown，格式小寫兩位數；原7個fault繼續兼容。新增fault只允許acceptance_check/reboot_graceful（這两operation包含驗收），其他operation返回SCENARIO_OPERATION_MISMATCH。fault已是frozen plan digest的一部分，不新增可任意送report的HTTP端點。

固定catalog m1-app/offline/acceptance-cases.mjs exports：acceptanceChecks=深freeze [{check_id,label}]，12labels=身分與世代/映像與部署配方/作業系統與開機/Cloud-init/主機與存取/網路/掛載與佈局/RAID與同步/NVIDIA GPU/DOCA與RDMA/安全與執行環境/時間與新鮮度；acceptanceScenarios=深freeze24[{id,check_id,result:'fail'|'unknown',label}]；acceptanceFault(fault)=精確查找的新24record或null（非字串/未知/prototype不得命中）。不含legacy映射，由主agent保留舊core行為。

dashboard新增optional acceptance_checks/acceptance_scenarios DTO，舊server缺欄位UI仍可用。新check顯示label/required/result/waiting/reason_code/deployment_generation；不改profile v1必選12项或允許N/A。強制失敗/未知不能掩蓋既有AX02/05 recipe mismatch、AX08未同步等自然阻擋；未知不叫pass，不給workload_ready。fail→readiness failed/job failed/OS_ACCEPTANCE_FAILED；仅unknown→readiness validating/job failed/OS_ACCEPTANCE_UNKNOWN（表示collector已完成但驗收目標未達，並非未知硬體提交）；若AX08是自然pending仍STORAGE_SYNC_PENDING。沒有新job state/reset/unknown-resend，主collector一個claim，證據artifacts保留歷史。

Workers：Codex輕度只新增catalog與offline/tests/acceptance-cases.test.mjs，允許快照內只讀shell/用apply_patch寫指定檔，不能執行tests/網路/服務。Claude中度只改src/pages/OfflineWorkbenchPage.vue：接optional catalog，fault下拉顯示24中文label且只在支援operation可選；變更operation時不適用的新fault重置success，只改未freeze選單，既有plan保持原值；表格显示check metadata，保留id/testid/role/busy/不重送与故障實驗室。主agent補types/core/HTTP/瀏覽器tests。claude_ubi較重review-only審查這份模型、unknown/recipe/RAID優先序、freeze/恢復/歷史證據與不冒認資格；無shell/改檔/再派工。

验收：25全pass/12fail/12unknown＋legacy AX04/自然AX08、自然recipe mismatch不能被unknown降級、錯operation拒絕、frozen fault drift拒絕、原失敗後新核准驗收job保留舊artifact、generation變更清除目前check投影但不刪歷史；HTTP nonce/role/shape/invalid case；UI故障選單與表格、選擇變更不改舊plan、reload保留原報告、不出現fake/離線提示。仍有真GPU/IB/N/A/profile差異及可信collector缺口。

## 同批延續第三切片：reopen與隔離故障實驗室

使用者要求先測重新開網頁不崩潰，再繼續；主agent已於既有5173完成只讀reload/tab reopen，無POST/5xx/JS errors，job/approval/templates不變，不啟停使用者服務。本輪仍只外送原snapshot_paths的純合成程式與本任務書；沒有新增白名單或真實資料，不傳手動live-page tests/report或dist。

新增獨立diagnostic crash lab，不改既有Engine的hardware-like effect、不回復或刪除使用者SQLite、不把lab evidence拿來解鎖工作台job。lab每次開兩個獨立SQLite :memory: store（platform與外部mock ledger），外部send不得在platform交易內，固定sim命令與logical ticks；復原platform checkpoint不會復原外部ledger。這只是model-level crash simulation，不是process kill或實機dispatcher資格。

### 固定模組契約／workers

Codex輕度只新增 `m1-app/offline/crash-cases.mjs`、`m1-app/offline/tests/crash-cases.test.mjs`：export深度freeze的crashCases array，record={id,cut,title,description,expected_calls,expected_state,expected_fence}，再export getCrashCase(id)（未知字串／prototype names拒絕DomainError SCHEMA_INVALID）。可用唯讀shell讀其隔離快照，不能執行tests/安裝/服務/網路，apply_patch寫指定檔。Claude中度只新增 `m1-app/offline/crash-lab.mjs`（export同步 runCrashCase(caseId)）、`m1-app/offline/tests/crash-lab.test.mjs`；file tools only、不能shell。Claude_ubi較重review-only本設計／目前core，回最小反例／邊界，不改檔不再派工。主agent整合API/UI/types/client與瀏覽器／HTTP測試，逐份diff/drift手動採納。

固定scenario catalog（id/cut/calls/final-state/fence）：C1/C1/1/succeeded/released；C2/C2/1/succeeded/released；C2-no-isolation/C2/0/awaiting_operator/quarantined；C2-expired/C2/0/blocked/released；C2-stopped/C2/0/cancelled/released；C3/C3/0/awaiting_operator/quarantined；C4-zero/C4/0/awaiting_operator/quarantined；C4-one/C4/1/succeeded/released；C5/C5/1/succeeded/released；C6/C6/1/succeeded/released；C7/C7/1/awaiting_operator/quarantined；C7-empty/C7/1/awaiting_operator/quarantined；C7-late/C7/1/awaiting_operator/quarantined；C8/C8/1/succeeded/released。

runCrashCase report={id:'sim-crash-run-UUID',case_id,cut,title,mode:'ISOLATED_CRASH_LAB_ONLY',outcome:'passed'|'failed',before,recovered,final,external,trace,checks,limitations}; before/recovered/final={job_state,intent_state,fence,submission_count,original_result,deadline_tick:number|null}; external={calls:number,late_calls_prevented:number,sender_revoked:boolean,effect_state:string,independent_store:true}; trace[]={seq:number,actor:string,action:string,detail:string}; checks[]={name:string,pass:boolean,detail:string}。只回JSON primitives，無DB handle／endpoint／path／credential；created_at由主engine存run時補。

### 切點語義（有界候選，不核准W-02 shared contract）

- C1：admission/intent commit前故障，實際原calls=0。證明無restore/claim、舊sender已撤銷、批准/gates有效後，新首次admission可send1→可信sim completion/release。
- C2：prepared未sending，原calls0；舊sender必須真的revoked（memory capability禁送，不是DBepoch），未曾sending、無restore、批准與gates有效、無stop，才首次sending→send1。no-isolation不可send/release；expired/stopped舊senderrevoked且從未sending可安全blocked/cancelled、calls0。
- C3：sending commit後socket前，測試實際calls0但平台不可因debug count0而認定安全重派；重放/恢復不send，隔離unknown。
- C4：in-flight丟失回應，zero原calls0仍unknown；one原calls1，先unknown且不重送，readonly observer可把外部當次關聯receipt持久化，ack不等於complete。mock effect先完成，再保存correlated completion與release evidence才succeeded/released。
- C5：外部接受calls1但DB未保存ack；恢復只讀外部ledger，同C4-one，不重送。
- C6：ack已保存calls1、effect仍working；不得因ack或idle字串release；完成且correlated proof落platform、senderrevoked才release。
- C7：原sending/send1後platform回prepared checkpoint（或C7-empty回無job），独立restore-window flag保留且domainquarantine；無job／count0不是idle。禁止新sender、不得重派prepared。即使外部completion可對帳，rollback歷史仍不完整，維持awaiting_operator/quarantined，不autoclear restore flag。
- C7-late：原sender在sending commit後暫停/socket前，restore後新sender被拒；舊sender仍能延遲送出第一次call（trace要展示，反證DBepoch防硬體），之後真revocation阻擋再送；actualcalls1，不增加platform新dispatch，保持restorequarantine。
- C8：completion已保存但release未保存，重啟只重驗當次completion/node-domain correlation、senderrevoked/idle與已落盤證據，才release；不send2，不覆寫原succeeded。

Observer不呼叫send。回應、completion、releaseproof分別落platform短交易；outerlabrunner不持有platform交易跨mock send。每case重放至少2次無增加calls；錯receipt correlation／缺證據不能release。不得使用catalog.expected_*來拼結果或用固定checks pass=true冒充實際模型；expected只用於最後對照。測試要看到外部store獨立、C7/C7-empty缺job/count0仍隔離、C7-late舊sender直到revoked仍可send的反例。全面fixture字段是合成，未知不能說hardware stopped、沒有實機adapter。

## 同批延續：離線可靠性第二切片

仍使用同一 W-06 授權和既有 snapshot_paths；不新增外送目錄、不包含真實資料。主 agent 補持久 clock watermark／fail-closed storage 狀態，版本化 timeout／acceptance profiles 與 frozen refs，以及 isolated DB restart regression。不是實機 dispatcher 或 backup/restore 工具，不修改既有使用者 SQLite。

本輪 worker 邊界（取代以下第一輪派工分配，保留原要求作歷史）：

- codex 輕度：只新增 `m1-app/offline/tests/restart-matrix.test.mjs`，對現有 API 補 queued/running/unknown/terminal restart、idempotency/fence/事件序號 regression；不改 engine。首次因無文字 file-read tool 且禁止 shell 未產出，保留 job 64480b27d108；經主 agent 檢查後允許新 job 只用 shell 的唯讀 rg/sed/head 讀取其隔離快照，仍禁止測試執行、安裝、服務、網路和 shell 寫入。
- claude 中度：只新增 `m1-app/offline/profiles.mjs` 與 `m1-app/offline/tests/profiles.test.mjs`，提供靜態 immutable 候選 timeout/acceptance profiles 和嚴格 validator；不改 engine/UI/API。
- claude_ubi 較重：review-only，分析現有 engine 的時鐘回退、資料保存失敗、重啟／舊資料語義，提供具體反例與有界離線修正建議，不修改檔案。不宣稱 effort 控制有效。

主 agent 執行測試、逐份檢查 diff/drift、手動納入與整合；三 worker 不再派工、不連線實機、不安裝或啟動服務。

2026-10-13 使用者明確選完整離線版，介面重設計延後，並授權本批純離線任務書、候選規格摘要、simulator／SQLite 後端、指定前端程式外送至 OpenAI／Anthropic 訂閱 CLI 與 UbiLink（token-service.ubilink.ai）。真實資產／映像快照、相关 tests／screenshots、dist、憑證、SSH/BMC/OpenStack/IPA 實機資料不在授權範圍。

本批是可操作 simulator，不是正式 M0/M1/M2/M3 sign-off，不接受 Q／shared baseline 變更，沒有實機 adapter。使用候選離線 namespace /offline-api/v1，不冒充 W-02 已接受的正式 API。

## 已建核心

Node 24.19.0 的 node:sqlite；本地 SQLite records、durable per-job events、unique node/domain fence、actor-bound idempotency、audit、artifacts、本地 alert outbox。角色是合成 viewer/operator/approver 展示，不是身分認證。模板草稿、樂觀revision、digest-bound另一角色publish；published內容不可變、retire停新引用。

SimNode 只允許 sim-* 名稱，真實快照永遠只是唯讀，無 credential 或網路目標輸入。十九個候選 operation ID 沿用既有命名：asset_register、node_manage、inventory_inspect、native_erase、raid_build、node_provide、vif_bind、os_deploy、os_reinstall、deployment_release、power_on、power_off_graceful、reboot_graceful、power_force、failure_reconcile、maintenance_set、maintenance_clear、failure_manage、acceptance_check。

Frozen plan 綁 node revision/generation、OS/IPA image digest、四種 template refs/digests、fault scenario、expiry；approval 獨立角色且綁plan digest；submit 一次消耗approval，duplicate同key回原job、不同payload拒絕。全部node/domain key交易內一起取得。

Advance 是顯式離線模擬tick：step每次最多一個submission claim，durable起點/deadline；unknown不重送；restart running→reconciling，不重置deadline／釋放fence。stop-after-current-step不取消已開始的erase，完成後skip未提交後續；不把部分執行叫成功。partial5/6 erase隔離／阻擋RAID；完整擦除後需新inventory才能RAID。Deployment寫入會更換generation／使erase證據過時，active不代表ready。AX01–12全為固定合成驗收，pendingRAID／cloud-initfail不能ready。bootfailed-after-write可新power_on recoveryplan／approval／job，原failed永久保留且Ironic管理分歧仍不ready。

九階段演示：node_manage → inventory_inspect → native_erase → inventory_inspect → raid_build → node_provide → vif_bind → os_deploy → acceptance_check。每階段新plan/approval/job，尚未接受的父workflow不啟用、不隱含自動核准。fault選項：success／partial-erase／unknown-submit／boot-failed／acceptance-failed／raid-pending。

## Worker 邊界

- codex：輕度補 policy tests，只寫 m1-app/offline/tests/policy.test.mjs；純讀必要policy/engine及現有tests，不執行腳本、安裝或服務，不改核心。
- claude：中度實作 m1-app/src/pages/OfflineWorkbenchPage.vue，只依 src/offline/client.ts/types.ts；不改router、context、App.vue或共用契約，主agent負責整合和測試。file tools only，不用shell。
- claude_ubi：較重只讀核心review。以engine/server/policy/tests找具體crash/approval/idempotency/fence/stop/evidence問題；不改檔／不再派工，回finding的行號／反例與界線。沒有強度參數。
- 三者不接觸任何實機、其他workers或 CLI、model endpoint、憑證。不得稱測試已跑（主agent負責），不自動合併。

## 前端切片要求

保留目前灰藍／teal Element Plus風格、不重設計。新增離線工作台route由主agent整合。

OfflineWorkbenchPage 使用 offlineApi.connect/dashboard/eligibility/details；提供role selector（合成、非SSO）、連線/錯誤/重讀；Node選取／sim-name入庫；清楚六維/RAID/generation/sync與sim-only身分；由server eligibility顯示操作可用／禁止原因；operation/image/four-template/fault選擇→freeze plan→approver批准→operator submit idempotency key。

Templates tab：四kind defaults、published列表、JSON draft editor限server schema、baseline/after diff、draft edit/publish／retire。Image metadata展示／sim-name註冊，沒有bytes上傳或真實qualification。

Jobs tab：選job、state/fence/original_result/links、steps／單次claim/deadline、events按seq、sim artifact digest/payload。operator可advance一個tick或bounded40tick完成同job；一旦terminal/reconciling/awaiting_operator立刻停止，不重試；stop_after_current_step；readonly reconcile；bootfailed回復plan。不得加入reset/forceunlock/未知retry按鈕，不提供全流程自動批准。

Audit/alerts tab：持久紀錄，本地outbox-only不冒充告警已投遞。沒有真實KVM、SSH/OS collector、SSO、NetBox、Ansible、batch／GB300資格。

API DTO在src/offline/types.ts；client在src/offline/client.ts。UI可自行以現有class panel/page-heading和 scoped CSS布局；所有不可信文字插值、不用v-html。async操作統一busy/error、finally恢復、不可重複按鈕。API結果未知時不自动重送submit；保留原idempotencykey供使用者明確重讀/同key恢復。

## 驗收

主agent：native node offline tests，pnpm typecheck/test/build，Playwright完整9階段與故障/原失敗保留／模板／角色／reload。原純展示54unit/13browser不能回歸。現有真正快照不進API／不被sim操作。DB與preview本地loopback，source sharing單獨manifest白名單，所有结果檢查diff/source drift/scope。
# 第三切片續作：平台介面文案整理（2026-10-13）

使用者要求移除畫面「離線／假資料／合成／模擬」開發提示，維持現有頁面結構，呈現一般平台操作語言。延續本批W-06純離線程式授權；coordinator snapshot_paths不擴大，非白名單的展示頁由主agent本地修改。資料、路由、內部ID、mode校驗、roles、gate與資料持久化契約保持原語義；不得將unknown／未驗證／未投遞改稱通過或已完成。開發及驗證文件仍如實記錄本地simulator界線。

本輪：Claude edit只改m1-app/src/pages/OfflineWorkbenchPage.vue的呈現文案；Codex edit只改m1-app/src/offline/client.ts的使用者連線錯誤文案；claude_ubi review只讀指定白名單來源提出遺漏／誤導風險清單，不改檔。各worker不得再發包或操作shell；主agent檢查diff/drift、手動納入，跑受影響UI及連線驗證，完成上輪報告與預覽服務收尾。

## 第八切片：批次部署中心（2026-10-14，同批純離線延續）

主agent審查補充：尚無任何entry job／claim的prepared或approved wave可由operator明確supersedeWave(actor,id,{wave_id,digest})，API supersede-wave；保存舊wave state=superseded和原計畫/批准，不改原digest、另audit，再用新prepare key凍結新輪。任何已submit/未知entry拒絕；舊token不能run下一輪。UI顯示「撤回未提交本輪」並可再準備，GET/reload不自動執行。wave enum增superseded、BatchView optional can_supersede、client supersedeBatchWave。此補充為parent整合，不改已派出的snapshot或worker範圍。

使用者已要求實作「客戶兩櫃，同一配方、多選機器」完整流程。只處理simulator，無NetBox/真拓撲/硬體/憑證/發布/正式FR14驗收，snapshot_paths不變。主agent本地處理router/App/API/DTO/e2e/docs；外送僅本任務書、offline與src/offline合成code。worker不可shell/執行tests/再派工，候選需完整diff/drift人工驗收。

### 固定契約（實作基準）

AssetService 新檔 offline/batch-assets.mjs exports BatchAssets(e): list() => {items:BatchAsset[],runtime}; register(actor,{customer,rack,count},key) => 同list。BatchAsset={node_id,node_name,asset_id,domain_id,customer,rack,digest}；persist kind batch_asset keyed node_id，digest覆蓋其餘欄位。customer/rack plain text 1..40 禁<>/control；count int1..8；key8..100 alnum-hyphen。operator-only、same actor/key/samebody replay-first、不重複同customer/rack（一櫃一次新增）、一次交易用 e.register('operator',{name:'sim-fleet-'+UUID短字串}) 建count nodes與asset映射；每個node獨立domain，不假設真共享控制。list只GET、不seed、不post、驗hash/primarykey/node name asset domain映射；runtimeblocked只讀。其他普通sim node無位置不自動編造rack，暫不進批次。

新檔 offline/batches.mjs exports BatchCenter(e)，重用 new DeploymentCenter(e,{batchMode:true})。方法list() => {items:BatchView[],runtime}; get(id)；create(actor,input,key)；approve(actor,id,{digest})；release(actor,id,{digest})；prepare(actor,id,key)；approveWave(actor,id,{wave_id,digest})；run(actor,id,{wave_id,digest})；stop(actor,id)；childAction(actor,id,{deployment_id,action,fault?})（recovery-prepare/recovery-approve/recovery-run/retry-acceptance）。不修改Engine/core/DeploymentCenter；主agent補後者batchMode與直接mutation gate。

BatchInput={title,customer,recipe_id,node_ids:string[1..64],canary_ids:string[],limits:{global:1..8,per_rack:1..4,per_domain:1},scenario:'success'|'erase-partial'|'submit-unknown'|'boot-failed'|'ax-fail'|'ax-unknown',fault_node_id?:string}；IDs唯一sim-* <=120；canary精確每個selected rack一台，全部在node_ids；全部同customer且有驗證BatchAssets映射。scenario非success必需選一個fault_node_id在members，只有此child注入情境，其餘success；success不許fault_node_id。sorted node/canary IDs正規化，先嚴格shape/primitive/array validate再digest。recipe published usable，batchcreate一次短交易建立所有child部署單、batch_member keyed deployment_id={batch_id,node_id,asset_digest}以及batch、獨立batch_admission；任一node busy/已有active單則整批rollback，無job。newchild保存固定recipe版本；key重送回原單（配方已retired仍replay），改payload409。

BatchRecord immutable digest綁title/customer/recipe source/choice/refs/member snapshots（asset各欄與deployment_id/scenario）/canary_ids/limits；mutable approved_by/released_by/stopped/wave_ids timestamps不入此digest。recordget驗digest、child node/recipe/choice/refs/membership、當前asset與node domain/name identity吻合，不把拓撲drift當empty。creator sim-operator與sim-approver分開。approve/release精確digest；approve不批准任何child plan、不建立jobs；release需當下每櫃canary child accepted=true、runtimehealthy/refs unchanged、approved且未stop。retire配方不改原batch；underlying input drift仍阻擋。批次approved前不prepare，released前只有canary cohort能操作。GET/reload/restart零auto mutation/dispatch。

每個wave只涵蓋同一九階段中的有限機器，prepare不跨stage、不auto approve；cohort若任何needs_attention/unknown/stopped或非accepted terminal，全批暫停派新wave，但允許指定已知故障的獨立復原/新驗收。先取cohort最低current_index，按node_id固定排序，最多global台、每rack per_rack台、每domain1台；同domain已被任何job fence占用不再派，底層e.owner仍權威。prepare调用child.prepare（各自產plan）在一次短交易並凍結wave条目。wave prepare idempotency actor/batch/key namespace，成功返回後新key才是新請求。已有unfinished wave直接返回，不多產plan。完成canary全部9stage且accepted後才can_release，不自動放行。

WaveRecord={id,batch_id,index,phase_index,digest,state:'prepared'|'approved'|'running'|'completed',entries:[{deployment_id,node_id,plan_id,plan_digest,approval_id:null|string,job_id:null|string}],created_at,approved_by:null|string}。wave digest只綁 id/batch_id/index/phase_index/entries deployment_id,node_id,plan_id,plan_digest（批准/job不入）。approveWave exact wave_id/digest、approver、當前wave與allchild plan unchanged/preflight全通過才原子批准child plans；失效任一不部分approve。run operator exact approved wave_id/digest，不hold parent tx across execution；只執行凍結條目，已有succeeded child不再執行/不進下一階段；每child仍重驗refs/approval/node/fence，再各自bounded run。遇失敗/unknown/degraded/drift停止剩餘新claim，保留已成功與未執行；wave可顯示completed with failure與blocked_reason，不重試unknown。runtime/storage錯誤不自動resume，重開只讀；未執行的既有approvedwave需人工run，絕不新auto claim。wave_entries job綁定可由當前child frozen plan的attempt重讀，不因中途process死漏寫而duplicate。stop只停止後續與必要child.stop，不clear fence。wave容量為本地同步執行的批次寬度，不宣稱已具正式並行scheduler。

childAction必須belongs batch且approved、在activecohort、未stop；只重用現有prepareRecovery/approveRecovery/runRecovery/prepare(retry=true)，分角色；原unknown不可retry。復原成功仍須新核准第9驗收。可在全部entries終態後將wave標completed，才能新prepare；不可跳過尚未執行條目偷偷做next wave。

BatchView={id,title,customer,recipe:RecipeSource,digest,limits,approved:boolean,released:boolean,stopped:boolean,state:string,blocked_reason:string|null,runtime:SimRuntime,members:BatchMemberView[],wave:BatchWave|null,can_approve:boolean,can_release:boolean,can_prepare:boolean,can_approve_wave:boolean,can_run:boolean,can_stop:boolean,created_at:string}。BatchMemberView={node_id,node_name,rack,domain_id,canary:boolean,deployment:DeploymentView}。BatchWave同WaveRecord。聚合計數從members真結果派生，不用1台成功當all交付。只有allmembers accepted && !stopped且runtimehealthy/refsvalid才state delivered；失敗原結果保留。不存父硬體fence。

API GET /batch-assets,/batches,/batches/:id；POST /batch-assets与/batches(idempotency-key)；POST /batches/:id/approve,/release input{digest}；prepare input{}+idempotency-key；approve-wave/run input{wave_id,digest}；stop input{}；child-action上述payload。沿用nonce/Host/Origin/body16KiB。client batchAssets(),registerBatchRack(input,key),batches(),batch(id),createBatch(input,key),approveBatch(id,digest),releaseBatch(id,digest),prepareBatch(id,key),approveBatchWave(id,wave_id,digest),runBatch(id,wave_id,digest),stopBatch(id),batchChildAction(id,input)。DTO寫shared types，worker UI只import，主agent補。

### worker切片

- asset edit僅 offline/batch-assets.mjs：嚴格schema/role/hash/idempotency/原子register/position identity validator，沒有自動seed。
- service edit僅 offline/batches.mjs：依上述契約，完整有限wave/canary/version/replay/drift/role/stop/recovery、安全partial存續，不臆測automaticallrun。
- ui edit僅 src/offline/BatchCenter.vue：沿用正常平台語言與目前灰藍teal，無離線/fake標籤。onmount connect+GET assets/recipes/batches；explicit register-rack form customer/rack/count（default customer客戶A/rack A-01/count3），成功不auto submitbatch。customer/rack filters＋checkbox多選、每rackcanary radio、fixedrecipe/limits/title/scenario/fault-node選項；選失效recipe不auto替換manual。建立批次後summary精確scope/digest折疊、approval/release buttons，wave prepare/approve/run只當階段；phase名稱與操作用途、已交付/失敗/待放行counts、逐機9stage/current reason/link `/deployments?deployment=ID`只導頁；未知/blocked需顯示，不render fake success。child recovery與新驗收按sharedservice API，保留原failed evidence，可details折疊；GET刷新only、role/busy/runtime/error locks、明確舊API404重啟提示，不auto retry。testids batch-center/role/error/customer-filter/rack-filter/select-all/asset-NODEID/canary-NODEID/recipe/title/global-limit/rack-limit/scenario/fault-node/create/list/open-BATCHID/approve/release/prepare/approve-wave/run/stop/members/wave/register-customer/register-rack/register-count/register-rack-submit/reload/recovery-prepare-NODEID/recovery-approve-NODEID/recovery-run-NODEID/retry-NODEID。checkbox filtered select-all只選可見不偷偷選其他客戶；customerchange清selection/canary。mobile可橫scroll表但page不overflow；不要App/router/types/client/其他檔。
- tests edit僅 offline/tests/batches.test.mjs 和 batch-assets.test.mjs：node:test純合成fixture，e=newEngine({path:':memory:',now固定clock}); 建recipe四templateDefaults先draft/publish，BatchAssets.register兩櫃2nodes，按canary每櫃1。測完整9stage canary/release/rest9stage、錯role/shape/duplicate/canary selection、no-job approval/get、retirednewcreate vs replay/oldpin、wave exactdigest/duplicate run不nextphase、limits、stop/unknownfence、transaction rollback、新runtime/read/reopen無auto。不用未來code精確錯誤碼猜测；主agent執行與補HTTP/browser。
- review review-only不改檔：審契約/現有DeploymentCenter/Engine，列phase approval/partial-run/idempotency/source drift/bypass外部子單入口/canary與shared-domain反例，區分建議与已觀察，不假稱看過finalcode。

