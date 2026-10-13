# M1 前端技術棧與本地預覽選型

版本：0.2.3-draft｜日期：2026-10-13（Asia/Taipei）｜範圍：M1 mock UI。

狀態：**人類已改選 Vue＋TypeScript＋Vite＋Element Plus，原因為成員偏好 Vue**（2026-10-13 本聊天明確要求）。路由改用 Vue Router；pnpm、合成 provider、Windows loopback 預覽及四畫面範圍維持原規劃。選型時未建立 app；後續 2026-10-13 本批已完成 W-05 四畫面、provider、鎖版與本地 mock 驗證，詳見 m1-app/docs/VALIDATION-REPORT.md。已授權更新範圍／Vue 快照支援與重載，B/C M1 edit 已經 diff/drift 檢查並整合；沒有實機／部署／發布。本選擇是 M1 mock 前端局部決策，不接受 Q-01 的完整後端／DB／正式部署決策，不宣告 M0/M1 完成。

## 1. 已選定方案與改選紀錄

本版採用 Vue 3＋TypeScript＋Vite 的 client-side SPA，使用 Composition API、單檔元件（SFC）與 `<script setup lang="ts">`，搭配 Element Plus 與 Vue Router。團隊已明示偏好 Vue，故改選方案；不改四個畫面與八個候選唯讀資料介面的範圍。

Vue 官方的 create-vue 可建立 Vite／TypeScript 專案；SFC 可用 `<script setup lang="ts">`。Vite 只轉譯，不自動做型別檢查，所以實作時另以 vue-tsc 檢查 `.vue` 與 TypeScript 檔。[Vue 官方：TypeScript](https://vuejs.org/guide/typescript/overview.html)

| 方案 | 適用性與取捨 | 目前處置 |
| --- | --- | --- |
| React＋TypeScript＋Vite＋Ant Design | 最初選擇；同樣可滿足管理介面，但不是團隊偏好的前端棧 | 已被本次 Vue 選擇取代；僅留決策歷史，不建立 React app |
| Vue＋TypeScript＋Vite＋Element Plus | 團隊已明示偏好 Vue；採 Vue 3 SFC／Composition API 與 Element Plus 管理元件，方便成員接手 | 已選定；只維護此方案 |

Element Plus 的表格可支援列表、排序、filter 與相關資料展示；可沿用同套 UI 元件處理詳情、Tabs、timeline、drawer 與狀態。這次改選依團隊偏好，不宣稱另一方案功能不足。[Vue Quick Start](https://vuejs.org/guide/quick-start.html)、[Element Plus Table](https://element-plus.org/en-US/component/table.html)

## 2. 具體组成與版本管理

| 層 | 已選定組合的實作規劃 | 用途／限制 |
| --- | --- | --- |
| Runtime／package manager | 現有 Node.js 24.19.0；pnpm 11.25.0 | Windows 本地工具；不修改全域版本，不裝第二套 runtime |
| UI | Vue 3＋TypeScript strict mode；Composition API／SFC／script setup | UI 元件與明確資料型別；型別不代替真實 authz 或 schema enforcement |
| Build／preview | Vite＋@vitejs/plugin-vue | dev HMR、build、local preview；不導入 Nuxt／SSR／server API |
| Routes | Vue Router；createWebHistory() | 四個 UI routes、頁面返回與 query filter；client-side SPA |
| Component library | element-plus＋需要的 @element-plus/icons-vue | Table、Tabs、Descriptions、Tag、Alert、Timeline、Drawer、Empty／Loading 等基礎元件；不套用額外 admin scaffold |
| Theme／locale | Element Plus CSS variables＋Vue scoped CSS；zh-tw | 業務文案自訂繁體中文；locale 只處理元件文字，不會自動翻譯 domain enum |
| Time／capacity format | 瀏覽器 Intl；時區 Asia/Taipei | raw UTC／來源時間保留；unknown 不造假時間；容量以明示單位显示 |
| Data | 本地 immutable synthetic records＋read-only provider | 八個候選 GET 的函式對應；無 fetch/proxy／remote SDK、DB、真實登入、背景 polling |
| UI state | Vue ref／reactive／computed、composables／provide-inject＋route query | 篩選、selected tab、mock 情境；不持久化 job／approval；第一版先不引入 Pinia 或全域 server cache |
| Verification | vue-tsc、Vitest＋Vue Test Utils、Playwright Chromium | 檢查 Vue SFC／TypeScript、有界 component 邏輯與 V-01～08 UI flow；不得把 UI 測試當 runtime/lab 資格 |

Element Plus 有 zh-tw locale，可由 ElConfigProvider 設定，主題採 CSS variables；Vue Router 的 HTML5 history 以 createWebHistory() 建立。Vue Test Utils 用於 Vue component 的有界測試。[Element Plus i18n](https://element-plus.org/en-US/guide/i18n.html)、[Element Plus theming](https://element-plus.org/en-US/guide/theming.html)、[Vue Router history](https://router.vuejs.org/guide/essentials/history-mode.html)、[Vue Test Utils](https://test-utils.vuejs.org/guide/)

最初實作時檢查各套件的 stable release、peer dependencies 與 Node engine，再鎖定相容的精確版本及 pnpm-lock.yaml。本次不預填未解析／未安裝的 patch version；頁面上的「latest」不是 project lockfile。選型階段尚未安裝；後續 A foundation 已鎖精確版本並經 typecheck/build/test 驗證，版本與限制見 m1-app/package.json／pnpm-lock.yaml／docs/VALIDATION-REPORT.md；完整合成 UI 已驗證，真實後端／正式 M1 仍未驗。

Vitest 的 Vite 整合與 Playwright 的浏览器測試能力有官方安裝／設定文件；本次僅選用方向，未安裝工具或 browser binary。[Vitest Guide](https://vitest.dev/guide/)、[Playwright Installation](https://playwright.dev/docs/intro)

## 3. Provider 與画面組織

畫面不直接 import 每個 fixture 後自行猜測關聯；共用一個本地 provider 與明確 view projection。讀取函式可回 Promise，以重現 loading／empty／denied／error；只在記憶體讀合成資料，沒有 API network call。

未來真實唯讀 adapter 是另一份接入工作包。保留 provider 介面只為减少 UI 重寫，不能因此宣稱換一個 base URL 就完成 authz、資產權威、artifact 信任或正式資料契約。

程式目錄：baremetal-mvp-spec/m1-app/（四畫面已建立並完成本地 mock 驗證）。規劃仍在 m1-planning，M0 審查保留在 m0-review。

```text
m1-app/
├─ src/app/              layout、router、mock banner
├─ src/pages/            machines、machine detail、catalog、job detail
├─ src/components/       六維狀態、來源／stale、timeline、證據 drawer
├─ src/domain/           型別、view projection、時間／容量文案
├─ src/data/             read-only provider、合成 records、展示情境
└─ tests/                有界 unit/component 與 V-01～08 browser flows
```

UI routes 候選為 /machines、/machines/:assetId、/catalog、/jobs/:jobId。這些不是 /api/v1 的 API routes；assetId 與 nodeId 需經明確 binding 對應，不互換名稱。

只顯示原始 enum／當次結果及其来源；不以組件 badge 的顏色反推 readiness。原 failed job、linked recovery、CheckResult 與 AcceptanceResult aggregate 分開。模板與 profile 的缺欄位繼續標記未決，不在前端補一個假 publication status。

## 4. 本地預覽方式

預設直接在這台 Windows 工作區執行，使用現有 Node／pnpm；coordinator 在 WSL 管理文件快照，不表示前端 dev server 必須在 WSL。這一階段不使用 LXC、Docker、Kolla 或遠端主機。

| 用途 | 預計入口 | 行為 |
| --- | --- | --- |
| 邊開發邊看 | http://127.0.0.1:5173 | Vite dev server／HMR；可用本機 browser 或 Codex browser panel |
| 打包後驗收 | http://127.0.0.1:4173 | 先 build，再用 vite preview 看 dist 與深層 route refresh |
| 分享／正式部署 | 不在本次 | local preview 不是 production hosting，另定正式服務與接入 |

Vite 的 dev／build／preview 是不同用途；preview 是本地檢視 build，不是 production server。[Vite Getting Started](https://vite.dev/guide/)、[Vite static deploy／local preview](https://vite.dev/guide/static-deploy.html)

實作時 package scripts 對應下列命令（選型時尚无 package.json；目前 A foundation scripts 已建立，實際命令與限制見 m1-app/README.md）：

```text
pnpm dev       開發：127.0.0.1:5173
pnpm typecheck vue-tsc：Vue SFC／TypeScript 型別檢查
pnpm test      Vitest 有界測試
pnpm build     typecheck 後建立 dist
pnpm preview   驗收：127.0.0.1:4173
pnpm test:e2e  Playwright V-01～08
```

dev 與 preview 都明確指定 host=127.0.0.1、固定 port、strictPort=true；埠衝突即停並報告，不默默切下一埠。啟動前重新檢查，不終止別人的服務。沒有 API proxy、沒有 0.0.0.0、沒有 LAN/tunnel／cloud publishing；資產與字型／icons 都從本地套件或 app 提供，預覽執行時不需要第三方 CDN。

Vite 官方说明 port 被占用時預設會換埠，strictPort 可令其直接退出。[Vite server.port／strictPort](https://vite.dev/config/server-options.html#server-strictport)

Vue Router createWebHistory() 的直接 URL／refresh 需要 SPA fallback；dev 和 preview 的深層 routes 實際驗收一次。dist 不是可雙擊 file://index.html 的完整使用方式；正式 static hosting 另定 rewrite/base-path 規則。[Vue Router history mode](https://router.vuejs.org/guide/essentials/history-mode.html)

關閉預覽以停止該批明確記錄的 server process/session 為準，不刪 source／node_modules／dist，也不拿停止 browser 當作停止其他平台任務。預覽限合成資料，mock banner 持續可見。

## 5. 本機只讀檢查

以下為 2026-10-13 選型階段的歷史只讀檢查結果，不是實作後現況；A 的最新安裝／驗證／啟停見 m1-app/docs/VALIDATION-REPORT.md：

- 本機 Node.js（Program Files）與 bundled Node 均回報 24.19.0；npm 12.0.2、bundled pnpm 11.25.0。
- Vite 官方當前 guide 的 Node 要求為 20.19+／22.12+；本機 Node 24.19.0 高於所列要求，仍須在鎖定的 package engine／peer dependencies 上逐項確認。[Vite compatibility note](https://vite.dev/guide/#scaffolding-your-first-vite-project)
- 工作區未找到既有 frontend package.json／Vite／Next config 或 hosting marker；無既有 app 棧必須繼承。
- 本次 Get-NetTCPConnection 查詢未列出 5173／4173 listener；這只是檢查時點，不保證啟動時仍空閒。
- 沒有安裝套件、修改 runtime/PATH、建立 app、啟動 server、下載 browser、變更 credential、連線 SSH／OpenStack／BMC／IPA 或修改部署環境。
- 沒有執行 M1 UI 驗收／build／test；此文件完成的是選型准备。

## 6. 人類選擇與後續工作

已選定：Vue＋TypeScript＋Vite＋Element Plus，路由使用 Vue Router，Windows 本機 loopback preview（dev 5173／build preview 4173）。2026-10-13 最初的 React／Ant Design 選擇由人類後續「成員偏好 Vue」的要求取代；此為改選，未建立或遷移任何 app。技術棧確認不等於本次已授權安裝、實作、擴大 worker 修改範圍或真實後端接入。

本檔記錄該 M1 mock 前端局部決策；Q-01 的 backend／DB／正式 deployment、其他 Q／實際 Owner 與 M0 sign-off 不跟著自動接受。精確套件版本待實作包的 compatibility／lockfile 步驟決定；本次沒有鎖定未安裝的版本。

W-05 的有界 M1 mock 實作任務書已建立於 work-packages/W-05-M1-MOCK-UI-TASK.md：引用 M1-MOCK-SCOPE 的四畫面與 V-01～08，明列 m1-app 修改範圍、版本鎖定／本地預覽／測試證據、依賴與接入排除。四畫面與八個 provider 已實作，50 個 unit/component／12 個 browser tests 通過，僅本地 mock_ui_verified。本批已授權更新 AGENTS／WSL allowlist 加入 m1-app；.vue 支援已修正並驗證重載；B/C edit 與 D/D2 review 已回收、主 agent 整合。舊 app stdio 仍需重連，本批同一 WSL MCP 會話已完成並正常關閉；未放寬安全限制。

