# 裸機操作／狀態轉移表

版本：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。與 [MVP 功能規格](MVP-SPEC.md)共同構成工程契約。

這裡的 OpenStack 名稱是 adapter mapping，不是立即執行指令清單。平台門檻可以比 Ironic 原生限制更嚴格，不能比它寬鬆；未列的 mutation 首版預設禁止。所有狀態須保留 raw value，不以中文顯示名稱取代 API 值。

## 1. 六組狀態分開顯示

| 維度 | 權威／來源 | 首版定義／例子 |
| --- | --- | --- |
| asset_status | 資產系統的意圖 | registered、in_service、maintenance、retired 等，adapter保留原enum，不自行改成Ironic同名state |
| provision_state | Ironic | enroll、manageable、available、active、clean failed 等；原文顯示＋中文解釋 |
| power_observation | BMC與Ironic各自觀察 | on／off／unknown＋source／time／pending／disagreement；不可預設unknown=off |
| job_state | 平台任務 | 草稿提交後的approval／queue／preflight／running／對帳／結果，見第4節 |
| readiness | 平台驗收 | not_assessed、validating、blocked、failed、passed、stale；每項check與理由可讀 |
| health | 帶時效的診斷證據 | unknown、normal、warning、critical；單次corrected PCIe事件不等於critical或已修復 |

`workload_ready=true` 是導出結果，必須同時滿足：Ironic active、控制域無未解決操作／maintenance、OS與必要基礎檢查通過、資料來源未過期、存儲接受條件（預設同步完成）、image/recipe身分吻合、資格適用，且沒有相關blocking health結果。首次未做完整壓力測試須顯示「基本驗收通過／進階診斷未評估」，不能因此標示硬體完全健康。

`release_ready=true` 另需：無 workload allocation、undeploy對帳、該租戶世代的當次擦除證據及政策通過、無未知磁碟／背景操作。此時可以Ironic manageable，等provide後才變成可部署；反過來，Ironic available不自動成立release_ready。

erase成功後若再次deploy／客戶寫入，之前的擦除證據仍保留歷史，但對新的釋放世代不再有效。每個erase evidence必須綁定使用／釋放generation，而非永久 `disk_clean=true`。

## 2. Ironic 原生與平台操作的區分

Ironic 2025.1 的主要穩定狀態與動作限制參照[官方狀態機](https://docs.openstack.org/ironic/2025.1/user/states.html)，細節以[stable/2025.1 states.py](https://github.com/openstack/ironic/blob/stable/2025.1/ironic/common/states.py)及已安裝版本為準。latest 可能描述本機版本未具備的行為；首版啟動須核對 adapter版本／microversion／interfaces，不直接依 latest 啟用。

三個容易混淆的操作：

| UI 顯示名稱 | 平台 operation_id | 目前實驗機 mapping | 差異 |
| --- | --- | --- | --- |
| 唯讀盤點（需維護啟動） | `inventory_inspect` | `node clean`，只含 `deploy.aidc_inspect_erase_plan` 的核對版本 | Ironic看到cleaning，業務任務是inspection；本機no-inspect不呼叫原生inspect |
| 重建軟 RAID | `raid_build` | `node clean`，核對target_raid_config後執行限定steps | 會寫metadata／分區，不重裝OS；root／EFI實際版面由qualified IPA決定 |
| 重裝作業系統 | `os_reinstall` | `node rebuild` | 覆寫OS部署；不是完整native erase，也不是RAID重建 |

唯讀是指預期不寫客戶磁碟；**啟動 IPA 本身會改開機／電源狀態並中斷 OS**。若未驗證該 ramdisk不自動掛載／swap／assemble／寫盤，不能聲稱整個boot環境嚴格無寫入。

## 3. 操作契約

### 3.1 Gate代碼

| Gate | 檢查 |
| --- | --- |
| G-01 Identity | asset/node/system/影響域映射一致；目標不是另一台或共享域中的未授權成員 |
| G-02 Authority | role／scope／批准與停止工作負載授權，量產雙人要求 |
| G-03 Lock | durable node／power-domain fence，無其他mutation／allocation衝突 |
| G-04 State | fresh raw state／target／maintenance／error，合法起始狀態與無活躍外部階段 |
| G-05 Inputs | immutable image/IPA/template/configdrive/plan refs，內容hash與scope/arch/版本適用 |
| G-06 Inventory | 當次新鮮盤點、磁碟身份／firmware/controller/namespace與runtime資格 |
| G-07 MediaSafe | 刪RAID前核對全部目標及預期RAID拓撲、無使用中的mount／swap／非預期holders；刪RAID後、native erase前，重驗全部目標unsigned／unmounted／unheld及kernel磁碟視圖 |
| G-08 EraseProof | 當次所有目標方法／開始／完成與plan/job/runtime關聯，無跳過、partial、unknown |
| G-09 Deployment | image/rootfs_uuid/boot/RAID/network/VIF/configdrive/driver interfaces驗證 |
| G-10 Acceptance | OS／cloud-init／網路／mount／driver／RAID同步與基本checks，具時效與image身分 |
| G-11 Reconcile | 不明submission／錯誤／手動介入／外部drift已由可信證據對帳 |

所有mutation都須依操作適用G-01至G-05；入庫／綁定先核對候選資產唯一性，不要求binding預先存在，不涉及映像的metadata設定也不要求image／IPA refs。不可因此略過身分、權限或衝突檢查。可對讀取fresh state／capability API安全重試；不代表可重送mutation。正常manageable／available／active分支要求target transition完成。**failure state的非null target可能是失敗後保留的目標意圖，不代表仍在執行，也不能只憑它判斷已停止**；恢復分支用G-11明確確認實際階段與背景操作。

### 3.2 主操作／狀態轉移

| ID / UI名稱 | 合法起始／平台限制 | Ironic mapping／觀察過程 | 期望終點／成功證據 | 失敗處理／風險 |
| --- | --- | --- | --- | --- |
| OP-01 `asset_register` 入庫／綁定 | 未綁定，身分／serial/system不重複 | 平台／可選Ironic node create；node初始enroll | 明確asset↔node↔system mapping；無自動啟動 | 綁定不明先阻擋，不對同IP重複建立 |
| OP-02 `node_manage` 納入管理 | enroll或available；已核對driver/BMC；無workload／schedule競爭 | manage；enroll會verifying | manageable＋當次管理能力證據 | 驗證失敗以實際狀態處理，不自動移除node |
| OP-03 `inventory_inspect` 唯讀盤點 | manageable；維護授權；G-06所需readonly preset；能力已核對 | 本機manual clean：cleaning／clean wait；原生inspect adapter：inspecting／inspect wait | manageable＋當次raw/normalized inventory／run correlation；政策approved不因此自動成立 | 可能中斷電源；failed／資料缺失保留、停止後續 |
| OP-04 `native_erase` 完整擦除 | manageable；本機profile起始off；G-06、破壞核准；G-07在刪RAID前後分段驗證，G-08為完成門檻 | ordered manual clean：資格preflight → raid.delete_configuration → custom qualified native erase | manageable、無流程錯誤＋G-08全部逐碟當次完成證據；lab資格標示 | 永久失去資料；clean failed／partial／unknown阻擋；不可盲重試或中途斷電 |
| OP-05 `raid_build` 建立軟RAID | manageable；G-06/G-08、新鮮post-erase inventory及版面資格 | target_raid_config設定→核對→manual clean：metadata step＋raid.create_configuration（限定profile） | manageable＋新raid_config身分／容量／層級正確 | 寫分區／metadata；同步未必完成；不因RAID成功便標OSready |
| OP-06 `node_provide` 可供部署 | manageable；預期存儲／資格／資料世代gate；auto-clean模式已審核 | provide；可能cleaning／clean wait | available，沒有pending／maintenance；背景cleaning的實際steps被追蹤 | 若automated_clean未知、true且steps未核准，阻擋；不能默默擦掉剛建的RAID |
| OP-07 `vif_bind` 綁定OS網路 | available；正確Neutron project/port與MAC；平台首版固定門檻 | vif list/show核對後attach；不改provision state | VIF關聯＋network/IP/MAC吻合 | 404先核對scope，不自動重建port；不任意detach租戶資源 |
| OP-08 `os_deploy` 安裝OS | available；G-09；無工作負載；寫入核准 | deploy；deploying／wait call-back；內部電源行為profile可見 | Ironic active、流程成功；job依recipe進G-10驗收 | deploy failed保留phase證據；image written＋boot failed≠整體成功 |
| OP-09 `os_reinstall` 重裝OS | active；或deploy failed經G-11確認。排空、graceful停機、存儲影響核准 | rebuild；deploying／wait call-back | active＋新recipe/image身分＋G-10；資料卷保留僅已驗證profile可承諾 | 可能覆寫磁碟；不可拿來只修failed狀態或只補開機 |
| OP-10 `deployment_release` 釋放部署 | active／deploy failed（經G-11）；停止／排空與供應模式所有權已確認 | undeploy；deleting，若自動clean可再cleaning | available＋VIF／resource teardown證據；**不是erase證據** | error／clean failed，保留資源對帳；回收／轉租戶仍需erase gate |
| OP-11 `power_on` 開機 | 外部hardware idle；已授權boot目的；off或恢復分支G-11；沒有sanitize/firmware/轉態 | node power on；與provision state獨立 | 當次BMC/Ironic power on對帳；OSready另測 | 逾時對帳，不用再次deploy代替；不把On當OS已開完 |
| OP-12 `power_off_graceful` 正常關機 | 受控穩定狀態／恢復分支；workload同意、power flags核對；硬體操作idle | node power off --soft；已核對adapter要求GracefulShutdown | power off且無pending；若要求OS收尾，需boot/shutdown證據 | 超時不升級ForceOff；BMC自身timeout政策需资格驗證 |
| OP-13 `reboot_graceful` 正常重開 | active且OS可正常操作、無hardware mutation；已停止影響工作負載 | node reboot --soft；GracefulRestart請求 | reboot發生＋power恢復＋OS驗收；不是只看一直On | 未發生／不明進對帳；不改成硬reset |
| OP-14 `power_force` 強制關機／reset | 明確緊急恢復plan＋新核准；確認無sanitize/firmware等不可中斷操作 | 限定driver force power/reset action；不是任意Redfish代理 | 動作結果、影響範圍與後續基本驗證 | P0受限operator操作；沒有自動fallback；不可當正常關機 |
| OP-15 `failure_reconcile` 故障對帳 | 任務未知／failure／外部drift | 原則只GET＋保存logs／job evidence；raw state不強改 | 得出running/completed/failed/unknown及恢復建議 | 不明時保留fence；資料不足不能以操作者按確認就宣稱成功 |
| OP-16 `maintenance_set` 設維護 | 已核對狀態、上游maintenance副作用及其他排程器影響；未知erase時不可泛用此操作 | node maintenance set；依profile可能pause/abort流程，不能視為平台quarantine | maintenance flag/reason＋actor/audit | 未驗證profile則禁止；不代表硬體已停止，不可藉此插入電源操作 |
| OP-17 `maintenance_clear` 解除維護 | 原因已處理，G-11；沒有仍在執行的hardware命令 | node maintenance unset；依恢復plan先後處理state | flag cleared且故障根因有證據；不自動變available/active | 不因clean failed顯示錯誤就自動清maintenance |
| OP-18 `failure_manage` 回到可管理 | clean failed／inspect failed；核准的G-11恢復plan；不確定背景erase時禁止 | manage；失敗分支回manageable | manageable＋保留原錯誤／證據；再次操作需新plan | 沒有磁碟恢復／擦除完成含義；deploy failed不得走此路 |
| OP-19 `acceptance_check` 基本驗收 | 本次OS已boot；trusted host binding、qualified受限SSH collector、frozen Acceptance/TimeoutProfile | SSH pull固定AX-01至AX-12；phone-home僅訊號；不改Ironicstate | check pass/fail/unknown/stale/not_applicable＋artifact；mandatory全pass才導出readiness | 登錄／信任／collector／世代不足則unknown；不rootfallback、不關安全機制通過；詳見Runtime契約 |

本機 OP-05 的metadata step只在新擦除已驗收的磁碟上使用，不能當任意RAID修復／資料保留操作。`size_gb=MAX` 的目標語意與 `target_raid_config`／`raid_config`區分可參照[RAID文件](https://docs.openstack.org/ironic/2025.1/admin/raid.html)；本機雙MAX與1GiB EFI依賴已核對的私有IPA。

手動clean需manageable，完成回manageable；步骤按指定順序執行，後面的失敗不回復之前已寫入／已擦除內容。[Manual cleaning](https://docs.openstack.org/ironic/2025.1/admin/cleaning.html#manual-cleaning)。

### 3.3 首版暫不啟用的操作

| 功能 | 理由／啟用條件 |
| --- | --- |
| adopt已有OS | 需manageable與接管资格；不是將deploy failed無損改active的捷徑 |
| rescue/unrescue/service診斷 | Ironic狀態可能存在，但現用driver／ramdisk／客户數据保護未驗證；不可自動替換成undeploy/clean |
| BIOS／firmware flash | 需獨立vendor profile、不可中斷與電源域設計；當前唯讀 |
| 指定NIC BootNext | 待BMC／BIOS實作、adapter與實機驗收；只讀顯示需求／能力 |
| 任意RAID delete | delete會破壞分區；首版只作已核准native_erase子step，不提供無上下文按鈕 |
| 任意clean steps／passthru／NMI | 高風險逃逸入口；首版不提供通用執行器 |

## 4. 平台 Job state machine

`Plan` 先有draft／frozen／expired／superseded等版本狀態；Job是一個具體執行意圖，不是Plan草稿。只在同一plan digest下推進，下述status不宣稱外部硬體已遵循平台。

| Job state | 進入條件 | 允许的下一狀態／操作 | 鎖與硬體含義 |
| --- | --- | --- | --- |
| awaiting_approval | 已建立job意圖但批准不足 | queued；或cancelled／blocked（expired/change） | 可記reservation但不送mutation；不把等待批准長期當硬體已鎖住 |
| queued | 有效批准、等待control domain | preflight；cancelled；blocked（批准過期） | 尚未提交外部mutation；取消只撤尚未dispatch的intent |
| preflight | 取得durable fence，重驗所有gate | running；blocked；cancelled（確認未dispatch） | 不可單靠前端eligibility跳過；先durable submission intent再mutation |
| running | 一個或多個step已提交，觀察／驗收中 | succeeded／failed；reconciling；awaiting_operator | 可以有substep等待approval；不可reset／重送未知操作 |
| reconciling | 回應遺失、逾時、worker恢復、外部drift | running（同一外部執行繼續觀察）／succeeded／failed／awaiting_operator | 只查可信狀態／logs／report；不重送；fence保留 |
| awaiting_operator | 無法安全推論／需要新plan或恢復授權 | reconciling；或證據充分後failed | 停後續mutation；未知background未解除就不能release lock |
| blocked | 提交前gate不符，且已證明無外部mutation | 終態；另建新plan/job | 不冒充operation failure；可釋放無外部工作之fence |
| succeeded | 該operation所有必要成功證據通過 | 終態；可衍生下一個job | 不代表所有life cycle或進階health均成功；保存immutable結果 |
| failed | 操作已明確失敗，有phase／evidence | 終態；另建linked recovery job | 是否可釋放fence另判；硬體仍running/unknown則繼續隔離 |
| cancelled | 未dispatch的工作已撤，或支援的停止已被確認安全完成 | 終態 | 硬體不可中斷step不能被取消；已做完的磁碟操作不回滚 |

### 4.1 Job與step結果

每個step保留 `not_started / running / succeeded / failed / unknown / skipped`。必要的安全step不可skip；有意跳過optional step也要保存原因。

若使用者要求停止後續：設定 `stop_after_current_step=true`，將尚未開始steps記為 `status=skipped, reason=skipped_by_request`。當前sanitize照常完成並收證據；整個workflow結果不是succeeded，也不能說磁碟操作被撤銷。若停止已實際安全完成且所有已執行步驟結果已知，父job可cancelled；否則awaiting_operator／reconciling。

### 4.2 互斥與對帳

- durable fence獨立於worker heartbeat lease；worker消失或lease過期不自動把node當空閒。
- DB job與OpenStack提交不是原子：記intent／內容digest／correlation後提交一次。若crash發生在「送出後、存回應前」，新worker只對帳。
- Idempotency-Key重用且payload相同返回原job；同key不同payload拒絕。跨scope不能看到別人的job。
- 不允許以node.last_error變null當原失敗消失；另一次power action可能改變last_error，原job evidence仍保留。
- 主機直接CLI/BMC被操作時，保留raw event，更新drift；排程器沒有安全上游gate就不能假裝平台lock強制了所有外部入口。
- 新plan可引用已成功步驟，但必須證明沒有新的寫入／身份改變，不能僅把原步骤狀態複製過去。

首版單一mutation dispatcher持變更憑證；DB epoch不具上游fencing效力。未知sender未證明不能再送之前，不自動接手dispatch／釋放fence，即使目前hardware idle。完整[架構契約](ARCHITECTURE.md)是G-03/G-11的P0門檻。

### 4.3 計時、觀測與執行授權

每step保存TimeoutProfile digest、start證據、DB UTC deadline與expiry action；restart/heartbeat/成功GET不延長execution期限。回應逾時或deadline到期進對帳，nativeerase與resync不中止；reconcile預算到期轉awaiting_operator，fence仍保留。Timeout表與orderedclean授權界線見[Runtime契約](RUNTIME-CONTRACTS.md)第3節。

每次控制轉移／提交／對帳保存durable structured event；metrics／告警只反映症狀，不能解除fence或當完成證據。首版完整觀測、AX檢查與IPA相容性契約見[Runtime contracts](RUNTIME-CONTRACTS.md)；覆蓋見[追溯矩陣](TRACEABILITY.md)。

## 5. 典型流程轉移與每階段停點

### 5.1 完整擦除再部署

| 階段 | 起點→終點 | 下一步之前必須成立 |
| --- | --- | --- |
| 排空／停機 | OS運行→已授權停止且電源off | workload排空證據、graceful結果、無未知背景操作 |
| 釋放部署 | active→available | undeploy完成；auto-clean若有被追蹤；資料未因此宣稱安全擦除 |
| 進入管理 | available→manageable | no concurrent scheduler／pending transition |
| 唯讀盤點 | manageable→manageable（經cleaning或inspecting） | 新報告、runtime／disk身份／能力吻合、需要時重新批准 |
| native erase | manageable→manageable（經cleaning） | 全部當次逐碟完成證據＋可信流程成功 |
| post-erase inspection | manageable→manageable | 新鮮擦除後snapshot，舊inventory不可改日期重用 |
| RAID build | manageable→manageable（經cleaning） | 新raid_config符合目標；volume同步另追蹤 |
| provide／VIF | manageable→available | auto-clean不額外破壞版面；正確project/IP/MAC/VIF |
| deploy | available→active | 固定映像與ConfigDrive；流程成功；需要的boot能力成立 |
| OS驗收 | Ironic保持active | 基本checks通過、RAID同步／存儲門檻；人工介入另行記錄，不冒充零介入成功；derived readiness成立 |

每個階段可以是獨立job，或由父workflow持續持有fence。任何gate失敗停止後續；第一次核准不能隱含核准變動的磁碟與runtime。

### 5.2 已寫映像，最後power-on失敗

1. 原deployment job保留failed／boot_instance失敗，以及Ironic `deploy failed`。
2. 只讀核對當次 image write、bootloader、目標volume、recipe/run身分完成；不能把以前的成功log當本次證據。
3. 對帳確認無sanitize／firmware／其他hardware命令，建立 `power_on` 恢復plan與授權。
4. 開機並驗收OS；若Ironic仍deploy failed，UI顯示「OS可運行，管理狀態仍待恢復」。
5. 不自動rebuild、不直接改provision_state、不由deploy failed直接manage/adopt。恢復管理需要另定有副作用的合法路徑與審核。
6. 恢復job與原job關聯；原失敗紀錄不被改成成功。尚未解決的管理分歧阻擋workload_ready。

### 5.3 clean failed／partial erase

收集本次conductor／IPA／每碟結果→判斷背景命令是否仍執行→保留現況與fence→核對root cause／qualification差異→建立新恢復plan。只有確認hardware idle後才能manage／maintenance_clear；兩者不是erase重試或安全完成證明。

kernel殘留partition views時，不由UI發出泛用 wipefs／blockdev去「修掉」。由已審核IPA在完整身分與無簽章／holders等門檻成立後執行限定刷新；資格hash變化重新盤點／批准。

## 6. API error reason codes（平台提議）

| Code | 顯示與處理 |
| --- | --- |
| IDENTITY_MISMATCH | asset/node/system/disk不一致，阻擋；不能依名稱猜回 |
| STATE_NOT_ALLOWED | 顯示raw現在state、所需合法state與受控轉移，不強改狀態 |
| NODE_BUSY / DOMAIN_BUSY | 已有job或共享控制域操作；顯示可讀job ref，不洩漏其他scope內容 |
| WORKLOAD_NOT_DRAINED | allocations仍存在或排空未證明，禁止實體操作 |
| APPROVAL_REQUIRED / APPROVAL_EXPIRED / PLAN_CHANGED | 新plan重新批准；不自動更新approval內容 |
| INVENTORY_STALE / QUALIFICATION_CHANGED | 重新唯讀盤點／資格review；不把新hash自動視為合格 |
| UNQUALIFIED_MEDIA / MEDIA_NOT_IDLE | 能力不符、mounted/swap/holders或背景erase，不能native erase |
| ERASE_EVIDENCE_INCOMPLETE | 有缺碟／partial／unknown，禁止RAIDbuild與釋放資格 |
| CAPABILITY_UNVERIFIED / CAPABILITY_UNSUPPORTED | 已知不支援或待驗證分開，不返回可按操作 |
| RESOURCE_SCOPE_UNVERIFIED | Neutron/Glance scope/project/endpoint需核對，無mutation |
| SUBMISSION_OUTCOME_UNKNOWN | 進reconciling，禁止重送原mutation |
| BOOT_FAILED_AFTER_WRITE | 保存write已完成證據，提供核准的補開機恢復plan |
| OS_ACCEPTANCE_FAILED / OS_OBSERVATION_UNKNOWN | 不等於Ironic失败，分開顯示；禁止標workload_ready |
| STORAGE_SYNC_PENDING | 驗收等待或明確隔離policy，不冒充同步完成 |
| EXTERNAL_STATE_DRIFT | 顯示外部變動，停後續mutation、保留fence待對帳 |
| CLOCK_UNCERTAIN | 平台/DB時鐘跳變或計時可信度不足；禁止新mutation，保留既有deadline與fence待對帳 |
| DEADLINE_EXCEEDED | 平台觀察budget到期；保存timer/profile/start證據，依Runtime轉對帳，不宣稱hardware已停止 |

HTTP輸送語意與domain reason分開：例如202=接受排程、409=衝突、403=未授權、422=plan/gate不符；選定後寫入正式OpenAPI。上游404與平台reason不能混成「port一定不存在」。

## 7. 電源與取消的特殊約束

`power off --soft`／`reboot --soft` 是graceful請求，參照[原生CLI](https://docs.openstack.org/python-openstackclient/2024.2/cli/plugin-commands/ironic.html#baremetal-node-power-off)。現用driver映射與BMC實際執行要分開驗證。

- `power on`沒有soft variant；電源On之後另等OS與boot驗收。
- power-timeout是等待逾時，不是批准強制斷電。
- lifecycle內部teardown/reset不能由外部soft按鈕保證全部graceful；recipe需要揭露內部風險。
- `disable_power_off`只作已限定硬體的workaround設定，可能走ForceRestart，不能顯示「graceful已啟用」。變更前後與恢復條件皆記錄。
- Ironic有某些abort/undeploy路徑，不代表任何hardware step可安全中止；首版不得對未知/native erase/firmware step暴露泛用abort。
- 「stop-after-current-step」只阻止尚未提交的下一步，不終止底層已送出的sanitize。

## 8. 供協作模型共同驗收的不可變條件

1. operation_id與job_state採本文件，改名／增加合法轉移須經契約review。
2. 畫面呈現完整state vector，不用單一綠燈覆蓋分歧。
3. 所有mutation前backend gate重驗；UI disabled只是操作體驗，不是安全邊界。
4. 活躍或不明hardware operation維持fence，禁止自動電源恢復／擦除重送。
5. 原失敗、partial與人工恢復是append-only歷史，不修飾成零介入成功。
6. lab結果與量產資格分開；現有政策可用不等於已具備不可偽造的agent授權。
