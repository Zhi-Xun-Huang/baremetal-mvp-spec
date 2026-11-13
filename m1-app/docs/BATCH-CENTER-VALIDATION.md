# 批次部署中心：本輪驗證

2026-10-14，W-06 第八切片。本輪交付「多選機器 → 固定配方 → 批次審查 → 每櫃試跑 → 明確放行 → 分輪交付」，操作見 [BATCH-CENTER-GUIDE.md](BATCH-CENTER-GUIDE.md)。不是正式FR-14／M4、真實硬體或多tenant權限驗收。

## 已實作

- `/batches` Vue畫面及本地API；客戶／機櫃篩選、可見機器全選／逐台勾選、每櫃恰一台試跑機；批次固定同一發布配方版本。
- operator明確登記合成機櫃資產。一次1–8台、同客戶／機櫃一次登記，每台有獨立控制域；沒有GET seed、真機自動發現或位置權威宣稱。
- 一批1–64台，新增所有子部署單／membership／admission同交易；一台busy或已有active單，整批rollback。批次核准不建立任何job／child approval。
- 試跑機完整9階段／12AX成功後，approver才可放行剩餘機器；放行後仍重查試跑交付有效性。整批交付取決於每一台當下accepted，不能只用成功數或一台成功推斷。
- 每輪固定同一階段的有限機器、plan id／digest；所有plan先preflight，再原子批准。operator只執行該輪已核准條目；已完成不再執行，也不會用舊token進入新階段。
- 同步逐台執行，限制的是每輪寬度（global1–8／rack1–4／domain1），不是已資格的真正並行scheduler。批次列表上限20，未提供正式大規模分頁或容量保證。
- 發生已知失敗／unknown／drift／degraded時暫停剩餘新claim，保留成功與未執行條目。開機復原與新驗收另走角色核准；處理已知故障後先完成原輪剩餘機器，不重做成功台。
- 尚未提交任何job的prepared／approved輪，可由operator明確撤回，舊輪標superseded保留計畫／核准／digest，再準備新輪。任何已提交、未知或漏寫回但child已綁job的輪不能撤回。
- 單機部署與進階plan/job mutation端點擋批次成員，不能繞過試跑／批次核准；单機GET仍保留證據且可回批次。批次角色／客戶只是本地模型，不是真SSO或tenant authorization。

## 驗證結果

- Native／HTTP／server：216 / 216 通過（原188＋本輪28）。
- Vitest：58 / 58 通過。
- 全流程瀏覽器：34 / 34 通過（原28＋本輪6）。
- Typecheck／production build：通過，原有主bundle大於500kB提示保留，未新增依賴。
- 最終正常語言文案與識別資料收合調整後，另重跑本輪6條瀏覽器：6 / 6 通過。
- 原唯讀展示瀏覽器：13 / 13 當次回歸通過，不以先前報告代替。

Native證據：`offline/tests/batch-assets.test.mjs`（8）、`batches.test.mjs`（8）、`batches-http.test.mjs`（2）、`batches-resilience.test.mjs`（10）。覆蓋嚴格schema／深巢資料不latch storage、位置／identity／primary-key tamper、原子register/create/approve、版本退休／固定舊單、每櫃試跑、單台寬度不漏階段、精確wave token、跨端點繞過、clock／過期後明確撤回、unknown／stop、degraded gate、commit cut和獨立暫存SQLite重開。SQLite只使用memory或自有tmpdir，不讀寫正常platform.sqlite。

Browser證據：`tests/e2e/batches.spec.ts`（6），實際測兩櫃四台同配方試跑／放行／交付、故障復原和後續驗收、unknown停止重整及单機禁止mutation、viewer／失效配方不換版／舊API提示／390px頁面不溢出、明確撤回未提交輪、AX失敗新核准驗收保留原failed。reload／URL導頁只GET，不自動POST。

截圖本地保存：`evidence/batch-two-racks-approved.png`、`batch-two-racks-delivered.png`、`batch-canary-recovered.png`、`batch-center-mobile.png`。已目視檢查桌面與mobile；寬表只在自身容器捲動，識別資料收合，不作全面UI改版。沒有把截圖／dist或私人歷史metadata送給worker。

preview為專屬memory5193／4183，批次頁HTTP200；open_in_codex回queued，不能宣稱使用者已看到。原展示測試用4173；測試結束釋放自有埠，不停止／接管正常5173／5180。

## Worker結果與整合

沿用既有單一WSL coordinator0.2.3／state，上限32及原snapshot_paths不變。5個claude_ubi：asset與readonly review完成；service、UI、tests達20分鐘時限failed。無自動retry／merge；所有快照與logs保留。

主agent依cowork_result並自行比對完整workspace檔案hash與baseline.json：failed service只改指定batches.mjs、UI只改指定Vue，tests無差異。完整讀候選後拒絕service草稿，自己重寫核心；UI草稿經手動採用／修正，native/HTTP/browser tests皆由主agent完成。asset候選另修digest含node_id。失敗worker不是已完成成果，readonly review也不是最終程式資格。

另用1個原生Codex做輕度有界只讀複核，未發現可具體重現的指定安全缺陷；沒有改檔或重跑測試。合計6個worker，未呼叫Claude。詳細結果保留在專案根outputs/batch-center-20261014/。

## 尚未完成的正式範圍

NetBox／真機櫃／GB300共享控制域、真並行dispatcher／crash-cut matrix、影像bytes與compatibility qualification、正式身分／客戶scope、真通知通路與OS collector、容量／image bandwidth、Q決策與完整T／AC owner驗收，皆未由本輪完成。擦除證據不完整或提交未知的機器沒有force unlock／未知重送捷徑。介面全面改版仍延後。

BUILD12-BATCH-CENTER.json為94個本地source SHA256；含既有私人展示來源，不能當外送allowlist。W-06外送白名單未擴大。
