# W-06 第二切片：profiles／clock／storage／restart

2026-10-13；純離線候選實作，不是完整 MVP、M0 sign-off 或實機 qualification。介面重設計延後；沿用 Vue/TypeScript/Vite/Element Plus 與既有 Node 24.19.0、SQLite。沒有安裝新依賴、SSH/OpenStack/BMC/IPA/硬體操作、credential讀取、發布或LAN服務。

## 交付內容

- 三個 immutable v1 profile：default timeout（step 300秒）、short timeout（step 30秒）、basic acceptance（完整有序 AX-01～12，必須RAID sync）。兩個timeout的plan/state/inventory均15分鐘。plan凍結id/version/digest；改選單不能改舊plan，profile drift／legacy-unpinned禁止執行。這不是正式profile CRUD／release服務。
- CLOCK_UNCERTAIN：持久watermark、clock回退／非有限／throwing clock、startup未來或無效timestamp、同process wall/monotonic差分候選5000ms bound。禁止mutation、不延長deadline、不把新時間填入舊evidence。已鎖不會因重連／重啟／時鐘恢復而自動清除。
- STORAGE_UNAVAILABLE：BEGIN／COMMIT／ROLLBACK／未分類保存失敗，停止新寫入和推進。effect/node/job/events/artifacts在純sim交易內一致rollback。保存fault marker為best-effort；可保存的latch跨restart仍唯讀，真無法落盤／ambiguous transaction不宣稱持久化成功。
- 同一plan最多一個job；取消後不能重新批准舊plan／新key重派；原key仍回原job。已reconciling/awaiting_operator重啟後不降級，沒有無限新增restart事件。
- 額外校正：plan凍結內容／step清單重新核對digest，pinned IPA和template內容漂移也阻擋；schema required keys須own property。constructor失敗會關閉自己開啟的SQLite連線。
- UI新增profile選擇／凍結refs提示／版本內容，以及runtime唯讀banner與禁用mutation。HTTP故障回503並保留可讀dashboard/job；服務不是SSO，nonce不是登入憑證。沒有fault reset／未知重送／force unlock／restore按鈕。

## 主 agent 驗證

| 檢查 | 結果 | 界線 |
| --- | --- | --- |
| pnpm test:offline | 67/67 passed | native node:test；固定/虛擬時鐘與isolated SQLite；包含10個profile、6個restart測試 |
| pnpm test | 58/58 passed | Vue既有unit/component＋offline client，不接實機 |
| pnpm typecheck / build | passed | bundle仍有既有>500KiB chunk warning，不隱藏 |
| pnpm test:e2e:offline | 最終版本8/8 passed（31.5秒） | 最後Low修正與constructor排版後重跑；test-owned memory API5180、preview4173；fault banner為明示UI-only fixture，不是假稱HTTP可注入clock |
| pnpm test:e2e | 13/13 passed | 原唯讀展示／本地歷史匯入；這些真資料tests沒有外送 |
| 本地代表頁GET | 200 | 自有preview /offline；open_in_codex回queued，不當作使用者已看見的證據 |
| 截圖視覺QA | 已檢查profile目錄與runtime唯讀提示 | docs/evidence/offline-frozen-profiles.png、offline-runtime-readonly.png；純sim畫面 |
| BUILD04 source manifest | 55個code/config/test檔案，hash drift=0 | 本地檔案清單包括歷史display-source hashes；不是worker快照或外送授權，不能送整份app |

失敗與修復記錄：第一輪新增storage持久latch測試揭露constructor重開拋錯時未關閉DB，暫存目錄清理EPERM掩蓋原錯誤；修正readonly重開與constructor catch close後完整重跑通過。新增HTTP fixture重用同測試埠，Undici pooled socket遇ECONNRESET；改各故障用不同loopback埠後完整通過，不自動重試故障提交。

beforeCommit只有constructor測試注入，production啟動不開放它；BEGIN/COMMIT/ROLLBACK另以isolated Engine stub注入。這些是mock持久化故障測試，不是拔電／disk-full／process kill或真正外部hardware I/O實驗。

## 三 worker 協作與採納

沿用同一WSL coordinator0.2.2/config/state，doctor project=baremetal-mvp-spec，max_workers=3；snapshot_paths仍只有既有W-06任務書、offline/、src/offline/、OfflineWorkbenchPage.vue。未擴大／移除白名單；不傳localSnapshot、相關tests/screenshots、dist或憑證。無原生額外subagents；CLAUDE worker無shell，主agent跑validators。UBI仍未提供effort控制。

| Worker job | 結果與主 agent 處理 |
| --- | --- |
| codex 64480b27d108 | 無file-read工具且主agent禁止shell，changes=[]；判定未完成，保留結果／快照，不當成功。 |
| codex e9cd58dc6076 | 經檢查後另派只允許唯讀shell讀其隔離快照，產出1指定tests檔、6 cases；服務曾503，coordinator status=failed（exit0也不是accepted）。完整diff/邊界已查，沒有未知修改；主agent手動納入並加testdir精確範圍驗證，實測6cases通過。未再自動重試。 |
| claude e1d23fd93bf2 | 只新增profiles.mjs與profiles.test.mjs；全文diff審查後手動納入，10cases由主agent執行。source drift是已知主agent核心變更，不碰worker切片。 |
| claude_ubi 4d110952eda8 | review-only，changes=[]，7項靜態finding。F1–4由clock/storage/startup檢查與tests處理；F5單plan再核准堵住；F6人工待處理重啟保持；F7新增覆蓋。worker未執行tests，不冒充已驗收。 |
| claude_ubi 09ec85e9c1b7 | 第二輪唯讀複查changes=[]，0個新blocking findings，4個Low。主agent額外修正Low1 alert.time startup掃描與Low4 fault-marker失敗當次即503，新增2cases；Low2/3維持已知限制如下。review時snapshot尚無後加monotonic guard和其test，drift為已知engine/reliability.test主agent修改；用新native測試獨立驗证，沒有冒稱workerreview了後續改動。 |

所有worker在独立快照；source_changed_since_dispatch核對為本批主agent的engine/server/policy/types/UI及新增tests／任務書變更。沒有自動source merge。完整摘要與原state logs保留，交付exports位於outputs/offline-reliability-20261013/。

複查測試數對帳：worker看見offline/tests內53個test宣告；本地命令另外跑未外送的tests/server內11個，因此當時64。後加monotonic與兩個Low回歸=67；不是runner虛增或把worker靜態review當測試。

兩項Low維持公開：GET讀取推進的健康watermark僅記憶體，最後成功tx才持久；因此最後一次讀取與最後tx之間、跨restart的clock回退不一定可辨。已有fault latch時restart不嘗試寫running→reconciling，保留raw running與fence；全域runtime blocked／UI唯讀才是有效禁止操作訊號，不能把running標籤當仍派送。這符合不在不可信clock/storage下捏造新job結果的離線界線，但不是完整production語義。

## 保留的差距／下一步

逐列對照見 [OFFLINE-COVERAGE-GAPS.md](OFFLINE-COVERAGE-GAPS.md)：44個T与21個AC没有任何一項由本報告宣告完整accepted。

本engine**不是實機dispatcher**。transaction內effect只有本地sim狀態，不能直接換成HTTP call；否則rollback不能撤銷hardware命令。獨立sender/observer、C1～C8 crash cuts、舊sender不能再送的證據與DBrestore rollback-window quarantine尚未實作。沒有backup/restore工具，不能靠刪DB或epoch數字宣稱idle。告警只有本地outbox，没有投遞/replay資格；12AX只固定合成結果，尚非逐項完整故障matrix或可信OScollector。

monotonic anchor僅本process；restart之間無法辨識所有正向clockshift。故障鎖可寫時持久，真儲存失效時只能當前process fail-closed並保留DB/WAL/logs，不能宣稱跨failure durability。為安全沒有自動解鎖端點；後續需獨立的離線恢復/信任重建設計，不更改既有使用者DB。

## 啟動

在m1-app目錄先停止自己原來的pnpm dev，再 `pnpm offline`；開啟 http://127.0.0.1:5173/offline 。選sim節點、timeout/acceptance profile→freeze→切approver批准→operator submit。每stage新plan/approval；role selector只是展示。Ctrl+C停止自己兩個子程序，SQLite保留；port衝突不接管別人。

本次手動啟動的API是記憶體test DB，沒有修改既有platform.sqlite；API／preview已停止。最後browser重跑後再次確認5173/5180/4173無listener，cowork active=0。open_in_codex回queued並非持續運作的預覽；使用者須自行執行pnpm offline。Sites技能採本地工作流程，跳過網站註冊、同步與發布，沒有留下背景部署。
