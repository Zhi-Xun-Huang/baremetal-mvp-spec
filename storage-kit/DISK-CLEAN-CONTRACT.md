# Opt-in disk-clean 實驗室驗收契約（2026-10-16）

0.3.1 程序觀察修正：`multipathd` 名稱只作觀察，不獨立授權或阻擋。
實際 map／holder 仍由完整圖形檢查拒絕，掛載、block／檔案系統 FD、
相關 NVMe controller FD 與掃描不完整仍阻擋。其他儲存服務暫採保守拒絕。
純 `process_policy` 不接觸 OS，也不授予擦除權限；adapter 必須提供完整、
已驗證裝置號範圍，並在每次判斷前保存初始／最新快照與有界原因證據。
不得自動關閉 multipathd、強制移除映射或將未知占用解讀為閒置。

本檔是主 agent 的 adapter 契約摘要，非純 planner 已實作內容、不是實機授權或量產資格。
Worker 只審查本檔與 storage-kit 的純合成 closure planner／測試；不能讀實機 adapter／報告。

## 人工執行邊界

- 獨立 manual clean step `deploy.aidc_disk_clean`，priority=0、abortable=false，不由 automatic cleaning 選取。
- 新包僅對這個明確 opt-in 步驟提供實際執行能力；舊 storage erase／OS RAID release lock 保留。
- 必要參數：expected_node_uuid、expected_macs、run_id、expected_devices（WWN、serial、model、size_bytes、transport 完整集合），
  execution_authorized=true、destructive_confirmation=`ERASE ALL LISTED DISKS ON <UUID>`、
  exclusive_window_confirmed=true、storage_retired_confirmed=true、timeout（60～7200 秒／顆）。
- 單機全碟回收，不接受 OS-only、部分選盤、少列或額外盤。無固定總盤數；仍受報告大小及資源防護。
- JSON 必須由操作者核對後手動送出；產出 armed JSON 不等於主 agent 可對機器執行。
- UUID/MAC/完整穩定身分集合及 runtime/native scope 是一致性檢查，不是硬體來源認證。

## 順序與證據（主 agent adapter 的責任）

1. 在任何 IO 前檢查 release／參數／明確確認；global 非阻塞 flock＋run claim。
2. W07 重新採集，報告先 append-only 保存；完整 coverage、node/MAC 與實體身分精確符合。
3. W08 erase-only 計畫（30 分鐘 freshness）＋每顆即時 native scope／firmware＋工具 runtime。
   Native probes 本身另外保存在 disk-clean report，後續每次重探必須相等，不只依 planner 的方法名稱。
4. 收集 usage snapshot；`teardown.plan_teardown()` 驗證 transitive closure、kernel holders、DM table backing、VG 完整 PV 集。
5. 在第一個 deactivation／native command 前及每次命令前重新採集核對全部目標、路徑、韌體／scope／runtime。
   DM 停用順序由 snapshot closure 計畫釘選；每次重算剩餘 action 必須完全一致。
6. 每個動作之前保存 intent，再執行；結果後保存 completed 或 failed-or-uncertain。保存失敗立即停止，不送下一條命令。
7. 逐顆原生擦除完成後核對身分、signature 空與 partition tree 空；全部完成後再重新盤點。
8. 不接 RAID、Ansible、OS 部署，不自動 fallback/retry/reset/resume。唯一正常完成 status=completed；qualified 永遠 false。

## 擦除方法的實作範圍

- NVMe：direct controller、sysfs controller/namespace 實際關聯、單一 allocated namespace、已知 OACS/FNA。
  FNA 若表示 controller-wide，仍須證明 PCIe subsystem 只有該 controller、allocated namespace 恰為目標一個且 NMIC=0；
  未知／其他 controller／shared namespace 全拒絕。Format SES=1，保留原 LBAF/MS/PI/PIL，不發 all-namespace ID。
  Native command exit＋重新 identify／signature／partition 檢查，不宣稱 sanitize-log 證明 Format 完成或獨立 purge 認證。
- SATA：direct ATA、身分一致、Sanitize Block Erase 支援、unlocked/password-disabled、事前 sanitize idle；
  開始後輪詢 SD0＋last_success，timeout／未知結果停止，不改成 ATA security erase 或 overwrite。
- 其他 transport／未知／不完整能力拒絕；不能宣稱所有硬體都一定有可用方法。

## 安全停用的狹窄範圍

規劃器支援未掛載、無 swap 的 LVM `linear`、`striped`、`thin-pool`、`thin` 映射。每個映射的開啟計數必須等於範圍內直接引用它的上層 LVM 映射數；沒有上層映射的 leaf 必須為零。只有在所有底層裝置與 PV 都位於選定實體磁碟內，
VG 無 missing PV、shared/foreign、未知欄位。執行 exact-name `dmsetup remove`，不用 force/deferred/retry，不刪 LVM metadata。
依 holder 順序先停用上層 LV，再停用 pool 和資料／中繼資料映射。active md、crypt、cache、傳統 snapshot、multipath、跨範圍／缺盤 VG、已匯入 ZFS pool 或使用中的 Ceph 裝置均會阻擋操作。
未組裝的舊 filesystem／RAID／Ceph／ZFS／APFS 簽章不是拒絕硬體查詢的理由；native erase 不靠掛載／解密／FS parser。
工具無法驗證的使用狀態拒絕，不能把無掛載或無 holders 說成已從叢集退役。

## 明確限制

- flock＋claim 只在同次 ramdisk 開機期間有效，**不是跨重開機的 durable job／exactly-once**。
  clean failed／timeout 後先讀 conductor 報告，不重送同一 JSON；無法判斷原生擦除是否繼續時不可重開機或換方法重試。
- 對其他 OS／host／Ceph cluster 的退役必須由操作者確認，掃描 /proc 不能證明外部完全沒有使用者。
- 不能將 synthetic tests／發布 active/private 當成硬體方法資格或成功擦除證據。
