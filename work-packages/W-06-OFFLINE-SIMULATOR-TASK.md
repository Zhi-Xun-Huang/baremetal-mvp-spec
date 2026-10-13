# W-06 完整離線平台第一輪實作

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
