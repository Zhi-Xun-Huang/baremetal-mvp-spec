# 擦除相容性筆記（不同硬碟為何會讓 IPA 擦除停止）

2026-11-05 記錄。目前判斷之後不常更換硬體，以下先留作筆記，不另做預檢功能。

## 原則

IPA 的 `aidc_disk_clean` 在送出 NVMe Format／ATA Sanitize 之前，必須先證明三件事，否則停止並回報固定原因碼（不自動重試，也不改用較弱的方法）：

1. 對象正確：WWN、序號、型號、容量和核定時一致。
2. 範圍正確：指令只影響這顆碟的這個 namespace，不波及其他 namespace、同控制器的其他碟或其他主機。
3. 可驗證：完成後能確認結果，而不只是指令有回應。

換廠牌或型號時，只要有一項假設不成立就會停在 `blocked-before-mutation`，這時磁碟沒有被寫入。

## 會因硬碟不同而改變的地方

| 層級 | 差異 | 可能的原因碼 |
|---|---|---|
| NVMe 能力 | namespace 管理（OACS）、namespace 上限（NN）、Format 範圍（FNA，例如消費級 FNA=7 是整個控制器） | `NVME_SINGLE_NAMESPACE_NOT_PROVEN`、`FORMAT_SCOPE_UNKNOWN` |
| 單埠／雙埠 | 雙埠企業碟（CMIC 多控制器）在 Linux 原生多路徑下，路徑是 `/sys/devices/virtual/nvme-subsystem/...` | `NVME_TOPOLOGY_UNKNOWN`（2026-11-05 已修） |
| namespace 屬性 | 出廠是可共享（NMIC=1）的 namespace | `SHARED_NAMESPACE_NOT_ALLOWED`（2026-11-05 r2 改為需證明只掛在本機控制器） |
| 子系統 | 同一子系統看到兩個以上控制器 | `OTHER_OR_UNKNOWN_SUBSYSTEM_CONTROLLER` |
| SATA 狀態 | 不支援 Sanitize、BIOS 凍結（frozen）、有安全密碼 | `SATA_IDENTITY_CAPABILITY_OR_STATE_BLOCKED` |
| 連接方式 | 經過 RAID 卡、HBA 或擴充器，看到的是虛擬碟 | `SATA_TOPOLOGY_UNSUPPORTED`、`DISK_PATH_UNSUPPORTED` |
| 既有資料 | LVM、md RAID、掛載、swap、holders | `ACTIVE_STORAGE_STACK`、`MOUNTED`、`HAS_HOLDERS`、`ACTIVE_SWAP` |
| 韌體回報 | 欄位空白、格式不符，或前後查詢結果不同 | `NVME_CONTROLLER_IDENTITY_MISMATCH`、`NVME_CONTROLLER_CHANGED_DURING_SCOPE_QUERY` |

## 已遇過的案例

- **W-12（2026-10-27）**：namespace 查詢方式和部分碟不相容，改為依 OACS／NN 選擇 allocated-list 或 active-list，兩種都要證明完整範圍（`storage-kit/aidc_storage/namespace_scope.py`）。
- **2026-11-05 aidchulk03（新機）**：Samsung PM1743 7.68 TB（MZWLO7T6HBLA，雙埠能力）停在 `NVME_TOPOLOGY_UNKNOWN`；同機的 PM9A3 960 GB（單埠）通過。
  - 原因：PM1743 回報 CMIC 多控制器，kernel 6.8 建立原生多路徑 head 裝置；舊程式只接受 `/nvme/nvmeN/` 直連路徑，而且用裝置編號推測控制器（多路徑時這個編號屬於子系統，不一定等於控制器）。
  - 修正：`ironic-lifecycle/storage-tools/aidc_storage_ipa/linux.py` 的 `nvme_controller_of()`。多路徑 head 只有在子系統內恰好一個控制器、且該控制器下有對應的隱藏路徑時才接受，控制器改由 sysfs 取得。`nmic==0`、單一 namespace 等原有檢查不變。
  - 映像：Glance `ffaf41a1-27ee-43b0-96b5-02ab920f0e9e`（`…report-upload-nvme-mpath-20261105-r1`）。
- **2026-11-05 aidchulk03 第二次**：r1 通過路徑檢查後，PM1743 停在 `SHARED_NAMESPACE_NOT_ALLOWED`（出廠 namespace NMIC=1）。
  - 修正：`disk_clean_linux.py` 的 `namespace_attachment()`。NMIC≠0 時以 Identify CNS 12h（`nvme list-ctrl /dev/nvmeC --namespace-id=N`）查詢，只有恰好掛在一個控制器、且 CNTLID 等於本機控制器時才放行，否則照樣停止。NMIC=0 不多做查詢。
  - 映像：Glance `7bfe3c5f-a989-4f29-a581-55e714c79d4b`（`…nvme-mpath-20261105-r2`，nvme-cli 2.8）。
- **2026-11-05 aidchulk03 第三次**：r2 仍停在 `SHARED_NAMESPACE_NOT_ALLOWED`；報告沒有細節。推測雙埠碟出廠時 namespace 同時掛在兩個埠的控制器上，而本機只接一個埠。
  - r3 政策：CNS 12h 清單必須包含本機的 CNTLID，且本機在該子系統只看到一個控制器（PCIe 直連），才放行；另一個埠的控制器 ID 會記進報告。風險是另一個埠若接到別台主機（雙主機儲存櫃）會一併被擦，本機是一般直連槽位。
  - 被擋下時，報告會多一個 `attachment_evidence`（只含整數與固定字串：本機 cntlid、num_ctrl、掛載的控制器 ID、失敗類型）。
  - 映像：Glance `cf5e2931-e24a-4bab-9917-831987a4b66b`（`…nvme-mpath-20261105-r3`）。
- **2026-11-05 aidchulk03 第四次**：r3 的證據顯示 `own_controller_id=129, num_ctrl=130, shape=ctrl-list-size`。PM1743 的 namespace 掛在 130 個控制器上（推測為兩個埠的實體控制器加 SR-IOV 虛擬控制器；PM1743 OACS=255 含 bit 7 虛擬化管理），超過 r3 設的 16 筆上限。
  - r4 政策：上限改為 2047；多於一個控制器時，另需本機 PCI 裝置 `sriov_numvfs==0`（有此屬性時），且若支援虛擬化管理，`nvme list-secondary`（CNS 15h）列出的本機虛擬控制器必須全部離線、主控制器 ID 等於本機。報告記下掛載數量、前 16 個 ID、`sriov_numvfs`、虛擬控制器數與線上數。
  - 映像：Glance `70406ef3-caee-4ef5-a163-34c66fa14dd2`（`…nvme-mpath-20261105-r4`），兩台都已切換，Demo baseline 也已更新。

## 已知但未處理

- 可共享 namespace 若本機看得到兩個以上控制器（例如雙埠都接到這台）、已啟用 SR-IOV VF，或有虛擬控制器在線，仍一律拒絕。
- SATA 凍結時目前不會自動休眠喚醒再試。

## 若之後要降低意外（暫緩）

1. 盤點時順便跑唯讀擦除預檢，在核定磁碟畫面顯示每顆碟能否擦除。
2. 記錄已實際擦除成功的「型號＋韌體＋連接方式」組合，新組合標示為首次。
