# M1 UI projection map — foundation A

版本：0.1.0｜2026-10-13｜僅本地合成 projection，不是完整 W-02 payload／DB／已接受 schema。

所有 *View 型別的權威為此 mock 的展示契約；僅 enum／語義參照既有來源。合成 ID／digest 是明示別名，不符合正式 UUID／SHA256 payload 的資格要求，不能直接用於真實 API。pages 只能 import provider/context/models/components，禁止直接 import data/records；seed 在模組載入時遞迴 freeze，provider 再 clone＋freeze 回傳，沒有 durable job mutation。

## 欄位來源／joins／缺口

| 本地 view 欄位 | 參照來源 | Join／本地裁減與未決 |
| --- | --- | --- |
| AssetView.asset_id/node_id/location/name/sku/arch | W-02 Asset/NodeBinding、MVP §6.1 | asset_id→node_id→NodeView.system_id/control_domain_id；各 ID 不互換；unresolved-binding 使用不存在的合成 node ref，getNode 回 not-found，不猜目標 |
| AssetView.states、maintenance | OPS §1、W-02 StateVector/StateDimension | 六維各有 raw/normalized/source/observed/received/stale；列表是 UI-only join，不是原 Asset payload |
| AssetView.needsAttention | UI-only presentation flag | 三台都需要留意：A 管理分歧/failed；B unknown/同步等待；C 尚未驗收與缺資格。power job 成功不表示整台就緒；不得為篩選對照硬造 healthy 資產 |
| NodeView.states/power_sources | W-02 Node/Observation、OPS D-01/02 | BMC/Ironic 多來源分開；referenceClock 固定；stale 不補原 null observed_at |
| NodeView.system_id/control_domain_id | NodeBinding/ControlDomain，W02-P103 候選 | 本地合成 mapping，不是已核對硬體身分；shared_domain=unverified、boot_next=pending_vendor 只展示停用理由 |
| NodeView.overall_readiness/checks/workload_ready | AcceptanceResult/AcceptanceCheck、Runtime AX-08 | checks 只摘要 AX-08，不是完整 12 AX response；unknown+waiting 與 JobState 分離；所有 workload_ready=false |
| NodeView.hardware/network_summary/hardware_fields/network_fields | InventorySnapshot/Observation（展示語義） | 僅有限合成摘要；fields 帶來源觀察，不提供真實 NIC/GPU identifiers，不宣稱完整 hardware inventory |
| InventoryView.current_inventory/target_raid/current_raid/os_mounts/sync/fields | InventorySnapshot、AX-07/08 | 四種來源分離；target_raid 是目標意圖；OS unknown 不從 inventory 推導 mount/sync 完成；fields 提供各來源時間 |
| EvidenceView.ref/resolved/summary/owner_ref/source/times | Artifact/AuditEvent（語義） | owner_ref 明確屬於當次 node/job；unresolved ref 不共享成可信證據。resolved=true 只代表合成內容可展示，不證明持久 artifact、信任或完成；沒有 audit API 或 actor/action audit 清單，此缺口在 B/C 保持可見 |
| EligibilityView.operations.allowed/reason/ui_execution_enabled | NodeEligibility（候選） | UI-only 裁減；沒有完整 scope/gates/capability payload，reason 為展示文案非新增共享 reason enum。allowed=true 也不能執行 |
| ImageView.uuid/version/digest/purpose/arch/qualification_source | ImageVersion、IPA 成品語義 | 2 OS＋kernel/ramdisk；名稱改變不改身份；qualification 未驗證。不新增 publication status，不判定 lab enum |
| TemplateView.template_id/version/digest/kind/profile_publication | TemplateVersion、W02-P104 profile 缺口 | 固定兩版本；profile_publication=null 是 UI-only「缺欄位」投影，不是新增 core schema property 或 published 宣告 |
| JobView.job_state/original_result/linked_* | W-02 Job、OPS §4/§5.2 | 4 個歷史 jobs；原 failed 不覆寫；power recovery 不是 redeploy。awaiting-operator 是明示 unknown job 情境 snapshot，不執行轉態 |
| JobView.outcome/fence/steps/evidence | Job/JobStep/ResourceFence，UI-only join | fence 是合成 fence 摘要，不替代正式 fence_ids[]；單值不證明 domain acquisition 集合；未知進度 null，不算總體% |
| EventView.event_seq/source/received/message | StructuredEvent/EventPage、Runtime AL | 省略 severity/correlation/generation 等完整欄位；provider 輸出前只遮罩合成 sentinel；呈現必須文字插值，不能 v-html |

## 八函式與 cursor 約定

getNode 接受 node_id，不接受 asset_id；detail 頁先讀 listAssets 做明確 asset binding。既有 job 連結在 NodeView.historical_job_ids，不建 job-list endpoint。所有函式 Promise，Result 是本地 discriminated union，denied/scope-unknown 在 lookup 前拒絕且沒有 detail。invalid-cursor 是本地 UI error kind，不是新的 HTTP/domain reason。

listAssets/listImages/listTemplateVersions 採 Page.next_after string；合成 cursor 綁定 list namespace、scenario 與 filter（本地 hash 非安全權限機制）。翻頁 after exclusive，換 query/scenario 應從頭讀，無效 cursor 明示錯誤。

getJobEvents 採獨立 EventPage.next_after number|null（參照 openapi.draft.yaml 的 event_seq integer）；API-CONTRACT.md 的 opaque cursor 文字與 YAML 有候選差異，這是選擇本地明示 projection，未修改共同契約。每次只回一筆，C 必須循 cursor 讀至 null 或提供明確「更多事件」；排序用 event_seq，不靠來源時鐘。cursor scope 由當次 jobId 決定，數字本身不表示授權或全域 cursor。

## 展示情境

normal、empty（只讓列表/events 為空，單筆歷史不消失）、loading（Promise 延遲，可測試覆寫 delayMs）、read-error、denied、scope-unknown、stale、missing-time、awaiting-operator、renamed-image、unresolved-binding。沒有新增 seed 台數／jobs。五分鐘 freshness 只是固定 mock 門檻，received 時間不替代來源 observed；未可信時間為 unknown。

denied/scope-unknown 使用相同通用文案避免揭露存在性，kind 可供測試辨識。前端 bundle／路由 URL 已可含合成 ID；不宣稱真實 RBAC／URL 保密。App 使用 route.fullPath+scenario 作 router-view key，切情境重建 page、清除舊 result／drawer；B/C 頁仍需守住 async/read 結果及 drawer v-if。

## 介面凍結狀態

A01 是 B/C 派工時的歷史輸入；人類已授權 .vue 快照支援／重載與指定 M1 edit，B/C 結果已逐檔驗收、由主 agent 整合。BUILD01.json 保存最終 code/config/test 摘要；B/C 沒有改共享檔，新 UI 不增加正式 API 或 schema。
