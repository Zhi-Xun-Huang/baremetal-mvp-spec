# 完整離線版第一輪交付 — 2026-10-13

狀態：offline_first_slice_verified；只指本地 simulator 的有界功能／測試，不是完整 MVP、M0 sign-off、正式 M1–M3 或 production-qualified。介面重設計仍延後。最新code/config/tests為 docs/BUILD03-OFFLINE-FIRST-SLICE.json，50檔；BUILD01/BUILD02及之前報告保持歷史版本，不改寫成新驗證。

## 已實作

沿用Vue/TypeScript/Vite，新增同一終端的一鍵 pnpm offline、127.0.0.1:5173前端＋5180本地API＋SQLite。沒有新增套件／Docker／遠端DB／真實adapter。

- 模擬資產入庫、獨立node/domain/generation/revision；state與就緒分開，歷史aidchulk03快照不進simulator或成為可操作目標。
- 4種限schema模板draft/edit/diff、revision衝突、另一合成角色digest批准發布、固定版本與retire；映像只有sim-name metadata，不上傳bytes或冒充資格。
- frozen plan→合成approver批准→operator submit；expiry、node revision/generation、內容refs/digests、approval一次消耗、actor-bound idempotency與node/domain全部fences皆在本地server端驗證。
- 9個各自批准的循環階段：manage→inspect→erase→post-erase inspect→RAID→provide→VIF→deploy→acceptance；沒有父workflow自動批准。17個普通操作ID＋2個專用路由（register/reconcile）保留既有命名；power/maintenance/reinstall/release亦有離線測試。
- job/step/events/artifacts/audit/local alert outbox持久化；每logical step單次claim、persisted deadline；unknown/restart不重送／不釋放fence。stop只停未提交後續；最後step真正完成時如實succeeded，不把已完成操作叫取消。
- partial5/6 erase保留隔離、阻擋RAID；新盤點不可只刷新舊inventory時間。bootfailed-after-write用獨立approved power_on recovery，原failed與管理分歧仍保留；known inspect-failed有固定simulator idle/sender-stopped證據，另核准failure_manage並保留原failed。沒有解除未知fence或擦除retry按鈕。
- AX01–12合成驗收；frozen recipe/image/hostname比對、RAID waiting與cloud-init fail不ready；不是實際SSH/attestation或GPU/RDMA壓力測試。

## 實際驗證

| 範圍 | 結果 |
| --- | --- |
| Node原生SQLite／policy／HTTP／review regression | 33 tests pass |
| Vitest unit/component（原54＋新client4） | 58 tests pass |
| Playwright原四畫面／真實歷史快照 | 13 tests pass |
| Playwright離線工作台 | 6 tests pass：9stage獨立批准＋reload／unknown隔離／boot recovery／template角色／partial erase／inspection failure恢復 |
| Vue型別＋Vite production build | pass；Element Plus主chunk仍>500kB warning，未隱藏 |
| Cowork fake CLI基礎防護 | 13 tests pass |
| 真正pnpm offline開發啟動 | Vue5173＋API5180成功；/offline HTTP200，同源Vite proxy回OFFLINE_SIMULATOR_ONLY；nonce未輸出 |
| 收尾 | 測試4173/5180與自己啟動的5173/5180均停止；Ctrl+C、Y收尾已驗；SQLite合成seed保留，不刪任務資料 |

瀏覽器事件無外部請求的斷言只涵蓋相應測試範圍，不宣稱網路層sandbox。測試DB為獨立記憶體／temporary files，不污染預覽DB。最終兩處模式標籤變更另經typecheck/build；非離線畫面分支文案不變。

中間曾有新測試的assertion誤放在第一個plan尚不存在的helper，造成5個測試失敗；修正測試位置後重新完整跑6個，全數pass。沒有將中途失敗當成功。

截圖：docs/evidence/offline-journey-ready.png、offline-unknown-quarantine.png、offline-original-failed.png、offline-template-versions.png；主agent已檢視完整工作流程畫面。預覽handoff open_in_codex回queued，不能宣稱使用者已看到live頁面。

## Cowork接收

資料與接收方：使用者本批明確授權純離線任務書／必要候選摘要／simulator＋指定前端給OpenAI／Anthropic訂閱CLI及UbiLink；另一明確授權允許.mjs＋指定snapshot_paths修正與同一WSL config/state重載。無SSH/BMC/OpenStack/IPA/憑證、真實snapshot/tests/screenshots/dist外送。

Coordinator 0.2.2；派工前doctor證實project仍baremetal-mvp-spec、同state、max3、.vue/.mjs支援、snapshot_paths。實際輸入只有9個純離線檔，先列檔名確認後才dispatch。排除不是靠worker自行略過，而是在source snapshot階段篩選。Readonly/out-of-scope/cap/credential/single-coordinator防護仍通過13項測試。

| Worker／job | 結果與主agent處置 |
| --- | --- |
| codex 68f75350534f（輕度） | 只新增policy.test.mjs、7案例；full content/diff、source drift=0後手動納入；worker沒跑測試，主agent跑過 |
| claude b8f1b6dd181c（中度） | 只新增OfflineWorkbenchPage.vue、618行；inline diff截斷但已讀完整file/patch邊界、source drift=0後手動納入。主agent修兩處TS narrow filter、busy互斥、nonce/error保留、approval consumed同步和語義標籤；不是exit0即接受 |
| claude_ubi 2d99e03fdbbe（較複雜唯讀） | changes=[]，静態review verdict=changes_required。主agent對照原snapshot與當前source後處理F1–8並補test；沒有再送回UBI重審，不宣稱worker對最終版本sign-off |

UBI回覆時source drift為engine/policy（主agent三個既有邊界修正）、新policy tests、types/新UI（已審worker納入＋主agent整合）；這些皆逐項已知，沒有未知外部修改或盲merge。三workers皆exit0/awaiting_review；本地MCP會話在active=0正常關閉，既有snapshots/logs/state保留；未啟動第二套state／直接模型endpoint。舊app MCP stdio重載後需重連，不影響pnpm offline。

### Review處理對照

| finding | 處理／證據 |
| --- | --- |
| F1 stale liveness | 新operator sim-observe，只刷新state、不刷新inventory／job／fence；33-test中F1 case與HTTPobserve pass |
| F2 nonce/start readiness | byte長度比對防multi-byte500；readiness503guard；固定port先bind再open DB避免重複程序修改既有job。原聲稱同步listen callback窗口未重現，readyguard屬防禦性處置 |
| F3 stop-on-final | 完整operation先判全step成功；中途stop仍skip後續／cancelled；兩種測試pass |
| F4 timeout phantom observation | deadline unknown不saveNode；revision/observed時間不捏造更新；regression pass |
| F5 proxy證據不足 | Vite changeOrigin=true，真實5173 proxy HTTP200＋6 browser flows實際走same-origin API |
| F6 refs未消耗 | effects讀frozen模板、保存recipe，AX02/05比較frozen image/hostname；換configdrive的AX05負例pass；其餘可變版面／方法仍刻意限制 |
| F7 unreachable failure_manage／relation | 新known inspect-failed idle report→新approved failure_manage；partial/unknown仍不能恢復；任意跨node／非failure recovery關聯拒絕，原failed保留 |
| F8 HTTP coverage | native HTTP 202/idempotency header、plan/approve/job/advance/stop/metrics/observe、405/site/nonce；browser補reconcile/recovery/template paths |

主agent另找到並測出三個反例：prototype template/operation鍵、四種refs只算數量、跨node recovery污染；已用own-key/精確kind/關係檢查修正，regression pass。

## 尚未完成／不能宣稱

完整基準44個T／21個AC還沒有全覆蓋。真實SSO/scope、可信host bootstrap/SSH collector、qualified IPA/upstream retry/power/maintenance、實機proof、通知sink/retention、DB backup/restore與時鐘跳變／必要儲存失效完整故障矩陣、NetBox/Ansible/GB300/batch等未實作／未取得資格。W01/W02和Q/Owner狀態不被本批接受。

目前Engine是simulator：intent/effect只在本地SQL／合成ticks中運作，不能直接換成真實HTTP呼叫並沿用transaction。實機dispatcher須另設「durable sending commit→外部I/O→回覆／unknown保存」及單sender隔離／資格／授權，不能只填endpoint或憑證就啟用。

下一步先按使用手冊走9階段，確認操作／資料需求，再擴充有界離線fault matrix與版本化profiles；新機器準備好後另定唯讀接入及lab資格包。介面改版最後處理。

