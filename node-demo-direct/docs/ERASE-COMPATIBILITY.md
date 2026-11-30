# 擦除相容性筆記（NVMe / SATA 實體磁碟安全擦除檢查規則）

本文件整理 IPA `aidc_disk_clean` 在不同廠牌與型號的 NVMe／SATA 硬碟上執行硬體安全擦除時的相容性檢查條件、原因碼與雙埠企業級 NVMe 處理規則。

---

## 1. 安全擦除三大前置原則

IPA 的 `aidc_disk_clean` 在送出 `NVMe Format` 或 `ATA Sanitize` 之前，必須先證明下列三件事；只要任一項假設不成立，即會停在 `blocked-before-mutation`（此時磁碟尚未被寫入）並回報固定原因碼，絕不自動重試或降級使用較弱的擦除方式：

1. **對象正確**：磁碟的 WWN、序號、型號與容量與平台核定磁碟集合完全一致。
2. **範圍正確**：擦除指令只影響該顆磁碟的目標 namespace，不會波及其他 namespace、同一控制器的其他磁碟或其他主機。
3. **結果可驗證**：擦除完成後能讀回並驗證擦除結果，而非僅依賴指令回傳碼。

---

## 2. 硬碟差異與阻擋原因碼對照表

| 檢查層級 | 硬體或韌體差異 | 可能回報的原因碼 |
| --- | --- | --- |
| **NVMe 能力** | Namespace 管理（`OACS`）、Namespace 上限（`NN`）、Format 影響範圍（`FNA`，例如部分硬碟 `FNA=7` 會影響整個控制器） | `NVME_SINGLE_NAMESPACE_NOT_PROVEN`、`FORMAT_SCOPE_UNKNOWN` |
| **單埠／雙埠拓樸** | 雙埠企業級 NVMe（`CMIC` 多控制器）在 Linux 原生 multipath 下，裝置路徑位於 `/sys/devices/virtual/nvme-subsystem/...` | `NVME_TOPOLOGY_UNKNOWN` |
| **Namespace 共享屬性** | 出廠預設為可共享（`NMIC=1`）的 namespace | `SHARED_NAMESPACE_NOT_ALLOWED` |
| **子系統控制器** | 同一 NVMe 子系統在本機看到兩個以上控制器 | `OTHER_OR_UNKNOWN_SUBSYSTEM_CONTROLLER` |
| **SATA 安全狀態** | 不支援所需 Sanitize、Sanitize 已凍結（SD1），或 ATA Security 已啟用或鎖定 | `SATA_IDENTITY_CAPABILITY_OR_STATE_BLOCKED` |
| **連接拓樸** | 經由 RAID 卡、HBA 虛擬化或未受支援的擴充路徑呈現為虛擬碟 | `SATA_TOPOLOGY_UNSUPPORTED`、`DISK_PATH_UNSUPPORTED` |
| **既有儲存堆疊** | 仍存在啟用中的 LVM、md RAID、掛載點、swap 或 holders | `ACTIVE_STORAGE_STACK`、`MOUNTED`、`HAS_HOLDERS`、`ACTIVE_SWAP` |
| **韌體回報一致性** | 識別欄位空白、格式不符，或前後兩次查詢結果不一致 | `NVME_CONTROLLER_IDENTITY_MISMATCH`、`NVME_CONTROLLER_CHANGED_DURING_SCOPE_QUERY` |

---

## 3. 已驗證的硬體相容性規則

### 3.1 NVMe Namespace 清單查詢（`OACS` / `NN`）
- 不同廠牌 NVMe 對 `allocated-list` 與 `active-list` 的支援度不同，`storage-kit/aidc_storage/namespace_scope.py` 會依控制器回報的 `OACS` 與 `NN` 選擇對應查詢方式，並要求證明目標磁碟僅含單一有效 namespace。

### 3.2 雙埠企業級 NVMe（例如 Samsung PM1743）原生多路徑與控制器掛載檢查
雙埠企業級 NVMe（具備 `CMIC` 多控制器與 `OACS` 虛擬化管理能力）在 Linux kernel 6.8 下會建立原生 multipath head 裝置，且出廠 namespace 常預設為 `NMIC=1` 並掛載於多個實體／SR-IOV 虛擬控制器 ID 上。`aidc_storage_ipa` 採行下列嚴格放行條件：

1. **Multipath 裝置到控制器解析（`nvme_controller_of()`）**：
   - 當裝置為 multipath head 時，只有在該 `nvme-subsystem` 內**本機恰好只看到一個控制器**（PCIe 單埠直連），且該控制器下有對應的隱藏實體路徑時才接受，控制器編號直接由 `sysfs` 解析。
2. **可共享 Namespace（`NMIC≠0`）控制器掛載驗證（`namespace_attachment()`）**：
   - 當 `NMIC≠0` 時，透過 Identify CNS `12h`（`nvme list-ctrl /dev/nvmeC --namespace-id=N`）查詢已掛載控制器清單（上限 2047 筆）。
   - 清單必須包含本機控制器的 `CNTLID`，且本機在該子系統只看到一個控制器。
   - 若掛載控制器數大於 1（例如同時列出了第二埠控制器或 SR-IOV 虛擬控制器）：
     - 本機 PCI 裝置若有 `sriov_numvfs` 屬性，必須為 `sriov_numvfs == 0`。
     - 若控制器支援虛擬化管理（`OACS` bit 7），透過 `nvme list-secondary`（CNS `15h`）列出的本機次要虛擬控制器必須**全部離線**，且主控制器 ID 等於本機控制器。
   - 報告會完整記錄掛載控制器數量、前 16 個 ID、`sriov_numvfs`、虛擬控制器總數與在線數量；若不符上述條件則阻擋並附上 `attachment_evidence`。

---

## 4. 目前仍維持阻擋的邊界情境

- 可共享 namespace（`NMIC≠0`）若在本機同時看得到兩個以上控制器（例如雙埠同時接在同一台主機）、已啟用 SR-IOV VF（`sriov_numvfs > 0`），或有任何次要虛擬控制器在線，一律拒絕擦除。
- ATA Security 的 `frozen` 限制傳統 Security Erase。ATA Sanitize Block Erase 另行核對 Sanitize 狀態（SD0）、支援能力及 Security 是否啟用或鎖定。
- SATA 型號比對接受完整 IDENTIFY 型號，或 Linux SCSI MODEL 的前 16 字元（去除兩端空白）。例如 `EXSE4A0960GBRM2-00-DST061` 可對應 `EXSE4A0960GBRM2-`。WWN、序號及容量仍須核對。
