# W-06 本地離線平台

第八切片加入「批次部署中心」，入口 /batches；同客戶機櫃多選、固定配方、每櫃試跑／手動放行、有限同階段輪次與逐機結果，保留復原／新驗收／unknown隔離。操作見 [批次指南](BATCH-CENTER-GUIDE.md)，實測與worker timeout接手見 [驗證報告](BATCH-CENTER-VALIDATION.md)。仍同步逐台，限制是輪次寬度；不是NetBox/真正並行/實機/正式M4。需重啟自己pnpm offline，不刪DB。

第七切片加入完整「部署配方中心」，入口 /recipes；operator 建立／複製版本草稿、approver 以 revision/digest 發布，選配方建立固定版本的部署工作單，仍走原九階段。配方停用阻止新建，不改原工作單；底層輸入失效仍受原 gate 保護。操作及本輪 188／58／28／13 驗證見 [部署配方指南](RECIPE-CENTER-VALIDATION.md)。需要重啟自己的 pnpm offline，不刪 DB；無映像 bytes 或實機接入。

第六切片在部署中心加入開機失敗復原：operator提出新獨立power_on計畫、approver核准後operator執行；原failed不覆寫，power_on只改電源。另做新核准的第9驗收，本地collector保存matching original/recovery/generation/recipe的boot-recovery-observation且12AX全pass才更新active/ready。未知/stop/restart不重送、不force unlock，詳見[復原指南](DEPLOYMENT-RECOVERY-VALIDATION.md)；非實機collector資格。

第五切片新增整體「部署中心」，入口 /deployments；同一部署工作單串接九個各自核准的子任務，附失敗原因、12AX驗收、有限次重新驗收、告警已讀／首次投遞／補送／回執查詢。通知 receiver 是固定本地模型，receipt/outbox 分短交易保存，但仍共用同一 SQLite，不是正式外部通路或獨立故障域。詳細操作與界線見 [DEPLOYMENT-CENTER-VALIDATION.md](DEPLOYMENT-CENTER-VALIDATION.md)。部署中心需要重啟自己的 pnpm offline 載入新 API；不刪既有 DB。

狀態：有界離線實作，驗證結果另見 OFFLINE-VALIDATION.md。不是完整量產 MVP／正式 M0–M3 sign-off。最新平台文案與上輪收尾见[續作驗證](PLATFORM-PRESENTATION-VALIDATION.md)；畫面入口為「流程工作台」與「故障驗證」。

2026-10-14第四切片已補[12AX驗收矩陣](ACCEPTANCE-MATRIX-VALIDATION.md)：基本驗收／正常重開可選24個逐項fail/unknown故障，凍結於原plan fault/digest。驗收明細顯示名稱、required、result、waiting、reason與generation；觀察未知不標ready，後續新核准job保留舊報告。

第二切片補 profile／clock／storage／restart；本轮結果見 [OFFLINE-RELIABILITY-VALIDATION.md](OFFLINE-RELIABILITY-VALIDATION.md)，逐T/AC差距見 [OFFLINE-COVERAGE-GAPS.md](OFFLINE-COVERAGE-GAPS.md)。第一輪報告保留為歷史，不用新數字覆寫。

第三切片新增「故障實驗室」C1～C8／14情境，見[使用與界線](OFFLINE-CRASH-LAB.md)及[驗證結果](OFFLINE-CRASH-VALIDATION.md)。其memory checkpoint模型不接既有platform.sqlite，報告不能解鎖工作台job。新API須重新啟動自己的pnpm offline。瀏覽器測試現在用獨立5193/4183，不接管既有5173/5180。

後續使用者要求離線操作取消 STATE_NOT_ALLOWED／OBSERVATION_STALE：simulator 的 eligibility、freeze與preflight不再限制 node provision／電源目標狀態或 observation TTL；不只是把字藏起來。詳見 [離線 gate 調整](OFFLINE-SANDBOX-GATES.md)。job本身的state／未知隔離、clock/storage、fence、必需inventory/erase/RAID/VIF/recovery證據、approval/plan TTL仍保留。profile v1的state_max_age_ms作歷史候選欄位保留，不再於離線sandbox執行；不改正式契約或實機門檻。

使用者於 2026-10-13 明確要求完整離線版，介面改版延後；本批沿用 Vue/TypeScript/Vite/Element Plus，新增 Node.js 24.19.0 + 內建 SQLite，本地候選 API namespace 為 /offline-api/v1。不定案正式後端／DB／部署 Q-01，也不把尚未接受 W-02 payload 當正式接口。

Node SQLite 使用已安裝 runtime 的 DatabaseSync，未新增套件；API 參照 [Node SQLite](https://nodejs.org/api/sqlite.html)／[HTTP](https://nodejs.org/api/http.html)，本機版本已實際 probe。實際實作以固定 Node 24.19.0 驗證，不跟隨最新版本自動升级。

## 啟動

在 m1-app 目錄，先停止自己先前啟動的 pnpm dev，再執行：

```text
pnpm offline
```

同一終端擁有 Vue 127.0.0.1:5173 和 API 127.0.0.1:5180；開啟 http://127.0.0.1:5173/offline 。Ctrl+C 停止自己的兩個子程序。port被占用就退出，不改port、不接管其他服務。

只開 pnpm dev 可以看原展示頁，但離線工作台需要離線 API。pnpm offline:api 可單獨啟動 API，再另外 pnpm dev；無需此方式才能正常使用。

DB存放 m1-app/.offline-state/platform.sqlite（及SQLite WAL/SHM），已加入gitignore；只保存simulator合成資料。重開保留範本、plan、approval、job、事件、fence、audit、artifact。running／不明任務重啟後只對帳、保留隔離；不要刪DB來冒充任務已取消。queued仍需重新preflight，過期會阻擋。

## 操作

1. 模擬角色 operator；選既有sim機器，或以sim-*名称新增獨立目標。
2. 工作流程中選operation／OS image／四種published模板／fault，凍結plan，確認digest、影響與gate理由。
3. 切到模擬approver批准相同digest，再切回operator提交job。這只是role selector展示，不是雙人SSO。
4. 任務頁用「推進」觀察單步sending／completion；bounded完成任務只推進同一job，遇unknown／terminal停止，絕不重送。
5. 每階段成功後重新plan／批准下一階段。九階段：manage→inspect→erase→post-erase inspect→RAID→provide→VIF→deploy→acceptance。未啟用自動父workflow或自動批准。
6. fault示範：partial-erase（5/6證據、隔離）、unknown-submit（只對帳／不重送）、boot-failed（原failed＋獨立power_on recovery）、acceptance-failed／raid-pending（active仍不ready）、inspect-failed（有固定simulator terminal/idle證據，另核准failure_manage並保留原failed；不是解除未知擦除fence）。
7. 閒置導致state stale時，operator可「模擬重新觀測」：只刷新模擬state的revision/observed時間，舊plan失效；不更新inventory TTL、erase proof、job result或fence。需新inventory仍要獨立inspection。
8. 範本與映像：四種限schema JSON草稿／revision conflict／diff／另一角色digest批准發布／retire；映像只登錄sim名稱metadata，沒有bytes上傳、真實內容hash驗證或qualification。
9. Timeout／acceptance profile：內建不可變 v1，timeout default step=300秒或 short=30秒，兩者 plan/state/inventory=15分鐘；完整12AX與RAID sync不可省略。凍結後改選單不改舊plan，id/version/digest皆綁入plan。不是可自訂發布的正式profile服務。
10. 稽核與告警：查看persisted audit與本地outbox；未連接真實通知sink，不顯示已外部投遞。

## 信任／安全界線

- /offline-api只接受localhost Host和明列Origin；POST要求JSON、session nonce、模擬actor與嚴格shape，payload上限16KiB。nonce防跨站濫用，不是登入憑證；所有本機使用者可以選模擬角色。API無CORS／任意代理／遠端URL／shell／外部adapter／credential輸入。
- Simulator不import localSnapshot，不讀任何實機資料／憑證，不建立出站硬體連線。HTTP只監聽固定loopback；Vite proxy僅指向本機5180。真實歷史快照仍在原唯讀展示資料集，不能轉作sim機器。
- Plan綁sim-node revision／generation、template/image/IPA digests、fault與expiry。內容只允許受控schema；digest用限定JSON的sorted-key SHA256，不宣稱RFC8785或正式W-02契約資格。
- approval消耗、idempotency、job和node/domain全部fences在單次SQLite transaction中完成。每個logical step最多一個submission claim；不能重置計數。deadline保存，不由頁面刷新延長。
- simulated erase完成後要新盤點才可RAID；deployment更換generation並使erase proof過時。effects讀取frozen模板／imagerefs，保存模擬recipe；AX-02/05會比對當次模擬recipe和所選固定輸入。12AX全部仍是synthetic reports，不能當SSH／image attestation或硬體資格。
- unknown／partial／restart保留fence；停止後續不取消當前命令，原failed不會由recovery覆寫。沒有force unlock、未知重試或reset機器的捷徑；可新增不同sim資產演示其他情境。
- 時鐘回退、非有限值、未來／無效 observation，或同一process wall-vs-monotonic差分超過候選5000ms bound，觸發CLOCK_UNCERTAIN停止mutation。watermark與故障鎖保存；monotonic anchor僅process-local，不能偵測重啟間所有正向clock變化。測試注入virtual now時須另外注入monotonic，否則僅watermark模式。已鎖fault不因重連/時鐘恢復/重啟自動清除。
- 交易BEGIN／COMMIT／ROLLBACK或未分類保存錯誤→STORAGE_UNAVAILABLE，禁止再提交／推進；純模擬effect/node/event/artifact同交易rollback。beforeCommit僅constructor test hook，無HTTP注入端點。SQLite能寫時保存故障鎖；真I/O故障或ambiguous open transaction時無法保證latch落盤，僅當前process停止，必須保留DB/WAL/logs離線檢查；不宣稱跨故障已達量產durability。
- 同一plan只可有一個job；原key仍回原job，新key／第二approval不能建立第二job。已awaiting_operator/reconciling在重啟後不降級、不反覆新增restart event。歷史沒有profile refs的plan不自動補值放行，新計畫需重新核准。

## 刻意未接入／待後續

真正SSO／tenant/asset scopes、OpenStack/BMC/IPA/SSH adapter、可信host enrollment與AX collector、資格／release manifests的真實證据、量產secret/artifact存放與retention、告警sink／oncall、durable backup/restore quarantine與完整外部I/O crash-cut故障注入、NetBox/GB300/Ansible/batch，都不能由本地模擬成功宣稱完成。

完整基準的44個T情境及21個AC尚未全部實作／驗收；本批報告要逐項區分本地已測語義與尚無真實資格。介面外觀改版保持延後。

## Cowork

本批只白名單傳任務書、offline/和src/offline/及新OfflineWorkbenchPage。Codex補policy tests，Claude做操作頁，Claude_ubi只讀核心review；主agent檢查完整diff、越界、source drift後手動納入並執行測試。

Coordinator 0.2.2增加.mjs及snapshot_paths選擇；13個fake CLI回歸通過，保持credentials排除、readonly、scope、worker上限與單coordinator鎖。既有state未清除。不要移除snapshot_paths後直接傳整個app：app仍含未授權外送的真實歷史snapshot/test/screenshots/dist。

## 驗證命令

```text
pnpm test:offline
pnpm typecheck
pnpm test
pnpm build
pnpm exec playwright test
pnpm exec playwright test -c playwright.offline.config.ts
```

offline browser config自建獨立memory API5193及preview4183（mode offline-test），不復用其他服務；固定測試埠被占用即退出，不殺其他程序。正常app仍用5173/5180，pnpm preview仍是4173。三套Playwright結果各存test-results/offline、display、reopen；build/browser命令仍建議序列執行以免dist重建競爭。主agent的測試服務會收尾，不留背景部署。
