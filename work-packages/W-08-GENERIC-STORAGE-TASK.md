# W-08：通用儲存生命週期候選版

日期：2026-10-15。狀態：本地候選；不是實機操作或 purge 認證。

## 決策

- 2026-10-16 延伸：硬體盤點獨立於既有磁碟內容，規劃／使用狀態失敗不可丟掉已採集資訊。
  erase-only 可用一顆或任意正數 SATA／NVMe 混合盤，明列全部 WWN；os.count=0／os_raid=none／data_raid=none。
  此模式 data_owner=none，不建立 RAID、不輸出 Ansible handoff；其他模式仍固定兩顆 OS RAID1。

- 共用純函式規劃器／模擬引擎，硬體規格由版本化 profile 描述。
- 每台根據最新 W-07 報告產生獨立、限時、綁定 node/run/WWN/serial 的計畫。
- Ironic 僅建立 OS RAID1；data RAID／檔案系統／掛載交給部署後 Ansible。
- 完整回收擦除 OS＋data；僅重裝 OS 必須保留 data，不使用全域 RAID 刪除。
- 未選定磁碟、角色歧義、能力 unknown、身分漂移、逾時／不確定結果皆停損。
- 不按 /dev/nvmeXnY、盤序、機名或「都是 GB300」推定身分。

## 本批交付

`storage-kit/` 的 stdlib CLI、profile／manifest 契約、合成 fixtures、規劃與失敗模擬測試、README。
編譯器輸出是候選計畫，不是可以直接送 Ironic 的 clean-steps。
`target-raid-config.candidate.json` 只描述 OS RAID；Ansible manifest 不含可直接執行的 playbook。
執行器沒有 LinuxIO、subprocess、shell、SDK、IPA entry point 或真實擦除／組 RAID 方法。

## 真實執行前仍需完成

1. 確認現場槽位與 OS/data 角色；產生並審核單機計畫及外部授權。
2. 新增獨立、版本釘選、受驗證的 IPA adapter，重查韌體／控制器／allocated namespace／sanitize scope。
3. 確認 mounted/swap/holders／多路徑／遠端儲存／控制器隱藏成員及故障狀態。
4. 驗證 OS-only teardown／metadata 清理不會跨到 data，且 automatic cleaning 不會另外全碟擦除。
5. 驗證每種命令／工具版本的開始、輪詢、完成與不確定結果處理，保存外部證據。
6. 測試 EFI、OS RAID 開機與故障替換；Ansible 禁止修改 OS 成員，重跑預設不格式化既有資料。
7. 上傳新 IPA、切換節點、授權擦除均為另一次明確實機操作，不由本包自動執行。

## 驗收

- 不限制總磁碟數；仍受 profile 明確數量約束。
- 同規格多節點使用同 profile，輸出不同的單機計畫／hash。
- 角色歧義、額外盤、重複身分、能力 unknown、過期、篡改、漂移均拒絕。
- 完整回收與 OS-only 的 erase scope、OS RAID、Ansible preserve 行為可測。
- 任何 erase failed/uncertain 之後不進 OS RAID／部署／Ansible；不自動 retry／fallback。
- 全部驗證只使用合成資料，不讀現場報告，不連線、不修改舊工具／IPA／前端。
