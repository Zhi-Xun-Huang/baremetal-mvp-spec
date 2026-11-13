# W-06 離線覆蓋與差距表（第八切片增補）

2026-10-13。依上層 COWORK-HANDOFF.md §4 的 T-01～44 與 MVP-SPEC.md §10.2 的 AC-01～21逐列對照。沒有修改 shared baseline、Q 決策或 M0 findings 狀態。本表不是 sign-off；**沒有任何完整 T／AC 被此表標為 accepted**。

第三切片增補：C1～C8獨立記憶體模型與C7 restore/late-sender案例已做本地測試，見OFFLINE-CRASH-LAB.md。這不表示主Engine已支援實際platform.sqlite restore或真dispatcher恢復。sandbox node state/observation TTL gate按使用者要求移除，不放寬正式基準。

2026-10-14第四切片：固定AX-01～12的fail/unknown矩陣、凍結scenario與逐項原因／世代投影；不是實機collector或正式profile資格。詳見ACCEPTANCE-MATRIX-VALIDATION.md。

「部分」＝有本地合成測試或展示，但不滿足該完整基準；「缺口」＝未實作相應執行／信任機制。fixture/schema 的既有 W-02 驗證與本地 runtime 測試分開計算，不把它們當實機資格。

## 證據索引

- BC：offline/tests/batch-assets.test.mjs、batches.test.mjs、batches-http.test.mjs、batches-resilience.test.mjs及tests/e2e/batches.spec.ts。多選／固定版本／每櫃試跑／放行／有限輪次／精確plan核准、失敗／unknown／撤回未提交輪／隔離DB重開。216 native與34流程browser通過；不是FR14/M4、真共享域／並行／tenant資格。

- RP：offline/tests/recipes.test.mjs、recipe-deployments.test.mjs、recipes-http.test.mjs 及 tests/e2e/recipes.spec.ts；配方草稿／發布／停用、revision ABA、版本 lineage、digest/content drift、pinning、namespace 與重開不自動執行。見 RECIPE-CENTER-VALIDATION.md；不是正式 owner／SSO 或 image bytes 資格。

- RC：offline/tests/deployment-recovery.test.mjs、deployment-recovery-http.test.mjs及tests/e2e/deployments.spec.ts第六切片：中心內獨立復原/角色核准/後續新AX、recipe/bootproof/binding、unknown/stop/真isolated DB reopen/storage rollback。不是實機boot observer或正式recovery資格。

- DC：offline/tests/deployments.test.mjs、deployments-http.test.mjs、deployment-catalog.test.mjs 與 tests/e2e/deployments.spec.ts；九階段工作單、通知拒收／回執未知／重啟／storage commit cut／degraded gates。見 DEPLOYMENT-CENTER-VALIDATION.md；不是外部通知或正式父 workflow 資格。

- E：offline/tests/engine.test.mjs（九階段、partial/unknown/stop、recipe/readiness/recovery）。
- P：offline/tests/policy.test.mjs、profiles.test.mjs（嚴格 schema／roles／immutable profiles）。
- R：offline/tests/reliability.test.mjs（clock/watermark/monotonic、storage、legacy／drift、單 plan job）。
- S：offline/tests/restart-matrix.test.mjs（isolated SQLite 重新開庫，queued/running/unknown/terminal/idempotency/eventseq）。
- H：offline/tests/http.test.mjs、reliability-http.test.mjs、tests/server/review-regressions.test.mjs（nonce/origin/roles/status/read-only/metrics）。
- D：tests/server/offline-edge.test.mjs（shared-domain all-or-none等）。
- A：offline/tests/acceptance-matrix.test.mjs、acceptance-matrix-http.test.mjs、acceptance-cases.test.mjs（25結果矩陣、自然阻擋優先、歷史證據與世代失效、HTTP範圍）。
- B：tests/e2e/offline.spec.ts（真本地 API 流程、frozen profile、UI-only故障提示 fixture）；13 個原展示測試仍是唯讀 UI 證據，不是 backend 信任證據。

## T 情境

| ID | 狀態 | 本地已測／證據 | 尚欠完整基準 |
| --- | --- | --- | --- |
| T-01 | 部分 | E：manage/inspect/erase，各自核准 | 六碟真實資格、readonly adapter、獨立可信觀測 |
| T-02 | 缺口 | 未提供 real adapter | no-inspect readonly preset／no fallback runtime gate |
| T-03 | 部分 | E/R：node revision/generation與輸入 drift拒絕 | 磁碟 serial/firmware 資格變更 |
| T-04 | 部分 | E/R：TTL、凍結 IPA digest 變更阻擋 | plugin/source/firmware manifest與重新 qualification |
| T-05 | 部分 | E/B：5/6隔離、不進 RAID | 當次真 native erase 逐碟 evidence |
| T-06 | 部分 | E/R：deadline到期 unknown、fence不釋放 | BMC/agent仍working的外部對帳與控制路徑 |
| T-07 | 部分 | S：running restart不重送，同key回原job | 真 subprocess crash與外部 dispatch 結果保存切點 |
| T-08 | 部分 | E/D：node/shared-domain conflict | 真多tray域、scope資訊不洩漏、權限 |
| T-09 | 部分 | E/A/B：12AX逐項fail/unknown、AX-08 pending不ready | 真 cloud-init/RAID collectors |
| T-10 | 部分 | E/B/RC：中心內boot failed獨立核准power_on與後續新AX、本地關聯boot觀察，原failed保留 | 真 image/bootloader evidence、可信boot observer與管理平面對帳 |
| T-11 | 部分 | E/R：timeout未知，不自動force | 真 graceful API／上游timeoutcleanup |
| T-12 | 缺口 | sim VIF step不是 Neutron 呼叫 | wrong-project 404／VIF identity與scope核對 |
| T-13 | 缺口 | 無 BootNext 功能 | vendor capability/runtime proof |
| T-14 | 部分 | E/R/RP：template版本/digest、plan輸入不可偷換；配方發布／新版／停用／舊單固定版本 | 正式模板owner流程與完整契約 |
| T-15 | 部分 | E/H/B：合成角色越權拒絕 | 真身分、雙人規則、lab例外 |
| T-16 | 部分 | E：當前模擬step完成後skip後續 | browser/worker中斷時hardware仍工作之獨立模型 |
| T-17 | 部分 | E：node revision preflight drift阻擋 | 外部CLI監測與觀測來源衝突 |
| T-18 | 部分 | E/R：OS UUID/digest/recipe固定比對 | SSH hostkey、可信writer與Glance實體bytes |
| T-19 | 缺口 | 固定sim layout顯示，不使用md編號 | 真 root/EFI UUID、容量及MAX限制驗收 |
| T-20 | 部分 | P/H：禁止secret/command/額外欄位；Vue插值 | 完整log redaction／惡意archive隔離與存取 |
| T-21 | 缺口 | check_no_implicit_clean僅命名的sim step | upstream automated_clean實際配置資格與禁派 |
| T-22 | 部分 | E：寫入換generation、erase proof失效 | 真外部客戶寫入／release證據鏈 |
| T-23 | 部分 | 模式／方法均標simulator-only | native方法真分類、purge-certified證據 |
| T-24 | 缺口 | 無 Nova/PCI allocation | workload drain gate與獨立資產權威 |
| T-25 | 缺口 | 合成domain，不代表真tray拓撲 | BMC reset域與能力資格 |
| T-26 | 缺口 | 平台clock測試不等於guest clock/correlation | 可信collector run/image/source-time |
| T-27 | 部分 | S/H：durable seq、job/node/plan/audit | 完整step/domain/correlation schema、secret redaction |
| T-28 | 部分 | E/DC：本地outbox去重、固定sink拒收/回執遺失、穩定key、補送/查詢、degraded gate | 真外部通路、oncall、跨故障域durability與replay政策 |
| T-29 | 部分 | R/S及新crash-lab：C1～C8抽象模型、獨立mock ledger、receipt/release順序 | 真process/crash/socket/存儲故障逐切點matrix、正式dispatcher |
| T-30 | 部分 | 新lab C2-no-isolation/C7-late：舊memory sender未撤銷仍能送出，拒絕新admission | 真lease expiry、舊process/SDK/proxy隔離與可信外部對帳 |
| T-31 | 部分 | R/S：deadline持久、clock回退/正向skew、profiles不追溯改 | 跨process正向clock變化之可信時基、heartbeat、guest1970 |
| T-32 | 部分 | R/E：逾時隔離、pending resync不ready | 真觀察budget與upstream callback/maintenance/power資格 |
| T-33 | 缺口 | 沒有SSH/phone-home | host pin/bootstrap與錯node信任拒絕 |
| T-34 | 部分 | E/R：generation/recipe mismatch不放行 | 真report/run/nonce/erase evidence correlation |
| T-35 | 部分 | P/H：16KiB JSON、shape/roles、無任意command | 真collector欠權／expiry／rootfallback拒絕 |
| T-36 | 部分 | E/P/A/B：固定12AX不可刪改；12fail/12unknown與全pass矩陣 | 真collector、GPU/IB/N/A/profile差異 |
| T-37 | 部分 | R：pinned IPA/template/profile digest drift拒絕 | 真bytes/arch/tools/fw compatibility、revocation/canary |
| T-38 | 部分 | R/H：BEGIN/COMMIT/ROLLBACK及effect保存失敗停止mutation | secret/audit/artifact獨立故障、evidencepending與外部對帳 |
| T-39 | 部分 | H：metrics僅固定state counts | 大量IDs cardinality壓測／受控事件定位 |
| T-40 | 部分 | D/R：排序、多resource全取或全不取 | 多process／正式租約與真共享域 |
| T-41 | 部分 | E/R/H：TTL、consume、scope/binding、repeat-plan拒絕 | 實際actor/tenant/artifact scope與orderedclean資格 |
| T-42 | 缺口 | 六碟為固定合成清單 | mounted/swap/holders/controller/namespace全目標preflight |
| T-43 | 缺口 | simulator不呼叫conductor/SDK | 實際hardware command重試/timeoutcleanup量測 |
| T-44 | 部分 | 新lab C7/C7-empty：platform checkpoint回復，外部ledger/restore旗標獨立，無job仍隔離 | 真platform.sqlite backup/restore、可靠rollback-window事件／sender隔離；主Engine沒有restore API |

## AC 驗收

| ID | 狀態 | 本地對應 | 尚欠 |
| --- | --- | --- | --- |
| AC-01 | 部分 | 原唯讀展示＋sim六維 | 真mapping/capability及來源權威 |
| AC-02 | 缺口 | 無real adapter | readonly no-inspect adapter gate |
| AC-03 | 部分 | E/P/R/RP：digest/revision/TTL/profile、配方發布版本／底層內容 drift 檢查 | 完整policy/IPA/firmware/disk資格與owner批准 |
| AC-04 | 部分 | E：6/6/partial/generation | 真native completion證據、上游clean/release |
| AC-05 | 部分 | 固定sim RAID與sync狀態 | 實際UUID/容量/MAX與collector |
| AC-06 | 部分 | E/R：pinned metadata/recipe | bytes驗證、ConfigDrive秘密管理與可信writer |
| AC-07 | 部分 | E/B：active不等ready | 真cloud-init/OS/RAID觀測 |
| AC-08 | 部分 | E/B/RC：原failed保留、獨立recovery與新核准驗收才ready | 真boot-after-write證据與觀察信任 |
| AC-09 | 部分 | R/S：不重送、不因restart放fence | 真舊sender、lease、upstream dispatcher隔離 |
| AC-10 | 部分 | D/E：conflict/revision gate | workload/drift/多tray拓撲 |
| AC-11 | 部分 | R/E：deadline後不force | 真graceful/OSready runtime |
| AC-12 | 部分 | P/H/B：合成角色/schema | 真auth/scopes/console/artifact權限 |
| AC-13 | 缺口 | 沒有Neutron | project/scope/404與VIF核對 |
| AC-14 | 部分 | E：stop-after-current | 真 sanitize 與worker斷線後獨立觀察 |
| AC-15 | 部分 | E/R：模擬recipe/generation | report/run/source-time/host信任 |
| AC-16 | 部分 | S/H/DC：seq、audit/outbox、低基數counts、本地sink投遞/補送/回執查詢 | 正式全鏈關聯、真外部告警通路與投遞資格 |
| AC-17 | 部分 | P/E/A/B：12AX immutable profile與逐項故障矩陣 | qualified SSH、host enrollment、真來源與GPU/IB/N/A/profile差異 |
| AC-18 | 部分 | R/S：pinned profile、start/deadline、clock gate | 跨process可信clock／真dispatcher observer與heartbeat |
| AC-19 | 部分 | D/R/S：單HTTP埠、交易/claim、shared fences | multi-process/舊sender/DBrestore安全協定 |
| AC-20 | 缺口 | metadata均sim-only、不宣稱qualified | 真compatibility manifests/canary/revocation/upstream |
| AC-21 | 部分 | R/S/H：SQLite保存故障與原結果保留 | 完整儲存/告警故障鏈、durable replay、restore quarantine |

## 下一個有界離線切片

第五切片已將九階段與本地通知模型串成部署中心，第七切片補配方版本化。使用者已明確同意第八切片「批次部署中心」本地實作：合成客戶／機櫃、多選、每櫃試跑、固定配方與有限輪次；操作見 BATCH-CENTER-GUIDE.md，實測結果另行記錄，不以實作稿當測試通過。沒有因此自動擴成多tenant安全權限、NetBox或實機接入。C1～C8仍是第三切片獨立記憶體模型；真process/socket故障、platform.sqlite實際restore、可信collector、外部通知、正式並行dispatcher與GB300共享域資格仍是缺口。FR-14／M4仍無正式驗收，沒有任何 T/AC 因本輪升格為 accepted。
