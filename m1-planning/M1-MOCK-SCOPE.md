# M1 mock UI 範圍收斂

文件版本：0.1.5-draft｜日期：2026-10-13（Asia/Taipei）｜規格基準：baremetal-mvp-spec v0.2.0-draft。

人類已選定第一個 M1 交付方向：**先做可點選的 mock UI，使用合成資料**。2026-10-13 後續因成員偏好 Vue，已改選 Vue＋TypeScript＋Vite＋Element Plus、Vue Router 與 Windows 本地預覽，見 [前端選型](M1-FRONTEND-STACK.md)。W-05 有界實作任務書已建立；2026-10-13 已完成四畫面本地實作與 mock UI 驗證，進度見 m1-app/docs/VALIDATION-REPORT.md。此選擇不等於 Q-01 全部定案、M0 出口核准、真實資料接入或任何實機授權。W-01／W-02 仍 changes_required，各 Q／實際 Owner 狀態沿用原登錄表。

## 1. 目標與階段界線

第一版讓維運人員能在介面中回答：機器在哪裡、身分如何綁定、各來源現在說什麼、哪些資料已過時、原始失敗與後續恢復如何區分。驗證的是畫面與讀取流程，不是後端或硬體的安全資格。

本規劃將第一個實作切片命名為「M1 mock UI」。MVP-SPEC §10.1 的正式 M1 仍是唯讀平台，含真實讀取、角色／scope 隔離與版本化 adapter 等門檻；mock UI 完成不代表正式 M1 已完成。

| 階段 | 資料與行為 | 本次處置 |
| --- | --- | --- |
| M1 範圍規劃 | 文件、畫面範圍、資料需求、驗收清單 | 已授權，交付本檔 |
| M1 mock UI | 本地合成資料、可點選讀取流程、模擬錯誤 | 方向與前端 stack／preview 已選定；任務書已建立，四畫面已實作，V-01～08 mock 驗證通過；非正式 M1 |
| M1 真實唯讀平台 | 受權資料來源、唯讀 adapter、真正身分與 scope、稽核／保存 | 後續；先處理 Q-01／02／03／11／12 的適用決策與接入範圍 |
| M2／M3 | 可變 jobs、plan／approval 消耗、dispatcher、collector、擦除／部署／電源 | 不在本版；需相應契約、測試、能力資格與操作者授權 |

## 2. 第一版四個主要畫面

以下「S-01～S-04」只供本檔索引，不新增共同 FR／OP／AC／T 編號。

| 畫面 | 第一版包含 | 本版不包含 | 基準連結 |
| --- | --- | --- | --- | 
| S-01 機器列表 | 名稱／asset ID、位置、型號／架構、provision／power／job／readiness／health 分欄、maintenance、觀察時間與 stale；位置／狀態／需處理篩選；點選詳情 | 手動入庫、綁定修改、批次操作、匯入或刪除、即時查實機 | MVP §6.1；FR-01/03/09/10；D-01/02；AC-01 |
| S-02 機器詳情 | Overview／Hardware／Storage／Networking 四個 tabs；node／Redfish system／控制域映射；raw 與 normalized、來源、觀察／接收時間；既有任務連結；唯讀 Audit／證據摘要區 | 新 inspection、RAID／ConfigDrive 編輯、VIF 綁定、驗收收集、KVM 實機開啟 | MVP §6.2；FR-02/03/05/09/10/11；D-09/12；AC-01/05/07/12/15 |
| S-03 映像／範本目錄 | Image 與 Template 兩個 tabs；用途、arch、UUID／版本／digest／資格來源；區分 OS、IPA kernel／ramdisk；點選固定版本摘要 | 上傳／登錄／下載映像、發布／編輯範本、ConfigDrive／erase policy 編輯器、IPA 升級 | MVP §6.4；FR-04/18；D-05/11；AC-06/20（展示部分） |
| S-04 歷史任務詳情 | 既有合成 job 的摘要、step/timeline、已知百分比或 elapsed、事件與遮罩 log；原 failed job 與 linked recovery 各自保留；證據缺失可見 | 建立／提交／批准／停止／重試／對帳／恢復任務；模擬觸發後宣稱實際執行；live 日誌服務 | MVP §6.3；FR-09/11/17；D-06/07/08；AC-08/09/14/16（展示部分） |

Audit／證據檢視以 S-02／S-04 的區塊或 drawer 呈現，不增加第五個主要畫面。畫面文案一律顯示「Mock／合成資料」，合成的 observed 時間不得標成真正的「目前線上狀態」。

## 3. 讀取資料邊界

沿用 W-02 的八個候選 GET 契約名稱。表中路径只是本地資料介面的對應，**不表示將呼叫任何既有 OpenStack endpoint 或已建立 API 服務**。UI route（例如機器詳情頁）與下列 API route 分開命名。

| 候選 GET（server 前綴 /api/v1） | 支援畫面 | 本版提供方式 |
| --- | --- | --- |
| /assets | S-01 | 合成 AssetPage；列表需要的多來源摘要為 view projection，保留原始資產／節點關聯 |
| /nodes/{id} | S-02 | 合成 Node 與 state vector；不以 hostname／IP 充當主鍵 |
| /nodes/{id}/eligibility | S-02 | 合成 capability／reason／gate 提示；即使示例 allowed=true，本版也不提供執行入口 |
| /nodes/{id}/inventory | S-02 | 已存在的合成 snapshot；讀取不啟動 inspection |
| /images | S-03 | 合成 ImagePage；名稱與內容版本分離 |
| /template-versions | S-03 | 合成 TemplatePage；只顯示固定版本 |
| /jobs/{id} | S-04 | 合成原 job／linked recovery；不因切換頁面或重新讀取改寫結果 |
| /jobs/{id}/events | S-04 | 合成事件排序與 cursor；來源時鐘不當唯一排序依據 |

**所有 POST／PUT／PATCH／DELETE 與實體操作入口均不實作。** 包括：plans、approvals、jobs、stop-after-current-step、reconcile、recovery-plans、console-sessions、template draft／publish。這是本版完整排除清單，不因某 POST 宣稱「唯讀對帳」而放入第一版。

本版規劃採 in-memory／本地合成資料 provider，依已選定前端方案以 typed read-only 函式讀取。篩選、分頁、切換展示情境是 UI 狀態，不建立平台 job／approval／artifact 紀錄。沒有 DB、外部 adapter、登入整合、背景 polling、SSH、BMC、IPA 或真正 collector。

現行 API 未有獨立 audit/artifact 讀取端點，也沒有 job 列表端點。本版在本地 view projection 放入關聯摘要及允許的 job 連結；這不是新增共同 API。將來真實接入需 W-02 提案及 review，不靠新增 UI 欄位默認補齊接口。

KVM／Console 在本版顯示停用狀態與說明，不開任何真實 URL、不建立 console session。正式 M1 原有 KVM 入口需求仍保留為後續差距，需 Q-02 的入口／授權設計與版本化 adapter 證據後才能啟用。

## 4. 合成資料與可展示情境

不直接把全部 680 manifest 條目變成 UI 資料庫；它們不是 680 台機器，也不都是已閉合的 runtime graph。從既有案例選取顯示語義，再為這四個畫面設計有限、本地一致的合成資料投影。此處只是資料設計要求，沒有新增 fixture 或接受資料模型欄位。

第一版資料目標：3 台合成機器、各 2 筆 OS image／IPA 成品摘要、2 個範本版本、4 筆既有合成歷史 job（原失敗、linked recovery、unknown、成功），以及相應來源／事件／證據摘要。資料數量是 mock 展示上限，不是容量或機型資格要求；同一筆紀錄可供多個展示情境使用。

- 所有 asset/node/system/job 皆使用彼此可區分的合成 ID，以一致的關聯連到同次觀察與事件；不匯入 aidchulk 實機狀態或真實 serial／WWN／MAC／IP／憑證。
- 預期清單中的 SKU／arch／GPU／disk 是合成展示值，不能表示 GB300 或現有 HULK 已取得本平台資格。
- 不透明 ref 用明示的合成別名／版本／角色；如果尚未解析，就顯示「未解析」，不用共用 ref 假裝所有內容已閉合。
- 不出現真正 password／token／ConfigDrive；日誌遮罩案例只使用合成 sentinel。遮罩與權限展示不等於後端 enforcement。
- UTC 儲存／來源時間與收到時間分開；畫面可用 Asia/Taipei 顯示並標註時區；無法可信換算的時間標 unknown。

本檔的 V-01～V-08 為 mock UI 驗收索引，不新增共同 T 編號，也不代表相應 T 已通過。

| 索引 | 展示情境／驗收方式 | 可參照既有語義 |
| --- | --- | --- |
| V-01 | 列表→詳情→歷史 job→回列表能完成；位置篩選與關聯正確；空清單、載入／讀取錯誤有明確狀態 | AC-01；FR-01/09 |
| V-02 | Ironic/BMC 來源衝突與 stale 各自顯示；無觀察時間不顯示為 fresh；讀取錯誤不能保留一個無警示的健康綠燈 | D-01/02；T-17/26 |
| V-03 | Ironic active、RAID pending 或 mandatory check unknown 時，readiness 不被顯示為就緒；AX result 與 waiting 分離 | AC-07/17；T-09/36 |
| V-04 | 原 deploy failed 與成功 power recovery 都保留；恢復連結可追蹤，原任務仍 failed；沒有「重新部署」按鈕 | AC-08；T-10 |
| V-05 | reconciling／awaiting_operator 與 unknown outcome 可見；fence 顯示保留；沒有新 dispatch／cancel／retry；不捏造總體百分比 | AC-09/14；T-06/07/16 |
| V-06 | 模擬 denied／scope 不可確認時顯示通用拒絕，該資產／job 的明細和可猜識別不出現在畫面；明示這不是正式 RBAC 測試 | AC-12/13；T-12/15 |
| V-07 | 合成 HTML/log 以文字呈現、合成 secret sentinel 遮罩；artifact 無法解析顯示缺失，不能顯示「證據已完成」 | D-09；AC-06/15；T-20/34 |
| V-08 | shared-domain unverified、BootNext pending_vendor 保持不可操作；映像改名不改 UUID／版本／digest；缺少 profile publication 欄位不冒充已發布 | D-11/12；AC-01/06/10；T-13/18/25 |

V-01～V-08 實作後才逐項記錄 pass/fail 與畫面證據。四畫面的本地 mock UI 驗收已完成：50 個 unit/component、12 個 browser tests 通過，V-01～V-08 有實際斷言；只指合成 UI，不代表共同 AC/T／後端或硬體驗收。詳見 m1-app/docs/VALIDATION-REPORT.md。這是畫面資料處理驗收，不是 runtime fault、authz、DB、fence release、擦除或硬體驗收。

## 5. 資料模型與狀態用語

- 六維 state、JobState、CheckResult、readiness 與 Qualification 分開；不要為了 badge 配色新增或重新命名共同 enum。
- overall_readiness 是 AcceptanceResult 的彙總值，不是 JobState；原 failed 不因新的 power 或 OS observation 覆寫。
- 不在 scope 文件挑選 lab_validated／lab_qualified 的共同 enum；缺資格用中性「未驗證／待決」文字，原始欄位保留来源與 proposal 標籤。
- TimeoutProfile／AcceptanceProfile／ImageVersion 的 core schema 尚缺部分 publication 欄位；本地 projection 不補 status 欄來假裝共同契約已核准。
- UI-only projection 需標出來源 schema、關聯與未解析欄位。其存在不反向修改 W-02 schema，也不代表真實資料可直接使用。
- 模擬角色切換僅為展示情境控制，必須在 mock 模式下清楚標示；不設假登入畫面來宣稱 SSO／RBAC 已完成。

## 6. 技術棧與實作入口

最初範圍收斂時前端 stack 尚未選定；2026-10-13 人類後續因團隊偏好，改採 [Vue＋TypeScript＋Vite＋Element Plus 與 Windows 本地預覽](M1-FRONTEND-STACK.md)。有界實作任務書已建立於 work-packages/W-05-M1-MOCK-UI-TASK.md；四畫面與八個本地 provider 已在 m1-app 實作、鎖版並完成本地驗證；下一步由團隊檢視畫面，再另定真實唯讀接入包。Q-01 的後端／DB／真實部署仍保持 open，不因前端 mock 先行而整項 accepted。

實作時採一個前端應用＋本地 synthetic provider，畫面只依既有候選欄位／明确 view projection。服務端 auth、SDK、網路輪詢、durable storage、ingestion、collector、mutation dispatcher 都不是這個實作包的依賴。

| 有界工作 | 依賴 | 交付與驗收 |
| --- | --- | --- |
| 前端 stack／preview 選型（已選定） | 本檔、人類 mock 方向選擇 | 已記錄 Vue／TypeScript／Vite／Element Plus／Vue Router 與 Windows loopback preview；套件未安裝、精確版本未鎖定 |
| W-05 的 M1 mock 子範圍實作任務書（已建立） | 前端 stack 選定 | 精確輸入、畫面／檔案修改範圍、V-01～08、可回復本地預覽；不承接完整 W-05 mutation UI |
| 四畫面與合成 provider 實作 | 明確實作派工與選定 stack | 可點選 local preview；V-01～08 的 UI-only 驗證與證據；無對外 mutation 入口 |

M1 的相關規劃／後續 app 應使用獨立目錄，不把應用程式塞進 m0-review。本批已獲人類允許更新 AGENTS／WSL coordinator allowlist，加入 m1-app 指定切片；本批已獲後續明確授權修正 .vue 快照／drift 並重載；11 個協作工具回歸通過，B/C 指定切片由 claude／claude_ubi edit、codex 輕度 review，主 agent 檢查 diff／drift 後整合。舊 app stdio 需重連；本批使用同一 WSL config/state 的受控 MCP 會話，已正常關閉，未繞過單 coordinator 鎖。

## 7. 目錄與保存

m0-review 保留當時的審查、合成契約與驗證紀錄；m1-planning 保存新階段的範圍設計。兩者並存，不能把換目錄當成 M0 已通過。

```text
baremetal-mvp-spec/
├─ m0-review/            已有 W01/W02 審查與候選
├─ work-packages/        W01/W02 與 W-05 M1 mock 任務書
└─ m1-planning/
   ├─ README.md          新規劃入口
   ├─ M1-MOCK-SCOPE.md    本檔；第一版範圍與驗收
   └─ M1-FRONTEND-STACK.md 已選定的前端 stack／preview
```

shared baseline、M0 決策登錄與原審查結果未改。規劃階段未建立 app；後續本批已建立 m1-app、安裝本地依賴／測試 browser 並驗證 foundation，未新增正式 API 或改 M0 fixtures，無 SSH／OpenStack／BMC／IPA／實機／部署。

## 8. 依據與決策紀錄

- MVP-SPEC.md §3／§6／§8／§10.1：完整 MVP 功能與正式 M1 邊界；本檔只抽取唯讀展示子範圍。
- COWORK-HANDOFF.md §3 W-05／§4：完整操作介面工作包及測試語義；本檔不是全包 W-05 的實作授權。
- m0-review/W-02/API-CONTRACT.md §2／§3／§4：候選八個 GET／九個 POST、scope／來源／恢復界線。
- m0-review/W-02/CONTRACT-CLOSEOUT.md §3：mock 與真正唯讀後端、M2/M3 的分離，範圍與技術棧的決策入口。
- m0-review/W-02/DATA-MODEL.md §5／§6：fixture-only graph、formal generation／publication 欄位缺口。
- 2026-10-13 本聊天人類回覆：「先做 mock UI（建議）」。這是方向選擇，未填實際 Owner、未接受 Q-01 或新共同契約。

