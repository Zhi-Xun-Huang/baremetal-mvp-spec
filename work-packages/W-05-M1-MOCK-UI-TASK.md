# W-05 任務書：M1 mock UI 有界實作

文件版本：0.1.2-draft｜日期：2026-10-13（Asia/Taipei）｜規格基準：baremetal-mvp-spec v0.2.0-draft。

任務書已建立；實作狀態：mock_ui_verified（本地四畫面與 V-01～V-08 已驗；不是正式 M1）。最新證據見 m1-app/docs/VALIDATION-REPORT.md。實際承辦人／核准人：TBD。人類已選定先做 mock UI，並因成員偏好改採 Vue＋TypeScript＋Vite＋Element Plus。建立本任務書不代表已安裝、派工、啟動預覽或授權真實資料接入。

## 1. 目標與出口

交付可在 Windows 本機點選的四畫面 SPA，以有限合成資料呈現資產身分、多來源觀察、六維狀態、歷史失敗／恢復與證據缺口。驗收的是 UI 的讀取與展示行為，不是後端授權、runtime fence、硬體或正式 M1 資格。

本包只是 COWORK-HANDOFF 的 W-05「M1 mock 子範圍」，不承接完整 W-05 的操作確認、draft/diff、plan／approval 或 mutation workflow。M0 的 W-01／W-02 仍 changes_required，Q／Owner 決策不被此任務書接受；mock 完成不等於 MVP-SPEC §10.1 的正式唯讀 M1 完成。

交付出口：四個畫面可導航、八個本地讀取函式有明確型別、V-01～V-08 有實際測試與證據、打包預覽可刷新深層路由，且沒有實機／外部 API／mutation 入口。若測試無法執行，保留成果並列 insufficient_evidence，不把未執行寫成通過。

## 2. 必讀輸入與優先順序

以下路徑均相對於 baremetal-mvp-spec/；任務快照需記錄輸入版本／digest。這些是讀取輸入，不在 worker 修改範圍內。

| 輸入 | 用途 |
| --- | --- |
| m1-planning/M1-MOCK-SCOPE.md（0.1.5-draft） | 四畫面、八個候選 GET、資料上限、V-01～V-08；本包的功能邊界 |
| m1-planning/M1-FRONTEND-STACK.md（0.2.3-draft） | 已選定 Vue stack、Windows loopback、版本鎖定與預覽約束 |
| MVP-SPEC.md §6／§10.1、COWORK-HANDOFF.md §2／§3 W-05 | 完整功能與正式里程碑；只擷取 mock 子範圍 |
| GLOSSARY.md、OPERATIONS-AND-STATES.md、RUNTIME-CONTRACTS.md（AX／AL） | 六維、JobState、CheckResult、AcceptanceResult、來源時間／事件／日誌用語 |
| m0-review/W-02/API-CONTRACT.md、DATA-MODEL.md、openapi.draft.yaml | 候選讀取形狀／原始 enum、身分關聯與現行 schema 缺口；仍是未核准草案 |
| m0-review/W-02/CONTRACT-CLOSEOUT.md、RELATIONSHIP-CONTRACT.md、PROFILE-INPUT-CONTRACT.md | mock／後端分界、合成 projection 與 generation／publication 的未接受提案 |
| m0-review/W-02/fixtures/README.md、linked-recovery.json、ax-records.json、events.json | 僅參照展示語義；不把全部 manifest 轉成資料庫或宣稱 fixture graph 已被接受 |

先遵守本包的排除界線，再依 scope／stack 實作；既有 baseline 的 enum 不另行改名。遇到 baseline 與候選契約衝突，記錄到 m1-app/docs/PROJECTION-MAP.md，以帶來源的未知／proposal 展示，不自行裁決共享契約或新增共同欄位。

## 3. 修改與執行邊界

後續實作唯一程式修改根為 baremetal-mvp-spec/m1-app/。允許建立 package.json、pnpm-lock.yaml、Vite／TypeScript／test config、index.html、src/、tests/、README.md、docs/ 與本機生成的測試報告。node_modules/、dist/、browser cache／測試產物應列入適當 ignore；不提交依賴或 browser binary。

不得改 AGENTS.md、cowork coordinator 設定、shared baseline、M0 決策登錄、m0-review/、其他工作包或全域 runtime／PATH。主 agent 可另行更新本任務書的實際驗收紀錄／匯出交付，但不由 worker 越界編輯規劃文件。

本次寫任務書沒有執行以下動作。後續獲明確實作任務後，可在本地 app 範圍安裝相容套件、建立 lockfile、build/test、啟動 loopback server；缺權限時走正常權限流程，不把本文件當越權憑證。

完整排除：

- 真實 SSH、OpenStack、BMC／Redfish、IPA、NetBox、Glance／Ironic／Neutron 或 aidchulk 狀態查詢與修改。
- HTTP API server、fetch／遠端 SDK／proxy、背景 polling、SSO／假登入、DB、持久化 job／approval、collector、dispatcher、部署或雲端發布。
- 全部 POST／PUT／PATCH／DELETE，包括 plans、approvals、jobs、stop、retry、reconcile、recovery-plans、console-sessions、draft／publish。
- 任何 console URL／credential、真實 serial／WWN／MAC／IP、真實 ConfigDrive 或機器日誌。需要 log 遮罩測試時只用合成 sentinel。
- 另建 React／Ant Design app、Nuxt／SSR、Pinia／server cache、admin scaffold 或第五個主要畫面。

停用能力須有說明，不呈現可提交的假操作流程。eligibility 的 allowed=true 仍不能啟用操作。

## 4. 實作組成與檔案責任

採 Vue 3、TypeScript strict、Composition API、SFC／script setup、Vue Router createWebHistory()、Element Plus／zh-tw locale；時間顯示 Asia/Taipei，保留 raw UTC 與来源觀察／接收時間。UI 使用本地套件字型／icons，不依賴 CDN。

第一個切片先查 stable release、peer dependencies、Node engines，鎖定相容精確直接依賴與 pnpm-lock.yaml；記錄實際 Node／pnpm／套件版本。不預填尚未解析的版本，不升級全域工具。Vite build 前必須執行 vue-tsc。

| 區域 | 責任與規則 |
| --- | --- |
| src/app/ | layout、router、ElConfigProvider、固定 Mock／合成資料 banner、僅 mock 情境控制 |
| src/domain/ | 原始契約型別／enum 的來源記錄、本地 view 型別、formatter；不反向修改 W-02 |
| src/data/ | 有限 readonly records、八個 Promise 讀取函式、view projection、情境結果 |
| src/components/ | 六維狀態、來源／stale、CheckResult、timeline、證據／audit drawer；來源未知不能綠燈化 |
| src/pages/ | machines、machine detail、catalog、job detail；只透過 provider 讀取 |
| tests/unit/、tests/components/、tests/e2e/ | Vitest／Vue Test Utils、Playwright Chromium；明確追溯 V-01～V-08 |
| docs/PROJECTION-MAP.md | 各 UI 欄位的 source／join／缺口、UI-only 欄位標籤、情境清單 |
| docs/VALIDATION-REPORT.md、README.md | 實際命令／exit、測試與截圖索引、已驗／未驗、啟停方式與限制 |

一次只指定一位 foundation owner 修改 package／lock／router／domain／provider／共用元件。下游 worker 可以提出介面需求，但不能各自複製型別或改 provider；先由主 agent 整合、檢查 drift，再凍結一版輸入快照。

## 5. 四畫面交付

以下 S 索引沿用 scope；不新增 FR／AC／T。

| 畫面／UI route | 必做內容 | 可點選行為 |
| --- | --- | --- |
| S-01 /machines | 名稱／asset ID、位置、SKU／arch；asset／provision／power／job／readiness／health 六欄，maintenance、觀察時間／stale；位置／狀態／需處理篩選 | filter／分頁、詳情連結；query 保存篩選並支援返回；loading／empty／error |
| S-02 /machines/:assetId | Overview／Hardware／Storage／Networking；asset→node→system→control-domain；raw／normalized 與來源、觀察／接收時間；歷史 job、audit／證據 | tabs、來源與證據 drawer、歷史 job 連結；Console 明確停用；未知 ID 不洩漏其他資產 |
| S-03 /catalog | Image／Template tabs；OS 與 IPA kernel／ramdisk 用途分離；UUID／固定版本／digest／arch、資格來源／缺口 | 本地篩選、固定版本摘要；沒有 upload／download／publish／edit |
| S-04 /jobs/:jobId | job 摘要、step／event timeline、遮罩 log、elapsed／已知進度、fence／unknown、原始結果與 linked recovery | 展開事件／證據、原 job↔recovery 連結及返回；沒有 submit／stop／retry／reconcile |

Storage 不混淆 current inventory、target RAID、current RAID 與 OS mounts／sync。資料來源缺失不能從另一區域推定完成。audit／證據為區塊或 drawer，不新增獨立 audit/artifact API。

用繁體中文 domain 文案並保留原 enum 可辨識；不可只靠顏色表達狀態。列表列頭、tabs、link／情境控制應可鍵盤操作，有明確 focus。桌面 1440×900 與較窄 1024×768 檢視不遮住 Mock banner／關鍵狀態，長表格可局部捲動；不擴大成完整手機產品。

## 6. 合成 provider 與 projection 契約

候選 API 前綴 /api/v1 僅用來追溯，不建立 HTTP request。下列是本地函式名稱，不是新增共享 API：

| 候選 GET | 本地 readonly Promise 函式 |
| --- | --- |
| /assets | listAssets(query) |
| /nodes/{id} | getNode(nodeId) |
| /nodes/{id}/eligibility | getEligibility(nodeId) |
| /nodes/{id}/inventory | getInventory(nodeId) |
| /images | listImages(query) |
| /template-versions | listTemplateVersions(query) |
| /jobs/{id} | getJob(jobId) |
| /jobs/{id}/events | getJobEvents(jobId, cursor) |

共用 typed provider interface 由 foundation owner 固定；UI route 的 assetId 經明確 binding 取得 nodeId，不將 asset/node/system/job ID 互換。查不到 binding 為未解析，不猜 hostname／IP。job 連結與 audit/artifact 摘要放在明示 UI-only projection，不增加 job-list 或 audit/artifact 候選端點。

provider 回傳 readonly／不暴露可變 records；成功、空值、not-found、denied、scope-unknown、read-error 以明確結果型別處理。loading 是 UI 等待 Promise 的狀態，不偽造 JobState。測試固定情境與 reference clock；不得依執行日不斷漂移，亂數／延遲若需要必須可控制。

資料上限：3 台合成機器；2 筆 OS image 摘要＋2 筆 IPA 成品摘要（kernel／ramdisk 各 1）；2 個 template version；4 筆歷史 job（原 deploy failed、linked power recovery success、unknown outcome、獨立成功），另配有限 events／source observations／evidence。記錄可跨情境共用。reconciling／awaiting_operator 用同一 unknown job 的明示情境快照分別展示，不模擬執行轉態、不增加持久 job。

projection 文件必須說明：

- 六維與 JobState、CheckResult、overall_readiness 的來源及差別；overall_readiness 不是 JobState。
- CheckResult unknown＋waiting 與 readiness 不互換；active／RAID pending／mandatory unknown 不能自動就緒。
- 同一次 snapshot 的身分／來源關聯；schema 未正式承載的 generation／system 欄位僅列 UI-only proposal，不偽裝契約已採納。
- 原 failed 保持 failed；recovery 成功不覆寫原任務或表示部署完成。
- UTC source observed 與 received 分離；缺時間標 unknown，stale 要有明示 reference clock／展示門檻，不宣稱為真實 SLA。
- qualification／publication／BootNext／shared-domain 未決保留未知，不自創 lab enum 或假 published。
- 無法解析 artifact 顯示缺失；HTML／log 以文字 render，禁止 v-html 呈現不可信內容；合成 secret 在投影／展示前遮罩。

模擬 denied／scope-unknown 不向 page 提供敏感 detail，清除先前可見內容、drawer 與摘要；UI 不出現該資產／job 的可猜識別。輸入路由已含 ID 或 bundle 內含合成 seed，不因此宣稱 URL／前端 bundle 保密或真實 RBAC enforcement；測試報告明列此界線。不採用實際使用者憑證或 login。

## 7. 實作切片、依賴與建議派工

以下為切片派工設計。本批 A 與初輪 review 已完成，後續依人類授權修正 Vue 快照／重載後派 B/C edit 與 codex 輕度 review；主 agent 已完成整合／本地驗收。主 agent 負責版本相容性／安裝、共享檔案整合、測試、source drift 與最後验收；worker 不得再發包。

| 切片 | 前置 | 可改範圍／交付 | 建議負荷 |
| --- | --- | --- | --- |
| A：foundation／provider／共用狀態 | 本包與 scope／stack；M1 編輯範圍已允許 | app config、src/app／domain／data／components、projection map、provider／formatter tests；主 agent 固定共享介面 | claude_ubi 較重；或主 agent 承接 |
| B：機器列表／詳情 | A 已經主 agent 檢查、共享介面 snapshot 已固定 | 僅 S-01／S-02 page 檔與指定 page tests；不改共用型別／router／provider | claude 中度 |
| C：目錄／歷史 job | A 已檢查；B 可並行 | 僅 S-03／S-04 page 檔與指定 page tests；不改共用檔 | claude_ubi 較重，A 完成後再派 |
| D：追溯／越界與文案 review | B／C 已整合 | review-only，檢查 V 索引、原失敗／恢復、deny／log／缺口文案及差異；由主 agent 修正 | codex 輕度 |
| E：打包預覽／驗收 | B／C 整合完成；D findings 已處理 | 主 agent 執行 typecheck／unit／E2E／screenshots、驗收紀錄與交付 | 主 agent |

負荷指工作內容，不是模型 effort 參數。最多三個 worker（原生與 CLI 合計），不必為此同時占滿；不納入 AGY。先 A，再 B／C，D／E 依結果安排。page tests 使用不同檔名；共享 E2E config 與 package scripts 由主 agent 整合，避免平行覆寫。

派工前門檻：

1. 使用者已在本批明確要求開始本地實作，並授權 M1 指定切片派工／範圍更新。任務書建立時只交文件的歷史界線仍保留。
2. cowork_doctor 確認 baremetal-mvp-spec 與單一 coordinator。本批 AGENTS／WSL allowlist 已授權加入 m1-app；後續已明確授權修正 SFC 支援／重載並經 11 tests／doctor 驗證；B/C edit 已回收，維持指定檔案 allowlist，不繞過規則。舊 app stdio 尚需重連；本批同一 WSL MCP 會話已正常關閉。
3. 確認當批輸入／程式快照對各 CLI 接收服務的授權。既有「本批文件送至 UbiLink」授權不自動涵蓋新增 M1 程式／後續批次；本批已明確取得 W-05 文件／必要候選契約／新程式／合成資料對三個服務的授權；不視為其他後續批次概括授權。
4. 每次 cowork_start 精確列子切片、必要輸入、可改檔、驗收與禁止事項。Claude worker 無 shell，安裝／validator／browser tests 由主 agent 執行；不能要求 worker 虛構執行證據。
5. wait／result 後逐項檢查 diff、越界與 drift；不自動 source merge，不把 CLI exit 0 當完成。

M0 未簽核與真實後端 Q 未決不阻擋純 mock 編碼；它們仍阻擋相應正式接入／操作，不能因 UI 先做就轉 accepted。

## 8. Windows 本地預覽與命令契約

所有命令在 m1-app/ 執行；下表為實作後必須提供的 scripts，建立任務書時尚無 app；目前四畫面 app scripts 已建立。

| 命令 | 要求 |
| --- | --- |
| pnpm install --frozen-lockfile | 已建立 lockfile 後可重現安裝；初次解析另記版本／engine／peer 結果 |
| pnpm dev | host=127.0.0.1、port=5173、strictPort=true |
| pnpm typecheck | vue-tsc，包含 SFC／TypeScript |
| pnpm test | Vitest run 非 watch；Vue Test Utils 有界元件測試 |
| pnpm build | typecheck 成功後 Vite build，產生 dist |
| pnpm preview | host=127.0.0.1、port=4173、strictPort=true，僅本地打包檢視 |
| pnpm test:e2e | Playwright Chromium；baseURL 為 127.0.0.1:4173，驗收 build 而非只驗 dev |

啟動前確認 port，冲突就停止並報告，不終止別人的程序或切埠。記錄自己啟動的 server session／PID；測試結束依驗收需求關閉自己啟動的程序，若保留供人類檢視須明示。Windows helper 如需背景啟動用 Hidden；不開服務／排程。

dev 與 preview 分別驗 /machines、/machines/:assetId、/catalog、/jobs/:jobId 的直接開啟與 refresh；不可僅 client-side link 成功就算 history fallback 通過。不要雙擊 file://index.html 交付，也不把 vite preview 稱正式 hosting。

驗收瀏覽器只允許此 app 的 loopback HTTP／dev HMR WebSocket，沒有遠端資料請求、CDN、font、telemetry 或 console session。用 browser request 記錄證明；本限制針對 app runtime，不是假稱安裝套件時無網路。套件／Chromium 下載須遵守當時權限，缺資源列未執行，不跳過證據。

## 9. 測試與證據清單

V 索引只屬 mock UI，不新增共同 T、也不宣稱相關 AC／硬體測試已過。每列交付對應測試檔／case、實際結果、必要截圖／trace 或 assertion，失敗記原因；本任務書建立時全部 not_executed。

| 索引 | 可重現步驟／必需 assertion | 初始狀態 |
| --- | --- | --- |
| V-01 | 列表→詳情→job→返回；query 篩選與 asset/node binding 正確；切 empty／loading／read-error；四 route 直接刷新；未知 ID 明確 not-found | not_executed |
| V-02 | 選來源衝突、stale、缺 observed_at 與讀取失敗；各來源與時間分開，無默認 fresh／無警示健康綠燈；情境切換無殘留舊 drawer | not_executed |
| V-03 | active＋RAID pending／mandatory unknown；readiness 非就緒，CheckResult unknown＋waiting 清楚可見，不能造 job pending | not_executed |
| V-04 | failed job→linked recovery→返回；recovery success、原 failed 原封保留；無 redeploy；provider records 未被導航改寫 | not_executed |
| V-05 | unknown job 的 reconciling／awaiting_operator 情境；fence 保留、outcome unknown；無 dispatch／cancel／retry；未知總進度無假百分比 | not_executed |
| V-06 | 先顯示正常 detail／drawer，再切 denied／scope-unknown；generic 拒絕且先前 asset/job 明細與識別不在 DOM；無模擬 SSO 成功宣稱 | not_executed |
| V-07 | 合成 HTML/log 不執行，以文字出現；sentinel 原文不在 render 後 DOM；unresolved artifact 顯示缺失、不標完整；測試輸出亦不帶真 secret | not_executed |
| V-08 | shared-domain unverified／BootNext pending_vendor 不可操作；以改名情境對照 UUID／version／digest 不變；profile publication 缺口非 published | not_executed |

另須 unit/component 驗：projection joins、readonly provider、source time formatter、stale／unknown、redaction、事件穩定排序與 cursor、結果型別的 denied/error。事件排序採明確 sequence／cursor，不只比較不可信 source clock。測試檢查 runtime network 與 mutation 控制不存在，不只看首頁截圖。

驗收報告至少包含：

- 輸入 digest／app 版本、實際工具／套件版本、lockfile 相容性、命令／退出碼與測試總數。
- V-01～V-08 的 case 路徑、pass/fail/not_executed、assertion 與證據索引。
- 四畫面 1440×900 截圖；1024×768 的列表／詳情可讀性；失敗與 linked recovery、deny、stale／缺證據的關鍵畫面。
- dev／built preview 深層刷新、loopback 綁定、runtime request 檢查與 server 啟停記錄。
- scope／source drift review、尚未處理 findings、不可聲稱已驗的後端／真實 M1／硬體資格。

產物留在 m1-app/ 下，範例：docs/evidence/、test-results/、playwright-report/；可追蹤選定的已遮罩截圖／驗收報告，生成快取適當 ignore。大量 trace 不反向放入 m0-review；面向人類的交付由主 agent 另匯出至 outputs/。

## 10. 主 agent 驗收／交接

1. 可改範圍、資料接收授權與實際操作記錄符合當批任務；無越界修改／未知自動合併。
2. package／lock／README 可重現；typecheck、build、unit/component、V-01～V-08 E2E 都有實際證據。未執行或有失败即不得列 mock_ui_verified。
3. 四畫面与八函式完備；query 返回／asset binding、六維、原 failed、unknown／fence／缺證據未被簡化。
4. runtime 無外部 API／mutation／credential／LAN exposure；本地 server 能明確啟停。
5. 文件把 UI-only projection 與 formal contract 缺口分開；沒有修改 Q／Owner／M0 sign-off 或宣稱 production-qualified。
6. 主 agent 結論使用 changes_required／insufficient_evidence／mock_ui_verified（只指此 mock 包）；列後續真實唯讀接入的未完成門檻，不宣告正式 M1 完成。

交接提供 source、實際預覽網址（僅若仍在运行）、驗收報告與限制。未启动時不要提供假可點選服務；需新決策／權限時列具體範圍，不以完善 mock 為由擴大接入。

## 11. 後續可複製的派工模板

此模板須先滿足 §7 門檻，並填妥子切片與精確可改檔；未填版本不得直接派工。

```text
請執行 W-05 M1 mock UI 的子切片 [A/B/C/D]。
完整閱讀 work-packages/W-05-M1-MOCK-UI-TASK.md，及本切片必要的 scope／stack／state／candidate contract 輸入。
基準：baremetal-mvp-spec v0.2.0-draft；共享介面 snapshot=[版本/digest]。
模式=[edit 或 review]；允許修改=[m1-app/ 下的精確檔案/子目錄]，review 不改檔。
目標=[此切片輸出]；驗收=[V 索引/具體 assertions/交付檔案]。
只用本地合成資料與已選定 Vue stack；不改 baseline/M0/Q、其他頁/共享型別，禁止任何真實 adapter、mutation、credential、SSH/BMC/OpenStack/IPA。
遇共同介面缺口提出需求，不自行增改 enum/API/schema；不能再發包。
回傳 summary、逐檔差異、來源 drift、實際已執行/未執行項目與剩餘風險；沒有 shell 的 worker 不聲稱執行 build/test。
```

本文件建立時沒有派工／實作。後續本批已派三個唯讀 review，由主 agent 實作 A、安裝本地依賴並執行 18 個 unit/component、2 個 foundation browser tests 及預覽啟停；後續四畫面完整 mock 驗證已有 50 個 unit/component 與 12 個 browser tests 通過，V-01～V-08 已完成；仍不代表正式 M1／後端／硬體驗收。無實機／後端／部署操作。

