# 新機入庫與第一次盤點

2026-10-22。原 aidchulk03 與新 server 是不同機器，名稱可重用，UUID／MAC／磁碟／驗收證據不可重用。

## 操作順序（不需要 OpenStack console 指令）

1. 確認所有工作已停止，在原 Demo 終端停止並重新執行既有 `pnpm dev:hardware`；若原本是 LAN 模式則用 `pnpm dev:lan:hardware`。不要在 Ironic 工作還在進行時重啟。
2. 在執行 Demo 的主機開啟 `http://127.0.0.1:5273/`。LAN 模式還需輸入啟動時的連線碼。BMC 帳密不可經目前未加密的 LAN HTTP 入庫；介面與實際 gateway peer 檢查都有限制，不能只改 Host 偽裝 localhost。
3. 新入庫機器需要移除時，先選取該機器，再點「刪除機器」，核對名稱及 UUID。只刪 Ironic 節點及其 Ironic port 登錄，不刪 Neutron port、不開關機、不擦硬碟。成功後移除卡片，原本工作資料庫保留。固定的 aidchela01 控制設定尚不支援此入口刪除，會明確提示；不會改刪其他機器。固定舊 aidchulk03 按鈕已移除。
4. 點「新增機器入庫」，填顯示名稱、Ironic 名稱、HTTPS BMC IP、Redfish system 路徑、BMC 帳密、部署網卡 MAC、預定 OS IP。自簽憑證才明確勾選略過 CA；預設驗證憑證。預定 OS IP 此時只記錄，未配置新機 OS 或建立 Neutron port。
5. 準備入庫計畫，核對後勾選「只建立 Ironic 節點與網卡」。真正執行後，SDK 建立新 UUID 節點與實體 port；不自動開機、manage、clean、RAID 或 deploy。同名、MAC 或 BMC 已被使用會停止，不覆蓋或採用舊機。
6. 成功後切換到新機。依序確認「準備機器」及「開始盤點」。準備步驟會測試管理連線、轉為 manageable，必要時正常關機；盤點另行啟動 IPA。盤點不擦除、不建立 RAID。CPU／記憶體／GPU／網卡／磁碟從新的 node/run 報告取得，沒有任何舊硬體預填。

新節點使用獨立 SQLite／profile／輪次與工作紀錄。新計畫凍結節點 UUID 與 profile hash；瀏覽器每個請求帶明確的節點，未知 UUID 不會回退到 aidchela01。保留全平台同時僅一個硬體工作及未知結果隔離，不因切換機器而解除。

## 重要界線

- 新機先是 `inventoryOnly`：只開放入庫、準備與初次／重複盤點。盤點完成後，操作者在流程頁「核定此機器的磁碟」以本機 30 分鐘內的新報告核定完整磁碟集合（不可部分選盤），核定後才開放擦除、RAID、部署與回收。不能把原兩顆 NVMe 試點當成任意機種資格。
- 第一次盤點可呈現零顆、單顆或多顆磁碟，也可呈現缺少強身分的磁碟；這些資料不會因此成為擦除授權。沒有沿用舊 ConfigDrive。
- 沿用既有 Kolla 控制機、conductor、已核對 IPA 及採集工具；未自行上傳或切換原節點映像。新機的 kernel／ramdisk 只在操作者確認建立節點時寫入新 Ironic 紀錄。
- 認證資料只存在本次表單記憶體、SSH stdin／SDK 與 Ironic driver_info，不寫入本地 plans、state、receipt、shell argv 或日誌。一般 HTTP ingress 仍只有本地開發／可信 LAN 等級，不是正式登入或 HTTPS 平台。
- 入庫或刪除回應未知：按查詢原工作，不自動重送、不自動撤銷。新節點部分建立後缺少 port 的情況維持未知，未提供自動補 port／刪除重建。原結果保留以供個別修復。
- 新節點可點「編輯入庫設定」修正顯示名稱、Redfish System ID、HTTPS 憑證驗證、BMC 帳密，以及 BMC 位址、部署網卡 MAC 與預定部署 IP（後三者見下方「2026-10-27 磁碟核定與機器身分編輯」段落）。帳密留白保留原值，不會讀回原密碼。Ironic 節點名稱不可在此更換。SDK 只用 add／replace JSON Patch，不重寫遮蔽密碼、不自動重試 conflict，也不呼叫 manage、clean 或電源操作。
- 已經透過 CLI 修正 System ID，也可在編輯入口填入正確值，讀回核對後同步 Demo 設定。更新後舊計畫失效，須重新準備；原 failed／unknown 工作與事件完整保留，新的重試工作以鏈結保留來歷。新機曾成功盤點、之後再次失敗，也可在最新閒置狀態核對後重新準備盤點。實際重試仍由操作者另行確認，修改設定不會自動重跑。
- 更新結果未知時使用「查詢入庫設定更新」，只回讀原節點，不再次修改。回讀只能核對非機密設定；帳密是否有效仍待下一次實際管理連線確認。其他機器未知工作、在途操作或查詢不會因修改而解除。
- 舊節點刪除後保留非敏感身分與刪除 receipt，並不備份舊 BMC 密碼。重新登錄需要重新提供憑證。此次開發僅用合成測試，沒有查詢／建立／刪除任何現場 Ironic 節點，也沒有啟動新實機盤點。

## 實作與驗證

本地 worker 分別協作 UI／合成瀏覽器測試、secret-safe SDK adapter／合成 Python 測試，並有獨立本地安全審查。沒有將 Demo server、實機資料或憑證傳至外部 worker 服務。

獨立審查發現並已修正：已證明未寫入的刪除前置失敗不應永久保留 unknown lock、新機重複盤點不應走舊機 restore-network 分支、localhost Host 不等於真實 loopback peer，以及初次 manage 失敗的閒置重試。

驗證：55 項 Node/API 測試、36 項合成瀏覽器流程、105 項 Python 採集／入庫／刪除 adapter 測試通過；型別檢查與打包通過。所有測試使用 fake transport／SDK 與暫存 DB，沒有拿本地通過當成新實機驗收。原有大區塊打包警告仍存在。

### 2026-10-27 入庫設定修正與選取機器刪除

本次本地 worker 協作重試檢查、合成測試及獨立審查，未外送現場資料。保留原失敗紀錄，更新 profile revision 令所有舊計畫失效；同節點未知工作不會阻止必要的行政設定修正，但仍需即時 SDK 閒置證據。回讀查詢具有互斥鎖與原 pending ID 核對，舊頁面回應不能清除另一筆新工作。已知無寫入的前置失敗可在原編輯視窗重新準備；未知結果只提供原工作回讀。

最終驗證：64 項 Node/API、109 項 Python、39 項合成瀏覽器流程全數通過，型別與打包通過；仍有既有大區塊警告。未查詢或操作現場 Ironic／BMC，也未重啟使用中的 Demo。待無硬體工作進行時，以原啟動方式重啟 Demo 並重新整理，才能載入新的後端入口。

### 2026-10-27 後續：刪除、重試與下一輪復原

本輪由兩名本地 coworker 分別處理輪次／重試判定、刪除回歸與獨立審查。已確認 WSL coordinator 仍指向本專案，但未擴充外送白名單，沒有傳送 Demo server 或現場資料至外部 CLI。主 agent 只讀本機 SQLite 的非機密狀態協助判讀，未連線現場。

- 原本刪除在 SDK 預檢前就被同節點 unknown 擋住。現在允許對選取新節點取得行政刪除預檢，但仍擋 running、其他節點未知工作與在途查詢。計畫凍結原 unknown ID，確認時再核對；SDK 比對即時 digest，真正刪除後保留原 SQLite、unknown 結果與事件。不存在的紀錄也會在執行當下重新查證，不能直接封存。
- 僅對新入庫、尚在 enroll／manage failed 的未使用紀錄，可在電源狀態未知時行政刪除；仍要求無 allocation、instance、reservation、目標轉態、clean/deploy/service step、VIF、portgroup、console 或 protection。此特例不適用已 manageable／active 的機器，不關機、不清洗、不改維護狀態、不刪 Neutron port。這不是宣稱實體機已關機。
- 編輯視窗現在讀取 Ironic 的目前 System ID／CA 值，若已在 CLI 修正，需核對並儲存後才更新 Demo profile；單純打開視窗不偷偷採用。失敗新機可用「重新核對並準備重試」，先取得最新狀態，再產生新確認計畫，絕不自動 execute。Ironic 的空 clean_step／deploy_step 物件視為無步驟，非空物件仍阻擋。
- 完成回收的判定與資料庫共用，不受畫面最多 100 筆工作限制。開始新輪次若被行政鎖擋住會明確失敗，不再回傳原狀態讓 UI 誤報已開始。其他節點的未知硬體工作不阻止本機已完成回收後的本地輪次歸檔，但仍阻止新硬體操作。
- 「OS 已部署」不等於整輪已回收。此時顯示「準備下一輪：先退役回收」，導向既有第 8 步新確認計畫；完成後才可開始新輪次。若別台機器擋住，顯示名稱、工作與切換入口，不只寫模糊的禁止原因。

開發驗證：78 項 Node/API、111 項 Python 及全量 40 項瀏覽器合成測試通過；另新增新機復原入口專項瀏覽器案例。型別與打包通過，仍有既有 bundle 大小警告。實際現場操作仍由操作者重啟 Demo 後逐項確認，本次沒有刪除或重試任何實機工作。

### 2026-10-27 IPA／ESP 與 CLI 失敗重試

本輪透過本地 coworker 審查、domain／合成測試分工與主 agent 整合完成，未外送 Demo 原始碼或現場資料。只讀本機既有紀錄發現：本次新機已完成 prepare，盤點停在 clean failed，保留的 Ironic 錯誤為 `Creating iso image failed: Neither deploy ISO nor ESP image configured or both of them configured`；這是既有紀錄，不是本輪重新查詢現場。

1. 入庫原本已有 `driver_info/deploy_kernel`、`deploy_ramdisk` 寫入，但沒有 UEFI ESP。現在在操作者確認建立節點時，從固定服務基準核對 UUID、名稱與同 kernel／ramdisk pair，只繼承 `bootloader`（ESP）參照，不繼承 BMC 帳密、磁碟或部署 ISO。缺少或衝突時停止建立，不宣稱可開機。保存 boot profile receipt，建立及未知結果回讀都核對 ESP。
2. 既有新節點可在新的準備／盤點確認工作內補齊缺少的 IPA／ESP。先驗 kernel／ramdisk 的 Glance active、格式及 SHA-512，以及 fixed source 身分／IPA pair；既存與來源 ESP 都驗 URI，不接受帶帳密的參照。ESP 是既有基準參照繼承，不宣稱重新驗證 ESP 位元組、Secure Boot 或任何架構通用資格。未知非空 IPA 與 prebuilt ISO 衝突不會被靜默覆寫。
3. 新機閒置但 maintenance 時可準備新重試計畫；執行確認後先通過 IPA、ESP、direct interface、占用與進行中步驟預檢，才解除 maintenance，回讀後設定及再回讀，再繼續 manage／盤點。GET 與計畫準備不做此寫入。非空 clean/deploy/service step 保守停止，不能只靠 CLI 錯誤碼清除。
4. 舊 `CLI_FAILED_OR_UNCERTAIN_NO_RETRY` 不是永久禁止重試。新輸出分為 `CLI_READ_FAILED` 與 `CLI_WRITE_RESULT_UNCERTAIN`，附固定動作階段與 timeout 標記，不輸出 raw stderr、完整 argv 或機密。原 unknown 保留，必須新計畫、新 job 與 retryOf，不能重送原 run。
5. 復原入口同時涵蓋 prepare 與 inspect，重新核對後準備對應的失敗步驟，不會一律退回 prepare。畫面顯示核准 IPA 與最近回讀 kernel／ramdisk、ESP 是否設定；未核准 URL 不會以明文公開。

參考官方：[Redfish virtual media](https://docs.openstack.org/ironic/latest/admin/drivers/redfish.html#virtual-media-boot)、[ESP 配置與 driver_info/bootloader](https://docs.openstack.org/ironic/latest/install/configure-esp.html)。

最終驗證：79 項 Node/API、124 項 Python、42 項合成瀏覽器流程通過；型別與打包通過，保留既有 bundle 大小警告。本輪沒有重新建置 IPA，也未連線或更新實機。使用者需於無執行中硬體工作時重啟 Demo，再於失敗階段按「重新核對並準備重試」並確認新的計畫。

### 2026-10-27 boot-interface 選擇

本地 coworker 實作 UI／合成瀏覽器測試並獨立審查，主 agent 整合後端。新增入庫及既有新機「編輯入庫設定」支援 `redfish-virtual-media`（預設）、`ipxe`、`pxe`，不擴大固定 aidchela01 編輯範圍。選擇變更即取消舊計畫，須重新準備及確認；儲存後更新 profile hash，不復用舊硬體計畫。

實際建立／修改前，以 SDK 的 redfish driver `enabled_boot_interfaces` 核對。未啟用時以 `BOOT_INTERFACE_NOT_ENABLED` 停止，不改 conductor、DHCP、TFTP 或 provider network。選 PXE／iPXE 不代表網路開機環境已驗收。SDK 寫入及回讀 Ironic `boot_interface`，重試時依目前介面及凍結 profile 驗證；PXE／iPXE 不再要求 virtual-media 的 ESP，仍保留 IPA kernel／ramdisk hash 檢查。CLI 自行改介面後須在編輯視窗同步確認，不靜默切換。舊 virtual-media 收據維持相容，新非預設模式納入 immutable identity。

驗證：79 項 Node/API、128 項 Python、44 項瀏覽器合成測試通過，型別與打包通過；獨立本地審查未見傳遞缺漏。未操作現場節點。參考 [Ironic driver 的 enabled_boot_interfaces](https://docs.openstack.org/openstacksdk/latest/user/proxies/baremetal.html#get_driver)。

### 2026-10-27 磁碟核定與機器身分編輯

Codex 達到用量上限後由 Claude Code 接續。主 agent 實作後端；一名本地 worker 實作 UI／合成瀏覽器測試；另一名本地 worker 做唯讀獨立審查。沒有外送 Demo server、state 或現場資料，未查詢或操作現場 Ironic／BMC，也未重啟使用中的 Demo。

1. 「編輯入庫設定」與「刪除機器」移到「新增機器入庫」旁；移除「IPA 開機設定」面板與「新機先完成獨立盤點」提示。
2. 編輯入庫設定可改 BMC 位址、部署網卡 MAC、預定部署 IP（Ironic 節點名稱仍固定）。開啟時以 Ironic 即時值為準，CLI 修正可直接同步。MAC、IP、BMC 或 Redfish System ID 變更視為機器身分變更：盤點、磁碟核定與已存 ConfigDrive 失效，須重新盤點與核定；節點仍掛 VIF、已完成擦除／儲存配置、或與其他機器重複時拒絕。SDK 先改 Ironic port 位址，再改節點 driver_info，每一步先存 receipt；port 失敗時節點紀錄不動。查詢更新結果時會列出仍不一致的欄位。
3. 移除 JSON Patch `test` 操作。依我們對 Ironic 的理解，其 JSON Patch 只接受 add／replace／remove，`test` 會被拒絕（未對現場版本實測）。改以寫入前立即重讀並比對 digest 作為防護；合成 SDK fake 也改為拒絕 `test`。
4. 解鎖第 4 步：盤點完成後，流程頁出現「核定此機器的磁碟」。只接受本機 30 分鐘內、x86_64、磁碟資料完整、全部為非唯讀／非可移除 NVMe 或 SATA、WWN 與序號不重複的報告，且必須核定完整集合（不可部分選盤）。按「核定磁碟」確認後只更新 Demo profile（不寫 Ironic、不開機、不擦除），profile hash 改變，舊計畫失效。之後的擦除仍需另行確認，並由 IPA 依核定集合逐顆核對 WWN／序號。磁碟更換時可「撤銷核定」重新盤點；已完成擦除／儲存配置須先回收。
5. 原本寫死「兩顆磁碟」的檢查改為核定集合的顆數（擦除結果、回收證據、說明文字）。沒有 RAID 設定時不再從 N 顆推算兩顆成員，避免 3 顆以上的機器重試卡住。新機沒有基準 ConfigDrive，部署前須在第 5 步儲存此機器自己的版本；`deployment-proof` 僅限固定試點。

驗證：89 項 Node/API、137 項 Python、49 項合成瀏覽器流程通過，型別與打包通過（既有 bundle 大小警告仍在）。獨立審查指出的 3 顆以上重試卡住、無法重新核定、port／節點部分寫入、IP 變更後沿用舊 ConfigDrive、System ID 未視為身分、JS 核定檢查少於遠端等問題均已修正並補測試。

使用者操作：確認沒有硬體工作執行後，停止原 Demo 並以原指令重啟（LAN 模式會重新打包畫面）。盤點報告須在 30 分鐘內，若已過期先在第 3 步重新盤點，再核定磁碟並進行第 4 步。機器身分編輯會傳送 BMC 帳密，須在 Demo 主機用 localhost 操作。

### 2026-10-28 IPA 0.3.5：RAID 部署目標綁定

起因：aidchulk03 指定兩顆 7.68TB 的 OS RAID1，原生 IPA 卻在沒有 root hint 的情況下把映像與 EFI 寫到 480GB ADATA（見 outputs/aidchulk03-deploy-boot-20261028/FINDINGS.md）。

- 新外掛 `raid_boot_target.py` 與純策略 `raid_target.py`：映像寫入與 EFI 安裝前，以 MD UUID、RAID1、尺寸窗口與成員分割區→實體磁碟 WWN／序號核對唯一的主 OS 陣列；找不到或有歧義就停止，不退回選實體磁碟。第一次解析後以 UUID 封存，後續呼叫不可換陣列。
- 目標磁碟上除主陣列外，只允許健康、完整、不超過 2GiB 的 RAID1（EFI）；主陣列的尺寸下限必須高於 2GiB。外掛另外拒絕多個 VFAT 陣列或成員不符的 EFI 陣列。
- Codex 實作並經 Claude／claude-ubi 兩輪審查；Codex 用量中斷後由 Claude Code 接手，依第二輪審查補上同組陣列與 EFI 上限規則，第三輪審查未發現新繞過，也不會擋到正常的主陣列＋EFI 佈局。
- 驗證：合成測試 storage-kit 153、inventory-kit 55、storage-tools 135；IPA 隔離執行環境 174 項；基底 40,771 項未變動，只新增 20 個外掛檔。未做開機測試。
- 發布：私有 Glance 映像 `07cdad3d-594c-4c2d-9fb7-0f21b301332d`（`ironic-deploy-ramdisk-ubuntu-24.04-inspection-disk-clean-v035-lab-20261028`），回讀 SHA-512 一致；檔案與收據在 Kolla `/root/ironic-lifecycle/runs/20261028-raid-target-v035-c1cf86e4`。
- Demo：aidchulk03 的 IPA 基準改為 0.3.5，`previousRamdisk` 指定為目前節點上的 0.3.4，並啟用 `raidTargetBindingVersion`，因此 RAID 部署會帶入目標並核對 Glance 映像屬性。重啟 Demo 後生效；ramdisk 只會在操作者確認的新工作中寫入節點。

## 2026-10-28 Demo 工具包 v3 與操作紀錄

- 0.3.5 RAID 目標綁定在 Kolla 端需要 `aidc_storage/raid_target.py`，舊工具包 `20261019-node-demo-kit-v2` 沒有這個檔案，部署會在呼叫 Ironic 前以 `ModuleNotFoundError` 停止（Ironic 不會留下失敗紀錄）。
- 新工具包 `/root/ironic-lifecycle/runs/20261028-node-demo-kit-v3`：僅新增 `raid_target.py`，並更新 `aidc_storage_ipa/__init__.py` 的版本常數；其餘 8 個檔案與 v2 相同。只放置檔案、未執行硬體動作；receipt 在 `private/kit-publication-receipt-v3.json`。
- 已登錄節點的 `remoteKit` 一律跟隨 `pilot-config.mjs` 目前的工具包，不再沿用登錄當時的值。重啟 Demo 後生效。
- 「操作與驗證紀錄」改由所有已結束工作、每次盤點與人工驗收產生；移除 10/16 的靜態匯入紀錄。

## 2026-10-28 內嵌 KVM（noVNC 轉接）

- 唯讀探測（未登入）：192.168.1.244 為 OpenBMC webui-vue＋bmcweb、Redfish 1.17；所有頁面帶 `X-Frame-Options: DENY` 與 `frame-ancestors 'none'`，iframe 不可行。收據在 `private/kvm-endpoint-probe-*.json`。
- 做法：Demo 用 BMC 帳密向 Redfish SessionService 換 token（帳密只用一次、不落地），發 60 秒一次性票證；瀏覽器 noVNC 連 `/demo-api/kvm/stream`，server 以 X-Auth-Token 轉接 `wss://BMC/kvm/0` 原始位元組。自簽憑證採同一工作階段指紋固定；`verifyCa` 未記錄時採嚴格驗證。
- 只允許 Demo 主機本機瀏覽器（`http://127.0.0.1:5273`）輸入帳密與串流；LAN 閘道會標記真實來源，API 拒絕非本機標記。
- 10/29 起連線後鍵盤／滑鼠直接可用，已移除「鍵盤／滑鼠操作」開關；Ctrl+Alt+Del 仍需確認。Ironic 回報 power off 時，KVM 分頁會顯示「機器目前關機」，避免把黑畫面誤認成連線故障。移除獨立視窗／新分頁／BMC 連結與連線說明。離開 KVM 分頁保留 10 分鐘（暫停輸入、放開按住鍵，回來恢復）；切換節點、關閉時中斷並刪除 Redfish 工作階段。
- 尚待實機確認：bmcweb 是否接受 WebSocket 升級上的 X-Auth-Token。

## 2026-11-04 開機方式固定 iPXE

使用者決定開機方式固定為 iPXE，移除入庫與「編輯入庫設定」的開機介面選單，改為固定顯示「iPXE 網路開機（ipxe）」。`server/fleet.mjs` 在準備入庫、執行入庫與準備編輯三處都要求 `bootInterface=ipxe`，否則以「開機方式固定為 iPXE」拒絕；未帶此欄位時預設 `ipxe`。舊紀錄讀回時仍接受其他值（只顯示「目前 Ironic 設定為 …；儲存時會改為固定的 iPXE」），不會因舊值無法開啟。Python 端 `onboarding_remote.py` 保留原本三種介面的通用驗證，不擴大改動。部署當時兩台節點（aidchela01、aidchulk03）的 Ironic `boot_interface` 都已是 `ipxe`。
