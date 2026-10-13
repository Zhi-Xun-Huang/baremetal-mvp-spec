# 本地歷史資料匯入 — 2026-10-13

此批只由主 agent 本地處理，未使用 workers／外部 CLI 模型，未查詢 SSH／OpenStack／BMC，未上傳映像本體、发布或修改實機。

## 範圍與來源

- aidchulk03 的真實 Ironic node UUID：來自 ironic-lifecycle/README.md 與 redfish-boot-capabilities-20261007.json，asset_id 為本地展示 ID，system_id 為節點限定的本地 Redfish 路徑參考；不是權威資產／control-domain 綁定。
- Linkwing HULK-R1、BIOS 00.51、當時 PowerState=On、Status.Health=OK：2026-10-07 07:12:20.225339 UTC Redfish 歷史快照。On／OK 不表示今日電源、就緒或硬體資格。
- OS kernel、enp4s0f0、192.168.2.30/24、gateway、六碟 MD 成員與掛載／同步：2026-09-30 09:27:01.387125 UTC final-verification.json。root RAID1 當時 resync=24.3%、RAID5 resync=PENDING；不表示目前仍在同步。
- 六個保留 Glance 項目的 UUID、名稱、SHA512、格式、大小、當時 status、updated_at：glance-catalog-result-20261007.json 的 images_after；匯入 metadata 收集時間保守採 finished_at，與 Glance updated_at 分開。未匯入 deleted／backups。
- 缺少 CPU／GPU／memory、架構、maintenance、當前 provision/job/readiness、權威資產與 domain、版本化範本與任務時保持 unknown／空清單；不由名稱 v1/v2 造出 Glance 版本號。

匯入只白名單擷取；排除 driver_info、憑證、ConfigDrive、SSH key/fingerprint、serial／WWN、Glance owner 與 object paths。雜湊是歷史 metadata，未讀取映像本體重新計算，不聲稱內容完整性已重驗。

## 使用與隔離

「資料集」切換會返回第一頁／清除舊 cursor、重設合成情境；快照禁用情境修改。dataset=snapshot 查詢參數沿用於列表／詳情／目錄並支持重新整理。原合成 fixtures 保留；快照無可執行 eligibility、無假 job/template，不提供 mutation API。

前端 source／dist、真實資料測試和匯入截圖已包含歷史實機資料。不是安全隔離／RBAC，資料可由本地 bundle 讀取，不能發布或沿用合成資料外送授權；AGENTS.md 已加上此限制。BUILD01 及純合成驗證報告保持歷史版本，最新源碼 manifest 為 BUILD02-LOCAL-IMPORT.json。

## 驗證

- vue-tsc／Vite build 通過，保留 Element Plus >500 kB chunk warning。
- 54 unit/component tests 通過；含四個新增匯入隔離／未知狀態／六映像／禁用操作／cursor／敏感欄位排除測試。
- 13 Playwright browser tests 通過；含快照切換、Storage、映像摘要、無真實範本、reload、返回合成，以及只請求 localhost 的回歸測試。
- 六個 UUID 對應的名稱、SHA512、大小逐一比對原始 images_after，差異 0。
- 人工檢視 import-aidchulk03-storage.png、import-glance-metadata.png；測試自己的 4173 預覽由 Playwright 收尾，不接管使用者 5173。

此報告是本地展示匯入驗證，不是正式 M1 sign-off、即時同步或實機 qualification。
