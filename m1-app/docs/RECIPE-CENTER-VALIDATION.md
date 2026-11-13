# 部署配方中心：操作與驗證

2026-10-14，W-06 第七切片。這次交付的是完整的「建立配方 → 審查發布 → 配方部署 → 複製新版 → 停用舊版」使用流程，而非只增加單一設定欄位。正式實機、身分與資格仍未接入。

## 開始試用

在 m1-app 目錄，於自己原有的 `pnpm offline` 終端按 Ctrl+C，然後重新執行 `pnpm offline`。不必安裝新套件、不必刪除資料庫。只重整網頁不能載入新的 API 路由。

開啟 http://127.0.0.1:5173/recipes ，或上方「部署配方」。如只有 `pnpm dev`，須改用 `pnpm offline`，才能使用 API。

1. 選 operator，填配方名稱、說明，選 OS 映像與 RAID／configdrive／erase／acceptance 四種已發布範本，以及 timeout、acceptance profile；建立草稿。
2. 從草稿清單載入該草稿。需要修改時先儲存；未儲存內容不能直接發布。
3. 切到 approver，檢視固定草稿內容與差異，按發布。發布綁定 digest 與 revision，不採用未儲存的畫面值。
4. 從已發布版本按「使用此配方部署」，到部署中心選機器與情境、建立工作單。導頁與重整都只讀資料，不建立任務。
5. 依既有流程完成九階段，每階段仍由 operator 準備、approver 核准、operator 執行；配方不會自動核准或串派。
6. 要調整配置，切回 operator，按版本的「複製成新版本草稿」，改內容並儲存／另行發布。同一配方家族依序 v1、v2；新家族從 v1 開始。
7. approver 可停用舊版本。停用阻止以該版建立新工作單，既有工作單仍顯示原配方版本與固定輸入。

已選配方後若它失效、停用或載入失敗，介面不會悄悄切回手動模式。要使用手動配置，必須自行選「手動配置」。

## 固定版本與安全界線

- 配方發布保存映像、四種範本、IPA 與 profile 的參照和 digest；發布內容不可就地改寫。工作單保存配方 id／family／name／version／digest 與完整固定 choice／refs。
- 停用「配方」不改寫原工作單；但 underlying 映像／範本／IPA／profile 失效、停用或內容變動，仍依原本 drift／資格門檻阻擋操作。不是停用任何輸入後都可繼續。
- 草稿 revision、發布 digest、同家族版本號與冪等 key 各自檢查。recipe／deployment／job 的 admission namespace 分離。同內容重送回原紀錄，不建立第二筆，不復活已停用版本。
- 草稿建立、修改、發布、停用都不建立硬體 job，也不解除 fence。原 failed／unknown、復原與新验收的規則保留。
- role selector 仍是本地操作示範，不是真實雙人 SSO。映像僅 metadata，沒有本體上傳、Glance bytes 驗證或實機部署。

## 本輪實際驗證

| 類別 | 結果 |
| --- | --- |
| Native offline／HTTP／server | 188 / 188 通過 |
| Vitest | 58 / 58 通過 |
| 流程瀏覽器 | 28 / 28 通過：原 24 條＋新增配方 4 條 |
| 原唯讀展示瀏覽器 | 13 / 13 通過 |
| Typecheck／production build | 通過；既有主 bundle 大於 500 kB 提示保留 |

新增 native 證據：`offline/tests/recipes.test.mjs`（13）、`recipe-deployments.test.mjs`（6）、`recipes-http.test.mjs`（1）。覆蓋角色、schema、深巢輸入不鎖死 runtime、revision ABA、digest／內容 drift、發布重送、家族版本、停用歷史、namespace、完整九階段及獨立暫存 SQLite 重開；未存取使用者 platform.sqlite。

新增 browser 證據：`tests/e2e/recipes.spec.ts`（4）。實際測新配方發布與九階段交付、新版複製與停用後原單交付、未儲存發布阻擋／失效不退回手動、viewer／runtime blocked／舊 API 缺路由及 390 px 不溢出。

畫面檢查：`evidence/recipe-center-published.png`、`recipe-deployment-delivered.png`、`recipe-versions-retired.png`、`recipe-center-mobile.png`。本地保留，不外送。本次專屬預覽 4183 與記憶體 API 5193 HTTP 200；開啟 Codex 預覽請求為 queued，不當成使用者已看到的證據。結束時停止自有預覽，正常 5173／5180 未接管。

`BUILD11-RECIPE-CENTER.json` 保存 85 個本地 source 雜湊；包含既有私人展示來源，不是 worker 外送 allowlist。

## 協作與未完成範圍

5 個 claude_ubi worker 分別提供 service、配方 UI、部署 UI、native tests、唯讀設計審查；沒有呼叫 Claude 或 Codex worker。coordinator 0.2.3 確認上限 32，沿用單一 WSL config/state 與既有 snapshot_paths。未修改協作基礎程式或擴大快照範圍，未傳私人歷史匯入來源／tests／screenshots／dist。

主 agent 閱讀全部候選差異，手動納入並修正 schema 與 reference 分類、內容 hash／primary-key／發布 linkage 檢查、profile allowlist、版本溢位、複製表單、未儲存发布與失效配方選擇，再執行上述驗證。worker 完成不等於自動採用；review worker 的 source drift 是整合造成，不能當成對最終程式的完整審查資格。

沒有發布網站、修改實機或憑證、上傳映像 bytes、接真實 collector／SSO／通知通路；沒有正式 M0–M3、T／AC sign-off。T-14、AC-03 仍只算部分本地覆蓋。介面外觀改版仍延後，下一階段先等使用者試用意見。
