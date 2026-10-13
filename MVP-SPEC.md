# 裸機生命週期平台 MVP 功能規格

版本：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）｜範圍：管理員／維運內部平台。

文中的「必須」是提議的驗收要求，不代表功能已存在。「已實測」只引用特定實驗機與版本；「待驗證」不得在 UI 標示為支援。

## 1. 產品目標與邊界

讓維運人員知道一台機器在哪裡、現在處於什麼狀態、可做什麼、執行到哪裡、失敗時應如何安全恢復。先把手動 Ironic 流程做成有門檻、可追蹤、可稽核的單機工作流，再擴大批次管理。

### 1.1 MVP 的主要使用情境

- UC-01：資產入庫，綁定 Ironic node、BMC 與機櫃位置。
- UC-02：在已授權停機的機器上收集硬體／磁碟資格，保存新鮮盤點證據。
- UC-03：顯示精確磁碟目標，審核並執行完整擦除。
- UC-04：建立指定軟 RAID 與開機版面，使用 driver-ready 或 pure OS 映像部署。
- UC-05：觀看日誌／KVM，判斷 OS 首次開機、RAID 同步及基本驗收是否完成。
- UC-06：遇到逾時／失敗／狀態分歧，保留現況，進入對帳或人工處理。
- UC-07：停止既有工作負載後釋放部署；資料釋放資格與 undeploy 分開驗證。

### 1.2 首版部署模式

以現有 **standalone Ironic 管理員部署流程**為首版 adapter 基準，不假設 Nova 管理裸機租戶實例。若未來改為 Nova 驅動裸機，須另定資源／實例所有權與釋放契約，不能兩套入口同時管理同一 node。

首版是內部 operator 工具，不向租戶直接提供 erase、BMC、ConfigDrive 任意程式或 admin OpenStack 憑證。

### 1.3 48 櫃 GB300 的設計要求

目標設施規模為 48 櫃 GB300，但現在只完成 HULK x86 實驗。資產模型要能容納 site／room／rack／chassis／tray／node，以及機櫃外／尚未定位的設備；不從「48 櫃」猜測節點總數。

每個可操作目標須明確映射：資產、Ironic node、Redfish ComputerSystem URI、電源影響域。若一個 BMC／機箱 Reset 會影響多個 compute tray，必須鎖定並授權整個影響域，不能只鎖一個 node。首版只啟用已驗證的單節點控制域；未釐清的多節點／共享電源域只能唯讀。

不同架構／SKU 的 kernel、IPA、OS、NVIDIA driver、開機／RAID／診斷工具需要獨立資格矩陣。不能將現有 x86_64 映像標成所有 GB300 通用。

## 2. 已知基準與能力分類

| 項目 | 目前證據 | 對 MVP 的含義 |
| --- | --- | --- |
| Ironic | 既有查詢版本 `29.0.7.dev2`；設計以 2025.1 系列作參考 | 啟動時重新探測版本／API microversion，保存相容性契約，不跟著 latest 文件盲升級 |
| HULK 實驗節點 | aidchulk03；兩 SATA、四 NVMe、八 RTX 5090 | 單機驗收樣本，不是量產規模或 GB300 資格 |
| 原生 inspection | 現有 `inspect_interface=no-inspect` | 本機使用唯讀自訂 clean step；能力不同的機型可用原生 inspect adapter |
| 完整擦除 | 使用者 2026-10-07 回報 IPA 0.2 六顆完成；已有先前準備／回歸測試紀錄 | 仍須匯入該次可信完成報告；政策仍限實驗室，不是獨立 purge 認證 |
| RAID／開機版面 | 自訂 IPA：兩 SATA RAID1 MAX、四 NVMe RAID5 MAX、另有約 1 GiB EFI RAID1；已回報成功 | 多組 MAX／EFI 大小依賴自訂成品，不是任意上游 IPA 的保證 |
| OS | Rocky／Ubuntu driver-ready 已有實機部署與基本檢查 | RHEL／Debian／其他硬體／架構仍需驗證；nvidia-smi 不是 CUDA 壓力／RDMA 效能驗收 |
| 指定 UEFI PXE | 現行 Redfish 未公開 BootNext／UefiTarget；廠商已收到線索 | `pending_vendor`；不能顯示「選 NIC」操作已可用 |
| PXE USB 網卡 | 韌體與 OS 日誌確認 `046b:ffb0` BMC USB gadget | 不把它當部署 NIC；仍需驗證 BIOS generic PXE 選擇與修正 |
| 部署尾端開機 | 曾寫入成功但 power-on 失敗，人工補開機／workaround | 必須呈現分歧與人工恢復，不因 OS 能登入而把原任務改成成功 |
| graceful power | 原生 soft 指令已核對；實機完整行為仍需驗收 | `request_supported / behavior_unverified`，不得承諾永不硬斷電 |

基準來源見[規格包索引](README.md)。歷史文件具有時間性；BMC Redfish 與 SMBIOS 的 BIOS 版本格式／值曾不同，要保留來源、採集時間與原文，不合併成猜測的新版本。

## 3. 功能範圍與優先級

P0：單機閉環與安全門檻，首版發布不可缺。P1：首版穩定後擴充。P2：獨立資格驗證後啟用。

| ID | 功能 | 優先級 | 首版界線 |
| --- | --- | --- | --- |
| FR-01 | 資產與位置 | P0 | 手動匯入／綁定、site／rack／U／父資產；保留 NetBox ID；NetBox 雙向同步是 P1 |
| FR-02 | BMC 設定與能力 | P0 | endpoint／ComputerSystem 選取、secret reference、唯讀連通性與能力；不自動刷 firmware 或改 BMC IP |
| FR-03 | 規格收集 | P0 | 原始報告＋標準化 CPU／RAM／GPU／NIC／disk inventory、採集時間、差異／資格指紋 |
| FR-04 | 映像管理 | P0 | Glance 登錄、pure_os／driver_ready／diagnostic／ipa_kernel／ipa_ramdisk 分類、UUID／雜湊／架構／版本／資格；首版不做 PVE 匯出或自動裝 driver |
| FR-05 | RAID 與開機版面 | P0 | 從盤點選實體磁碟、檢查重疊／容量／支持能力；配置 versioned template；OS root 擴展另驗證 |
| FR-06 | ConfigDrive | P0 | hostname／使用者公鑰／MAC／IP／route／DNS 表單、預览遮罩、版本；進階 user-data 編輯依權限控管 |
| FR-07 | 擦除計畫／資格 | P0 | 清理種類區分、逐碟方法／能力、草稿 diff、核准與一次執行關聯、全碟完成證據 |
| FR-08 | 生命週期操作 | P0 | inspect、erase、build RAID、provide、deploy、reinstall OS、undeploy、受控電源、故障對帳；能力不符就停用 |
| FR-09 | 日誌／進度／KVM | P0 | 任務與逐階段日誌、IPA verbose、heartbeat／真實百分比、BMC KVM 外部開啟入口；內嵌／串流代理 P1 |
| FR-10 | 基本驗收與 health | P0 | cloud-init／network／mount／RAID／driver 基本結果；unknown／stale 必須可見；不等於完整硬體認證 |
| FR-11 | 權限／稽核／互斥 | P0 | 伺服器端 enforcement、approval、job/node/power-domain fence、對帳、機敏資料遮罩 |
| FR-12 | 資產系統整合 | P1 | NetBox 唯讀同步、位置／資產身分權威；衝突隔離，不雙向覆蓋 observed hardware |
| FR-13 | Ansible 內容管理 | P1 | 上傳／線上編輯草稿、固定 commit、lint／審核、受控執行目標與憑證；不是任意 root shell |
| FR-14 | 批次／拓撲／排程 | P1 | canary、racks／power-domain 限流、單節點結果、跨域衝突；不可因一台成功就全機群全擦 |
| FR-15 | 非破壞性診斷啟動 | P2 | 獨立 RAM 診斷 image、drain／boot restore／無磁碟寫入設計；rescue／service／診斷工具需實機驗證 |
| FR-16 | firmware／BIOS 設定變更 | P2 | 任務與不可中斷策略、硬體／vendor 資格、回復／風險；本 MVP 僅唯讀 inventory |
| FR-17 | 平台可觀測性 | P0 | structured events／durable audit、低基數metrics、版本化告警與投遞驗證；監控不代替執行證據 |
| FR-18 | IPA／adapter 相容與維護 | P0 | release manifest、固定上游版本／有效配置矩陣、資格回歸／canary、成品保留／撤銷／回退；不自動升級 |

### 3.1 不納入首版

- 重寫 Ironic、Glance、NetBox、BMC Web KVM 或另建 PXE/DHCP 權威。
- 同一節點同時受 MAAS 與 Ironic 控制開機／清洗。
- 自動升級 Kolla／IPA／driver／firmware；任意編輯 live clean_steps 直接送 API。
- 全機群自動辨認磁碟後全擦、未知結果自動重試、以關閉 SELinux／AppArmor 作通用修復。
- 在客戶 OS 正運行時直接 undeploy／clean／rebuild 來「唯讀診斷」。
- 內嵌 KVM、完整 GB300 rack 級診斷、保證 SSD purge 合規、SLA／容量計費。

## 4. 權威來源與整合責任

| 資料／行為 | 權威來源 | 平台責任 |
| --- | --- | --- |
| 資產身分／位置／接線意圖 | 首版平台登錄；接 NetBox 後由 NetBox 管理指定欄位 | 使用 external ID 綁定，衝突隔離；不因 DHCP hostname 變化新增另一台資產 |
| 實測硬體／磁碟能力 | BMC／IPA／OS 的帶來源與時間報告 | 保存 raw＋normalized；分來源版本，不把 stale 轉成 fresh |
| provision state | Ironic | 觀察、下合法要求；不直接改 DB 或捏造 active |
| 電源狀態 | BMC 實際回報＋Ironic cached view，兩者可分歧 | 顯示觀察時間、pending、unknown，對帳；不能只看舊 power_state |
| OS / IPA 映像 bytes | Glance（或明確受控成品庫） | immutable version manifest、hash 核對、引用／資格管理 |
| OS 網路 VIF／IP | Neutron 所屬 project | 核對 port／MAC／固定 IP；ConfigDrive 意圖需一致；與 provisioning／cleaning 網路分開 |
| 任務／approval／驗收／稽核 | 平台資料庫＋受保護 artifact store | orchestration、門檻、證據與保存；不是物理狀態的權威 |
| GPU VM／PCI allocations | Nova／Placement | 維護前讀取排空證據；不以 VM powered off 當 PCI 已釋放 |
| KVM | BMC 廠商能力 | 受權限控管入口，不把密碼拼進 URL；不假設 Ironic console 等於 graphical KVM |

Ironic 使用 system-scope、Neutron／Glance 使用 project-scope 的現有設定要封裝為不同 adapter 認證，不能讓操作者在 UI 切換全域環境變數。API 回覆 404 先確認 scope／project／endpoint，不能立即建立重複 port。[Ironic API](https://docs.openstack.org/api-ref/baremetal/)、[Glance API](https://docs.openstack.org/glance/latest/user/glanceapi.html)。

NetBox location／device／rack 欄位的實際映射由 adapter 定義，不能假設所有設備都直接佔 rack U；參照官方 [Device](https://netboxlabs.com/docs/netbox/models/dcim/device/)／[Rack](https://netboxlabs.com/docs/netbox/models/dcim/rack/) 模型。

## 5. 使用者與安全規則

### 5.1 提議角色

| 角色 | 可以做 | 不可以做 |
| --- | --- | --- |
| viewer / auditor | 讀取自己有權資產、遮罩報告、歷史 | 取得 secrets、改設定、提交任務 |
| operator | 建草稿／plan、執行已核准且 scope 合符的操作、非破壞性受控查詢 | 核准自己的量產破壞操作、任意 shell／自動強制斷電 |
| approver | 檢視身分／磁碟／影響／diff，核准指定 hash 與時限 | 修改已核准版本、讓核准擴大成全機群 |
| administrator | 管理 integration／roles／能力矩陣 | 繞過執行前身分、互斥或證據檢查 |

量產擦除／重裝／強制電源預設雙人審核（requester ≠ approver）。單人實驗室可以採明確配置的 lab policy，記錄例外；不能把 lab 資格顯示成 production-qualified。服務帳號只取得必要權限；現有 tenant GPU broker 的 member 權限不可直接沿用到裸機破壞操作。

### 5.2 全部變更操作的共同門檻

1. 授權 actor／asset scope、impact domain 與工作負載停止／排空證據。
2. Fresh observation：state／pending target／maintenance／錯誤／外部操作衝突。
3. 確認 asset↔node↔Redfish system↔physical disk 身分一致；不能只看名稱、IP 或 sdX。
4. 取得 durable job lock 與影響域 fence；每次 mutation 前重驗，不只按鈕時檢查。
5. 引用不可變 plan、image、policy、inventory／qualification、ConfigDrive 版本與 hashes。
6. 能力與受控 step allowlist；未知方法、skip list、未驗證 firmware 行為 fail closed。
7. 批准範圍、有效期與目標完全相符；payload 改變或 destructive retry 需要新核准。

首版以單一mutation dispatcher降低實作風險；DB epoch不會被Ironic/BMC自動驗證，未知sender未確認不能再送之前，不自動failover或釋放fence。[元件／fence契約](ARCHITECTURE.md)。approval對已提交ordered clean的範圍／有效期界線見[Runtime契約](RUNTIME-CONTRACTS.md)第3.4節。

### 5.3 擦除專屬規則

- 區分 `metadata_reset`、`native_erase`、`os_reinstall`；不把移除分區表叫安全擦除。
- 使用 WWN＋serial＋model／firmware＋controller＋namespace 解析當次裝置；不能將另一台的 WWN 照抄。
- Inventory TTL 可配置，實驗基準曾用 24 小時；TTL 未過也不代表沒換盤。執行中還須實際重新辨認磁碟、能力與 runtime hashes。
- SATA Sanitize Block Erase、NVMe Format SES=1 如實記錄；NVMe Format 不改名為 NVMe Sanitize。
- 必須先核對全部目標，再 RAID delete、核對全部 media signatures／mounted／swap／holders、受控刷新 kernel 視圖並重驗，才逐顆執行。部分完成／不明／跳過一顆都不得放行 RAID build。
- 格式化進行中不可 reset、斷電、abort；CLI 等待逾時不等於 hardware erase 停止。
- 現有 IPA policy JSON 的 `approved/execution_authorized` 布林值不是不可偽造的授權 token。平台不得讓使用者改布林值就跳過审批；量產 agent 信任／簽章驗證需安全設計與資格測試後另行落地。

### 5.4 敏感資訊

BMC／OpenStack／SSH secrets 僅以受控 reference 儲存；不傳到前端、不寫 job payload／一般 log／KVM banner。ConfigDrive 可包含登入資料及任意 root 程式，需加密／最小存取權限；公開預覽只顯示遮罩值，稽核保存 digest 與 secret version reference。

日誌／inventory／上傳 JSON 均視為不可信資料：禁止當指令執行、HTML escape、防 archive path traversal、限制大小／深度。進階 cloud-config／Ansible 編輯等同授予程式執行能力，必須獨立審核與角色控制。

## 6. 畫面與操作體驗

### 6.1 機器列表（主入口）

欄位：名稱／asset ID、site／rack／U、SKU／architecture、Ironic provision state、power（含 stale）、maintenance、目前 job／step、readiness、health、last observed。

篩選：位置、硬體型號、作業狀態、待處理、資格／inventory stale。首版 mutation 單機；批次只提供唯讀選取／匯出。任何時間分歧顯示「需對帳」，不顯示為空閒。

### 6.2 機器詳情

Tabs：Overview、Hardware、Storage、Networking、Images/Recipe、Tasks/Logs、KVM/Console、Audit。

- Storage 顯示「當前盤點」「目標 RAID」「當前 RAID」「OS 實測掛載／同步」四種資料，不混為一份。
- Networking 顯示 BMC network、BMC host USB、provisioning NIC、cleaning 網路、OS VIF；每個 MAC 標明用途與來源。
- Recipe 顯示 OS 與 IPA 兩組 kernel／ramdisk角色、root filesystem UUID、boot mode、ConfigDrive。UUID 不是映像內容版本的唯一驗證。
- Capability 列表顯示 supported／unsupported／unverified／pending_vendor 與 evidence timestamp。
- 操作按鈕由 backend eligibility 決定，並提供不可操作原因與下一個安全步驟，不能靠前端字串硬編碼放行。

### 6.3 任務詳情

摘要：操作者／審核者、node／影響域、操作種類、不可變輸入版本、開始／觀察時間、狀態、當前 step、完成結果／warnings。

Timeline 顯示 planning／preflight／boot IPA／agent online／磁碟操作／teardown／OS boot／acceptance；每段有 status、開始／結束、elapsed、來源與 artifact。

進度只顯示已知的量測：例如擦除第 2/6 顆、SATA 工具百分比；無百分比用 elapsed＋heartbeat。不能因五個 stage 完成就畫「總體 83%」誤導剩餘時長。多來源 UTC 與時鐘偏差要保存；不要把 cloud-init 的 1970 時間當可靠 wall clock。

動作：查看原始遮罩證據、KVM、停止後續階段、提出恢復 plan；未證明可停止的步驟沒有「立即取消」。斷開瀏覽器不停止任務。

### 6.4 設定工作台

Image catalog、RAID templates、ConfigDrive templates、erase policies、TimeoutProfile／AcceptanceProfile 均有草稿／diff／核准／retired，實際執行引用固定版本。JSON editor 的可編輯欄位依 schema／角色限定；不允許任意新增 clean step、跳過安全檢查或修改資格指紋來冒充重新驗證。

### 6.5 P0 執行與觀測契約

採[Runtime contracts](RUNTIME-CONTRACTS.md)固定 structured event schema、metrics／告警，以及AX-01至AX-12基本檢查。首版驗收用受限SSH pull，host-key需可信綁定；phone-home只有訊號角色，缺collector／信任／證據不得放行。

所有step引用不可變TimeoutProfile，保存計時起點／deadline／expiry action；重啟不重置、heartbeat不延長execution deadline。逾時不是hardware停止，未知結果只對帳，必要告警鏈路失效阻擋新的破壞派工，不中斷既有sanitize。

## 7. 最小資料模型（設計契約）

| Entity | 必要欄位／關係 |
| --- | --- |
| Asset | UUID、serial、model、arch、external_asset_id、location、parent_asset_id、control_domain_id；不以 hostname/IP 當主鍵 |
| NodeBinding | asset_id、ironic_node_uuid、Redfish system_uri、endpoint secret_ref、adapter版本、驗證證據；首版一對一控制域 |
| Observation | source、observed_at、received_at、raw_artifact_ref、normalized snapshot、confidence／staleness、drift；原始 provision/power/target/maintenance保留 |
| InventorySnapshot | node、disk/NIC/GPU identifiers、firmware/controller、IPA/tool/source hashes、採集 job/run、digest、TTL／變更來源 |
| ImageVersion | glance_uuid、content hash演算法／值、size、format、arch、OS／driver版本、rootfs_uuid、boot能力、用途、資格、visibility、retention |
| TemplateVersion | kind=raid/configdrive/erase/acceptance、schema_version、content_digest、draft/published/retired、inputs／secret_refs；published不可覆寫 |
| Qualification | hardware/firmware/runtime/method適用條件、證據、lab_validated/production_qualified/expired；不等於執行授權 |
| IPAReleaseManifest / CompatibilityProfile | immutable成品／source／plugin/tool/schema與有效上游版本、retry/power/maintenance配置；適用範圍、owner、資格／撤銷 |
| TimeoutProfile / AcceptanceProfile | 已發布版本／digest、timer/start/fallback/expiry、必選AX checks／期待值／freshness；frozen plan保存resolved配置 |
| Plan | node、operation、impact、完整版本refs、snapshot refs、gates結果、expires_at、immutable plan_digest |
| Approval | plan_digest、actor、scope、expires_at、requester separation、consumed execution_id；批准不是可重放的全域旗標 |
| Job / JobStep | job_id、idempotency_key、plan_digest、外部submission intent/result、state、current step、execution attempts、lock/fence refs、result及recovery relation |
| ResourceFence / WorkerLease / DispatchIntent | 分開持久化隔離、程序存活與prepared/sending/acknowledged/rejected/outcome_unknown提交意圖；epoch與舊sender隔離證據，不以lease取代fence |
| StepTimer / CollectorSession / HostBinding | policy digest／起算證據／持久deadline；受限SSH身份與本次asset/generation綁定、信任來源、credential expiry，不存私鑰 |
| EraseEvidence | 每碟WWN/serial/controller/namespace、method、當次start/completion、status/result、report hash、job/plan/runtime關聯；保留非成功結果 |
| AcceptanceResult | checks、expected／observed、pass/fail/unknown/stale/not_applicable、waiting flag、artifact、image/node/job/generation關聯；必選不可N/A、不改寫Ironic狀態 |
| AuditEvent / Artifact | actor、動作、UTC、immutable version、source request IDs、storage ref、classification、digest、retention／存取記錄 |

不要把上表全塞進 Ironic `extra` 或 NetBox custom fields。平台 DB 管計畫／approval／job；Ironic保持其資源權威。架構模型需支持未來 aarch64，但首版不因此允許未驗證架構操作。

## 8. 建議平台 API（不是現成 OpenStack endpoint）

| 方法／路徑 | 用途 |
| --- | --- |
| `GET /api/v1/assets`、`GET /api/v1/nodes/{id}` | 列表／合成狀態、observation時間與原始來源 |
| `GET /api/v1/nodes/{id}/eligibility` | 每個 operation 的 allowed、reason_codes、required_gates、impact與capability |
| `GET /api/v1/nodes/{id}/inventory` | 帶來源的目前／歷史盤點；不啟動 inspection |
| `GET /api/v1/images`、`GET /api/v1/template-versions` | 已授權 catalog、immutable refs |
| `POST /api/v1/template-drafts`、`POST /api/v1/template-drafts/{id}/publish` | 草稿與發布版本；發布不等於 operation approval |
| `POST /api/v1/plans` | 產生 frozen plan、身分／影響／門檻／expires；不執行外部變更 |
| `POST /api/v1/plans/{id}/approvals` | 綁定digest批准；不改計畫，不提交實機操作 |
| `POST /api/v1/jobs` | 使用plan＋approval＋Idempotency-Key提交；202回job_id，不等於成功 |
| `GET /api/v1/jobs/{id}`、`GET /api/v1/jobs/{id}/events?after=...` | 任務／有序事件；首版輪詢，SSE可後加 |
| `POST /api/v1/jobs/{id}/stop-after-current-step` | 停止尚未提交的後續mutation，不保證硬體立刻停止 |
| `POST /api/v1/jobs/{id}/reconcile` | 受權人工啟動唯讀對帳；不同於 retry |
| `POST /api/v1/jobs/{id}/recovery-plans` | 新的恢復計畫；另行審核／執行，不改原任務結果 |
| `POST /api/v1/nodes/{id}/console-sessions` | 核對權限後給短期console入口；首版可只回受控BMC開啟方式 |

提交內容只包含 operation ID 與資產／版本 refs；不接受任意 shell、實機password、外部任意URL或raw OpenStack credential。CLI mapping 見[操作表](OPERATIONS-AND-STATES.md)，adapter可用固定SDK／REST；不可將使用者內容字串拼進 shell。

Eligibility 是提示不是授權，job開始時必須重新計算。與外部服務 submission 無法做單一 DB transaction：先 durable intent，再送出，保存回應／request IDs；中途 crash 進 reconciling。`Idempotency-Key` 只保證平台不重複派工，不宣稱 Ironic 已提供 exactly-once。

`awaiting_approval`可由父workflow或尚未派工的job意圖產生；`POST /api/v1/jobs`實際提交仍須有效approval。等待批准不等於已開始實機操作。

## 9. 工作流與並行策略

### 9.1 完整循環

workflow ID `full_reprovision`：授權／排空 → graceful停機且確認 → undeploy → manage → readonly inspection → erase核准gate → qualified erase → 完成證據gate → fresh inventory → build RAID → provide／VIF核對 → deploy → acceptance（含必要RAID同步等待）。

此workflow可以跨越多次approval gate，父job保留控制域fence。新盤點造成plan不同時，發出子plan重新批准；不能以最初一次「同意整套流程」自動核准未知盤／新政策。首版也可逐操作執行，成果通過證據依賴串接。

### 9.2 只重裝 OS

operation ID `os_reinstall`：排空／graceful停機 → 核對現有RAID與受影響volume → frozen image/ConfigDrive → `node rebuild` → acceptance。

不宣稱安全擦除或資料RAID保留保證。資料卷的保留／不寫入必須由已驗證 image/IPA/step profile 明確限制並驗收；否則 UI 顯示影響範圍未知，阻擋或擴大授權，不以「不重建RAID」推斷無資料損失。

### 9.3 節點操作與外部排空

唯讀 BMC／Ironic GET 可與狀態觀察並行；in-band inspection 需要維護控制域鎖，可能重開機，不是線上無中斷GET。

平台鎖不能阻止管理員直接用 CLI、BMC Web 或其他排程器操作；MVP必須偵測drift並進人工處理，部署時限制外部mutation入口。若讀不到 Nova／Placement 排空證據，量產操作阻擋；人工attestation僅限明確lab例外，不是猜測空閒。

## 10. 發布與驗收

### 10.1 里程碑（不預設工期）

| 階段 | 交付 | 出口門檻 |
| --- | --- | --- |
| M0 合約／安全規格 | 本包review、operation IDs、state/roles/gates定稿、mock snapshots | 待決事項有owner；任何不明操作預設禁止 |
| M1 唯讀平台 | assets／node／inventory／images／history／KVM入口、版本化adapter | 不呼叫mutation；租戶/角色隔離、憑證遮罩、scope錯誤正確呈現 |
| M2 受控單階段任務 | plan/approval/job/fence/audit、inspect與單階段mutation | 重複提交／crash／逾時／外部drift負面測試通過 |
| M3 單機全流程lab | qualified erase、RAID、deploy、acceptance、恢復流程 | 明確實驗機與授權；保留成功／失敗證據，BMCworkaround標示；不冒充量產ready |
| M4 擴展 | NetBox、Ansible、batch、GB300／診斷資格 | 各自容量／安全／硬體與廠商能力驗收，另行版本發布 |

### 10.2 P0 驗收標準

- AC-01：選機器即可看到位置、node/system映射、raw Ironic／power及觀察時間；來源衝突不被隱藏。
- AC-02：`no-inspect` 本機選 readonly-clean adapter；未配置adapter時操作被阻擋，不降級成含擦除的generic clean。
- AC-03：policy／IPA／firmware／磁碟身分／plan變動使舊approval失效；不能只改hash／日期通過。
- AC-04：erase job只在全部當次逐碟完成證據與流程成功後通過；partial/unknown禁止後續RAID。
- AC-05：RAID表顯示1GiB EFI、MAX的實際限制；不硬編md125/126；同步狀態獨立顯示。
- AC-06：映像UUID/hash與recipe固定，Glance改名不改變版本；ConfigDrive不把敏感資訊暴露到log。
- AC-07：Ironic active但cloud-init失敗／RAIDpending的機器不顯示workload_ready。
- AC-08：deploy尾端boot失敗保留原失敗，恢復只針對有證據的boot問題，不自動重寫映像。
- AC-09：CLI／API逾時或worker crash進對帳，沒有第二次erase/rebuild提交，鎖不因lease到期自動放行；未知舊sender仍可能延遲送出時不能解除隔離。
- AC-10：同node／shared power domain衝突被伺服器拒絕；外部操作drift保留並阻擋後續mutation。
- AC-11：graceful逾時不自動升級ForceOff；PowerOn只是電源目標，OSready另測。
- AC-12：viewer／operator／approver越權被拒；雙人規則／lab例外／console／artifact存取可稽核。
- AC-13：wrong project/scope Neutron 404不產生重複VIF，並能指出需核對認證。
- AC-14：停止後續階段不reset已開始sanitize；不把斷browser／停止worker視為hardware操作取消。
- AC-15：report/run/time/image身分correlation不足顯示unknown；SSHhostkey變更不能單獨證明新映像。
- AC-16：所有state/dispatch/timeout/reconcile事件具固定schema與關聯；低基數metrics、必須告警的觸發／去重／投遞可驗證，不以metrics代替完成證據。
- AC-17：OP-19只使用qualified受限SSH與可信host binding，AX-01至AX-12依frozenprofile逐項驗收；缺工具／錯世代／無信任／任意command均不能放行，phone-home不是驗收成功。
- AC-18：resolvedTimeoutProfile及start/deadline持久化；restart/heartbeat不重置期限、clockjump不繞過approval；到期只對帳／隔離，不自動cancelhardware或重送。
- AC-19：單一mutationdispatcher、短交易隔離與提交claim、共享域全部取得、stalesender／程序crash／DBrestore測試通過；不宣稱DBepoch能阻擋上游硬體請求。
- AC-20：IPA/adapter/upstream有效配置需compatibilitymanifest與資格證據；升級canary、原jobs版本固定、revocation/rollback不reset既有sanitize或重送partialerase。
- AC-21：DB/audit/artifact／告警鏈路失效時無新破壞派工、既有操作fence與結果保留；durableevents可補送、通知去重，恢復不改原失敗紀錄。

測試與分工見[Cowork交接](COWORK-HANDOFF.md)。上列全部是新平台驗收要求，不能因既有CLI實驗成功便標為已完成。
