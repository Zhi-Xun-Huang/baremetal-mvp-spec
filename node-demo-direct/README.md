# aidchela01 單機生命週期 Demo

目前已新增新機入庫與獨立節點切換（2026-10-22）。舊 aidchulk03 卡片不再顯示；原 aidchela01 流程保留。新 server 先開放入庫／準備／盤點，舊 Ironic 紀錄需由新按鈕核對並確認後刪除。請依 [新機操作指南](docs/NEW-NODE-ENROLLMENT.md) 操作；下列早期單機說明屬原試點範圍。

## LAN 連線測試

沒有執行中工作時先停止既有 Demo，再使用：

```powershell
pnpm dev:lan:hardware
```

啟動時會重新打包畫面，列出本機私人 IPv4 的 `http://<IP>:5373`。其他 LAN 電腦開啟網址即可載入平台資料，不需要連線碼或登入。開啟及重新整理頁面不會送出硬體操作。只看資料可使用 `pnpm dev:lan`，不啟用硬體控制。

2026-10-22 本機 Wi-Fi 位址為 `192.168.1.29`，可使用 `http://192.168.1.29:5373`；位址可能因 DHCP 改變，以每次啟動顯示為準。主機防火牆若阻擋，應只在受信任私人網路允許 TCP 5373；本功能不自動修改防火牆、不開放 TCP 5380。

LAN 模式的 5373 只提供 dist 公開檔與固定 API 轉送，不提供 server、private、.state 等內部檔案。API 仍只監聽 127.0.0.1:5380。保留固定 IP Host／Origin 白名單及 CSRF，且僅接受私人 LAN／本機連線。沒有密碼或 Cookie 驗證；可連到平台的 LAN 使用者能查看狀態、工作及 ConfigDrive。BMC 帳密相關入庫／編輯入口仍限本機使用。

HTTP 未加密，僅供受信任 LAN Demo，不得映射至 Internet。LAN 使用者在 hardware 模式下具有同一操作員權限，每個硬體操作仍須既有確認。正式對外環境需另行部署 TLS 與使用者認證。LAN 模式畫面為打包快照，修改後需重新啟動；一般 `pnpm dev`／`pnpm dev:hardware` 仍為 localhost 開發模式。

部署作業系統按鈕現依後端流程 enabled 狀態，不再強制常亮。尚未到部署階段、盤點過期、已部署或有其他工作時不能開啟部署選擇，也不會送出凍結計畫；過期時改走第 3 步重新盤點。

## 第 5 步線上編輯 ConfigDrive

機器資訊的「部署 IP」目前來自入庫設定（profile.ip），不是 ConfigDrive 的解析結果。編輯 ConfigDrive 的 network_data 或 user_data 不會同步修改這個欄位、Neutron 固定 IP 或目前已安裝的 OS。部署前請核對入庫／Neutron 與 Cloud-init 網路設定一致；若不同，OS 可能使用與畫面所列不同的位址。

完成第 4 步後，第 5 步提供「編輯 ConfigDrive」；網路準備完成後、尚未部署前也可編輯。不依賴盤點是否過期，但執行中、結果未知或已部署的流程不能修改。點開才會讀取目前版本，不在頁面啟動、輪詢、重新整理時讀取完整內容。

可編輯 JSON 的 meta_data、user_data（Cloud-init 字串）及 network_data，meta_data.uuid 保持目前節點。限制 256 KiB；只檢查 JSON／欄位與節點身分，不宣稱完成 Cloud-init 語法、套件或網路相容性驗證。修改網路資料不會同步更改 Neutron 固定 IP、provider network 或安全群組。

「儲存新版本」只建立本地不可覆寫的版本檔，保留原始 Kolla ConfigDrive，不部署、不重開機、不影響已運行的 OS。新版本跨重新整理與生命週期保留；部署計畫凍結版本 ID＋SHA256，選用另一版本後必須重新產生計畫。保存採用版本比對，不覆寫其他分頁的新修改。

單碟與 RAID 部署皆透過既有 SSH stdin 傳送已凍結版本的精確位元組，於新 deployment batch 建立 0600 檔，再沿用原有 hash／UUID／ConfigDrive 驗證及私有 FD 部署；不是只改畫面。檔案與內容不出現在一般 state、job events、intent 或計畫中，這些只保留版本摘要。原始內容只由受 CSRF／Host／Origin 保護的明確編輯端點讀取。

ConfigDrive 可能含密碼、SSH 金鑰或任意 cloud-init 命令。本地版本存於 `.state/configdrives/`，不是加密保管庫；Windows 的實際保護取決於使用者帳戶 ACL。不可將該資料夾／真實編輯畫面外送 worker 或提交到版本庫。

啟用前需在無執行中工作時重新啟動 Demo API，再重新整理畫面；不需更換 IPA。這次開發未讀取、編輯或發布真實 ConfigDrive，也未執行硬體操作。

## 盤點過期後繼續操作

第 3 步完成後仍提供「重新盤點」，部署前可重複取得新資料。過期提示會指向第 3 步，部署彈窗也提供「重新盤點（不重擦）」入口。仍須產生新計畫並確認獨佔維護窗，點入口本身不會執行。

重新盤點僅限部署前、閒置／關機／非 maintenance 的 manageable 或 available 節點。若原為 available，先轉為 manageable，核對並 detach 舊 VIF、啟動 IPA 採集，再恢復固定 IP／VIF 與 available；若原為 manageable，就留在 manageable 供原下一步繼續。不擦除、不刪除或建立 RAID、不部署 OS、不退役已在運行的作業系統。

原擦除／RAID receipt、已完成階段與歷史工作保留，只以真正新採集的盤點更新現行資料，不能單純延長舊時間戳。重新盤點失敗保留工作、不自動重試；網路復原失敗後的新重試仍保留恢復 available 的意圖。成功後需要重新準備部署計畫，不能重用先前過期的確認。

更新涉及 API 與畫面，需在沒有工作執行時重新啟動 `pnpm dev:hardware` 再刷新；不需更換 IPA。

2026-10-20 第 4／5 步 VIF 修正：所有 IPA 盤點、磁碟擦除與原生 RAID 建立／刪除清洗前，先核對並 detach 本節點的舊 VIF，不刪 Neutron port。避免 flat 清洗網路清理後留下舊參照。
第 5 步若已存在孤兒 VIF，只有 Neutron 明確回覆 port 不存在，且節點閒置／關機、實體 port 身分核對通過，才在操作者新確認的工作內解除參照，重新準備固定 IP 與 VIF；不重擦、不重組 RAID、不刪其他 port。查詢逾時、其他身分或占用衝突仍停止。
目前卡住第 5 步者，待工作停止後只需重新準備第 5 步；既有 retry 會重新盤點並保留已核對的 RAID，沒有擦除或建立 RAID 步驟。不需重新執行第 4 步，也不需更換 IPA。已送出的工作不會被熱修改；新確認文案需要重啟 Demo API 才載入。

2026-10-20 VIF MAC 檢查修正：未掛載的 Neutron port 可使用重設後的隨機 MAC。
先核對唯一固定 IP、network/subnet/project、baremetal 類型、安全設定及未被其他節點占用，
再明確 attach 至 Ironic 實體 port；回讀確認實體 MAC、固定 IP、掛載與占用狀態後才 provide。
真正的重複 IP／其他 port 使用相同實體 MAC、身分或綁定變動仍會停止，沒有自動改 MAC、刪 port 或重送。

同日新增回收 VIF 修正：完整回收在正常關機後、退役與清洗前，先核對並 detach 此節點的舊 VIF；不刪除 Neutron port。
若原回收已完成擦除、僅在網路階段失敗，步驟改顯示「只續作網路（不重擦）」。
準備計畫會唯讀核對原工作保存的 intent、失敗原因、擦除步驟、完成報告及指定兩顆磁碟的盤點，凍結證據摘要；缺檔或變更即停止，不退回完整回收。
操作者重新確認後，要求 manageable／關機／非 maintenance；重新核對證據，只做舊 VIF 參照整理、新 IPA 盤點與固定 IP／VIF／available 準備。
不再擦除、不刪除或建立 RAID、不部署 OS；原失敗紀錄保持原狀，以新工作串接，續作再失敗也不會變回重擦。
其他非網路階段的失敗仍是完整回收重試，可能再次擦除，須核對確認視窗。

這批修改包含 API 及計畫邏輯，**需要重新啟動 Demo 服務**；只更新 `remote.py` 或重新整理頁面不足。先確認沒有工作正在執行，再 Ctrl+C 並重新執行 `pnpm dev:hardware`。不需更換 IPA。不修改已在執行中的工作或直接重寫資料庫狀態。

這是獨立於原 M1 模擬平台的實機試點：三個分頁，操作固定一台節點、兩顆 NVMe；資產資訊另包含已調走的 aidchulk03 歷史紀錄。不是通用或量產平台。

## 開啟

在本資料夾使用 Node 24.19.x 與既有 pnpm：

```powershell
pnpm dev
```

開啟 http://127.0.0.1:5373 。API 只監聽本機 5380，不占用原平台的 5173／5180。
按「重新查詢最新狀態」會經既有 SSH profile 讀取 Ironic；不會啟動 IPA 或更動節點。預設服務禁止實機控制。

「入庫建檔」只建立本平台資產紀錄，關聯已存在的 Ironic 節點；即使實機控制停用或連線狀態已過期，也可先完成入庫，不會觸發 SSH／OpenStack。其餘硬體操作仍依原條件放行。入庫保留明確確認、計畫到期與防重送；不會替操作者自動按下執行。

實際走流程時，先關閉本 Demo 的程序（Ctrl+C），由操作者啟用：

```powershell
pnpm dev:hardware
```

這只是開啟可操作模式，**不會自行執行任何硬體動作**。每一步仍須先讀回目前狀態、產生兩分鐘計畫，再確認獨佔維護窗；破壞性動作另須確認覆寫。2026-10-29 起不再要求手打確認文字，按鈕送出時由介面帶入計畫的確認碼，伺服器仍核對計畫 ID、確認碼與到期時間。請勿同時在 CLI、BMC 或其他系統操作同一節點。

不同機器可同時執行生命週期工作：送出第一台的工作後，使用「操作機器」選單切換至另一台，再準備並確認該台的工作。每台保留自己的計畫、工作日誌、盤點與 ConfigDrive；同一台仍依序執行。某台結果未知時，只需核對該台，不阻擋其他機器。畫面會持續更新其他機器的執行狀態。新增入庫、刪除及修改入庫連線設定等行政變更仍需等待工作結束。這項變更不需要更換 IPA；需在目前工作結束後重啟 Demo 服務才會套用。

2026-10-29 硬體摘要：GPU 優先顯示驅動或盤點中的型號，其次使用本地完整 `pci.ids` 快照對照，未知型號保留 ID；不再依賴固定幾款 GPU 的清單。GPU 逐張換行，機器資訊另顯示實際取得的序號，缺少資料或回報 `N/A` 時顯示「未取得」，不從 PCI 位址／GPU UUID 推測序號。記憶體四捨五入為整數 GiB。BMC 管理 IP 與部署 IP／PXE MAC 分開；依使用者要求移除 BMC MAC 及其額外查詢。硬體來源區塊、首頁儲存模式與指定 RAID 後綴從畫面移除；原始報告、證據及驗收條件保留。

Demo 可直接用現有報告的 PCI ID 顯示名稱，不需要為此重做擦除／部署。新版通用 IPA 另嵌入更新後 `pci.ids` 與 `lspci` 型號採集，沒有加入 NVIDIA 驅動或 CUDA；原 kernel、storage 0.3.5、RAID 目標綁定及 verbose 行為保留。建置／發布結果詳見本批 `outputs/gpu-inventory-ipa-20261029/` 的候選與收據。這是新名稱候選發布，不會自行切換節點或啟動盤點；新的報告欄位須實際採用新版 IPA 後取得。

採用版本為 r3（修正型號未知仍標完整、lspci 失敗無紀錄、nvidia-smi `N/A` 當序號，並加入 `/usr/sbin`、`/sbin` 固定 lspci 路徑）：Glance 私有映像 `ironic-deploy-ramdisk-ubuntu-24.04-inventory-gpu-v035-20261029-r3`（`7689e29b-f303-40f6-9ccf-da027ecaf7c6`，SHA256 `090340cc…0ac9`），kernel 沿用 `abd94f54`。r2（`749727c5`）保留作紀錄，不採用。

### 全節點共用 IPA 基準（2026-10-29）

依使用者要求，所有節點（試點 aidchela01、已入庫節點、之後新入庫的機器）一律使用 `server/ipa-baseline.mjs` 的同一份最新 IPA，目前為上述 r3。各節點登錄時存下的 kernel／ramdisk 不再生效。節點不會在重啟 Demo 時被改寫，只會在下一個經操作者確認的工作中，核對 Glance 的 ID、狀態與 SHA-512 後才切換。節點目前若是 `previousRamdisks` 列出的舊版，會升級到最新版；其他未知的 ramdisk 一律停止，交由操作者處理。

之後發布新 ramdisk 時：以新名稱上傳，把 ID 和 SHA-512 填入 `currentIpa`，再把被取代的 ID 加到 `previousRamdisks` 最前面。重啟 Demo 後，所有機器會在各自下一個確認的工作中改用新版。

### aidchela01 可編輯入庫設定

試點 aidchela01 現在也能用「編輯入庫設定」，修改 BMC 位址、Redfish System ID、憑證驗證、開機介面、BMC 帳密與顯示名稱。修改結果存在 Demo 的 `pilotRegistration`，重啟後仍有效。部署網卡 MAC 和 OS IP 仍綁定既有 ConfigDrive 與網路設定，不開放在這裡修改。

所有節點在 available／active 狀態時，只能改 BMC 帳密、憑證驗證和顯示名稱；其他欄位要先回收才能改。已完成擦除／儲存配置的機器，也要先完成回收入池，才能變更 BMC 身分。修改後的回讀檢查，會比對節點自己修改前的 deploy kernel／ramdisk，不受全節點 IPA 基準更新影響。

## 三個分頁

介面提供繁體中文／English 切換，位於頁首語言選單，使用 Vue i18n，並保存本機瀏覽器偏好。Element Plus 的內建介面也跟隨語系；工作事件、原始證據、硬體型號／識別碼及 ConfigDrive JSON 保留原文。機器資訊中的 CPU／記憶體／GPU 卡片使用與身分卡相同的深色背景。

2026-10-29：KVM 分頁會並列目前機器的工作日誌，小視窗改為上下排列；與生命週期分頁共用相同日誌元件。工作進行中每 5 秒讀取進度，機器狀態每 30 秒自動查詢；頁面隱藏時暫停 30 秒查詢，回到可見時重新更新。手動「重新查詢最新狀態」固定在視窗右下角。這些查詢不啟動盤點、擦除、部署或電源操作。LAN 打包模式需於工作結束後重啟原服務，載入新畫面。

### 開始下一輪生命週期

本輪「退役與回收入池」成功且沒有執行中／未處理的未知工作後，流程頁上方會出現「開始新一輪生命週期」。確認彈窗後，只更新本地流程台帳，不連線 OpenStack，也不執行任何硬體動作。

入庫與資產資訊保留；本輪盤點、擦除報告、儲存 receipt、人工驗收封存到原輪次，工作日誌保留並標示輪次。新一輪不沿用舊進度或驗收，從「準備機器」重新開始，之後重新盤點，再選單碟／OS RAID1 和映像。規格預覽可保留上次盤點，但不充當新一輪操作證據。

輪次寫入 SQLite，可跨重新整理與服務重啟保留。重複點選／舊分頁不能多開一輪，舊輪次未使用的計畫也不能在新輪次執行。既有資料自動歸入第 1 輪，不清空資料庫。

這項功能包含 API 與資料庫相容遷移，更新後需在沒有工作執行時重新啟動 `pnpm dev:hardware`，再重新整理頁面；重啟本身不會開始新一輪。

- 生命週期流程：入庫 → 回到 manageable → IPA 盤點 → 擦除時選擇「不建立 RAID／建立 OS RAID1」→ 網路／available → 選擇核准 OS 映像，沿用前一步的儲存模式 → 人工開機及 RAID 驗收 → 退役、移除本流程 RAID（如有）、盤點、完整擦除並回到 available。
- KVM：切入分頁時自動載入所選機器提供的 HTTPS URL，同時提供獨立視窗、新分頁與直接連結。普通切頁保留 iframe，改選資產則清除上一台框架。aidchela01 的 BMC 實際回傳 `X-Frame-Options: DENY` 及 CSP `frame-ancestors 'none'`，因此瀏覽器會禁止內嵌；目前可用路徑是獨立視窗／分頁，不宣稱已實現頁內影像。帳密與 Redfish 相同，由操作者在 BMC 登入並確認自簽憑證；平台不代理憑證、不移除安全標頭，也不將框架 load 當成登入或連線成功。
- 機器入庫資訊：選取 aidchela01／aidchulk03 會同步切換上方整張規格／狀態／管理 IP 預覽及 KVM 來源。aidchela01 可儲存五項資產欄位；aidchulk03 尚未接入此單機操作服務，不能把它的操作錯送給 aidchela01。aidchulk03 保留 Ironic 登錄的 128 邏輯處理器、773184 MiB／755.0625 GiB、x86_64、UEFI、MAC 94:c9:b7:79:4d:ac，以及 manageable／power off、更新時間 2026-10-15。管理 IP **192.168.1.29** 只是本平台設定，未改實機；未提供其 BMC URL，不由管理 IP 猜測。

主畫面使用正式平台名稱與精簡文案，資料來源、憑證提示及資格限制收進可展開說明。僅調整呈現，未移除操作服務啟用、資料時效、獨佔維護窗、隔離或防重送門檻。

後續使用者補充 aidchulk03 的 GPU 為 **8 × NVIDIA GeForce RTX 5090**，已列入資產規格，來源明示為使用者提供，不聲稱來自 Ironic inventory 或新的實機採集。未將此補充寫入 Ironic。

2026-10-19 使用者再提供：CPU **2 × AMD EPYC 9334 32-Core Processor**；2 × 960 GB SATA（OS software RAID1）與 4 × 1.92 TB U.2 NVMe（data software RAID5）。六顆 WWN 均保留，容量以十進位 GB／TB 顯示並附 GiB／TiB。RAID 標為目標配置，不推定已建立。序號與 SSD 品牌未知，沒有臆造。aidchela01 GPU 顯示為 **1 × NVIDIA RTX PRO 6000 Blackwell**。

## 作業系統映像

2026-10-19 操作者指定四個 Glance 映像作為本 Demo 選用白名單：Rocky 10.2／Ubuntu 24.04，各自純 OS 與 driver-ready 版。清單按 UUID＋SHA512 綁定，查詢、確認計畫、執行前及遠端執行入口重新核對。排除 IPA、kernel／ramdisk、非 active、hash 變更或不相容映像。不把 Glance active 或檔名含 driver-ready 當成自動認證，也沒有改寫 Glance 全域認證標記。

在流程點選「部署作業系統」後，於同一彈窗選擇四個核准映像之一，再準備部署計畫並確認。選單不自動選第一個，重新開網頁不自動選取／執行；更換映像會使舊計畫與確認輸入失效。純 OS 不保證含 NVIDIA／DOCA 驅動，所有映像仍須各自驗收。

Ubuntu 純 OS 的 Glance `architecture` 欄位目前缺失。本 Demo 明示使用其固定 hash 白名單的 x86_64 選用設定，**不是聲稱已做映像架構檢測／實機驗收**。既有 deployment controller 的預設仍拒絕缺架構；只有此種明確、同 UUID／hash 的操作者端架構設定可填補缺值，不能覆蓋衝突架構。既有 ConfigDrive 僅包含一般 Cloud-init 身分／使用者／網路設定，沒有 apt／dnf 專屬執行命令；四個 OS 的實際開機與網路相容性仍待逐一驗收。

全機擦除會清除 **990 PRO 與 Crucial 兩顆盤**。單碟 OS 部署可明確選擇任一顆，只有所選磁碟會寫入 OS，另一顆盤仍應出現在 OS 盤點，但不應被當根磁碟或被部署寫入。擦除是此前已驗收的實驗室 NVMe Format SES=1 路徑，不等同量產資料銷毀認證。

### 指定 OS 磁碟與 RAID 成員

第 4 步選 RAID1 後，必須明確選擇兩顆成員；第 6 步除映像外還要選擇 OS 部署目標。單碟模式列出兩顆實體磁碟（型號、序號、WWN）；RAID1 模式列出此前建立的 OS RAID1 及其成員。不自動選取，也不使用不穩定的 `/dev/mdN` 作唯一識別。

選擇存入兩分鐘計畫及遠端 intent；更換選擇會作廢舊計畫。執行時核對完整實體盤點、所選 WWN／序號，以及 RAID 配置是否仍精確吻合。直接部署的指定 WWN 與排除清單會傳給既有部署 controller，不再固定為第一顆磁碟。部署不會重組 RAID，也不能把正在組陣列的成員當單碟寫入。

本 Demo 仍限已登錄試點的兩顆 NVMe、單碟或單一 OS software RAID1，不聲稱支援任意主機、多陣列或其他 RAID 等級。選 RAID 成員不會縮小全機擦除範圍。更新後需於無執行中工作時重新啟動 Demo API；無需更換 IPA。

### 這輪 RAID1＋Rocky driver-ready

在第 4 階段「磁碟擦除與 OS 儲存配置」選擇：

- `direct`：完整擦除兩顆 NVMe，不建立 RAID；後續明確選擇一顆寫入 OS，另一顆排除於 OS 部署。
- `raid1`：先完整擦除兩顆並核對報告，再指定兩顆 WWN＋serial、`agent` RAID 介面、software RAID1 MAX。沿用先前 CLI 的 `erase_devices_metadata` → `raid.create_configuration`，最後重新盤點與回讀配置。沒有 data RAID。

選項不預選，需產生計畫並確認；更換選項會使舊計畫失效。只有整段成功才保存儲存模式，建立失敗或寫入後不明會隔離，不自動重試。部署時不可另外切換模式，避免 RAID1 被錯寫成單碟。

第 6 階段選 Rocky driver-ready（目前名稱 `rocky-10.2-driver-ready-nvidia-doca-v2-20261006`）。同一流程也能選其他核准且相容的映像，沒有以 distro 名稱分支寫死 Rocky。RAID 部署沿用原生 Ironic 選取 OS 陣列，不保留舊實體根磁碟 hint，也不寫死 `/dev/md0`；設定所選映像自己的 `image_rootfs_uuid` 與 UEFI、驗證介面及 reboot workaround 後才送出。

這條 native Demo 流程與既有「預先驗證健康同步的 RAID1」deployment controller 契約分開：不虛構 md UUID、成員健康或同步 observation，也不放寬該契約／舊 custom OS RAID 候選鎖。陣列建立完成只表示 Ironic 配置回讀吻合，不表示同步／開機成功；可在 native RAID 上部署，最後必須由操作者在 OS 查驗非降級、成員、同步與重啟。RAID 模式驗收增加明確聲明及備註，不會自動勾選。

映像必須符合 [Ironic 2025.1 software RAID 要求](https://docs.openstack.org/ironic/2025.1/admin/raid.html#software-raid)：whole-disk、mdadm／initramfs RAID 支援、可辨識 root filesystem，不是任意 OS 都無條件支援。本 Demo 的四映像 root filesystem UUID 來自既有離線建置／盤點紀錄，與各自 Glance UUID＋SHA512 綁定；若 live metadata 衝突就阻擋 RAID 選用。這是已知映像的靜態相容性記錄，不是本輪實機資格。

回收 RAID 模式時，先確認仍是本流程指定的兩顆 OS 成員及單一 software RAID1，移除該陣列並回讀，再完整擦除；不對未知、額外或其他控制器的 RAID 做全域清理。沒有更換 IPA，也沒有在開發中執行任何硬體步驟。

## 結果與保護

歷史紀錄會標示日期與來源；不是這一輪已完成。啟動後或查詢過期時，必須重新取得即時狀態才可送出硬體計畫。磁碟盤點最多使用 30 分鐘，遠端執行前再次核對節點、磁碟 WWN＋序號與完整集合。

「API 接受」「Ironic active」「OS 人工驗收」分開呈現。部署前設定並用 API 1.95 讀回 `disable_power_off=true`，沿用這台機器的 reboot workaround；不是宣稱所有硬體都必須如此。

本機 SQLite 保留工作 intent、事件與人工驗收。連線中斷／服務重啟或硬體寫入後發生錯誤會保留為結果未知，不會自動重試。**不要刪除資料庫來避開鎖定**。只完成一次生命週期；回收入池後不自動開始第二輪。

### 2026-10-19 手動重新嘗試

失敗／未知工作可在相同步驟按「重新嘗試」。必須重新查詢閒置狀態、產生新計畫，
再完成維護窗與覆寫確認。不能在 queued/running、Ironic 正在轉移、
reservation 或狀態未知時重疊執行。若殘留 maintenance，會列入本次計畫效果，
只有操作者重新確認獨佔維護窗並執行時才解除。沒有全域強制解鎖或自動續跑。

新工作以 retryOf 關聯來源；來源保留原 status/result/events，僅新增 retriedBy 與審計事件。
prepare 不釋放來源；execute 交易原子建立新工作、關聯來源並消費計畫。
同一計畫不能另用 key 重跑，同 key 仍回原工作；重啟只把未完成新工作轉 unknown，
不自動續行。畫面「工作紀錄」可展開原結果與重試鏈。

確認後的重試可將 clean failed 恢復 manageable、要求正常關機，再重新盤點。
擦除重試會重新處理兩顆指定碟，包含先前成功的那顆；只有精確吻合本流程成員的 OS RAID
可移除重建，未知 RAID 仍停止。部署若已 active 不會默默重裝，需先核對交付結果。

實際執行時會核對固定 SHA512，將原 0.3.1 ramdisk 更新為已發布的 0.3.2；
只更新本地 Demo 設定或重新整理網頁不會切換節點。
新 ramdisk：bb16c0aa-f947-4f0c-a8dd-3e9b8d5c3f24。
每次 IPA 盤點與 clean JSON 都使用新 run UUID／獨立檔名，不重用失敗的 run。

IPA 設定跟進：若 ramdisk 是固定新版或已知上一版，而 deploy_kernel 為空，
確認執行時會先核對 ramdisk 與 kernel 的 Glance active／格式／固定 SHA512，
全部吻合才補齊固定 kernel 並回讀。未知非空 kernel 或未知 ramdisk 不會被覆蓋。
maintenance 使用 `baremetal node maintenance unset`，不是不支援的
`node set --no-maintenance`；只有 API 回讀為 false 才記錄「已解除」。
對應測試使用確切 CLI 參數斷言，避免通用成功替身掩蓋語法錯誤。
本批 MCP 設計審查 016d80a0ec89（claude-ubi，零改檔／零 drift）：
採納空 K／已知 R 分支、寫入前完整核對、讀回成功才記成功、確切 maintenance argv 測試。
未知 IPA／雜湊不符也不能先解除 maintenance。已完整匹配的 K/R 不重寫；
固定 hash 來自已發布收據，不採映像自我認證。主 agent 的 36 項 Python／23 項 API
合成測試通過；不把 worker 測試提案或本地通過當成實機擦除驗收。

2026-10-19 ready retry 資料流修復：成功結果必須帶回重試真正使用的新 inventory，
讓 controller 更新本地盤點；若 erase/RAID 產出更晚的 inventory，則保留更晚的結果。
失敗不回報成功、不偽造 captured_at、不放寬 30 分鐘門檻。
新增實際 main 回傳與 controller→stage 的合成回歸測試：Python 40／API 24 項通過。
已完成 ready 工作遺漏的報告可經獨立本地收據同步工具核對 node/run/digest/磁碟/MAC/
原始採集時間後恢復；不啟動 IPA，不重建網路，不寫 Ironic 或 Glance。
本批 MCP 後端資料流審查被外送授權限制擋下，未送 UbiLink、未繞過限制；由主 agent 本地完成。

MCP cowork：Claude e4e2d2c17b9a 的 App.vue 切片經主 agent 驗收後整合；
claude-ubi cd2ad00d345e 僅做授權去識別契約／合成交易設計審查。
主 agent 另外實作真實 adapter、DB、SHA 映射並本地測試；沒有把這些資料送給 worker。
契約、重啟、全域互斥、交易回滾、確認期來源繫結及歷史呈現建議已納入；
不採用隔離狀態全面禁用（與本批手動重試要求相反），仍由最新 stage.enabled 與服務端守衛放行。

Kolla receipt 位於 `/root/ironic-lifecycle/runs/demo-日期-工作UUID/`；direct 部署另保留既有 controller 的 receipt，native RAID 部署保存独立 `native-raid-deploy-plan.json`／`native-raid-request-accepted.json`。遠端依賴工具包仍用既有 `/root/ironic-lifecycle/runs/20261019-node-demo-kit-v2/`，此次未改其依賴或覆寫；新版 remote 編排程式由本機服務按次傳入，未發起任何實機作業。

服務僅供受信任操作者本機使用，不具多人認證／RBAC，不可對外綁定、透過共享 proxy 發布或交給非授權操作者。SSH 金鑰及 OpenRC 都留在既有位置；前端沒有憑證。`.state/`、`private/`、真實連線設定及硬體資料不可外送 worker。

## 驗證

```powershell
pnpm test
pnpm build
pnpm test:e2e
node scripts/check.mjs
```

前三項是本地 fake transport／攔截合成 API 測試，不執行硬體操作。最後一項只讀取實際節點狀態。Python 測試：`python -m unittest discover -s tests -p 'test_*.py' -v`。

本批沒有實際執行新一輪擦除、部署、退役、開關機，也沒有完成新一輪端到端實機驗收。須由操作者在維護窗內逐步驗收。
2026-10-22：新增「新增機器入庫」、明確節點切換及固定舊 aidchulk03 Ironic 紀錄的獨立移除確認。舊資產卡片不再顯示；aidchela01 原有流程／資料庫保留。新機目前只開放入庫、準備與初次／重複盤點，不沿用舊磁碟或 ConfigDrive；後續儲存／部署待新報告核定。詳見 [新機入庫與第一次盤點](docs/NEW-NODE-ENROLLMENT.md)。需要在沒有工作執行時重啟 Demo；本次沒有執行現場刪除或硬體操作。

