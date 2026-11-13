# W-15 — GPU 跑測（DCGM）：獨立跑測工具＋跑測映像

**狀態**：規劃草稿 v3（2026-11-03，主 agent）。只有設計與分工，尚未修改程式或建置映像；Q1 已唯讀查詢。
**範圍**：只做 `dcgmi diag`（沒有 nvfd）。
**適用**：`node-demo-direct/`（W-14 直連 API 版 Demo），開機方式固定 iPXE。
**目標硬體**：RTX 5090 ×8、RTX PRO 6000 Blackwell **Server Edition**（被動散熱，支援 vGPU／MIG）。沒有 NVSwitch。

**v2 使用者決定（2026-11-03）**
- 跑測是**獨立工具**，不加進生命週期，不編號，也不當部署門檻。
- fabric manager 先裝，但停用。
- Blackwell 卡用 **open kernel module** driver，不用 proprietary 模組。
- 評估以現有可用 driver 的 Rocky／Ubuntu 映像改成跑測映像（§3 C1）。

**v3 使用者決定（2026-11-03）**
- 基底統一用 Ubuntu（IPA 也是 Ubuntu）：Glance `ubuntu-24.04-driver-ready-nvidia-doca-v1-20261006`（`05a760b0-a5d4-4a85-9eb3-f79ee2c0cfe8`，qcow2，3,628,531,712 bytes）。開機方式用 casper／live-boot。
- 5090 在 DCGM 會略過部分測試，可以接受。

---

## 1. 目標

提供一個獨立的 GPU 健康檢查工具：用 DCGM 對整機 GPU 做壓力與健康檢查，結果存成這台機器的證據，附時間與映像版本。生命週期的進度、門檻與輪次都不受影響。

不在本包：nvfd、NCCL／多機互連測試、部署後 OS 內驗收（仍屬人工驗收）、Ansible。

## 2. 方案：獨立跑測映像，以 Ironic ramdisk deploy 開機

**不改現有 IPA。** 跑測映像（含 driver、DCGM、上傳程式）由 Ironic `ramdisk` deploy interface 當成「部署目標」開機。root 放在記憶體，不寫本機磁碟。

| | 加進 IPA | 獨立跑測映像（採用） |
|---|---|---|
| 已驗證的 IPA | 每次換 driver／DCGM 都要重建、重驗盤點與擦除 | 完全不動 |
| kernel 相容 | driver 模組跟 IPA kernel 綁死 | 沿用已配好 driver 的 kernel |
| 大小 | 每次盤點／擦除都多載入 1–2 GB | 只有跑測時載入 |
| 時間 | 長測放不進 clean step 的逾時 | 獨立 deadline |

### 使用條件（獨立工具）

- **可執行**：節點 available、單一 VIF、關機、閒置、無 maintenance、沒有部署，也沒有執行中的 job，也就是第 5 步完成後、第 6 步部署前的狀態，或回收入池後的狀態。
- **不可執行**：已部署（active）或在其他狀態，按鈕停用並說明原因。入庫盤點中（manageable、沒有 VIF）的新機器先不支援（見 §6）。
- 跑完回到原本的 available 狀態，deploy interface 改回 `direct`，生命週期進度不變。
- 跑測結果不擋任何步驟。卡片上顯示最近一次結果，以及它是在哪一次盤點之後跑的。

### 一次跑測的流程（單一 job）

1. 核對使用條件 → 寫入意圖紀錄 → 設 `deploy_interface=ramdisk`，`instance_info` 帶跑測映像的 kernel／initrd 與 `ramdisk_kernel_arguments` → 讀回確認。
2. `deploy` → 等 Ironic `active`（ramdisk deploy 開機後即 active）。
3. 映像內：載入 open driver → 啟動 `nv-hostengine` → 收集基準 → `dcgmi diag -r <level> -j` → 收集事後狀態 → 分段上傳報告。
4. Demo 等到 `completed` 報告或 deadline。
5. 收尾：`undeploy`（`automated_clean` 為 False，不會清洗）→ 等 `available`、關機 → 改回 `direct`、清掉 `instance_info` → 讀回確認。
6. 依報告判定通過／警告／不通過，寫入證據。

**逾時沒收到報告**：job 記為 `unknown`，節點保留在 ramdisk 開機狀態，方便從 KVM 查看。不自動收尾、不重跑。另提供「結束跑測」動作（只做第 5 步），由操作者確認後執行。在收尾前，生命週期各步驟既有的 `DIRECT_INTERFACE_REQUIRED` 檢查會擋住這台機器，不會誤部署或誤擦除。

## 3. 介面契約

### C1 跑測映像（以現有可用 driver 的映像改造）

**做法**：從現有已驗證能驅動這些卡的 Rocky 或 Ubuntu 磁碟映像，取出 rootfs，改成 live 開機。kernel 與 open driver 原本就配好且驗證過，不必自己重新建置 driver。

1. **取出**：qcow2 → rootfs（`qemu-nbd` 或 `virt-tar-out`，唯讀掛載）。紀錄來源映像 ID、sha512、kernel 版本、driver 版本，以及是否確實為 open 模組（`modinfo nvidia` 的 license 為 `Dual MIT/GPL`）。
2. **精簡**：移除 CUDA toolkit／開發套件（DCGM 只需要 driver 使用者空間函式庫）、cloud-init、SSH server、可登入帳號、mkfs／wipefs／sgdisk／mdadm／lvm 等磁碟寫入工具；停用 swap、LVM／md 自動啟用與自動掛載。
3. **加入**：`datacenter-gpu-manager-4`（依 driver 的 CUDA 主版本選 `-cuda12`／`-cuda13`）；與 driver **同版號**的 `nvidia-fabricmanager`，裝好但 `systemctl disable`、`mask`；跑測執行腳本與上傳器（沿用 W-14 C3 上傳器邏輯）。
4. **開機方式**（兩案，WP-1 實測後擇一）：
   - **A（優先）**：小 initrd 搭配 HTTP 抓 squashfs。Rocky 用 dracut `dmsquash-live`／`livenet`（`root=live:http://…`），Ubuntu 用 casper／live-boot `fetch=`。squashfs 由 Demo 提供（佈建網路已能連到 Demo 的報告接收端），initrd 開機時核對 sha256，不符就停止並上傳 `IMAGE_HASH_MISMATCH`。
   - **B**：rootfs 全部包進單一大 initrd。不需要另外的 HTTP 來源，但 2 GiB 以上的 initrd 在 UEFI iPXE 上可能載入失敗，conductor 映像快取也要放得下。
5. **kernel 參數**：`aidc.report_endpoint`、`aidc.report_token`、`aidc.run_id`、`aidc.node_uuid`、`aidc.level`（1–4）；方案 A 另加 squashfs URL 與 sha256。網路用 DHCP（同一 VIF／MAC，取得同一固定 IP）。
6. **版本**：映像名稱帶版本與日期；Glance 記 sha512 與來源映像、driver、DCGM 版本屬性。Demo 只接受設定檔核准的映像 ID＋sha512。

**基底（v3 定案）**：Ubuntu 24.04 driver-ready 映像。DOCA 使用者空間套件跟跑測無關，取出時一併移除以縮小 squashfs；kernel 內建的 mlx 網卡驅動保留，供開機時網路使用。

### C2 測試內容與判定

| 項目 | 內容 | 判定 |
|---|---|---|
| 盤點對照 | `nvidia-smi -q -x` 的 GPU 數量、型號、序號、PCI 位址、VBIOS | 與最近一次盤點不一致 → 不通過 |
| driver | 確認載入的是 open 模組，版本與映像紀錄一致 | 不一致 → 不通過（`DRIVER_MISMATCH`） |
| 基準狀態 | ECC 計數、row remap、PCIe link 代數與寬度、溫度、功耗上限、dmesg Xid | 跑測前已有不可修正錯誤 → 不通過 |
| DCGM diag | `dcgmi diag -r <level> -j`，所有 GPU 一起測 | Fail → 不通過；Warn → 警告；Skip／不支援照實記錄並列在結果中（5090 預期會有，使用者接受），不影響判定 |
| 事後狀態 | 再收集一次基準 | 新增不可修正 ECC、新增 Xid、PCIe 降速 → 不通過 |

ECC：GeForce 5090 沒有 ECC 時記為「不適用」，不判定失敗。PRO 6000 Server Edition 有 ECC，照規則判定。MIG／vGPU 模式：跑測前讀取並記錄 MIG 狀態；若 MIG 已開啟，報告 `MIG_ENABLED` 並停止，不在跑測中切換。

**等級與初始 deadline**（從 deploy 送出起算，含開機；首次實測後校正）：1 級 20 分鐘、2 級 45 分鐘、3 級 2.5 小時、4 級 6 小時。預設 2 級；3、4 級在計畫視窗中另外標示時間。

### C3 報告通道（沿用 W-14 3b）

- `REPORT_KINDS` 新增 `burnin`。checkpoint 依序為 `booted` → `baseline` → `diag_running` → `completed`，或 `failed` 帶原因碼（`DRIVER_LOAD_FAILED`、`HOSTENGINE_START_FAILED`、`GPU_COUNT_MISMATCH`、`IMAGE_HASH_MISMATCH`、`DIAG_UNSUPPORTED`）。
- token 綁定 node／run／kind，只存 SHA-256，有效期為 deadline 加 30 分鐘。token 會出現在 `instance_info`，所以只能用來上傳本次報告。
- 報告有 schema 版本，含原始 `dcgmi` JSON（超過 512 KiB 時保留摘要和 sha256）。

### C4 Demo 介面

- 機器卡片上另開「GPU 跑測」工具區，跟 KVM 等工具放在一起，不在生命週期步驟列表裡。
- 計畫視窗列出：會開機、會暫時切換 deploy interface 並在結束後改回、不寫磁碟、不清洗、不影響生命週期進度；選等級並顯示預估時間。
- 執行中顯示 checkpoint 進度；結束後顯示判定、每張卡的結果、警告，以及報告下載。
- 歷史保留每一次跑測。

## 4. 前置研究與檢查

| # | 內容 | 方法 |
|---|---|---|
| R1 | **DCGM 4 是否支援 RTX 5090（GeForce）與 RTX PRO 6000 的 diag**，哪些測試會 skip。DCGM 官方支援清單以資料中心卡為主，GeForce 很可能只支援部分。這一項決定 5090 機器能做到什麼程度。 | 先查 DCGM release notes 與支援清單，再到實機跑 1 級確認 |
| R2 | 現有 Rocky／Ubuntu 映像的 kernel、driver 版本、是否為 open 模組；CUDA 主版本 | 本機唯讀檢查映像（需要先從 Glance 取得副本，執行前確認） |
| R3 | ~~RTX PRO 6000 版本~~ **已確認：Server Edition**（使用者 2026-11-03） | — |
| Q1 | ~~Ironic 是否已啟用 `ramdisk` deploy interface~~ **已確認（2026-11-03 唯讀查詢）**：`redfish` driver `enabled_deploy_interfaces=[direct, ramdisk]`，預設 `direct`；boot 預設 `ipxe`；network `flat`。不需要改 kolla。driver get 要 system scope，只有 onboard 身分能讀 | — |
| Q2 | iPXE＋ramdisk deploy 在 Ironic 2025.1 接受的 `instance_info` 欄位 | 官方文件；首次試跑確認 |
| Q3 | daily 身分能否設定 `deploy_interface`、`instance_info` | 首次試跑讀回 |

## 5. 工作包

| 工作包 | 內容 | 修改範圍 | 驗收條件 | 執行者 |
|---|---|---|---|---|
| **WP-1 跑測映像** | 映像改造腳本（取出、精簡、加 DCGM／FM、live 開機）、執行腳本、上傳器 | 新增 `burnin-kit/` | WSL 能重現建置；成品內找不到禁止工具，FM 為 masked，driver 為 open 模組；執行腳本用假的 `dcgmi`／`nvidia-smi` 跑合成測試，涵蓋 Pass／Warn／Fail／不支援、driver 載入失敗、hash 不符、上傳失敗 | 主 agent 本地 |
| **WP-2 判定與報告** | 報告 schema、判定純函式、`burnin` kind 接收 | `burnin-kit/` 判定模組、`node-demo-direct/server/ipa_reports.mjs`、測試 | 合成報告覆蓋 C2 每一列；錯 node／run、過期、重放都被拒絕 | 本地 worker |
| **WP-3 Demo 工具** | worker job（設定、deploy、等報告、收尾、讀回）、`unknown` 與「結束跑測」、squashfs 提供端點、UI 工具區 | `node-demo-direct/server/`、`ui/`、`contracts/`、測試 | FakeOpenStack 測試：每一步之後中斷都得到正確的 `unknown` 或繼續等待，**不重送 deploy**；跑完生命週期狀態與輪次不變；沒收尾的節點會被生命週期步驟擋下；Playwright 涵蓋計畫、進度、通過、不通過、逾時 | 本地 worker |
| **審查** | 獨立審查 WP-1～3 | 只讀 | 審查報告 | 依 §6 決定 |

依賴順序：R1–R3、Q1 → 選定基底映像與開機方案 → WP-1／2／3 平行 → 整合 → 上傳映像 → 指定節點試跑（需要當次授權）。

## 6. 待使用者決定或授權

1. ~~基底映像~~ 已定 Ubuntu 24.04 driver-ready。R2 需要從 Glance 下載 3.4 GiB 副本到本機（WSL）做唯讀檢查，待確認。
2. 入庫盤點中的新機器是否也要能跑測。要的話，需要先 provide 並掛 VIF，會碰到入庫隔離規則，另外設計。
3. 預設等級（建議 2 級）。
4. 跑測映像與 squashfs 是新類型產物，確認是否適用既有「以新名稱上傳 Glance」的授權。
5. 實機試跑會開機並對 GPU 長時間加壓，需要指定節點並當次授權。
6. ~~Q1~~ 已啟用，不需要改 kolla。
7. ~~外部 worker~~ 已定：使用者 2026-11-03 同意視情況用 herdr 派工（AGENTS.md W-15 條目，§8）。
8. 建置環境需要 root：(a) 允許主 agent 以 `wsl -u root` 只在 `~/aidc-burnin/` 內執行建置，或 (b) 使用者自行安裝 qemu-utils／live-boot 等並提供 sudo，或 (c) 啟動 Docker Desktop 在容器內建置。

## 7. 實作契約（2026-11-03 主 agent 定稿，T15～T17 依此實作）

### I1 映像內執行程式（`burnin-kit/aidc_burnin/`，WP-1）

- 進入點 `python3 -m aidc_burnin.runner`，由 systemd unit 開機後執行一次。只用 Python 3.12 標準函式庫。
- 參數只從 `/proc/cmdline` 讀：`aidc.report_endpoint`、`aidc.report_token`、`aidc.run_id`、`aidc.node_uuid`、`aidc.level`（1–4）。缺任何一個 → 不跑測、不上傳，只在 console 顯示 `BURNIN_ARGS_MISSING`。token 不得寫進 console、日誌或報告。
- 外部指令全部透過可注入的 `Commands` 介面（測試用假實作）：`nvidia-smi -q -x`、`nvidia-smi --query-gpu=... --format=csv,noheader`、`modinfo nvidia`、`dcgmi --version`、`nv-hostengine`（啟動／停止）、`dcgmi diag -r <level> -j`、`dmesg`（取 `NVRM: Xid` 行）。每個指令都要有逾時；`dcgmi diag` 的逾時 = 該等級 deadline 減 15 分鐘。
- 順序：`booted`（只放映像與 driver 資訊）→ 載入檢查（driver 是 open 模組，`modinfo` license 為 `Dual MIT/GPL`）→ `baseline` → `diag_running` → `dcgmi diag` → 事後收集 → `completed`。任何一步失敗 → `failed` 帶原因碼，停止。
- MIG 已開啟的 GPU → `failed`，原因 `MIG_ENABLED`，不跑 diag、不切換 MIG。
- 跑完不關機，console 顯示結果摘要；由 Demo 收尾。

### I2 上傳（沿用 W-14 C3）

`POST {endpoint}/ipa-reports/v1/{node_uuid}/{run_id}/burnin`，body 為 I3 報告 JSON（UTF-8，≤ 512 KiB），header `Content-Type: application/json`、`X-AIDC-Report-SHA256`、`Authorization: Bearer <token>`。只在網路錯誤或 5xx 時重試：首次之後最多再重試 3 次（共 4 次嘗試），間隔 5／15／45 秒（2026-11-03 定案，依 T15 實作）；4xx 不重試，在 console 顯示 HTTP 狀態。上傳失敗不改變後續流程（`completed` 仍嘗試上傳）。

### I3 報告 schema `aidc-burnin-report/v1`

```json
{
  "schema": "aidc-burnin-report/v1",
  "node_uuid": "…", "run_id": "…", "seq": 3, "checkpoint": "booted|baseline|diag_running|completed|failed",
  "generated_at": "2026-11-03T08:00:00Z", "level": 2,
  "image": {"name": "…", "version": "…"},
  "driver": {"version": "580.xx", "open_module": true, "license": "Dual MIT/GPL", "cuda_version": "13.0"},
  "dcgm": {"version": "4.x.y"},
  "gpus": [{"index": 0, "pci_bus_id": "00000000:1B:00.0", "name": "…", "serial": "…", "uuid": "GPU-…", "vbios": "…",
            "ecc_mode": "enabled|disabled|unsupported", "mig_mode": "enabled|disabled|unsupported",
            "baseline": {"ecc_uncorrected_volatile": 0, "ecc_uncorrected_aggregate": 0, "remap_failure": false,
                         "pcie_gen": 5, "pcie_width": 16, "pcie_gen_max": 5, "pcie_width_max": 16, "temp_c": 35, "power_limit_w": 600},
            "after": { "…同 baseline，completed 才有": null }}],
  "xid": {"baseline": [{"gpu_pci": "…", "xid": 79, "line": "…"}], "after": []},
  "diag": {"exit_code": 0, "raw_sha256": "…", "raw": "<dcgmi -j 原文；過大時為 null>", "raw_truncated": false,
           "results": [{"test": "…", "gpu_index": 0, "status": "pass|warn|fail|skip|not_supported", "info": "…"}]},
  "failure": {"reason": "DRIVER_LOAD_FAILED", "detail": "≤200 字"},
  "timings": {"booted_at": "…", "diag_started_at": "…", "diag_finished_at": "…"}
}
```

- 每個 checkpoint 是完整快照；`seq` 嚴格遞增。不適用的欄位用 `null`；ECC 不支援時 ECC 計數為 `null`。
- `diag.results` 由 `dcgmi -j` 正規化而來；DCGM 4 實際 JSON 格式要等第一次實機確認，所以正規化程式要獨立成一個模組；遇到不認得的結構時，`results` 留空並帶 `failure.reason=DIAG_OUTPUT_UNPARSED`，原文仍放在 `raw`。
- 原因碼：`BURNIN_ARGS_MISSING`、`DRIVER_LOAD_FAILED`、`DRIVER_NOT_OPEN_MODULE`、`DRIVER_MISMATCH`（v3.1 補，T17 高 1）、`GPU_COUNT_MISMATCH`、`DIAG_UNSUPPORTED`、`HOSTENGINE_START_FAILED`、`MIG_ENABLED`、`DIAG_TIMEOUT`、`DIAG_OUTPUT_UNPARSED`、`IMAGE_HASH_MISMATCH`、`INTERNAL_ERROR`。

### I4 Demo 端

- **接收驗證**（`node-demo-direct/server/burnin_schema.mjs`，`validate('burnin', report)`）：結構、型別、列舉值、`seq` 為正整數、`node_uuid`／`run_id` 與 URL 一致的檢查沿用接收端。不合格回傳錯誤字串。
- **判定**（`node-demo-direct/server/burnin_verdict.py`，純函式）：`judge(report, expected_gpus) -> {verdict: pass|warn|fail|incomplete, reasons: [code], gpus: [...], skipped: [{test, gpu_index}]}`。
  - `expected_gpus` 為最近一次盤點的 `[{pci_bus_id, serial, name}]`。
  - 規則照 C2；`checkpoint` 不是 `completed` → `incomplete`（`failed` 時另帶原因碼）。
  - 判定原因碼：`GPU_COUNT_MISMATCH`、`GPU_SERIAL_MISMATCH`、`GPU_IDENTITY_MISMATCH`（型號或 VBIOS 不符）、`DRIVER_MISMATCH`、`MIG_ENABLED`、`PRE_EXISTING_ECC`、`ROW_REMAP_FAILURE`、`NEW_UNCORRECTED_ECC`（基準讀不到時 after>0 視為新增）、`PRE_EXISTING_XID`、`NEW_XID`、`PCIE_DEGRADED`、`DIAG_FAIL`、`DIAG_WARN`。（v3.1，依 T17 審查補齊）
  - `booted`／`failed` 的 `image.name`／`version` 可為 `null`（建置 stamp 缺失時仍要能送達）；其他 checkpoint 必須是非空字串。
  - Xid 的 PCI 位址不含 function 時視為 `.0` 再比對。
  - skip／not_supported 只列出，不影響判定。

### I5 Demo 跑測工具（WP-3；T18 後端、T19 UI 依此實作）

- **設定**（`/etc/aidc-demo/demo.env` 或既有設定檔，主 agent 部署時填入）：`burninImage = {name, version, kernelImageId, kernelSha512, initrdImageId, initrdSha512, squashfsPath, squashfsSha256}`。沒有設定 → 工具顯示「尚未設定跑測映像」，按鈕停用。
- **動作**（比照既有 `power` 的非階段動作模式，走同一套 prepare／plan／execute 確認流程，不放進 `stagesFor`）：
  - `burnin`：plan 參數 `{level: 1|2|3|4}`；deadline 秒數 = {1: 1200, 2: 2700, 3: 9000, 4: 21600}。
  - `burnin_finish`：只在有未收尾的跑測時可用（上一次跑測 job 為 `unknown`／`failed`，或節點 `deploy_interface` 仍是 `ramdisk`）。
- **可執行條件**（`burnin`）：節點 available、`deploy_interface=direct`、單一 VIF、power off、無 maintenance、無 reservation、無 target state、無 instance_uuid；沒有其他 job 在跑；不是 inventoryOnly；沒有未收尾的跑測。不符時回傳中文原因。
- **worker 流程**（`remote.py` 新 action，每個寫入都走既有意圖紀錄／engine.step、不重送）：
  1. 核對條件 → 讀 Glance 確認 kernel／initrd 映像 ID 與 sha512 相符。
  2. `patch_node`：`/deploy_interface=ramdisk`、`/instance_info/kernel`、`/instance_info/ramdisk`、`/instance_info/ramdisk_kernel_arguments`（`boot=live fetch=<endpoint>/burnin-images/<squashfsSha256>.squashfs ip=dhcp nopersistence aidc.report_endpoint=… aidc.report_token=… aidc.run_id=… aidc.node_uuid=… aidc.level=…`）→ 讀回確認（`ramdisk_kernel_arguments` 讀回時只比對 sha256，不寫進事件、收據或日誌）。若 daily 身分被 policy 拒絕修改 `deploy_interface`，回報 `rejected` 原因碼 `BURNIN_INTERFACE_POLICY_DENIED`，不自動改用其他身分（Q3 實測後再決定）。
  3. `deploy`（`set_node_provision_state(node,'active')`）→ `wait_state(... 'active', deadline_s=600)`。
  4. 等報告：engine step 輪詢 `report_source.read(node, run, 'burnin')`，直到 checkpoint 為 `completed` 或 `failed`，或 deadline 到期。事件只在 checkpoint 改變時發出。
  5. deadline 到期 → job `unknown`（`BURNIN_REPORT_TIMEOUT`），**不收尾**，結束。
  6. 收到 `completed`／`failed` → 收尾：`undeploy`（`set_node_provision_state(node,'deleted')`）→ 等 `available` → 確認 power off（不是的話 job `unknown`，不強制關機）→ `patch_node`：`/deploy_interface=direct`、移除 `/instance_info` → 讀回確認。
  7. 判定：`burnin_verdict.judge(report, expected_gpus)`，`expected_gpus` 取自最近一次盤點報告。結果寫入 job result。
  - `burnin_finish` 只做第 6 步，不判定（若已有 completed 報告則一併判定）。
- **token**：`burnin` kind，ttl = deadline＋30 分鐘；job 結束（任何結果）後撤銷，未收尾的 `unknown` 也撤銷。
- **squashfs 提供**：報告接收的 listener（`reportServer`）加 `GET /burnin-images/<sha256>.squashfs`，只回應設定中那一個 sha256 的檔案，支援 `Range`，其他路徑 404；不需登入（佈建網路上的節點要能抓），不列目錄。
- **state**（`contracts/demo-api.ts`）：
  ```ts
  burnin?: {
    configured: boolean; image: { name: string; version: string } | null
    enabled: boolean; reason?: string            // 是否可開始跑測
    finishEnabled: boolean; finishReason?: string // 是否可「結束跑測」
    running: { jobId: string; level: 1|2|3|4; checkpoint: string | null; startedAt: string; deadlineAt: string } | null
    latest: BurninResult | null
    history: Array<Pick<BurninResult, 'jobId'|'verdict'|'level'|'finishedAt'>>
  }
  type BurninResult = { jobId: string; verdict: 'pass'|'warn'|'fail'|'incomplete'; reasons: string[]; level: 1|2|3|4
    startedAt: string; finishedAt: string; inventoryAt: string | null; image: { name: string; version: string }
    gpus: Array<{ index: number; pci_bus_id: string; serial: string | null; verdict: string; reasons: string[] }>
    skipped: Array<{ test: string; gpu_index: number | null }>; reportAvailable: boolean }
  ```
- **報告下載**：`GET /api/burnin/<jobId>/report`（需登入），回傳最後一個 checkpoint 的報告 JSON。
- **生命週期不受影響**：跑測 job 不算進 `cycleCompletion`、不改階段狀態、不會出現在「目前建議」。

## 8. 派工（2026-11-03）

| 任務 | agent | 內容 | 修改範圍 |
|---|---|---|---|
| T15 | codex（w1:p1） | I1＋I2＋I3 產生端：runner、Commands 介面與假實作、dcgmi 正規化模組、上傳器、合成測試 | 新增 `burnin-kit/aidc_burnin/`、`burnin-kit/tests/` |
| T16 | agy（w1:p5） | I4：`burnin_schema.mjs` 接到接收端（`burnin` kind）、`burnin_verdict.py`、合成測試 | `node-demo-direct/server/ipa_reports.mjs`、`server/server.mjs`（只改 validate 接線）、新增 `server/burnin_schema.mjs`、`server/burnin_verdict.py`、新增對應測試 |
| T17 | claude（w1:p6） | T15／T16 交付後獨立審查 | 只讀 |
| T18 | codex（w1:p1，T15 之後） | I5 後端：worker action、controller／domain、squashfs 端點、state、報告下載 | `node-demo-direct/server/`、`contracts/`、`tests/`（不含 UI） |
| T19 | agy（w1:p5，T16 之後） | I5 UI：機器卡片的「GPU 跑測」工具區 | `node-demo-direct/ui/`、`tests/ui/` |

主 agent：基底映像檢查、映像建置腳本（`burnin-kit/build/`）、整合、部署與驗收。

## 9. R2 基底映像檢查結果（2026-11-03，主 agent 本機唯讀）

- 來源：Glance `05a760b0-a5d4-4a85-9eb3-f79ee2c0cfe8`，下載後本機 sha512 與 Glance `os_hash_value` 一致（`e11bce1d…`）。存在 WSL `~/aidc-burnin/base/`，不進 repo，也不給 agents。
- 系統：Ubuntu 24.04.5 LTS，GPT 分割（root ext4 `cloudimg-rootfs` 22.5G、`/boot` 913M、EFI、BIOS boot）。預設 kernel `6.8.0-146-generic`，另有 `6.8.0-111-generic`。
- driver：NVIDIA CUDA 官方套件庫的 **`nvidia-open` 615.71.09**（`nvidia-dkms-open`，`nvidia-driver-pinning-615`），DKMS 已為兩個 kernel 建好 `nvidia*.ko`。屬於 open kernel module，符合 Blackwell 要求。`nvidia-smi`、`nvidia-persistenced` 都在。CUDA 主版本為 13，所以 DCGM 用 `-cuda13`。
- DOCA：`doca-ofed` 3.5.0，`mlnx-ofed-kernel-dkms` 的 mlx5 模組取代了 kernel 內建版本。**保留這些 kernel 模組**（開機網路可能用到 ConnectX），只移除 DOCA 使用者空間工具。
- 要移除或停用：`cloud-init`（含 `cloud-initramfs-*`）、`openssh-server`、`lvm2`、`mdadm`、`dkms`（建置完成後就不需要）、`nvidia-settings` 等圖形套件。
- 套件庫已設好 `cuda-ubuntu2404-x86_64` 與 `doca`。官方索引中可用：`datacenter-gpu-manager-4-cuda13` **4.7.1-2**；`nvidia-fabricmanager` **615.71.09-2ubuntu1**（與 driver 完全同版，裝好後 mask）。
- 建置需要 root（rootfs 取出時保留擁有者、在 chroot 中用 apt 安裝、重建 initramfs 加入 live-boot）。WSL 使用者沒有免密碼 sudo，建置環境待使用者決定（§6）。

## 10. 第一版映像建置結果（2026-11-03，主 agent，WSL root，`burnin-kit/build/build.sh`）

- 名稱：`aidc-burnin-ubuntu-24.04-dcgm-v1-20261103`。產物在 WSL `~/aidc-burnin/work/out/<名稱>/`（kernel、initrd、squashfs、SHA256SUMS、SHA512SUMS、manifest.json），不進 repo。
- 大小：kernel 15,067,528 bytes；initrd 48,022,155 bytes（含 live-boot HTTP fetch 與 DOCA 的 mlx5_core）；squashfs 2,004,029,440 bytes（zstd）。
- 內容檢查通過：driver `nvidia-open` 615.71.09（`Dual MIT/GPL`）、DCGM 4.7.1-2（cuda13）、fabric manager 615.71.09 已 mask；cloud-init／openssh-server／lvm2／mdadm／overlayroot 已移除，磁碟寫入工具已刪除；`/etc/aidc-burnin-image.json` 建置 stamp 可被 runner 讀取。
- 建置中修正的問題：(1) 移除套件的保護檢查原本誤擋清單內的 `nvidia-settings`；(2) DOCA 的 mlx5_core 在 `updates/dkms/`，`MODULES=most` 不會收，改為明確列入 initrd；(3) `overlayroot` hook 需要已刪除的磁碟工具，改為一併移除。
- **尚未**：上傳 Glance（kernel／initrd）、放置 squashfs 到 Demo、實機開機驗證。

## 11. 整合與審查結果（2026-11-03）

- T15（runner）、T16（接收／判定）、T18（後端）、T19（UI）交付並由主 agent 整合；T17、T20 兩輪獨立審查。
- 主 agent 整合修正：`report_source.py` 支援 `burnin`；squashfs hash 改為非同步、啟動預熱、兩個 listener 共用；Vite 代理 `/api/burnin`；T17 高 1／中 2 與判定低項；跨包護欄測試（`burnin-kit/tests/test_contract_schema.py` 需以 `python -m unittest discover -s burnin-kit/tests` 執行）；T20 低 1（非 configure 的確定拒絕改報 `BURNIN_STEP_REJECTED`）。T20 低 2（缺 `writesStarted` 時保留所有權）**刻意維持**：bridge 失敗不代表 Ironic 沒被寫入。
- 測試：node-demo-direct Python 257、Node 195、vue-tsc 通過、Playwright（Edge）106；burnin-kit 40。
- **首次試跑核對表**：見 `outputs/herdr-tasks/T20-claude-burnin-review-r2-REPORT.md`「重點 7」12 項（ramdisk deploy 的 instance_info 欄位、daily 身分改 deploy_interface、undeploy 後狀態、kernel 參數讀回、佈建網路抓 squashfs、DCGM 4.7.1 JSON／`-t` 旗標、entity 對應、ECC unsupported、automated_clean／VIF 不變、token TTL、重啟行為、expected_gpus）。
- **尚未**：Glance 上傳、squashfs 放到 Demo 主機與 `AIDC_BURNIN_IMAGE_CONFIG` 設定、Demo 部署、實機試跑。

## 12. 上傳與部署紀錄（2026-11-04，使用者授權「允許上傳」）

- Glance（admin 專案建立、`shared`，Demo 專案 `be7ed204…` 已接受）：
  - `aidc-burnin-kernel-ubuntu-24.04-dcgm-v1-20261103` `6a8e7138-b37c-46fa-a4ee-a0570a1257f9`（aki，15,067,528 bytes，sha512 `9c1a6eb1…`）
  - `aidc-burnin-initrd-ubuntu-24.04-dcgm-v1-20261103` `e506c36b-857d-4772-8d45-b8bda4767dc1`（ari，48,022,155 bytes，sha512 `37b10122…`）
  - 收據在控制機 `/root/ironic-lifecycle/runs/20261104-burnin-image/`。
- squashfs 放在 Demo 主機 `/opt/aidc-demo/burnin-images/`（0444，sha256 `d1a124cb…` 核對通過）；設定 `/etc/aidc-demo/burnin-image.json`，`demo.env` 加 `AIDC_BURNIN_IMAGE_CONFIG`。
- Demo 部署（含開機方式固定 iPXE）：部署前確認無執行中工作，備份 `/root/w15-ipxe-backup-202611040151.tgz`、`/root/demo.env.w15-202611040151`；12 個 server／contracts 檔與 dist 更新，遠端檔案 hash 與本機一致，服務 active，API 本機 `/burnin-images/<sha>.squashfs` HEAD 200。
- 測試：Python 257、Node 196、vue-tsc、Playwright Edge 107 全過。
- **阻擋（試跑前必須解決）**：
  1. 節點目前只能經 `https://192.168.1.249:8443`（前端反向代理）回到 Demo，該代理對 `/burnin-images/` 回 403（只放行報告上傳）。
  2. Demo 自己的 gateway（`server/lan.mjs`）也只放行 `POST /ipa-reports/v1/`。
  3. initrd 內 live-boot 用 busybox wget，實測對 HTTPS 失敗（exit 13，無 TLS），因此 squashfs 必須走純 HTTP。
  需要決定 squashfs 的 HTTP 來源（見回覆選項）後，再改 `burninImage` 加獨立 `squashfsUrl` 並調整 gateway。

## 13. 方案 A：squashfs 改由 Ironic HTTP 提供，加上報告憑證指紋（2026-11-04）

- 使用者選方案 A。唯讀確認 Ironic conductor（aidchulk01，`192.168.2.21`）：`http_url = http://192.168.2.21:8089`、`http_root = /var/lib/ironic/httpboot`，主機路徑 `/var/lib/containers/storage/volumes/ironic/_data/httpboot`（owner 42422，剩 685 GB）。httpd 只開 `Options FollowSymLinks`，沒有目錄列表。
- 程式：
  - `burninImage` 新增選填 `squashfsUrl`（http/https，路徑必須以 `/<squashfsSha256>.squashfs` 結尾，不得帶帳密／query）；`remote.py` 有值就用它當 `fetch=`，否則沿用 Demo 自己的 `/burnin-images/`。
  - 報告憑證：跑測程式比照 IPA 上傳器核對 8443 葉憑證 SHA-256。Demo 有設 `AIDC_REPORT_CA_SHA256` 時，在開機參數加 `aidc.report_ca_sha256=`；指紋不符直接停止、不重試（`UPLOAD_CERT_PIN_MISMATCH`），也不會送出報告。
  - 測試：burnin-kit 45（含本機自簽 TLS 實連：指紋相符上傳成功、不符不送、沒指紋時被預設驗證拒絕）、Python 260、Node 198、vue-tsc 通過。
- 映像 v2：`aidc-burnin-ubuntu-24.04-dcgm-v2-20261104`，只重做 pack。kernel／initrd 與 v1 位元組相同（sha512 一致），沿用 Glance v1 的兩個映像 ID；squashfs sha256 `447b1521cb591053d3480831310a46bfad4a7594b3a1d4bdab89814a3cfb8457`。
- 放置（使用者同意方案 A 後）：aidchulk01 `.../httpboot/aidc-burnin/447b1521….squashfs`（42422:42422，0444；先放 `.part` 目錄核對後再改名）。從 Demo 主機以 HTTP 下載 sha256 相符，目錄列表回 403。控制機中繼副本已刪除。Demo 主機也放了 v2 副本作為備用端點。
- 部署（2026-11-04 02:35，aidchela01 回收完成、無執行中工作後）：備份 `/root/w15-planA-backup-202611040235.tgz`、`/root/burnin-image.json.v1-202611040235`；更新 server.mjs、controller.mjs、remote.py；`burnin-image.json` 換成 v2（含 `squashfsUrl`）。服務 active，遠端檔案 hash 一致。
- 部署後 aidchela01：available、direct、power off、非 maintenance、無 instance／allocation、自動 clean 關閉、單一 VIF，符合跑測條件。尚未啟動跑測。

## 14. 首次試跑 1（2026-11-04 02:39 UTC，job d205a0f8，等級 1）

- 已確認（核對表）：日常身分可把 deploy_interface 改成 ramdisk；Ironic 接受 `instance_info.kernel／ramdisk／ramdisk_kernel_arguments`；開機參數內容正確（8089 squashfs、8443 報告端、run／node、level、憑證指紋）。
- 失敗：Ironic 讀回 `instance_info` 時把 `aidc.report_token=` 的值遮成 `******`，讀回 hash 永遠對不上原始參數 hash，configure 步驟 300 秒後 `unknown`（`BURNIN_STEP_UNCERTAIN`）。未部署、未開機，節點維持 available／power off，只留 ramdisk 設定。
- 修正：binding 新增 `args_masked_sha256`（token 依 Ironic 方式遮罩後的 hash），讀回以同方式比對，其他內容仍逐字核對；舊 binding（只有原始 hash）僅在讀回已遮罩且 run_id／node_uuid 與 binding 完全相同時接受，供本次收尾使用。FakeOpenStack 讀取時比照遮罩；改回舊比對時 16 個測試失敗。Python 261、Node 198 通過；只部署 remote.py（與 fake_openstack.py），部署前無執行中工作，備份 `/root/remote.py.pre-mask-*`。部署後以實際 binding 驗證可收尾。

## 15. 試跑 2 與 v3（2026-11-04）

- 試跑 2（job 534ab1e3，v2）：遮罩修正生效，configure → deploy 通過，節點 active／power on。Ironic HTTP 紀錄 02:52:24 節點以 iPXE 下載我們的 kernel／initrd，之後沒有任何 squashfs 請求。KVM 停在開機約 37 秒（igb 連線、mlx_compat 載入），沒有任何 live-boot 網路訊息，判斷卡在 `udevadm settle`。20 分鐘後 `BURNIN_REPORT_TIMEOUT`。佈建網卡為 onboard Intel igb `enp4s0f0`（`94:c9:b7:79:21:df`），使用者確認不使用 Mellanox。
- 收尾（job ebcdc1d7）：undeploy 成功，但 restore 在送出前失敗：Ironic teardown 已清空 instance_info，程式仍要求參數比對 → 送出階段例外被記為 `BURNIN_WRITE_UNCERTAIN`（實際沒有送出 patch）。節點 available／power off／ramdisk／instance_info 空。
- 修正與 v3（使用者同意三項）：
  1. 映像不帶 Mellanox：`build.sh` 新增 `no_mlx`（移除 initramfs modules 中的 mlx5_core、`/etc/modprobe.d/aidc-burnin-no-mlx.conf` blacklist＋install /bin/false）與 `initrd` 階段；initrd 內無 mlx5_core、有 igb 與 blacklist。
  2. 開機參數加 `BOOTIF=01-<Ironic 唯一 port MAC>`（port 不是剛好一個 → `BURNIN_BOOT_NIC_AMBIGUOUS`，不寫入）與 `modprobe.blacklist=mlx5_core,mlx5_ib,mlx_compat`。
  3. 影像設定 `bootDebug: true` → 開機參數加 `debug`（live-boot 逐步輸出）。
  - restore：instance_info 已空時只把 deploy_interface 改回 direct。FakeOpenStack 的 teardown 比照清空 instance_info（13 個測試因此重現問題）。
  - 測試：Python 264、Node 199。
- v3：`aidc-burnin-ubuntu-24.04-dcgm-v3-20261104`；kernel 沿用 `6a8e7138…`；initrd `aidc-burnin-initrd-ubuntu-24.04-dcgm-v3-20261104` `009af779-ecc3-43ca-8fab-0bdd320ef9f8`（sha512 `6aa7f117…`，Demo 專案已接受）；squashfs sha256 `53b6e8a5…`，已放 aidchulk01 httpboot 與 Demo 主機，HTTP 下載核對相符。Demo 03:22 部署（無執行中工作，備份 `/root/w15-v3-backup-202611040322.tgz`），設定換成 v3。
- 收尾 2 次（e07a3a09 completed）後「開始跑測」不能按：aidchela01 VIF 為 0。Ironic conductor 紀錄：11:09 teardown 只有 unbind instance ports，Neutron port `1e504979…`（192.168.2.29，與 Demo profile 的 ip／subnet／network／project 相符）仍存在、unbound、MAC 被重設；Ironic port 的 internal_info 已清空，VIF 綁定消失。這是本工具設計缺口（Demo 正常回收會自行 detach／reattach，跑測收尾沒有）。
- 修正（已部署，無執行中工作，備份 `/root/remote.py.pre-vif-*`）：跑測開始時 binding 記錄唯一 VIF；收尾 restore 後新增 reattach 步驟，核對 port 的 network／project／fixed_ips／未被其他裝置綁定、Ironic 實體 port 唯一且 MAC 相符後才 attach，讀回確認。FakeOpenStack teardown 比照清空 VIF。Python 265、Node 199。舊 binding 沒有 vif，不會自動補。

**2026-11-04 人工補回 VIF（使用者當次同意）**：先以 `OpenStackApi`（network／onboard 憑證路由，與 Demo 相同）乾跑全部前置條件：available、power off、direct、0 VIF、無 reservation；port 1e504979 的 network／project／fixed_ips（192.168.2.29）符合、device_id／binding_host_id 為空；唯一 Ironic port 778d9db7 MAC 94:c9:b7:79:21:df。全部通過後只呼叫一次 `attach_vif_to_node(port_id=778d9db7…)`，讀回 VIF＝[1e504979…]，節點仍 available／power off。註：daily 憑證直接查 Neutron 會看不到該 port（跨專案），必須走 network 憑證。

## 16. 試跑 3（c895d917，Level 1，v3）與判定／日誌修正（2026-11-05）

- 全程成功：08:50:16 送出 → 部署、squashfs 取得、DCGM 4.7.1／driver 615.71.09（open, Dual MIT/GPL）→ 報告經 pin 上傳 → 08:56:55 收尾（解除部署、還原 direct、VIF 自動掛回）。Level 1 診斷本身約 2 秒，其餘為開機。
- 判定「不通過」是誤判：盤點與跑測都是同一張 0000:a8:00.0 RTX PRO 6000。原因：(1) IPA 盤點無 NVIDIA driver、沒有序號，舊邏輯把「盤點無序號」算成 GPU_SERIAL_MISMATCH；(2) 盤點名稱來自 pci.ids（`GB202GL [RTX PRO 6000 Blackwell Server Edition]`），nvidia-smi 為 `NVIDIA RTX PRO 6000 Blackwell Server Edition`，舊邏輯逐字比對。
- 修正：序號僅在兩邊都可讀時比對；名稱取方括號內產品名、去掉 NVIDIA 前綴、忽略大小寫空白後比對。以實機報告重算為 pass。原紀錄不改寫。
- 工作日誌：跑測流程原本只記最終 checkpoint；改為記錄檢查、ramdisk 設定、部署、每次 Ironic 狀態變化、等待報告與截止時間、收到報告、解除部署、還原、VIF 掛回。UI 在跑測面板下方顯示本輪最新跑測工作的日誌；`Job.action` 型別補上 burnin／burnin_finish。
- 測試：Python 267、Node 199、Playwright Edge 108、vue-tsc OK。部署前無執行中工作，備份 `/root/w15-verdict-log-backup-202611050109.tgz`。

## 17. 詳細日誌（v4 映像，2026-11-05）

- 映像端 runner：報告新增 `log`（最多 300 筆、每筆 ≤200 字、去控制字元、token 遮蔽），同時輸出 `BURNIN_LOG` 到 console/KVM。內容：映像與 Level、driver／模組授權／CUDA、每張 GPU 身分與 PCIe／ECC／remap／溫度／功耗上限、nv-hostengine、DCGM 版本與 Xid 基準、diag 開始、每項 DCGM 結果、跑測後 GPU 狀態與 Xid、成功或失敗原因。
- 診斷期間心跳：dcgmi 在背景執行緒跑，主執行緒每 max(60 秒, 診斷上限/40) 讀一次唯讀 `nvidia-smi --query-gpu`（溫度、功耗、使用率、記憶體、SM 時脈）寫入 log 並上傳 diag_running（上限 40 次，避開接收端每 run 64 版上限）。遙測失敗只記錄，不影響診斷。
- Demo：報告輪詢時把新 `log` 行（依 n 去重、去控制字元、截 200 字）以「映像：」前綴寫入工作日誌；接收端 schema 驗證 `log`。
- v4：只有 squashfs 變更（sha256 4b1b001c…），kernel／initrd 與 v3 位元相同，沿用 Glance 6a8e7138／009af779。已放到 aidchulk01 httpboot 與 Demo 主機，receipt `/root/ironic-lifecycle/runs/20261105-burnin-image-v4`。`burnin-image.json` 改為 v4，舊版備份 `/root/burnin-image.json.v3-202611050135`，程式備份 `/root/w15-v4-log-backup-202611050135.tgz`。
- 測試：burnin-kit 48、Python 268、Node 199（含 schema log 測試）。

## 18. Level 3 實跑（v4）與 v5 DCGM 進度（2026-11-05）

- 試跑 4（02:25，使用者以 Demo 啟動，v4、Level 3）：詳細日誌在實機正常（GPU 身分、心跳遙測、14 項結果、Xid、收尾、VIF 掛回）。判定 fail：`diagnostic` 測試 GPU 0 溫度 88°C 超過 DCGM 預設上限 85°C（error_id 42）；software、memory、nvbandwidth、pcie、targeted_stress、targeted_power 皆 pass，Xid 前後 0。診斷實際約 7 分鐘。
- v5：心跳另讀 nvvs 日誌（`/var/log/nvidia-dcgm/*.log`，備援 `/var/log`、`/`、`/tmp` 的 `nvvs*.log`），只取診斷開始後新增的 `Test X start`／`Test X had result R. Duration Ns`，寫「DCGM 測試開始／結束」與心跳中的「目前測試」；每次最多讀 1 MiB、讀不到只標示「DCGM 日誌尚無進度」。dcgmi 加 `--debugLevel DEBUG`（依 dcgmi 說明這是預設層級，明確指定才會寫 nvvs.log；實機尚未驗證）。心跳最短 30 秒。burnin-kit 51 測試通過。
- v5 只有 squashfs 變更（sha256 eb280f05…），kernel／initrd 與 v4 位元相同，沿用 Glance 6a8e7138／009af779。已放 aidchulk01 httpboot（42422，0444，`.part` 核對後改名；Demo 主機 HTTP 200）與 Demo 主機；receipt `/root/ironic-lifecycle/runs/20261105-burnin-image-v5`。`burnin-image.json` 改 v5，備份 `/root/burnin-image.json.v4-202611050251`。

## 19. 移除舊 aidchulk03 Ironic 紀錄、封存舊 Demo（2026-11-05，使用者當次授權）

- 對象：Ironic 唯一的 aidchulk03 `078644a0-34ac-4608-93ee-6e42bf5df917`（clean failed、power off、BMC 192.168.1.244 不可達、port `0d183d7d…` MAC 00:11:22:33:44:55；無 instance／allocation／VIF／reservation／protected／console）。Demo 舊紀錄刪除流程不適用（不在 Demo 註冊且狀態 clean failed）。
- 主 agent 執行 `manage`（→ manageable，無電源動作）後 `node delete`；node／port 皆 404，清單只剩 aidchela01。receipt `/root/ironic-lifecycle/runs/20261105-remove-old-aidchulk03`（前後快照、actions.log、SHA256SUMS）。
- codex（T21）唯讀核對 Demo 網頁。
- 舊 `node-demo/` 移至 `archive/node-demo-20261105/`（保留 .state／private，刪除可重建的 node_modules／test-results）。

## 20. 2026-11-05 v6／v7：DCGM 推薦套件、Level 0 手動模式、gpu-fryer
- 原因：使用者在 aidchela01 OS 內手動跑 `dcgmi diag -r 3` 有 8 項，跑測映像只有 7 項（少 `memory_bandwidth`）。build.sh 以 `--no-install-recommends` 安裝 `datacenter-gpu-manager-4-cuda13`，漏掉官方 Recommends `datacenter-gpu-manager-4-proprietary-cuda13`（另依賴 `-proprietary`、`-cuda13-ubergemm2`）。v6 以 `stage_extras` 明確鎖版 1:4.7.1-2 補裝；新增外掛 `libMemoryBandwidth`、`libPulseTest`。v6 只在本機，未上線。
- v7（`stage_manual`）＝ v6 ＋ Level 0 手動模式：nvidia-container-toolkit 1.20.1-1、podman 4.9.3（API／auto-update 等單元 mask）、`operator`（uid 1500，主群組 users，video/render，非 disk，密碼鎖定）、generator 只在 `aidc.level=0` 讓 tty1 autologin、sudo 只開放 `/usr/local/sbin/gpu-fryer`（參數白名單，放在映像名之後；`--network=none --device nvidia.com/gpu=all`；首次執行 `podman load`；儲存在 tmpfs `/var/lib/containers`）。gpu-fryer：`ghcr.io/huggingface/gpu-fryer` amd64 digest `sha256:0ae172af…`（rev 56a8d1e，CUDA 13.1，Apache-2.0），`fetch_oci.py` 逐 blob 驗 sha256，OCI 封存 sha256 `3c13d7ec…`。
- v7 產物：kernel／initrd 與 v5 位元組相同（沿用 Glance `6a8e7138…`／`009af779…`）；squashfs 5.75 GB，sha256 `56738b0f3b37188256b7237906f8bc1a91f035dcf91283f320dd8e280ee97179`。放置於 aidchulk01 httpboot（42422，0444，`.part` 核對後改名，HTTP 206 可讀；收據 `/root/ironic-lifecycle/runs/20261105-burnin-image-v7`）與 Demo 主機 `/opt/aidc-demo/burnin-images/`。
- runner：Level 0 檢查驅動／GPU、啟動 nv-hostengine 後送 `booted→baseline→completed`，不跑 diag、不停 hostengine（失敗仍停）。Demo（codex T22）：level 0–4；Level 0 收到報告後保留開機、verdict None，明確收尾才關機還原；失敗時顯示「手動模式環境回報失敗（原因）」（claude T23 should-fix，主 agent 修正）。
- 審查 T23（claude）：blocker 0、should-fix 1（已修）、nit 4（待辦：pack 驗證擴及全部 podman 單元；實測 operator rootless podman 失敗；UI Level 0「預計截止」文案；operator 可在 `/proc/cmdline` 看到本次 report token—僅本次 run、收尾撤銷，已知暴露）。
- 部署（2026-11-05 09:31 UTC，無執行中工作）：備份 `/root/w15-manual-mode-backup-202611050931.tgz`、`/root/burnin-image.json.v5-202611050931`；更新 domain.mjs、controller.mjs、remote.py、burnin_schema.mjs、dist；`burnin-image.json` → v7。服務 active，遠端 hash 一致。實機尚未試跑 v7。

## 21. 2026-11-06 v8：網路傳檔工具驗證、operator 讀 journal
- 背景：v7 已含 openssh-client（ssh/scp/sftp）、rsync、curl；跑測 IP 由 Neutron DHCP 依 VIF MAC 配給。本版只補驗證與說明。
- codex T24：build.sh 新增 `PODMAN_UNITS`（stage_manual mask 與 pack 驗證共用，pack 改為檢查全部 6 個單元，收掉 T23 nit）、`NET_TOOLS='ssh scp sftp rsync curl'`（所有映像 pack 驗證 `command -v`、`ssh -V`，並檢查不與 `FORBIDDEN` 萬用字元重疊）；motd 與 `MANUAL_HELP` 加入 scp／rsync 用法（帳密在主控台輸入，映像不含憑證）。burnin-kit 測試 55 通過。
- agy T25 審查：blocker 0、should-fix 0、nit 1（`MANUAL_HELP` 138 字元，接近 `LOG_TEXT` 200 上限，未來擴充時加長度斷言）。
- 主 agent 補：`operator` 加入 `systemd-journal`（唯讀 journal，否則無法匯出跑測日誌），pack 驗證檢查；motd 範例改為 `journalctl -b > /tmp/journal.txt && scp …`。注意 journal 含 kernel cmdline（本次 report token，Level 0 啟動工作結束即撤銷），與 `/proc/cmdline` 同等級已知暴露。
- 產物：kernel／initrd 與 v5／v7 相同；squashfs 5.75 GB，sha256 `d70fe48ca08bb63d7e51db6e79655906df3daee1cb2d7ebf04893a11b6fb7170`。放置 aidchulk01 httpboot（42422，0444，HTTP 206；收據 `/root/ironic-lifecycle/runs/20261106-burnin-image-v8`）與 Demo `/opt/aidc-demo/burnin-images/`。`burnin-image.json` 仍為 v7，切換待使用者確認。
- 部署（2026-11-06 01:10 UTC，使用者核准；Demo 無 running／queued 工作）：備份 `/root/burnin-image.json.v7-202611060110`；`burnin-image.json` → v8（kernel／initrd Glance 映像不變）；服務 active。使用者核准刪除 Demo 主機舊 v1–v5 squashfs（約 10 GB），保留 v7（回退用）與 v8；可用空間 12 → 21 GB。aidchulk01 httpboot 上的舊版未動。實機尚未試跑 v8。

## 22. 2026-11-06 v9：Level 0 root 自動登入、gpu-fryer GPU 注入備援、收尾按鈕常駐
- 實機 v8 Level 0（aidchela01，RTX PRO 6000 Blackwell ×1，1 TiB RAM，開機後用 21 GiB）：`nvidia-smi`、`dcgmi diag -r 1` 正常；`sudo gpu-fryer 60` 失敗 `unresolvable CDI devices nvidia.com/gpu=all`（推測 podman 4.9.3 內建 CDI 解析器與 nvidia-ctk 1.20.1 產生的 spec 不相容，未確認）。
- 使用者決定 Level 0 直接 root（ramdisk 重開即還原）。codex T26：generator 只在 `aidc.level=0` 時 `agetty --autologin root`；移除 operator／sudoers／sudo shim；root 密碼仍鎖；`gpu-fryer` 改 `GPU_FRYER_RUNTIME=auto|cdi|nvidia`，auto 先 `nvidia-ctk cdi generate`（失敗印錯）＋`podman create` 預檢，失敗改 `--runtime /usr/bin/nvidia-container-runtime -e NVIDIA_VISIBLE_DEVICES=all`；motd 加 root 可寫本機 NVMe 警告。agy T27：blocker 0、should-fix 0、nit 2（舊樹原地升級殘留；root 鎖定檢查可移出 manual 區塊）——本版自 v6 全新建置，不受影響。agy 報告部分引用與原始碼不符（NET_TOOLS 清單、agetty 參數），主 agent 已對照原始碼。
- 主 agent：「結束跑測」改為只要有未收尾跑測就顯示（新增 `finishPending`），狀態逾 60 秒時按鈕停用並顯示原因「請先更新機器狀態（1 分鐘內）再結束跑測」；先前會整個隱藏。node 204、Playwright burnin 11、vue-tsc 通過。
- 產物：kernel／initrd 不變；squashfs sha256 `f4f4922c6593911995b89950f1dc8eb01848cfbd73fc366455d383e125910ad7`；aidchulk01 httpboot（收據 `/root/ironic-lifecycle/runs/20261106-burnin-image-v9`）與 Demo。
- 部署（2026-11-06 02:52 UTC，使用者完成 v8 收尾後；無 open／running）：備份 `/root/w15-v9-backup-202611060252.tgz`、`/root/burnin-image.json.v8-202611060252`；更新 controller.mjs、dist；`burnin-image.json` → v9；服務 active，controller hash 一致。實機尚未試跑 v9 的 gpu-fryer。

## 23. 2026-11-06 v10：gpu-fryer 預設 nvidia-container-runtime
- 實機 v9 Level 0（8 GPU 節點）：`GPU_FRYER_RUNTIME=nvidia gpu-fryer` 正常，8 張各約 220 TFLOPS、無 throttling；預設 auto 仍失敗——`podman create` 預檢通過、`podman run` 才報 `unresolvable CDI devices nvidia.com/gpu=all`，預檢無效。
- 主 agent 修改（小改，未派工）：預設改 `nvidia`（`auto` 視為 nvidia 別名），移除 create 預檢；`cdi` 改為明確指定、`nvidia-ctk cdi generate` 輸出不再隱藏。注意 FRYEOF heredoc 未加引號，註解中不可用反引號（第一次修改時發現並修正）。
- 產物：kernel／initrd 不變；squashfs sha256 `48b18a96b15ea5bc758582e04aa8a72a2305ba3b8d4fc6cfb96decb6852277e6`；httpboot（收據 `/root/ironic-lifecycle/runs/20261106-burnin-image-v10`）與 Demo。
- 部署（2026-11-06 04:01 UTC，使用者收尾後；無 open／running）：備份 `/root/burnin-image.json.v9-202611060401`；`burnin-image.json` → v10；服務 active。使用者核准刪除 Demo 上 v7、v8 squashfs；保留 v9（回退）與 v10，可用空間 21 GB。

## 24. 2026-11-06 自動跑測通過；GPU 序號由跑測回填、略過項目合併
- 使用者回報 aidchulk03（RTX 5090 ×8）Level 2 自動跑測通過（v10），逐卡讀到序號；memory／pcie 為 GeForce 不支援的略過項。
- codex T31：硬體清單 GPU 序號由最新可信跑測回填（completed、node/run/level 綁定、schema 驗證、盤點基準不早於目前盤點、NVIDIA 數量／正規化 PCI／型號逐一相符），標示「來源：GPU 跑測 日期」；IPA 序號優先、不一致並列；跨 run 換卡提醒；不改 IPA 原始紀錄、state 不含報告原文。略過項目依測試與原因合併為一行。
- agy T32 審查：blocker 0、should-fix 1（最新 run 無序號會遮蔽前一份有序號的 run）——主 agent 修正為「每張 NVIDIA 卡都有有效序號才算可信 run」並補測試；nit 2（頂部卡片未跑測前不顯示「未取得」屬刻意精簡；略過合併邏輯核對無誤）。
- 測試：node 229、vue-tsc、Playwright burnin 12 通過（demo.spec 需 Chromium，本機未安裝，未執行）。
- 部署（2026-11-06 07:17 UTC，無 open／running）：備份 `/root/t31-gpu-serial-backup-202611060717.tgz`；更新 controller.mjs、hardware-display.mjs、dist；服務 active、hash 一致。唯讀核對 aidchulk03：8 張 GPU 序號來源為 burnin，ASPEED 不受影響。W-16 第一批（fleet.mjs／server.mjs／batch-*）尚在審查，未部署。

## 25. 2026-11-09 移除 GPU 序號來源文字
- 使用者要求移除「（來源：GPU 跑測 日期）」。`App.vue`、`AssetPanel.vue` 不再顯示，刪除對應英文字串，測試改為斷言不顯示；序號、serialSource 資料與「GPU 跑測序號／與 IPA 不一致」提示保留。vue-tsc、node 229、Playwright burnin 12 通過。
- 部署（2026-11-09 01:10 UTC，無 open／running）：備份 `/root/serial-label-backup-202611090110.tgz`，只換 dist，未重啟服務；首頁已指向 `index-BXWbfQ-X.js`。

## 26. 2026-11-09 OpenStack 應用憑證過期與更換
- 現象：11/7 起 Demo 狀態無法更新、跑測按鈕停用。原因：`aidc-demo-p3-appcred`（Ironic 日常）於 2026-11-06T23:59:59Z 到期，Keystone 回 401。
- 使用者核准更換兩組並改無期限：`aidc-demo-p3-appcred-20261109`（25f4046a，角色與舊版相同）、`aidc-demo-net-appcred-20261109`（bd5adfcd，角色與 12 條 access rules 相同）。均 `expires None`，已驗 token。
- Demo 主機更新 secret 檔與 `openstack.json`（01:17 UTC，無 pending／open），備份 `/root/aidc-cred-backup-202611090117`；實測兩節點 get_node、VIF、Neutron port 成功；服務 active。控制機保存 `/root/aidc-demo-p3/{appcred,netcred}-20261109.json`（0600）。舊憑證未刪除（net 舊憑證仍有效至 2027-01-31）。

## 27. 2026-11-09 KVM 模擬輸入 Shift 修正；跑測 AER 計數（v11，待切換）
- KVM：`typeText` 只送 keysym 不送 Shift，BMC 轉 scan code 後 `|+:"` 與大寫遺失 Shift。改為需要 Shift 的字元顯式按放 Shift_L（同一同步區塊，不會卡鍵）。KVM UI 18 通過。02:05 UTC 部署 dist（備份 `/root/kvm-shift-backup-202611090205.tgz`）。
- aidchela01 實機（RTX PRO 6000，v10 Level 0）：-r 3 在預設風扇 87°C 超過 DCGM 85°C 使 diagnostic fail，風扇全速後通過。AER：開機以來 3693 行 Correctable（`a8:00.0` BadTLP／RxErr，上游 `a7:01.0` Transmitter），無 Uncorrected／Xid；加壓時 Gen5 x16。建議重插 GPU／riser 後比對，或 BIOS 暫限 Gen4。
- AER 報告（主 agent 實作，未派獨立審查）：runner 於跑測前後讀 `/sys/bus/pci/devices/<bdf>/aer_dev_{correctable,nonfatal,fatal}` 與上游埠可修正計數，放入 `baseline.aer`／`after.aer` 並寫一行增量日誌；讀不到為 null，不影響跑測。`judge` 只在 GPU 輸出加 `aer` 增量，**不改判定**；UI 逐卡表新增「PCIe AER」欄。測試：burnin-kit 59、node 230、Python burnin 38、vue-tsc、Playwright burnin 12。
- v11：`pack` 自 rootfs-base-v10，kernel／initrd 不變，squashfs sha256 `4579c72c4808ae25ce7fa32f8ea0f606294e43c9b8a9116fd6333e331d3bd3dc`；已放 httpboot（收據 `/root/ironic-lifecycle/runs/20261109-burnin-image-v11`）與 Demo。`burnin-image.json` 仍為 v10，因 aidchela01 Level 0 未收尾，待收尾後部署 burnin_verdict.py、burnin_schema.mjs、dist 並切換。W-16 本地檔（fleet.mjs、server.mjs、batch-*）不隨此次部署。
- 部署 v11（2026-11-09 02:32 UTC，aidchela01 收尾後；無 open／pending）：備份 `/root/w15-v11-backup-202611090232.tgz`、`/root/burnin-image.json.v10-202611090232`；更新 burnin_verdict.py、burnin_schema.mjs、dist；`burnin-image.json` → v11；服務 active、hash 一致。fleet.mjs／server.mjs（W-16）未動。實機尚未試跑 v11 的 AER 欄位。
