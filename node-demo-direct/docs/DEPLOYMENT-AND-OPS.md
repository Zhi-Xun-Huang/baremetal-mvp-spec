# AIDC BMaaS Demo 部署與維運手冊

以下命令的工作目錄是 `node-demo-direct/`。服務分三個入口：操作者使用的網頁閘道、閘道轉送的控制 API，以及佈建網路上的 IPA 報告與 squashfs 入口。部署前分別規劃監聽位址、連接埠與 TLS 終止點。工作與權限的設計見[系統架構](ARCHITECTURE.md)。

## 執行環境與設定檔

- Node.js 24 LTS，`package.json` 指定 `>=24.19.0 <25`，需要內建 `node:sqlite`。開發及建置使用 pnpm 與 `pnpm-lock.yaml`。
- Local worker 使用 Python 3.12、`openstacksdk==4.4.0`、`keystoneauth1>=5.6.0`。將 `AIDC_PYTHON_BIN` 指向已安裝這些套件的直譯器。服務帳號須可讀信任的 CA 和執行期設定，也須能寫入持久化狀態目錄。
- [env.example](../deploy/env.example) 是設定項範例。systemd 可用 EnvironmentFile 載入；直接執行 Node 時須由啟動環境提供變數。將報告 endpoint 改成 **IPA 實際能連到** 的位址。
- [openstack-credentials.example.json](../deploy/openstack-credentials.example.json) 示範 `auth_url`、`verify` CA、timeout、專案與 daily／onboard 設定。daily 及選配 network 使用 application credential；network 的 project_id 指向網路擁有者專案（因新建次要子網需寫入 `service_types=['compute:aidc-static']`，Neutron 預設策略 `create_subnet:service_types` 要求專案 `admin` 角色，建議以明確 `access_rules` 將該憑證鎖定於 `/v2.0/networks*`、`/v2.0/subnets*` 與 `/v2.0/ports*` 路徑，包含 `POST /v2.0/subnets`、`PUT /v2.0/subnets/*` 與 `DELETE /v2.0/subnets/*`）。於同一 flat 佈建網路新增次要 L3 子網時，請同步確認上游交換器或閘道已配置對應網段介面／路由。onboard 使用系統範圍帳號、domain、`system_scope=all` 與 password_file。設定與 secret 檔放在服務帳號可讀的獨立目錄，秘密檔使用 0600，容器以唯讀掛載提供。
- [burnin-image.example.json](../burnin-image.example.json) 的 name、version、kernelImageId、initrdImageId 與兩個 SHA-512 識別 Glance 開機檔，squashfsPath 與 squashfsSha256 識別本機檔。發布跑測映像時需同時核對這三個產物，確保服務帳號可讀 squashfs，且 API 與映像端使用相同版本。

## 啟動方式

| 用途 | 入口 | 行為 |
|---|---|---|
| 本機開發 | `pnpm install --frozen-lockfile`，再執行 `pnpm dev` | Vite 在 loopback 的 5373 提供 UI，API 預設 5380。 |
| 本機硬體操作 | `pnpm dev:hardware` | 同上，另啟用硬體工作受理；計畫仍要確認。 |
| LAN 測試 | `pnpm dev:lan` 或 `pnpm dev:lan:hardware` | 先建置 dist，再於 5373 公開靜態閘道；API 用預設 loopback。後者開放硬體工作。LAN 模式要求登入，HTTP 限可信網段。 |
| 正式網頁閘道 | `pnpm build`，再執行 `node scripts/serve.mjs` | build 含型別檢查；單做靜態建置可用 `npx vite build`。serve 載入 dist，API 固定綁 loopback，對外由 gateway 提供 HTTP，前端代理負責 HTTPS 及 WebSocket Upgrade。 |
| 單獨 API | `node server/server.mjs` | 僅提供 API 與配置的報告服務；網頁靜態檔、公開 TLS 與代理路由要另行提供。 |

### systemd 範例

以下為自行定義的 unit。假設程式與 dist 已放在 `/opt/aidc/node-demo-direct`、Node 在 `/usr/bin/node`，服務帳號為 `aidc`。先以該帳號建立入站使用者並準備可寫的持久化 `.state/`，再啟動。採非特權埠時，將外部 TLS 代理轉送到本機閘道，並限制閘道的直接存取。

```ini
[Unit]
Description=AIDC BMaaS Demo
After=network-online.target

[Service]
User=aidc
WorkingDirectory=/opt/aidc/node-demo-direct
EnvironmentFile=/etc/aidc-demo/service.env
Environment=AIDC_GATEWAY_PORT=8080
ExecStart=/usr/bin/node /opt/aidc/node-demo-direct/scripts/serve.mjs
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

存成 `aidc-demo.service` 後使用 `systemctl daemon-reload`、`systemctl enable --now aidc-demo.service`，以 `systemctl status aidc-demo.service` 查看啟動結果。透過公開網域驗證登入、唯讀機器狀態與 KVM Upgrade，另由佈建網路驗證報告入口及映像可達性。

### 容器範例的邊界

[Containerfile](../deploy/Containerfile) 以 UID/GID 10001 執行；[compose.yaml](../deploy/compose.yaml) 使用唯讀 rootfs、tmpfs、持久化 `/app/.state`、執行期憑證唯讀掛載，預設僅將 API 5380 發布到主機 loopback。預設 CMD 為 `server/server.mjs`；雖有建置 dist，仍需額外配置網頁閘道與可達的報告 listener。

建置前先核對範例的兩項相依性：Containerfile 使用 `COPY package.json package-lock.json` 與 `npm ci`，目前目錄提供的是 pnpm lockfile，需先讓建置流程與鎖檔一致。其 `apt-get install python3` 也未釘選 3.12，應核對實際版本。建置內容涉及整個 server 目錄，請使用只含可發布原始碼的 context。解決這些前置條件後，可用 `docker compose -f deploy/compose.yaml build` 及 `docker compose -f deploy/compose.yaml up -d`。自訂硬體、批次、報告等變數需明確傳給容器；shell 或 env.example 中存在變數不代表容器已收到。

## 環境變數參考

| 變數 | 生效範圍與設定 |
|---|---|
| `AIDC_ENABLE_HARDWARE`、`AIDC_BATCH` | 個別設定為 `1` 才啟用硬體操作、批次功能。使用硬體的批次操作須兩者都符合。 |
| `AIDC_BRIDGE_MODE`、`AIDC_PYTHON_BIN` | 現行直接 API 模式用 `local`。Python 預設依平台尋找 python 或 python3，正式服務宜用 venv 絕對路徑。 |
| `AIDC_PILOT_NODE` | `0` 表示預設設定只供建立機隊，不預先列為實際節點；未設時保留原試點機器模式。 |
| `AIDC_PORT`、`AIDC_LISTEN_HOST` | API 預設 loopback:5380。直接 API 入口讀監聽位址；serve 明確指定 loopback。 |
| `AIDC_GATEWAY_PORT`、`AIDC_PUBLIC_HOSTS` | serve 的公開閘道預設 80。Host 清單以逗號分隔，例如 `bmaas.example.invalid`，非標準公開埠需連埠填寫。公開監聽埠請設 `AIDC_GATEWAY_PORT`；外部映射由代理配置。 |
| `AIDC_ALLOWED_HOSTS`、`AIDC_ALLOWED_ORIGINS` | 額外准許的 Host，以及 serve 入口傳給 API 的完整 origin 清單（含協定與必要埠號）。 |
| `AIDC_TRUSTED_PROXIES`、`AIDC_GATEWAY_TRUSTED_PROXIES` | 各自設定 API、公開閘道可信任的直接上游 IP 清單，決定何時採信轉送標頭。 |
| `AIDC_REPORT_LISTEN`、`AIDC_REPORT_PORT`、`AIDC_REPORT_ENDPOINT` | listen 為空時不另起 listener；report port 未設沿用 API 埠。獨立監聽全部介面時選不同埠以免與 loopback API 衝突。endpoint 填映像端可達的 URL，例如 `https://reports.example.invalid`，代理須保留報告與映像路徑。 |
| `AIDC_REPORT_CA_SHA256` | 可選，64 碼小寫十六進位 TLS 憑證 SHA-256。TLS 終止憑證輪替時同步更新釘選值。 |
| `AIDC_CROSS_CHECK_CONDUCTOR` | 預設開啟。現行 local worker 未內建 conductor SSH reader，啟用時擦除報告可能因第二來源不可用而停止。明確設為 `0` 會關閉第二來源要求並留下警告；這會改變證據政策，不能把它視為清除未知工作的方式。 |
| `AIDC_OS_CREDENTIALS_CONFIG`、`AIDC_CREDENTIALS_HOST_DIR` | 前者提供 worker 的 JSON 路徑；後者是 Compose 在主機端掛載的目錄。 |
| `AIDC_BURNIN_IMAGE_CONFIG` | 指向跑測映像描述 JSON。映像檔及雜湊需隨同部署準備。 |
| `AIDC_STATE_DIR`、`AIDC_JOBENGINE_DB`、`AIDC_RUNS_DIR`、`AIDC_REPORT_DB` | worker 或 bridge 的路徑預設；worker 請求內的明確路徑優先。標準 startServer 從應用程式的 `.state/` 建立 Store 並傳入子路徑。只改這組變數不能搬遷整個 Node 資料庫；使用持久卷掛載實際目錄。 |
| `AIDC_CONFIGDRIVE_NETMASK`、`AIDC_CONFIGDRIVE_GATEWAY`、`AIDC_CONFIGDRIVE_DNS`、`AIDC_CONFIGDRIVE_MTU` | 產生 ConfigDrive 時的網路預設；DNS 以逗號分隔。部署子網更新成功後，後續產生時使用回讀的子網設定。 |
| `AIDC_USERS_FILE`、`AIDC_USER_PASSWORD` | add-user 工具的帳號檔、密碼來源。一般使用終端隱藏輸入。正式 API 預設讀自己狀態目錄的 users.json，自訂工具路徑時務必對齊。 |
| `AIDC_DISABLE_AUTH`、`AIDC_DEV_INSECURE` | 僅本機開發可同時設為 `1` 停用驗證。LAN 與 serve 入口會拒絕停用登入。 |

舊前綴 `AIDC_BATCH_` 的 DEPLOY、DISPATCH、INSPECT、READY、PREPARE、ERASE、IP、RECYCLE、ACCEPT、CYCLE、READY_WITH_IP、AUTO_DEPLOY 共十二個開關均已退場，設定時只會警告。現行批次總開關為 `AIDC_BATCH`。客戶系統保留與從 manageable 跑測已常開，仍受各自的工作條件限制；舊的 `AIDC_CUSTOMER_HOLD`、`AIDC_BURNIN_FROM_MANAGEABLE` 不再控制功能。

## 管理腳本

| 命令 | 回傳與影響 |
|---|---|
| `node scripts/add-user.mjs operator --password-stdin` | 互動終端隱藏輸入兩次，也可從標準輸入讀取。建立或更新本機帳號；用 `--users-file` 指定實際使用的檔案。 |
| `node scripts/check.mjs`、`node scripts/check-catalog.mjs` | 分別透過 SshBridge 向配置目標查即時 snapshot、Glance 映像目錄，屬連線唯讀 smoke test。離線驗證可用 `pnpm typecheck`、`pnpm test`。 |
| `node scripts/publish-kit.mjs` | 僅準備檔案與雜湊；加 `--publish` 才透過 SSH 寫入指定遠端版本目錄、核對雜湊並建立 manifest。目的目錄須尚未存在；結果不明時先核對目的地。此工具不建置 IPA。 |
| `node scripts/backup-state.mjs` | 檢查根庫 queued/running 工作後，以 VACUUM INTO 產生同目錄的 pre-manual-retry 快照。範圍只有根 demo.sqlite。 |

## 狀態、備份與升版

| 狀態目錄內的項目 | 還原時的用途 |
|---|---|
| `demo.sqlite` | Fleet 節點登錄、試點節點狀態（啟用時）、核准映像、部署子網設定與稽核、批次計畫、保留及全自動部署進度。 |
| `nodes/<uuid>/demo.sqlite` 與節點目錄 | 各機器的輪次、計畫、工作、盤點、驗收、客戶保留與還原備份資料；節點版本檔（含 ConfigDrive）須與索引一起保存。 |
| `jobengine.sqlite`、`runs/` | Python 工作與步驟紀錄、意圖、送出結果、收據及檔案。 |
| `ipa-reports.sqlite`、`ipa-reports/` | 報告 token 雜湊、綁定、版本與收到的內容檔；只還原資料庫無法核對內容 SHA。 |
| `users.json` | 本機操作者帳號與密碼驗證資料，備份依敏感資訊管制。 |

1. **更新前**停止受理新工作，逐台檢查 queued、running、unknown、跑測及保留狀態，同時檢查行政操作、批次保留及全自動部署鏈。將未定結果與對應收據核對後再安排維護窗。根資料庫的備份腳本無法替代這項檢查。
2. **備份**時正常停止服務，待 worker 結束後將整個狀態目錄做一致性快照，包含存在的 SQLite WAL／SHM、各節點目錄、版本及報告檔。另保存相容的程式、設定與映像清單，憑證依各自權限備援。將快照存到服務目錄外並驗證可讀。
3. **升版後**先核對版本、狀態卷與權限，再登入確認節點清單、工作歷史、批次保留、報告與收據可對應。先行讀回狀態；服務啟動時對已送出的可恢復工作會自行續作核對。
4. **異常或需回復版本**時停止新派發，保留當下證據。只有在確認備份後沒有未核對的外部寫入時，才配套還原程式及完整狀態。SQLite 還原不會還原 Ironic、Neutron 或磁碟。切勿刪除 SQLite、手改工作狀態或清空 reservation 來繞過 unknown 隔離；以原工作與收據走核對／恢復流程。
