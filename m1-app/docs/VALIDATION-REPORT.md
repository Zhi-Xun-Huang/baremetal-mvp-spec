# W-05 M1 mock UI 交付與驗收

日期：2026-10-13（Asia/Taipei）｜規格基準：v0.2.0-draft｜主 agent 結論：mock_ui_verified（只限本地合成 UI）。

四個主要畫面已實作並驗證：機器列表、機器詳情（四 tabs）、映像／範本目錄、歷史任務詳情。Vue＋TypeScript＋Vite＋Element Plus，八個本地 readonly provider 函式；没有真實 API、SSO、DB、mutation、實機或發布。此結論不是正式 M1／M0 sign-off、Owner/Q 接受或 production-qualified。

## 1. Worker 與主 agent 分工

| 切片／job | 接收服務與負荷 | 結果／驗收 |
| --- | --- | --- |
| A foundation（前一階段） | 主 agent 實作；三 worker 唯讀審查 | 原 18 unit/component＋2 browser smoke 通過；歷史見 FOUNDATION-REPORT.md |
| B · ca1dcd784277 | claude／Anthropic 訂閱 CLI，中度 | 兩 Vue page＋指定 test；exit 0、只有三個新增檔、diff 無截斷；主 agent 檢查／修正後納入 |
| C · 57ed236e631c | claude_ubi／UbiLink，較重 | 兩 Vue page＋指定 test；exit 0、只有三個新增檔、diff 無截斷；配置預設 GLM-5.3-flash-max，不宣稱 effort |
| D · 6bcd2afe9d6f | codex／OpenAI 訂閱 CLI，輕度 | prompt 誤禁讀檔 shell，實際未讀 source；保留結果，insufficient_evidence，不當有效 review |
| D2 · 02aaec921d10 | codex 輕度修正派工 | parent 先檢查 D 後明確改為允許純讀檔命令；七檔已讀、changes=[]，找到一項分頁草稿問題，已修並經 regression 驗證 |
| 整合／E | 主 agent | router、共用觀察呈現、語義／鍵盤修正、typecheck／unit／build／E2E／visual QA／啟停 |

同一人類已授權批次，最多三個 worker，B/C 並行、D/D2 後接；沒有原生額外 worker、AGY、模型 endpoint 直連或 credential 變更。依 cowork_start→wait→result 流程逐項檢查，沒有自動 source merge。

C 的 source drift 只有主 agent 新增 E2E 檔；B 的 drift 為已審 C 三檔及主 agent E2E，無共享輸入重疊。D/D2 的 drift 也只屬 parent 測試／後續修正，完整結果／diff／原快照／logs 保留於既有 state/wsl。worker 沒有修改 baseline/M0/Q、另一包或共享檔；主 agent 採納前完整閱讀六個候選檔，並以 apply_patch 納入自己的修正。

## 2. 關鍵整合修正

- 缺 publication 欄位不推定「未發布」：改為未知／未決，不接受共同 schema 或 qualification。
- 原始 original_result、job outcome、JobState、step、readiness／AX waiting 分開；原 failed 不因 linked recovery 成功改写。
- event 全部讀完才顯示完整 job；錯誤不留下可見舊 detail／drawer。
- B 增加 BMC/Ironic 多來源電源觀察，raw／normalized、來源／觀察／接收時間明示；原 null timestamp 不造時間。
- 首頁 trail 改用 FIRST sentinel，單頁 2 筆可實際驗證 3 台 seed 的上下頁。
- D2 發現未按 Enter 的草稿混入 cursor：分頁只取 URL 已套用 filter，Enter 才套用文字草稿並清 after/trail，回歸已過。
- 文字輸入不每個字重建頁面／丟失焦點；摘要 drawer 有 aria-modal、Tab 循環、Escape 關閉與返回焦點；Mock banner 為 sticky，長頁面捲動仍在 viewport，已加實際斷言。
- eligibility 只顯示提示，移除執行按鈕；Console 只有明確停用說明／沒有 URL。audit actor/action 清單的未提供差距可見，證據摘要不冒充完整稽核或可信 artifact。
- B test 的 Vue wrapper 型別修正；E2E Element Plus textbox/checkbox 定位修正為實際可用語義／可見 label，未放寬 assertion 來掩蓋失敗。

## 3. 實際驗證

| 檢查 | 最終結果 |
| --- | --- |
| cowork 合成 offline suite | 11 tests pass／exit 0；Vue snapshot/diff/drift、.env/.npmrc 排除、allowlist、readonly、worker cap、single lock |
| vue-tsc | 最終 build 前 typecheck 通過；早期 B test 的 vm 型別失敗已修 |
| Vitest＋Vue Test Utils | 50 tests / 4 files pass，exit 0 |
| Vite build | exit 0；package/lock 與 A 同一鎖版組合，未升全域工具；全量 Element Plus 仍有 >500kB chunk warning，未隱藏 |
| Playwright Chromium | 12 tests / 3 files pass，exit 0；V-01～08＋route/network smoke＋pagination/keyboard/drawer |
| Dev readiness | 四 route GET 200 且含 Vue entry；Get-NetTCPConnection 確認只綁 127.0.0.1:5173 |
| Built preview | 四 route 直接開啟／refresh 真正渲染內容；runtime request 只在 127.0.0.1:4173 |
| 靜態補充 | src 無 fetch/XMLHttpRequest/WebSocket、v-html binding、window.open 或 page 直接 data/records import 的匹配 |
| Visual QA | 主 agent 檢視四主要畫面與 1024×768 詳情；窄版表格局部橫向捲動、長內容縱向可讀、Mock banner 可辨識 |

Node v24.19.0／pnpm 11.25.0，精確版本以 package.json／pnpm-lock.yaml 為準。Playwright browser 已在本地 cache；未放入 source。供應鏈與歷史 A 的版本選擇記錄保留於 FOUNDATION-REPORT.md。

第一次四畫面 10 tests pass；補鍵盤測試後兩輪因測試定位方式失敗（找 input 的子 input、點隱藏 checkbox input），查 trace/context 後修正可見控制定位。沒有跳過測試；最終整組 12 pass。失敗 logs/trace 產物是生成資料，不傳 worker／不當 source 合併；實際命令與輸出留在本聊天工具紀錄。

## 4. V-01～V-08（只限 mock UI）

| 索引 | 最終結果 | 實際斷言與證據 |
| --- | --- | --- |
| V-01 | pass | 列表→detail→job→列表保留 location，unknown ID、empty/loading/read-error；四 route refresh；另測上下頁／草稿與 applied filter 分離 |
| V-02 | pass | BMC/Ironic 分歧、stale、缺 observed 時間不 fresh；evidence/v02-stale.png |
| V-03 | pass | active＋RAID waiting／mandatory unknown 不 ready；AX-08、STORAGE_SYNC_PENDING、current_raid/resync 與 os unknown 分開 |
| V-04 | pass | 原 failed→successful recovery→原 failed；無 redeploy；evidence/v04-recovery.png、v04-original-failed.png |
| V-05 | pass | reconciling→awaiting_operator 情境維持 unknown／held；無假100%或dispatch/cancel/retry；evidence/v05-unknown-fence.png |
| V-06 | pass | 四頁各測 denied、scope-unknown；正常 detail/job drawer 關閉後切拒絕，舊 identifiers 不留在 body HTML／drawer；evidence/v06-denied.png。不是正式 RBAC |
| V-07 | pass | 全 events 已讀，HTML 只為文字、sentinel [REDACTED]、window injection 無執行；unresolved 證據非完成；evidence/v07-missing-evidence.png |
| V-08 | pass | shared-domain/BootNext 停用、Console 無URL；改名不改 UUID/version/digest；profile 缺欄位未知，不冒充 published |

測試：tests/unit/provider.test.ts、tests/components/observation.test.ts、machines-pages.test.ts、catalog-job-pages.test.ts；browser：tests/e2e/foundation.spec.ts、m1-acceptance.spec.ts、interactions.spec.ts。這不是共同 T／AC／runtime／硬體資格通過宣告。

四畫面截圖：

- [機器列表](evidence/m1-machines-1440.png)
- [機器詳情](evidence/m1-machine-detail-1440.png)
- [映像／範本目錄](evidence/m1-catalog-1440.png)
- [歷史任務詳情](evidence/m1-job-detail-1440.png)

窄版：evidence/m1-machines-1024.png、m1-machine-detail-1024.png。原始 1440×900／1024×768 viewport 的 full-page 截圖可以高於 viewport；不是虛構解析度。

## 5. 預覽與 teardown

本機命令在 baremetal-mvp-spec/m1-app/：pnpm dev（127.0.0.1:5173）；pnpm build 後 pnpm preview（127.0.0.1:4173）；strictPort，衝突不切埠／不殺別人的服務。

這輪依 Sites skill 的 local-only 流程實作與 QA：未註冊、同步或發布 Site。open_in_codex 開啟預覽的結果為 queued，不宣稱使用者面板已即時顯示。測試服務交付前已停止：dev session 9738 Ctrl+C／Y 正常結束，Playwright preview 自動停止；最後 listeners=0。要再次看畫面請依 README 自行啟動，不提供假正在運作的網址。

MCP 本批 session 95369 在 active=0 後正常 close，單 coordinator lock 已釋放。舊 app cowork stdio 連線因重載回 Transport closed，仍需重新載入；本批已用同一 WSL config/state 的受控 MCP 會話完成全部派工與回收，沒有第二套 state 或直呼模型。詳見 COORDINATOR-UPGRADE.md。

## 6. 保存與未完成邊界

程式與 tests：baremetal-mvp-spec/m1-app/。PROJECTION-MAP 記錄型別裁減／schema 差異；BUILD01.json 記錄最終 32 個 code/config/test SHA256。A01 是派工時歷史輸入，不改寫成後續 source。

沒有 SSH／OpenStack／BMC／IPA／硬體或 deployment；沒有 API server／proxy／SSO／DB／polling／mutation workflow／console session／真實 credentials 或資料。qualified、profile publication、可信 artifacts／完整 audit 清單、真實 authz 與 adapter 接入仍未完成。

M0 的 W-01／W-02 仍 changes_required，Q／實際 Owner／核准人與正式 M1 狀態未被本次自動接受。後續先由團隊檢視 mock 畫面；真實唯讀後端是另外的接入工作包與授權，不能只換 base URL。
