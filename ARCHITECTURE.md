# MVP 元件、部署拓撲與隔離契約

版本：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。以下是待 review 的首版架構，不是已部署系統；不選定前後端框架、不改現用 Kolla。

## 1. 最小拓撲

```text
維運瀏覽器 ──受控入口／認證── 平台 API
                                  │
                          durable DB／事件／計畫
                           │                 │
                     唯一變更派送器       唯讀觀察／驗收 collector
                           │                 │
                   固定 OpenStack/BMC     Ironic/BMC GET、OS SSH
                       adapter               │
                           │             驗收／raw artifacts
               Ironic / Glance / Neutron     │
                    │                       │
               既有 PXE／IPA           受保護 artifact store

平台 API／dispatcher／observer ── metrics、遮罩事件 ── 監控／告警
瀏覽器 ──獨立受控入口── BMC Web KVM（首版外部開啟，不代理密碼）
```

線條是依賴／資料流，不是允許所有方向的網路。OS SSH 只走已核對的管理來源與目標網路；與 provisioning、BMC USB、租戶網路分開。

## 2. 元件與信任邊界

| 元件 | 首版職責 | 權限／不能做 |
| --- | --- | --- |
| API／UI | SSO/RBAC、草稿／plan／approval、job 查詢、eligibility | UI 無 OpenStack/BMC/SSH secret；API 不直接送硬體 mutation |
| Durable DB | jobs、step intent、fences、approvals、事件序號、版本與證據 references | 唯一平台提交記錄權威；Redis／記憶體 queue 不能代替 |
| Mutation dispatcher | 固定 adapter、每次 dispatch 前 gates、保存回應、停止後續 | P0 單一活躍實例、單機 mutation；不提供任意 shell／REST passthru |
| Observer／reconciler | bounded GET、外部狀態快照、drift、失敗對帳 | readonly 憑證；不得為修狀態送 power/clean/rebuild |
| Acceptance collector | 嚴格 host-key SSH、固定 readonly 檢查、保存報告 | 不持 BMC power／Ironic mutation 權限，不執行上傳任意程式 |
| Artifact store | raw report、manifest、遮罩 logs、保留與權限 | 原始機敏 artifacts 加密／限權；內容 digest＋DB references；失敗證據不能覆寫 |
| Secret provider | versioned secret references、短期 credential、存取稽核 | 優先現有受管秘密庫；lab 可採隔離密文／掛載，但不放 repo／JSON／UI |
| Monitoring | metrics scrape、告警投遞、服務可用性、事件深連結 | 不是狀態或擦除證據權威；不能以告警處理 script 自動 ForceOff |
| NetBox adapter（P1） | 指定資產欄位的唯讀同步 | 不覆蓋 observed inventory；不能接管 Ironic lifecycle |

DB 候選為 PostgreSQL，仍須 Q-01 定稿；以下要求是語義而不是選用它的授權。即使採 PostgreSQL，也只用短交易的 row lock/CAS 保護持久化記錄，不能持有數小時 transaction 當硬體 lock。資料庫 row／advisory lock 的生命週期不是跨程序的硬體隔離保證。[PostgreSQL locking](https://www.postgresql.org/docs/current/explicit-locking.html)。

## 3. Durable fence 的最小可實作方案（P0）

### 3.1 資料契約

| 記錄 | 最小內容／不變條件 |
| --- | --- |
| ResourceFence | resource_key=node/domain、holder_job_id、epoch、held/quarantined/released、reason、created_at、release evidence；未釋放的同 key 不得有第二個 owner |
| DispatchIntent | intent_id、job/step/plan_digest、payload_digest、resource keys、dispatcher epoch、prepared/sending/acknowledged/rejected/outcome_unknown、request IDs；同 logical step 只能有一次 mutation submission claim |
| WorkerLease | worker_id、epoch、last_seen、expires_at；只代表程序觀察健康，不決定 fence 是否可釋放 |
| FenceRelease | 當次 external terminal/idle evidence、未提交後續確認、舊 sender 不再能送出之證據、actor；不能只存「管理員確認」 |

跨 node/domain 取得隔離時，依固定 key 順序在短交易內取得全部或全部不取得。先建立 resource 記錄並以 unique/CAS 約束競爭，不能鎖一個尚不存在的 row 就當成功。必要證據有 durable artifact reference＋digest 後，才能落成功結果／釋放 fence。

### 3.2 提交與恢復

1. 在 DB 內固定 plan、approval 消耗關聯、fences 與 payload intent；禁止兩個 job 競爭派送。
2. 派送器核對 epoch／lease、gates 與停止旗標，將 intent 改為 `sending` 並 commit，才呼叫固定外部 mutation；不得有 SDK／HTTP／proxy 透明自動重試。
3. 明確接受保存為 acknowledged，可信證明未接受／未產生副作用的拒絕保存為 rejected，其餘結果不明保存為 outcome_unknown；不能只依4xx/5xx碼判定無副作用。持續保存外部觀察／completion，acknowledged 只是已接受，不是完成。
4. `sending` 後 crash／read timeout／回應遺失，進 outcome_unknown＋reconciling；接手者不再次提交該 intent，即使可能根本尚未送達。
5. 只在可靠證據證明沒有外部工作、沒有仍可能送出請求的舊 sender、沒有未提交衝突後續時釋放。無法證明則 quarantine＋awaiting_operator。

DB epoch/CAS 只能阻擋舊程序改平台 DB。**Ironic／BMC 不會自動消費此 epoch，不能阻止已持憑證且暫停的舊程序稍後送請求。** 首版只有一個帶 mutation 憑證的派送器，沒有 lease 到期就自動啟用第二個 sender。接手須核對舊程序停止／隔離送出路徑及可能 in-flight 請求，之後先唯讀對帳；吊銷憑證也不能撤銷已接受的請求。

此設計偏向「不明時可停住」，不宣稱外部 exactly-once。P0 不做 active-active mutation workers、自動 leader failover、多節點並行。將來並行／HA 需獨立 dispatch gateway／上游 fencing 與 fault-injection 設計，不能僅增加 Redis lock。

### 3.3 平台以外的行為

CLI、BMC Web、其他管理平台、Ironic conductor 背景任務與 IPA command retry 不受平台 fence 完整控制。上游存在 command retry、power sync、maintenance pause/abort 等設定，不能把「平台不重送」寫成整條链路不重送。[Ironic 2025.1 configuration](https://docs.openstack.org/ironic/2025.1/configuration/config.html)。

P0 CompatibilityProfile 必須匯入實際有效設定／driver 行為與受限入口的驗證證據：agent command 重試／dedup、callback 時限、power sync／失敗恢復、automated_clean、maintenance 副作用。未確認破壞 step 重試不會再觸發 erase，或 timeout 會導致不安全 reset 的組合，不得啟用 native_erase。這裡只讀審查，不自動調整全域配置。

外部操作偏移由觀察偵測，不宣稱即時完全攔截。Ironic maintenance flag 不是本平台 quarantine 的同義詞；不可對未知 erase 自動 `maintenance_set` 來隔離，須走已驗證 profile／核准恢復 plan。

## 4. 部署與失效策略

| 情境 | P0 行為 |
| --- | --- |
| API／瀏覽器重啟 | 任務與 fence 在 DB；未取消硬體操作 |
| Dispatcher crash／lease 過期 | 停新 mutation；不自動故障接手 sender；observer 可繼續收證據 |
| DB／secret provider 不可用 | 無法 durable 保存／確認授權則不送新的 mutation；已送硬體操作不因服務失效中斷 |
| Artifact／事件保存失敗 | 未派工前阻擋；已派工後 evidence pending／quarantine，不推定成功 |
| Metrics／告警服務失效 | 告警降級明示；平台 durable events 繼續；必要告警服務不可用時停止新破壞派工，既有 erase 只觀察 |
| DB 備份回復／快照倒退 | 全部未確定 intent/domain quarantine，對帳後才能重新派工；不得以回復後「沒有job」判斷空閒 |
| 所有平台元件與Kolla同主機 | 可以是 lab 候選，但同失效域、無 HA；不得標 production-qualified |

首版不要求 Kubernetes、Kafka、distributed workflow engine 或 OpenTelemetry collector。框架／DB／監控產品由工作包 proposal 定稿；語義、資料保存與負面測試不可因工具不同而刪掉。Prometheus-compatible metrics＋JSON structured events 是契約，不是現在安裝監控堆疊的指令。

## 5. 待定邊界與工程入口

- 可信 SSH host-key bootstrap、readonly collector 的映像整合、Ironic retry profile 是 M0/M1 的設計／M2 lab 的啟用門檻，未驗證時只可 mock。
- 元件資料與計時契約見[Runtime contracts](RUNTIME-CONTRACTS.md)，版本相容／發佈見同文件第4節。
- Gate 覆蓋與跨元件 fault tests 見[追溯矩陣](TRACEABILITY.md)，實作工單需引用相同 IDs。
- Q-01 技術棧尚未核准；48 櫃實際容量與 GB300 shared-domain 尚未確認，本圖不是量產 rack 拓撲。
