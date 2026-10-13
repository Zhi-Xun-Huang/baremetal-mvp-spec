# 術語與命名契約

版本：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。本表統一 UI、API、規格與測試用語；原始上游 enum 不翻譯後回寫。

## 1. 業務與操作

| 英文／識別字 | 中文用語 | 不代表什麼 |
| --- | --- | --- |
| asset | 資產 | 不等於 hostname、IP 或 Ironic node |
| node binding | 節點綁定 | asset ↔ Ironic node ↔ Redfish system 的已核對映射 |
| control / power domain | 控制／電源影響域 | 不是一律等於一個 node；共享控制域可影響多台 |
| inventory_inspect | 唯讀盤點（維護啟動） | 不保證不影響 OS；本機可能映射成 manual clean |
| metadata_reset | 重置磁碟中繼資料 | 移除分區／RAID metadata，不是完整安全擦除 |
| native_erase | 原生媒體擦除 | 按磁碟方法執行；完成不等於獨立 purge 認證 |
| raid_build | 建立軟 RAID | 不是 Ironic node rebuild，也不是 OS 重裝 |
| os_deploy | 安裝 OS | 不自動保證 cloud-init、driver 或網路已驗收 |
| os_reinstall | 重裝 OS | mapping 為 node rebuild；不等於完整媒體擦除 |
| deployment_release | 釋放部署 | mapping 為 undeploy；available 不等於資料可轉租戶 |
| acceptance_check | 基本部署驗收 | 不是完整硬體壓力、GPU FieldDiag 或 RDMA 效能診斷 |
| graceful request | 正常關機／重開請求 | 不是無條件保證實機永不硬斷電 |

## 2. 狀態與證據

| 英文／識別字 | 中文用語 | 定義 |
| --- | --- | --- |
| provision_state | 佈建狀態 | Ironic 權威原始狀態；與平台 job 分開 |
| power_observation | 電源觀察 | source＋time＋on/off/unknown；BMC 與 Ironic 可分歧 |
| readiness | 驗收就緒度 | 各 check 的結果；不改寫 Ironic active |
| health | 健康觀察 | 帶時效的 normal/warning/critical/unknown；基本驗收不代替進階診斷 |
| workload_ready | 工作負載可用資格 | 由狀態、證據、資格、同步、隔離條件導出，不是可手動切換的旗標 |
| release_ready | 資料釋放資格 | 該使用世代無工作負載且合格擦除；舊世代完成不永久有效 |
| deployment_generation | 部署世代 | 每次 OS 寫入／重裝的新識別；不以 IP、rootfs UUID 或 boot ID 代替 |
| boot_id | 開機識別 | 一次 OS boot 的 ID；同部署世代重開會變動 |
| observation | 觀察快照 | source、observed_at、received_at、raw artifact，允許 unknown/stale |
| qualification | 方法／組合資格 | 該硬體、firmware、runtime、方法的已驗證適用範圍；不是執行授權 |
| approval | 執行核准 | 綁定不可變 plan digest、範圍與有效期的授權；不是 JSON boolean |
| evidence | 執行證據 | 與 node/job/generation/runtime 關聯、帶來源的報告；console 截圖本身不足 |
| correlation | 關聯識別 | 讓資料可連到同一次執行；nonce/hash/ID 不能單獨證明可信來源 |
| attestation | 可信證明 | 需明確信任根；本 MVP 的 SSH 查詢不是 TPM measured-boot attestation |

## 3. 執行、安全與逾時

| 英文／識別字 | 中文用語 | 定義 |
| --- | --- | --- |
| plan | 不可變執行計畫 | 固定操作、影響域、版本 refs、timeout／acceptance profile 與 digest |
| job / step | 任務／階段 | 一次平台執行意圖及其細分；不宣稱硬體一定遵從平台 |
| submission intent | 提交意圖紀錄 | 送外部 mutation 前持久化的內容與識別；寫了 intent 不等於已送達 |
| mutation dispatcher | 變更派送器 | 首版唯一持有外部變更憑證與送出權限的元件 |
| durable fence | 持久化隔離記錄 | 禁止衝突變更，跨程序重啟保留；不是 DB session lock 或上游硬體鎖 |
| worker lease | worker 存活租約 | 執行者心跳；過期不能解除 fence 或批准重送 |
| dispatcher epoch | 派送器世代 | 平台 DB 的 ownership/CAS 版本；Ironic/BMC 不會自動驗證它 |
| idempotency key | 去重鍵 | 同 scope、同 payload 回原 job；不保證外部 exactly-once |
| reconcile | 對帳 | 讀取可信外部結果、背景操作與舊 sender 狀態；不是 retry |
| retry | 重試 | 再送請求；未知 mutation 不重送，readonly 查詢可限定重試 |
| timeout / deadline | 逾時／截止時間 | 超出平台觀察／等待預算；不代表 hardware 已停止 |
| heartbeat | 存活／進度心跳 | 證明仍收到訊號；不等於正在前進或操作已成功 |
| stop-after-current-step | 停止後續階段 | 不送下一個未提交 mutation；不能撤銷已送 sanitize |
| external state drift | 外部狀態偏移 | 觀察偏離當次 plan／預期；不代表平台能攔住所有外部 CLI |
| revocation / rollback | 撤銷資格／回退版本 | 限制未來提交；不能復原已擦資料或中斷不可逆步驟 |

## 4. 統一書寫

- API 使用 `operation_id`、原始 `job_state`、`reason_code`；UI 可加中文，但不新增同義狀態。
- check 結果使用 `pass / fail / unknown / stale / not_applicable`；必填項不允許 not_applicable。JobStep enum 另依[操作表](OPERATIONS-AND-STATES.md)。
- `unknown` 是證據不足，`fail` 是有可信的不符合證據，`stale` 是曾有結果但已過期／世代改變。
- 「支援請求」「實測行為」「量產資格」分開；不得用一個 supported 欄位覆蓋三者。
- 格式容量保留 bytes／GiB／GB 原始單位；不能把廠商 960 GB 與 OS 894.3 GiB 誤判為少容量。
