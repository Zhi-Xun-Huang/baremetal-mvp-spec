# 通用儲存步驟：候選規劃器與模擬器

2026-10-16 更新 erase-only 契約。**本包仍是純規劃／模擬，不能直接執行擦除或建立 RAID。**
舊六碟工具及已發布 IPA 完全保留，沒有覆蓋或自動註冊新 clean step。

## 已實作的分工

| 工作 | 負責者 | 範圍 |
| --- | --- | --- |
| 磁碟身分／角色／擦除方法規劃 | 共用 planner | W-07 最新完整磁碟報告＋版本化 profile |
| 完整回收 | 未來 Ironic/IPA adapter | 經批准的 OS＋data 成員逐顆擦除 |
| 僅重裝 OS | 未來 Ironic/IPA adapter | 只碰 OS 成員；保留 data |
| OS RAID1／部署／開機 | Ironic | 只用兩顆明確 OS 成員 |
| data RAID／檔案系統／掛載 | 部署後 Ansible | 不能碰 OS 成員或其 partitions/md/holders |
| 最終交付 | 平台 | OS 與 Ansible 驗收都通過；Ironic active 不代表全部完成 |

這是我們選定的責任分工，不是 Ironic 本身不能做 data RAID。
官方依據：[Ironic 2025.1 RAID](https://docs.openstack.org/ironic/2025.1/admin/raid.html)、
[cleaning](https://docs.openstack.org/ironic/2025.1/admin/cleaning.html#storage-cleaning-options)。

## 三層契約

新增 `erase-only` 模式：os_raid=none、os.count=0、data_raid=none、data.count 為任意正整數。
必須提供精確覆蓋全部磁碟的 `{"os":[],"data":["<WWN>","..."]}` bindings；無預設全碟授權。
data 在此模式只是擦除目標分類，data_owner=none，**沒有 OS RAID、data RAID 或 Ansible handoff**。
可混合 SATA／NVMe，以 selector（例如 min_size_bytes=1）加 bindings 選盤；每顆依各自 transport／
supported capability 選 profile 明列方法。單顆亦可；能力 unknown、額外盤、重複身分仍拒絕。
`full-recycle`／`os-reinstall` 仍保持兩顆 OS RAID1，不接受 erase-only profile，反向混用也拒絕。
CLI `--mode erase-only` 輸出只有 plan.json 與 candidate-manifest.json；simulate 不產生 RAID／handoff。
`demo.erase_inputs(count)` 提供純合成混合介面測試資料，無實機資訊。

1. `aidc-storage-profile/v1`：規格 ID／版本、OS/data 各自盤數與 selector、允許方法的偏好順序。
   目前 OS 配置支援兩顆 RAID1；data 可為 none/0/1/5/6/10/jbod，但只是交接意圖，並未實作建立。
2. `aidc-storage-plan/v1`：每台獨立 plan UUID，綁 node／inventory run／profile hash／每顆 WWN、serial、model、容量、transport。
   計畫不能超過來源盤點的 30 分鐘期限；`executable=false`、`qualified=false`。
   `forbidden_operations` 明列禁止全域 RAID 刪除、全碟 metadata wipe、自動格式化／擦除降級；
   OS-only 另禁止 data erase／data RAID create／data format。這些是未來 adapter 必須強制執行的約束，非現有 Ironic API 欄位。
3. `aidc-data-storage-handoff/v1`：Ansible 的 data 成員與禁止碰觸的 OS 成員。
   `format_authorized=false`，既有陣列不自動 recreate；OS-only 一律 `validate-existing-only`。

selector 只接受精確 model／transport 與容量上下限。不依裝置名稱或排序配角色。
相同型號／容量無法區分 OS/data 時，必須另外提供人工確認的 WWN bindings：

```json
{"os":["synthetic-wwn-00000","synthetic-wwn-00001"],"data":["synthetic-wwn-00002"]}
```

每顆磁碟恰好屬於一個角色；缺盤、額外盤、重複 WWN/serial、角色歧義、selected disk 能力不完整即拒絕。
沒有總盤數硬上限，但每份 profile 的角色盤數必須精確吻合。CLI JSON 上限 4 MiB／巢狀容器 64 層，並非無限記憶體服務。
支持的候選方法：NVMe sanitize block/crypto、NVMe format user-data/crypto、ATA sanitize block/crypto。
這是規劃用名稱，不代表已實作或驗證相應命令；不自動降級到 metadata wipe／shred／其他方法。

## 本地體驗（PowerShell，Python 3.10+，不用安裝套件）

先進入本 README 所在的 `storage-kit` 目錄。以下只產生合成檔案；資料夾必須尚未存在。

```powershell
python -m aidc_storage.demo --output-dir demo-input
python -m aidc_storage plan --inventory demo-input/inventory.synthetic.json --profile demo-input/profile.synthetic.json --mode full-recycle --output-dir demo-plan
python -m aidc_storage simulate --plan demo-plan/plan.json --inventory demo-input/inventory.synthetic.json --profile demo-input/profile.synthetic.json --output demo-success.json --verbose
python -m aidc_storage simulate --plan demo-plan/plan.json --inventory demo-input/inventory.synthetic.json --profile demo-input/profile.synthetic.json --failure-at 2 --output demo-uncertain.json --verbose
```

成功模擬 exit 0；模擬不確定結果 exit 2，後續 OS RAID／Ansible 交接均不放行；輸入錯誤 exit 1。
`--verbose` 顯示階段、方法、角色與數量，不顯示完整報告或原始工具輸出。
計畫／報告一律不覆蓋舊檔；部分輸出或失敗保留供檢查，不自動重跑。
模擬輸出先記錄 `validation-pending`；輸入驗證失敗留下 `validation-blocked`，不是空白成功報告或擦除結果不明。
每份模擬結果記錄實際核對的 inventory run／hash／時間；只供本地追蹤，不是實機擦除證據。

僅重裝 OS：另以 `--mode os-reinstall --output-dir demo-os-plan` 產生計畫。
兩顆盤、不含 data 的例子：`python -m aidc_storage.demo --data-disks 0 --output-dir demo-two-disk`。
這不代表 GB300 規格；正式 profile 需要供應商配置與現場槽位盤點，不從機型名稱推定。

輸出：

- `plan.json`：規劃與界限，不是 Ironic clean-steps JSON。
- `target-raid-config.candidate.json`：只有 OS RAID1 的候選 Ironic 配置；不可未經驗證就使用。
- `ansible-handoff.candidate.json`：data 儲存交接，不是可執行 playbook。
- `candidate-manifest.json`：將上述三檔的 canonical JSON SHA256 綁回 node／plan；
  未來 adapter 必須一起核對，不能只拿無節點欄位的 Ironic RAID 設定直接使用。hash 仍不代表授權或來源認證。

測試：`python -m unittest discover -s tests -v`。

## 不能跳過的下一階段

目前 simulator 不檢查真實掛載、swap、holders、韌體、控制器、NVMe allocated namespace 或命令輪詢；
報告的 supported 不等於 qualified。WWN/hash 能做一致性檢查，不能證明硬體來源真實或操作者已授權。
本包沒有 approval service、外部鎖、持久 job、CAS 或斷線 resume，不能作為實機的授權邊界。

整合 IPA 前，要實作及驗證獨立 adapter：執行前即時核對全部身分／使用狀態與 controller-wide 作用域；
OS-only 禁止通用 `raid.delete_configuration` 或全碟 metadata wipe，並核對 automatic cleaning 不會額外清除 data。
硬體 RAID、SAS、multipath、外接 SAN／USB、隱藏成員及不明能力不可直接放行。
結果不明時停止且保留紀錄，不改方法、不 reset、不重送；逐碟命令完成也不是獨立 purge 認證。

之後 Ansible 仍須單獨驗證：重跑不格式化、既有陣列不重建、fstab 使用穩定識別、開機組裝、同步完成及故障恢復。
OS-only 保留 data 不代表 data 一定能重新掛載，需要在新 OS 驗證相容性與資料可讀性。
