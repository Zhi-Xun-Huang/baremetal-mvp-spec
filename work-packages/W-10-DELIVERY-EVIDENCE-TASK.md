# W-10 交付驗收與證據中心（候選本地功能，2026-10-20）

## 授權與界線

本批使用者授權純合成契約、指定前後端程式及測試送 Anthropic Claude CLI／
UbiLink claude-ubi，受控更新同一 WSL coordinator 白名單。最多32，worker不得再派工。
不外送真實 Demo 報告／主機資料／日誌／憑證／adapter，不操作任何實機或 Demo。
僅改原 m1-app 本地 simulator，不是正式硬體接入或量產資格。

## 產品交付

新增 `/evidence` 驗收與證據中心，從部署中心連入同一張工作單。
區分作業流程完成、OS 已開機、RAID 同步中、GPU 僅辨識、完整交付證據待簽核。
本輪新增的是獨立驗收台帳，不改寫原 deployment.accepted／原 AX-01～12、
不解除原 fence、不對未知工作重試。原 accepted 只作本台帳簽核的必要而非充分條件。
UI 明示「原流程」與「交付證據簽核」不同，不能把本地情境當真實硬體證據。
不重做介面風格，不延長觀測時間、不竄改舊結果、不自動收集或簽核。

## 固定契約（worker 必須依此實作）

`offline/evidence.mjs` export `EvidenceCenter(engine)`，使用現有 Engine records/tx/audit，
內建 DeploymentCenter 唯讀投影；不改 engine.mjs/deployments.mjs 或既有 DB/fence schema。
methods：

- `list()` -> `{items: EvidenceView[], scenarios: EvidenceScenario[], runtime:SimRuntime}`。
- `get(deploymentId)` -> EvidenceView，讀取無新 observation／certificate／job。
- `observe(actor,id,{scenario,expected_binding_digest},key)`，僅 operator；8..100英數連字號 key；
  strict shape、scenario enum。短 tx 內核對 current binding，保存新不可變 report 及 request 去重，audit。
  同 actor/key/同 input 重放不新增，改 input 拒絕 IDEMPOTENCY_CONFLICT；get view 不自動follow其他report。
- `signoff(actor,id,{report_id,digest,expected_binding_digest})`，僅 approver 且不是 report作者。
  短 tx 內重驗最新 report、report hash、當前 binding、健康runtime、原流程accepted、
  無node fence、全部check pass且未過期，保存不可變 certificate 與 audit。
  完全相同 report 簽核重放不增紀錄，不能因重放使失效的簽核復活。

Binding = `{deployment_id,node_id,generation,deployment_digest,job_refs:[{id,plan_digest,state}]}`。
job_refs 依 phase 順序，取各 phase 最新 job（不存在略過）；加 recovery 最新job 如有。
binding_digest = engine.digest(binding)。不是外部 attestation。

Check id 固定8項：`inventory`,`erase`,`os_storage`,`os_boot`,`network`,`gpu_driver`,`gpu_load`,`reboot`。
Check = `{id,title,result:'pass'|'pending'|'fail'|'unknown'|'stale',reason:string|null,observed_at:string,source:'simulator'}`。
基礎結果必須受原 phase/job/node 限制：inventory=盤點完成、erase=擦除完成、os_storage=RAID建立
且sync完整（不是有raid物件就pass）、os_boot=install succeeded或經recovery、network=vif階段完成，
gpu_driver/gpu_load/reboot 需對應原驗收checks通過；沒有依據就是pending/unknown，不合成通過。
原流程未 accepted 時無論情境均不得簽核。

Scenario enum（純合成、無任意檔案/URL/命令/JSON輸入）：
`complete` 全部依基礎；`raid_syncing` os_storage=pending；
`gpu_detected_only` gpu_load=unknown（driver仍受基礎）；`stale_inventory` inventory=stale，
觀測時間比現在舊31分；`partial_erase` erase=fail；`unknown_operation` os_boot=unknown。
情境只能讓基礎更差，不能把原failed/unknown改pass。每次observe新report，舊report不覆寫。

Report = `{id,deployment_id,binding,binding_digest,scenario,checks,created_by,created_at,digest}`。
digest對除了自身digest的完整語意計算；每次get/簽核需驗hash，損壞fail-closed。
Certificate = `{id,deployment_id,report_id,report_digest,binding_digest,created_by,created_at,digest}`，同樣驗hash。
records kinds `delivery_report`,`delivery_certificate`,`delivery_request`；ID全部sim-*。
新report會使舊certificate不再是當前簽核；舊report/certificate仍在history，不刪除、不改狀態。
generation／job refs變更、觀測超過30分、runtimefault、node fence、原accepted失效都使當前簽核失效。
UI可查看「當時簽核紀錄」，不得顯示為目前仍可交付。

EvidenceView = `{deployment_id,title,node_id,node_name,workflow_state,workflow_accepted:boolean,
 binding,binding_digest,status:'missing'|'pending'|'blocked'|'ready_for_review'|'accepted',
 blocked_reason:string|null,latest:Report|null,reports:Report[],certificates:Certificate[],
 can_observe:boolean,can_signoff:boolean,runtime:SimRuntime}`。
getter的can_*是能力投影（不接受actor），UI還需角色gates；服務端永遠驗角色。
缺report=missing；未齊check=pending；fail/unknown/stale或binding/runtime/fence=blocked；
checks全pass + 原accepted + healthy + 無fence=ready_for_review；有效latest certificate=accepted。
超過30分鐘（或未來>60秒）投影stale，只在view checks副本上標記，不能改持久report或digest。
get/list皆回副本，不自動新增report/推進job/解除鎖；舊報告不會因讀取而變新。

Errors：SCHEMA_INVALID422、ACCESS_DENIED403、NOT_FOUND404、
EVIDENCE_BINDING_CHANGED/EVIDENCE_REPORT_CHANGED/EVIDENCE_NOT_READY409，
其他 runtime/idempotency沿用既有 DomainError。

API（主agent整合，不由worker修改server）：
GET `/delivery-evidence` list；GET `/delivery-evidence/:deploymentId` get；
POST `/delivery-evidence/:id/observe` body上述input+Idempotency-Key；
POST `/delivery-evidence/:id/signoff` body上述input。沿用 Origin/Host/nonce/actor/JSON bounds。

前端 types 在 `src/offline/evidence-types.ts`，client `src/offline/evidence-client.ts`。
client 沿用現有 offlineApi.connect 的 nonce與offlineActor；不得第二套認證或外部URL。
由主agent開放既有request helper給新client使用；worker僅呼叫證據client，不改client.ts/types.ts。

## 切片

- A claude-ubi：只 edit `offline/evidence.mjs`、`offline/tests/evidence.test.mjs`。
  輸入本契約、純合成 Engine/DeploymentCenter/helper modules 與現有 tests。
- B Claude：只 edit `src/offline/EvidenceCenter.vue`。使用主agent提供types/client；
  角色選擇共享offlineActor，onMounted只讀connect/list，選工作單get，query.deployment選取；
  operator明確選情境按「收集本次證據」、approver明確按「簽核交付證據」。
  列表、8項check、來源/時間、舊report/certificate可展開，原流程與簽核分開；
  stale/unknown/syncing不得綠色完成；提交後重新get，不自動重送，變更選項失效舊輸入。
  不硬編資料、不import真實snapshot；預設情境空白；錯誤可重連，runtimefault禁用寫入。
- C claude-ubi：review mode，獨立審契約／UI資料流，不改檔，不讀未列入快照內容。
- 主agent：本地實機經驗紀錄、types/client/router/nav/server、整合與validator，保護原Demo與state。
- A 仍執行時，追加 Claude 獨立候選：只在它自己的快照 edit `offline/evidence.mjs`，
  依上述整合裁決實作。不是共享 source 並寫；主 agent 比對兩份候選後只採納一份服務，
  另保留 UBI 合成測試／審查建議，逐項檢查 source drift，不自動合併或重送原工作。

## 驗收

### 主 agent 整合裁決（2026-10-20，依獨立審查）

- AX-09 不等同 GPU 壓測，AX-03 不等同重開機測試；不能直接把這兩項改名後當新證據。
  本輪完整情境由本地 synthetic collector 另產生 `probe_evidence`，包含 gpu_load／reboot
  的獨立合成測試回條（id、result、method、observed_at、source=simulator）；只有相應原檢查
  通過且本次合成 probe 通過才能投影 pass。GPU-only probe 為 unknown。
  這不是執行真實 GPU 壓測或重開機，UI 與指南均保留來源說明。
- `latest`／`reports` 永遠是原始、可驗 hash 的不可變 payload；過期投影另放
  `effective_checks`，不可在舊 digest 下偷偷改寫 latest.checks。
- 全 check 通過但原流程未 accepted，status=blocked、reason=WORKFLOW_NOT_ACCEPTED。
- report/certificate hash 損壞都回 EVIDENCE_REPORT_CHANGED；非最新 report 簽核亦同。
- observe/signoff 回當前 EvidenceView；去重包含部署 ID，重放不新增報告。
  observe 另外回 request_report_id，明確指出本次 key 對應的報告；latest 仍為當前最新報告。
  完整性保護涵蓋本地 delivery_* 台帳及關聯；任一損壞全台帳停止新增／簽核，
  保留紀錄供離線檢查，不提供自動修復或 reset 端點。這是本地候選功能的保守界線。
  簽核重放先重驗當前資格，失效即拒絕，不復活舊簽核。
- freshness 同時核對 report.created_at 與每項 observed_at；GET 零 mutation 指零業務紀錄變更，
  不排除既有 Engine 時鐘 watermark。can_observe 要 runtime 健康且無節點 fence。
- 批次成員可以收集獨立驗收證據，但不改變批次放行／工作單 accepted，不替代任何批次核准。
  本輪不提供批次整體簽核，亦不擴大執行權限。

backend：正常完整9階段工作單→observe→分離approver signoff；部分擦除、RAID同步中、
GPU辨識但無壓測、過期報告、未知操作都不能簽核；過期/generation更新後舊certificate保留但不活化；
重複key與不同payload、角色、hash篡改、跨工作單report、rollback/restart、GET零mutation。
frontend/API：nonce/Origin/shape/角色；從部署中心連入；角色切換、明確scenario、新舊report、
pending→complete新報告→簽核，reload零自動操作，API失敗不能顯示假成功。
主agent執行既有test:offline、Vitest、typecheck/build、專屬5193/4183 browser tests。
不得停止使用者5173/5180或5273/5280服務；不自動修改既有SQLite或節點。
