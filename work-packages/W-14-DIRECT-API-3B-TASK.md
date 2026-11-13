# W-14 — Demo 改為直接呼叫 OpenStack API，IPA 結果改由 IPA 主動上傳（3b）

**狀態**：前置規劃草稿（2026-10-29，Claude w1:p3）。本文件只有設計和分工，尚未修改任何程式，也沒有連線實機。
**已定案**：結果回傳通道採 **3b**（IPA 主動上傳到 Demo）。**傳輸（2026-10-30 使用者決定）**：先用內網 http，之後由使用者的內部 HAProxy 代理（屆時可在 HAProxy 做 TLS 終結）；Demo 本身不做 TLS。原因是環境沒有 Ceph，Swift 是否啟用不確定，區塊儲存用的是 Cinder。Ironic 的 deploy／cleaning 日誌只能存在 conductor 本機或 Swift，所以不採 3a。

---

## 1. 現況：對 kolla 控制機的依賴

Demo 的 `server/bridge.mjs` 每次操作都會 `ssh kolla-rocky-gpu '/root/kolla/bin/python3 -'`，把整份 `remote.py` 或 `onboarding_remote.py` 從 stdin 送過去在控制機上執行。

| # | 依賴 | 位置 | 改成 |
|---|---|---|---|
| D1 | `openstack` CLI 加上 `/etc/kolla/admin-openrc*.sh`。`remote.py` 有 51 處呼叫，見附錄 A；`onboarding_remote.py` 已經改用 openstacksdk，但憑證仍來自 openrc | `remote.py: cli()`、`onboarding_remote.py: openrc_environment()` | openstacksdk 介面層，搭配 application credential（C1、C4） |
| D2 | `--wait` 阻塞等待，最長 57600 秒；整條 SSH 連線最長掛 22 小時 | `remote.py` 和 `bridge.mjs` 的逾時設定 | 非同步工作引擎，送出後由背景輪詢（C2） |
| D3 | IPA 結果的回傳路徑：IPA 先把報告寫成 `AIDC_STORAGE_CHUNK` 日誌行，Ironic 再把 cleaning 日誌打包成 tar 存到 conductor 的 `/var/log/kolla/ironic`，最後控制機透過 `ssh root@192.168.2.21` 讀回 | `aidc_storage_ipa/manager.py: publish()`、`transport.py`、`inventory_ctl.extract_report`、`remote.py: archive_inventory()／clean()` | **3b：IPA 用 HTTPS POST 上傳到 Demo**（C3） |
| D4 | 控制機上的工具包 `remoteKit`（`os_deploy_ctl`、`inventory_ctl`、`storage-kit`），先驗 SHA manifest 再 import | `remote.py: tools()` | 打包進 Demo worker，版本固定 |
| D5 | 控制機上的檔案：ConfigDrive 原檔（0600）、`/root/ironic-lifecycle/runs/*` 的寫入前意圖紀錄和收據 | `read_configdrive()`、`save()`、`BATCH` | 改存 Demo 的資料庫和檔案區 |
| D6 | 以 root 身分 SSH，並把程式碼從 stdin 送到控制機執行 | `bridge.mjs: SshBridge` | 本機 worker bridge（沿用既有的 `transport` 注入點） |
| D7 | IPA 映像的發布要經過控制機 | `work/publish_*.py` | 直接呼叫 Glance API |

## 2. 目標架構

```
Demo 主機（container，http + 登入；前面之後接內部 HAProxy）
 ├─ Node web server ── LocalWorkerBridge（取代 SshBridge，介面不變）
 ├─ Python worker
 │    ├─ lifecycle（remote.py 的流程規則和 reason code 原樣搬過來）
 │    ├─ openstack_api.py（C1；唯一可以呼叫 OpenStack 的地方）
 │    └─ job engine（C2；寫入前記錄意圖 → 送出 → 輪詢 → 收據）
 ├─ IPA 報告接收端 /ipa-reports/v1（C3）
 ├─ job DB + 檔案區（ConfigDrive、收據、報告）
 └─ noVNC 中繼 → BMC 網段（現有功能，不變）
        │ http（目前 OpenStack 端點全為 http）+ application credential
        ▼
 Keystone / Ironic / Neutron / Glance（kolla 的 internal VIP）
        ▲
        │ http POST（佈建網路 → HAProxy／Demo）
 IPA ramdisk（擦除、RAID、盤點步驟結束時上傳報告）
```

## 3. 介面契約（由主 agent 定稿，三個工作包都依此實作）

### C1 OpenStack API 介面層（`server/openstack_api.py`）

- 只能用 openstacksdk 加上明確的 keystoneauth session：`connect_retries=0`、`status_code_retries=0`，寫入請求不自動重試。不讀 clouds.yaml。憑證只從設定檔指定的 application credential 讀取。
- 對外只提供附錄 A 列出的操作，每個操作都要標明是讀還是寫。寫入失敗時拋出 `ApiFailure(kind, op, write=True, outcome='unknown'|'rejected')`：
  - 4xx 且可以確定沒有生效 → `rejected`
  - 逾時、5xx、連線中斷 → `unknown`
  - 原本 `CliFailure` 對應的 reason code 和寫入前的意圖紀錄都要保留。
- 不提供 `wait` 參數。等待一律交給 C2。
- 附帶一個 `FakeOpenStack`：記憶體內的狀態機，能注入 409、逾時、外部變更等狀況，供所有單元測試使用。

### C2 非同步工作引擎

- 每個工作的步驟依序為：`intent`（先寫進 DB）→ `submit`（呼叫 C1 的寫入操作）→ `await`（依原本 `--wait` 的上限設定 deadline，每 15 秒讀一次 node）→ `verify`（讀回並比對）→ `receipt`。
- Demo 或 worker 重啟後：
  - 已記錄 `intent` 但還沒有 `submit` 結果的步驟，一律標成 `unknown`，**不重送**，只讀回目前狀態，等操作者核對。
  - 已經 `submit` 的步驟，接著 `await`。
- 原本流程規則中的 fence、`automatic_retry: False`、`NO_OPERATION_RECEIPT` 等語意不變。
- DB 用 SQLite（WAL），schema 要有版本號。收據要保存目前 `runs/` 目錄裡的同樣欄位。

### C3 IPA 報告上傳（3b）

**IPA 端**（`aidc_storage_ipa`、`aidc_inventory` 的 publish）：
- 清理步驟新增參數：`report_endpoint`、`report_token`，以及選填的 `report_ca_sha256`（目前不帶）。和既有的 `run_id`、`expected_node_uuid` 一樣，由 Demo 在 `clean_steps` 裡帶入。
- 步驟結束時 `POST {report_endpoint}/ipa-reports/v1/{node_uuid}/{run_id}/{kind}`：
  - `kind` 是 `inventory`、`diagnostic`、`preflight`、`erase`、`os_raid` 其中之一。
  - body 是既有的 canonical report JSON，上限 512 KiB。
  - header 帶 `X-AIDC-Report-SHA256` 和 `Authorization: Bearer <report_token>`。
- 傳輸：目前 `report_endpoint` 為內網 http，安全性只靠一次性 token（見下方安全說明）。若之後 HAProxy 改 https，上傳器要支援帶 `report_ca_sha256` 時驗證並 pin 憑證；沒帶時不得自行降級或略過已指定的驗證。
- 上傳最多試 3 次，間隔遞增，只限網路錯誤。失敗不影響步驟本身的結果，但要寫一行 `AIDC_REPORT_UPLOAD_FAILED` 日誌。
- **過渡期雙寫**：仍保留 `AIDC_STORAGE_CHUNK` 日誌和 checkpoint 檔，方便對照新舊兩條通道的結果。

**Demo 端**（接收端）：
- `report_token` 每個 (node, run, kind) 一把，256-bit 隨機值。DB 只存它的 SHA-256，有效期 2 小時，只能用一次。
- 只接受符合以下條件的報告：
  - URL 裡的 node 和 run 與 token 綁定的一致；
  - body 裡的 `node_uuid`、`run_id` 與 URL 一致；
  - 內容的 sha256 與 header 一致；
  - 大小在 512 KiB 以內，並通過既有 schema 驗證。
- 同一個 sha 重送：回 200，冪等，不重複記錄。不同 sha 重送：回 409，並發出告警。
- 已過期、已撤銷、或 run 已結束：回 410。
- 接收端只負責收報告，不會觸發任何操作。流程要等 C2 的 `verify` 讀到報告才繼續。
- **安全說明**：`clean_steps` 的參數會寫進 Ironic node 的 `clean_step` 和 `driver_internal_info`，有 Ironic 讀取權限的人都看得到 token。所以 token 只能是一次性、綁定特定 node／run／kind、短期有效，而且只能用來上傳報告。

### C4 憑證與權限（2026-10-30 定案：方案 A）

Demo 不使用 kolla 的 openrc（`admin-openrc*.sh`），改用兩組專屬身分：

| 身分 | 範圍與角色 | 形式 | 用途 |
|---|---|---|---|
| 日常（daily） | project `aidc-demo-*`，`manager`（含 member、reader） | application credential（可設到期日與 access rules） | 讀狀態、manage／provide／clean／deploy／undeploy、電源、RAID、VIF、validate、Glance 讀取 |
| 入庫（onboard） | system `all`，`admin` | 專用 user＋密碼（Keystone 的 application credential 只能是 project scope） | 只用於 node create（同一請求帶 `owner=<Demo project>`）、node delete、driver get；Ironic port／portgroup create 在 owner 設好後由 daily（manager）執行 |

- 入庫建立節點後要讀回確認 `owner` 正確，否則不進入後續流程。
- onboard 身分只在入庫／刪除的 job 中載入，不常駐在 worker 記憶體、不寫入日誌或 API 回應；與 daily credential 分檔保存（0600）。這是高權限身分，列入風險清單。
- 既有節點的 owner 由管理員一次性補設（2026-10-30 給出指令）。
- Glance：IPA 等私有映像改 `shared` 並加入 Demo project 為成員、由 daily 身分接受；之後的新映像由發布流程（WP-B／D7）自動做這三步。映像上傳使用另一組獨立權限，不用 daily。
- 依 P3 實測（`outputs/W-14-PRECHECK-P3P4-20261030.md`），node owner 為 Demo project 時，daily 身分涵蓋附錄 A 的日常操作；Neutron port create 待 owner 設好後實測。

### C5 平台

- container 部署，登入用本機帳號（已決定），沿用既有的 CSRF。目前走內網 http，之後由使用者的內部 HAProxy 代理；Demo 要支援在代理後運作（信任代理的 Host／Origin 白名單設定、`X-Forwarded-*` 只信任設定的代理位址），反向代理設定本身不在本包範圍。
- 秘密資訊（application credential、報告 CA 私鑰）不放進映像，也不寫進日誌或 API 回應。
- 網路需求：Demo 要能連到 OpenStack 的 internal VIP，KVM 要能連到 BMC 網段，**佈建網路要能連到 Demo 的報告接收端**（P4）。

## 4. 前置檢查（唯讀；連線實機前需要使用者當次明確授權）

| # | 檢查內容 | 方法（唯讀） | 影響哪個設計 |
|---|---|---|---|
| P1 | Keystone 是否允許建立 application credential、是否支援 access rules | `openstack catalog list`、Keystone 版本和 policy | C4 |
| P2 | Swift 是否存在（只是確認，3b 不依賴它） | `openstack catalog list` | 文件紀錄 |
| P3 | 用測試帳號逐項確認附錄 A 每個操作所需的角色 | 先在測試 project 建帳號，只做讀取；寫入類只檢查 policy，不實際執行 | C4 |
| P4 | IPA 所在的佈建網路能否連到 Demo 主機（或之後的 HAProxy）的 http port | 在 IPA 開機的節點或同一網段做連線測試；需要選一台可以用的節點 | C3、C5 |
| P5 | Ironic API microversion 和 SDK 版本相容性（現在用 1.95） | `GET /` 版本資訊、`openstack --version` | C1 |
| P6 | Demo 主機到 OpenStack internal VIP 的 TLS CA | 從 Demo 主機做唯讀的 HTTPS 連線測試 | C1、C5 |

## 5. 工作包與建議分工

依賴順序：**C1–C3 契約定稿 → WP-A、WP-B、WP-C 平行開發 → 主 agent 先整合 A+C（不需要報告通道的部分：狀態讀取、準備、部署） → 接上 B → 在非生產節點試跑（要當次授權）**。

| 工作包 | 內容 | 修改範圍 | 驗收條件 | 建議分給 |
|---|---|---|---|---|
| **WP-A**：API 介面層與流程搬移 | 實作 C1 介面層和 `FakeOpenStack`；`remote.py` 51 處 `cli()` 改走 C1；`onboarding_remote.py` 的 openrc 憑證改走 C4；`--wait` 改交 C2；D4 工具包打包進 worker | `server/remote.py`、`server/onboarding_remote.py`、新增 `server/openstack_api.py`、對應的 Python 測試 | 既有 149 項 Python 測試全部通過；新增假 API 測試，涵蓋 409、逾時（必須得到 `unknown`）、外部改了狀態、重複送出 | codex（最適合大量 Python 搬移） |
| **WP-B**：3b 報告通道 | IPA 端上傳器（雙寫）和清理步驟的新參數；Demo 接收端、token 管理和驗證；報告接上 `verify`；IPA 映像重新建置（依既有上傳授權用新名稱發布，**不切換節點**） | `ironic-lifecycle/storage-tools/aidc_storage_ipa/`、`inventory-kit/aidc_inventory/` 的 publish、新增 `server/ipa_reports.*`、測試 | 合成報告能走完 上傳→驗證→存檔 整條路；錯的 node／run／sha、過期、重放、超過大小、換成另一個 sha 都會被拒絕；雙寫時兩條通道解出的報告要一致 | Claude（w1:p3）：涉及 IPA 映像和既有 storage-kit 脈絡 |
| **WP-C**：平台、bridge、工作引擎 | 實作 C2 工作引擎和 SQLite；`LocalWorkerBridge`；重啟後接回工作的機制；container 打包、反向代理、登入；C4 設定和 credential 載入 | `server/bridge.mjs`、新增 worker 啟動程式和 job store、部署檔、設定文件 | worker 在 `submit` 前後被強制終止，重啟後都能得到正確的 `unknown` 或繼續 `await`，**而且不會重送**；沒有登入不能操作；憑證不會出現在日誌或回應中 | agy |
| **審查／測試** | 獨立審查 A／B／C 的差異，撰寫跨包的合成整合測試 | 只新增測試檔，產品程式碼不改 | 審查報告；整合測試能跑 | glm |

主 agent 負責：C1–C5 定稿、整合、逐項驗收、文件，以及前置檢查和實機試跑（都要當次授權）。

## 6. 尚待使用者決定或授權的事項

1. **外送授權**：依 AGENTS.md，`node-demo/server/` 目前**排除**在外部 CLI 之外。若 WP-A（codex／OpenAI）、WP-C（agy）、審查（glm）要讀 `remote.py`、`onboarding_remote.py`、`bridge.mjs`，需要使用者針對**資料範圍和接收方**明確授權。範圍建議限去識別後的程式碼和合成測試，排除 state、private、真實報告、日誌、`pilot-config.mjs` 裡的實機位址和憑證。若不授權，WP-A 和 WP-C 改由本機 Claude worker 執行。
2. **前置檢查 P1–P6** 需要連線到控制機或節點做唯讀查詢，需要當次授權；P4 還要指定可以使用的節點。
3. **C5 登入方式**：OIDC 還是本機帳號。
4. **Demo 主機放在哪裡**：要能同時連到 internal VIP、BMC 網段，並讓佈建網路連進來。

---

## 附錄 A：`remote.py` 的 CLI 呼叫清單（共 51 處）→ C1 操作

`onboarding_remote.py` 已經使用 SDK：`find_node`、`nodes`、`ports`、`port_groups`、`list_node_vifs`、`get_driver`、`create_node`、`create_port`、`patch_node`、`patch_port`、`delete_node`。只要改憑證來源。

| CLI（次數） | 讀／寫 | 對應的 SDK 操作（草案） |
|---|---|---|
| `baremetal node show`（2） | 讀 | `baremetal.get_node` |
| `baremetal port list --node --long`（3） | 讀 | `baremetal.ports(node_id=…, details=True)` |
| `baremetal node vif list`（1） | 讀 | `baremetal.list_node_vifs` |
| `baremetal node validate`（1） | 讀 | `baremetal.validate_node(required=())` |
| `baremetal node manage --wait 300`（5） | 寫 | `set_node_provision_state(node,'manage')`，交給 C2 等待 |
| `baremetal node provide --wait 300`（1） | 寫 | `set_node_provision_state(node,'provide')` |
| `baremetal node clean --clean-steps … --wait`（3） | 寫 | `set_node_provision_state(node,'clean',clean_steps=[…])`（C3 的參數由這裡帶入） |
| `baremetal node deploy --config-drive …`（1） | 寫 | `set_node_provision_state(node,'active',config_drive=dict)` |
| `baremetal node undeploy --wait 1800`（1） | 寫 | `set_node_provision_state(node,'deleted')` |
| `baremetal node power off --soft --power-timeout 300`（2） | 寫 | `set_node_power_state(node,'soft power off',timeout=300)` |
| `baremetal node maintenance unset`（2） | 寫 | `unset_node_maintenance` |
| `baremetal node set …`（共 8 種）：`--driver-info`、`--target-raid-config`、`--raid-interface agent`、`--disable/enable-power-off`、`--no-automated-clean`、`--property` | 寫 | `patch_node(node,[JSON patch])`；`target_raid_config` 用 `set_node_raid_config` |
| `baremetal node unset --property root_device`（2） | 寫 | `patch_node(node,[{'op':'remove','path':'/properties/root_device'}])` |
| `baremetal node vif attach/detach`（各 1） | 寫 | `attach_vif_to_node(node,vif,port_id=…)` / `detach_vif_from_node` |
| `port show`（4）、`port list --mac-address`／`--fixed-ip`（各 2）、`network show`（1） | 讀 | `network.get_port`、`network.ports(mac_address=…)`、`network.ports(fixed_ips=['ip_address=…'])`、`network.get_network` |
| `port create`（1） | 寫 | `network.create_port(…)` |
| `image show`（5） | 讀 | `image.get_image` |

`os_deploy_ctl.OpenStack`（D4）內部的呼叫要在 WP-A 一起盤點。

## 7. 前置檢查結果（2026-10-30）

P1／P2／P5／P6 已完成，詳見 `outputs/W-14-PRECHECK-P1P2P5P6-20261030.md`。重點：沒有 Swift／Ceph；OpenStack 端點全為 http、無 CA；Ironic microversion 1.1–1.96；控制機 openstacksdk 4.4.0；policy 未覆寫（2025.1 預設）；conductor `deploy_logs_collect=always`。使用者決定傳輸先用 http，之後接內部 HAProxy；C5 登入方式為本機帳號。P3、P4 待確認帳號與節點後執行。

P3／P4（2026-10-30）已完成，詳見 `outputs/W-14-PRECHECK-P3P4-20261030.md`：project-scoped manager 搭配 node owner 可涵蓋日常 Ironic 操作；node create／delete／update owner／driver get 需要 system scope；私有 IPA 映像需對 Demo project 分享；本機 Demo 與佈建網段雙向可通。

## 8. 實作位置與模組介面（2026-10-30 定案，WP-A／B／C 共用）

**位置**：新 Demo 在 `baremetal-mvp-spec/node-demo-direct/`（由 `node-demo/` 複製，不含 `.state`、`private`、`dist`；`node_modules` 以 junction 共用）。port：UI 5373、API 5380、Playwright 5374。**不得修改 `node-demo/`**（使用中的 Demo）。基準：Node 測試 123 項、Python 149 項全過。

**檔案歸屬（互斥）**

| 包 | 可修改／新增 |
|---|---|
| WP-A（codex） | `server/remote.py`、`server/onboarding_remote.py`、新增 `server/openstack_api.py`、`server/fake_openstack.py`、`tests/test_remote.py`、`tests/test_onboarding_remote.py`、`tests/test_ipa_recovery_remote.py`、新增 `tests/test_openstack_api.py` |
| WP-B（Claude） | 新增 `server/ipa_reports.mjs`、`tests/ipa-reports.test.mjs`；IPA 端上傳器（另行處理，不在 node-demo-direct） |
| WP-C（agy） | `server/bridge.mjs`、`server/server.mjs`（僅登入／代理相關）、`server/controller.mjs`、`server/fleet.mjs`（僅 bridge 注入）、`scripts/start.mjs`、新增 `server/jobengine.py`、`server/worker.py`、`server/os_credentials.py`、`server/auth.mjs`、`ui/components/LoginPanel.vue`、`ui/App.vue`（只加登入閘門）、`deploy/`、對應新測試 |
| 審查（glm） | 只新增 `tests/w14-*` 測試與 `outputs/` 報告 |

**介面 I1：worker 入口**（WP-C 的 `worker.py` 呼叫，WP-A 實作）
- `remote.py`、`onboarding_remote.py` 各提供 `run(request: dict, *, api, engine, emit) -> dict`，回傳值即原本 `AIDC_DEMO_RESULT` 的 payload；`emit(event: dict)` 取代印出 `AIDC_DEMO_EVENT`。保留原本 stdin 主程式路徑直到 WP-C 整合完成（雙模式）。
- `worker.py` 從 stdin 讀一行 request JSON，輸出格式與現在相同（`AIDC_DEMO_EVENT`／`AIDC_DEMO_RESULT` 行），所以 `controller.mjs` 不用改解析。

**介面 I2：OpenStack API**（WP-A）
- `openstack_api.OpenStackApi(session_factory)`；`session_factory(kind)` 回傳 keystoneauth Session，`kind` 為 `'daily'` 或 `'onboard'`。onboard 只用於 `create_node`（必帶 owner）、`delete_node`、`get_driver`。
- 寫入失敗拋 `ApiFailure(kind, op, write=True, outcome='unknown'|'rejected')`（見 C1）。不提供 wait。
- `fake_openstack.FakeOpenStack` 實作相同方法，可注入 409／逾時／外部變更。

**介面 I3：工作引擎**（WP-C 實作，WP-A 呼叫；WP-A 測試用自己寫的同步假引擎）
```python
class JobEngine:
    def __init__(self, db_path: str): ...
    def step(self, job_id: str, name: str, *, intent: dict,
             submit: Callable[[], dict | None],
             read: Callable[[], dict],
             done: Callable[[dict], bool | str],   # True 完成；False 繼續等；'failed:<reason>' 失敗
             deadline_s: int, poll_s: int = 15) -> dict:
        """回傳 {'outcome': 'done'|'failed'|'unknown'|'timeout', 'observed': dict, 'submit': dict|None, 'reason': str|None}
        intent 先寫 DB → submit → 輪詢 read 直到 done 或 deadline。
        submit 拋 ApiFailure(outcome='unknown') 或程序中斷 → outcome 'unknown'，不重送。"""
    def resume(self, job_id: str) -> list[dict]: ...   # 重啟後：intent 無 submit 結果 → unknown；已 submit → 繼續 await
```
- 原 `--wait N` 的 N 轉為 `deadline_s`。

**介面 I4：憑證**（WP-C）
- `os_credentials.session_factory(config_path)`：daily 讀 application credential（id／secret 檔），onboard 讀 user＋密碼並取 system scope token；檔案權限必須 0600，否則拒絕啟動。onboard session 每次呼叫才建立，不快取。秘密不寫日誌。
- 設定檔範例只放佔位符，不放真實值。

**介面 I5：報告接收**（WP-B）
- `ipa_reports.mjs` 匯出 `createReportStore(db)`（發 token、驗證、存檔）與 `handleReportUpload(req, res, store)`；由 WP-C 在 `server.mjs` 掛在 `/ipa-reports/v1/`（不需 CSRF／登入，只認 Bearer token）。controller 經 `store.read(node, run, kind)` 取報告。

## 9. 第二輪契約決定（2026-10-30，依 glm T6 審查 R1–R16）

- **R2 已處理**：映像 `visibility` 檢查改為 `in ('private','shared')`（public／community 仍拒絕），`node-demo/` 與 `node-demo-direct/` 都已改（使用者同意改既有 Demo 這兩行），並補測試。
- **R3 token 與 run_id**：由 Demo（controller）在送出工作前預先產生每個 run 的 `runId` 並向報告接收端發 token，放進 request：
  `reportUpload: {endpoint, runs: {<runKind>: {runId, tokens: {<reportKind>: <token>}}}}`（runKind 例如 `inspect`、`erase`；reportKind 為 C3 的五種）。remote.py 有 `reportUpload` 時使用給定的 runId（不再自行 uuid4），把 `report_endpoint`／`report_token` 放進對應 clean step 的 args；token 只出現在 clean_steps，**不寫入收據、事件或日誌**（收據只記 token 的 sha256 前 12 碼）。工作結束（任何結果）時 controller 呼叫 `revokeRun`。
- **R4 結果對應**：`rejected` → `failed`（收據 `writeApplied:false`）；submit 成功後 `done()` 判失敗 → `failed`，收據保留 intent 與 submit 證據、`writesStarted:true`；`unknown`／`timeout` → job `unknown`＋隔離。
- **R5 續跑**：server 啟動時，對 store 中 `unknown` 且 engine 記錄為已 submit 未收據的工作，由 controller 呼叫 `bridge.resume(jobId)`（`resume-job`），輸出沿用事件行；續跑期間 job 維持 `unknown`（顯示「續等中」事件），結果回來後依 R4 更新狀態。不重送、不建立新計畫。
- **R6 verify**：由 `run()` 在 `engine.step` 回傳 done 之後執行讀回比對；收據由 engine 統一寫。
- **R7 進度事件**：`step()` 新增選填 `on_poll(observed)`，狀態有變化才呼叫；remote.py 用它 emit「Ironic 狀態：…」。
- **R8 讀取失敗**：await 期間 `read` 拋例外 → 記錄並繼續輪詢；到 deadline → `timeout`。
- **R10 收據位置**：收據根目錄改為 engine 的 `runs_dir`（Demo 端），`receiptDirectory` 指 Demo 端路徑；`recycle_evidence`／`deployment_proof` 改讀這裡。
- **R12 偽造報告風險（列入風險清單）**：在 HAProxy TLS＋`report_ca_sha256` 上線前，佈建網段上的節點理論上可攔截他節點 token 搶先上傳偽造報告。緩解：(1) 過渡期 erase 報告必須與 conductor 日誌 chunk 解出的報告 sha256 一致才算通過（需要 Demo 主機到 conductor 的唯讀日誌讀取，設定項 `crossCheckConductor`，預設開）；(2) 接收端只監聽設定的介面；(3) 409／綁定不符告警寫入 job 事件。
- **R9**：`os_deploy_ctl` 內部 OpenStack 呼叫由主 agent 本地盤點後補附錄 A。
- **R13／R14／R15／R16**：附錄 A 計數以實際掃描為準；power off 的 300 秒改為 engine deadline；`failure.phase = <service>.<op>`（沿用 `cli_phase` 語彙）、`writeRequested = write`；deploy 類 step 用 `poll_s=8`。
- **I6 報告讀取（Python 端，WP-B 實作 `server/report_source.py`）**：`ReportSource(db_path, *, conductor_reader=None, cross_check=True)`，方法 `read(node, run, kind) -> dict | None`（讀接收端 SQLite＋檔案，驗 sha256；沒有就回 None，不等待）。`cross_check` 開啟且 kind 為 `erase` 時，另由 `conductor_reader(node, run)` 取得日誌 chunk 解出的報告，sha256 不一致拋 `ReportMismatch`。worker 以 `report_source=ReportSource(...)` 注入 `run()`；remote.py 在 clean 完成（engine done）後呼叫 `read`，None 視為報告缺失（依原本「報告缺失」reason code 處理，不判成功）。

### 附錄 A-2：`os_deploy_ctl`（remoteKit）內部 OpenStack 呼叫盤點（R9，主 agent 本地，2026-10-30）

來源 `ironic-lifecycle/storage-tools/os_deploy_ctl.py`（249 行）。`OpenStack._call` 以 CLI＋openrc 執行（baremetal 用 system openrc、API 1.56）。

| 位置 | CLI | 讀／寫 | I2 對應 |
|---|---|---|---|
| `check()` L83 | `baremetal node show <uuid> -c …` | 讀 | `get_node` |
| `check()` L109 | `image show <id> -c id,status,disk_format,…` | 讀 | `get_image` |
| `check()` L137 | `baremetal node vif list` | 讀 | `list_node_vifs` |
| `execute()` L180 | `baremetal node set --instance-info k=v …` | 寫 | `patch_node`（instance_info） |
| `execute()` L182 | `baremetal node validate` | 讀 | `validate_node` |
| `execute()` L194 | `baremetal node deploy --config-drive …` | 寫 | `set_node_provision_state(active, config_drive)` |

結論：全部落在既有 I2 操作內。WP-A 在 I2 模式已改走 `remote.deploy_direct_api`，不再建立 `os_deploy_ctl.OpenStack`；`config_snapshot` 等純函式保留。**待驗證**：`deploy_direct_api` 是否完整保留 `check()` 的所有前置條件（RAID 觀察值漂移、映像 virtual_size／min_disk／architecture 紀錄、單一預期 VIF、root hint 衝突、instance_info 為空），列入 glm 第二階段審查。
- **R3 補充（2026-10-30，依 IPA 端實作定案，取代 C3 的兩個分開參數）**：每個 AIDC clean step 接受**一個**選填參數 `report_upload = {"endpoint": "http://<host>:<port>", "tokens": {"<reportKind>": "<64 hex>"}, "ca_sha256": <選填>}`；remote.py 把該 run 的 `reportUpload.endpoint` 與 `runs.<runKind>.tokens` 組成此物件放進該 run 的每個 clean step。報告種類由 IPA 依 `schema_version` 判定（`aidc-disk-clean/v1`、`aidc-storage-erase/v1` → `erase`；`aidc-storage-preflight/v1` → `preflight`；`aidc-storage-diagnostic/v1` → `diagnostic`；`aidc-storage-os-raid/v1` → `os_raid`；`aidc-hardware-inventory/v1` → `inventory`），沒有對應 token 的種類不上傳。**token 綁定的 node 必須是 Ironic node UUID**（IPA 上傳 URL 用 `node_uuid`），run 必須是 canonical UUID。
- **R12 定案（2026-10-30 使用者決定）**：不實作 Demo→conductor SSH 讀取器（介面保留）。HAProxy＋TLS＋`report_ca_sha256` 待 Demo 的 VM／LXC 建好後一次設定，須在新 Demo 第一次實際擦除前完成。在那之前 `crossCheckConductor` 維持開啟且沒有 `conductor_reader`，erase 報告一律得到 `REPORT_CROSS_CHECK_UNAVAILABLE` → 失敗不放行（fail-closed）；實際擦除繼續使用既有 Demo。TLS 上線後是否保留交叉比對另議。DNS 非必要（pin 憑證指紋，不檢查主機名稱）。

## 10. 實機接線後的修正（2026-10-30，openstacksdk 4.4.0／Ironic 2025.1 實測）

- SDK Node 最高 microversion 1.92：`get_node`／`find_node`／`patch_node` 改走 Ironic REST，固定 1.95。
- Glance：SDK 欄位名稱（`hash_algo`）與屬性位置（標準屬性提到最上層）不同，`get_image` 以 `to_dict(original_names=True)` 還原 CLI／Glance 形狀。
- Neutron：佈建網路屬 admin project，建立固定 IP／MAC／關 port security 的 port 需網路擁有者 member → 新增第三組 `network` application credential（admin project member＋access rules，限 port 與 network／subnet 讀取）。`provider:*`、`binding:host_id` 對 member 隱藏：讀到 None 接受，讀得到則必須符合。
- **C4 修訂**：Ironic `baremetal:node:update:disable_power_off` 僅 system admin，碰到此欄位的 `patch_node` 改用 onboard 身分；其他 patch 仍用 daily。
- 入庫：節點 owner 一律用 daily 憑證的 project；服務範本的 `project` 專指佈建網路擁有者。固定原因碼不再被包成 `ENROLLMENT_SERVICE_UNAVAILABLE`。
- **C4 修訂 2**：Ironic 對 Neutron 的操作在請求者 token 非 system scope 時沿用請求者 token（`ironic/common/neutron.py` get_client），而 cleaning port 建在 Ironic service project、VIF port 在網路擁有者 project，Demo project 看不到 → `set_node_provision_state`、`attach_vif_to_node`、`detach_vif_from_node` 改用 onboard（system scope），Ironic 因此改用自身服務憑證。onboard 仍為每次操作建立、不快取。實測失敗紀錄：2026-10-30 16:12 盤點，cleaning port 8a0ddfc8（service project）建立後以 Demo token 讀不到。
