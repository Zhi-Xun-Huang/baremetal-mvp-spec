# W-01 威脅模型（Threat Model）

文件版本：`0.3.0-draft（候選，待主agent／召集人驗收）`｜規格基準：`baremetal-mvp-spec v0.2.0-draft`。

範圍與方法：只以baseline文件推演**合成**濫用情境與fail-closed控制（審查種類＝SC，見REVIEW-REPORT §2）。未執行任何mock／integration／lab／滲透測試；未連線實機。所有例子ID為合成（`*-syn-*`）。控制欄引用baseline既有ID；「缺口」欄指向[FINDINGS](FINDINGS.md)。

## 1. 資產

| 資產 | 說明／baseline來源 |
| --- | --- |
| 客戶磁碟資料與擦除結果 | 不可逆；native erase不可中斷（D-08；MVP §5.3） |
| 控制域電源／開機狀態 | 共享域reset影響多台（MVP §1.3；D-12；G-01/03） |
| 外部mutation憑證 | 只在單一dispatcher（ARCH §2/§3.2）；observer／collector唯讀 |
| BMC／OpenStack／SSH secrets、ConfigDrive | 只以secret_ref存放（MVP §5.4；D-09） |
| Durable DB紀錄 | plan／approval consumption／DispatchIntent／ResourceFence／FenceRelease／job結果（ARCH §3.1） |
| 證據artifacts | raw report、erase逐碟證據、AX輸出；digest＋不可覆寫（ARCH §2；Runtime §1.1） |
| 不可變版本 | image／IPA manifest／template／Timeout／AcceptanceProfile（D-05；Runtime §3.1/§4.1） |
| 告警／事件鏈路 | AL-01～AL-10、durable outbox（Runtime §1.2/§1.4） |

## 2. 信任邊界

| ID | 邊界 | 不可信方向／要點 |
| --- | --- | --- |
| TB1 | 瀏覽器／API client → 平台API | 所有輸入不可信；UI disabled不是安全邊界（OPS §8(3)）；授權與遮罩在backend（F002） |
| TB2 | 平台DB紀錄 → 外部Ironic/BMC | DB epoch／CAS不被上游驗證（ARCH §3.2末段）；平台不重送≠全鏈路exactly-once（F004） |
| TB3 | 平台 → 舊／暫停的sender程序 | 舊sender仍持憑證可能延遲送出；撤銷credential不撤銷已接受／在途請求（F003） |
| TB4 | 上游conductor／IPA／BMC背景行為 | command retry、power sync、automated_clean、maintenance副作用不受fence控制（ARCH §3.3） |
| TB5 | guest OS／collector輸出 → 平台 | guest可偽造marker／hash；SSH查詢不是TPM attestation（Runtime §2.2；GLOSSARY attestation） |
| TB6 | IPA runtime report → 平台 | 自報hash只能佐證；JSON boolean不是授權token（MVP §5.3；Runtime §4.1；Q-06） |
| TB7 | 日誌／inventory／上傳JSON → UI／儲存 | 視為不可信資料：escape、size／depth、archive path（MVP §5.4；Runtime §1.2） |
| TB8 | 跨scope／專案 | 查詢與idempotency replay皆每次重授權，不洩漏存在性（OPS §4.2；W-02任務書§5） |
| TB9 | DB備份回復 | 回復後的「沒有job」不代表idle（ARCH §4；T-44） |

## 3. Actors

| Actor | 能力假設 |
| --- | --- |
| 授權operator（含誤操作或惡意內部人） | 可建plan／提交已核准job；不可自批量產破壞操作（MVP §5.1） |
| approver（含共謀） | 可批准指定digest；不能修改已核准版本 |
| 外部管理員／其他排程器 | 直接用CLI、BMC Web改power／state（MVP §9.3；T-17） |
| stale sender | crash／暫停後恢復的舊dispatcher程序，仍持憑證 |
| 上游自動行為 | conductor retry、IPA command重放、power sync |
| 惡意或受損guest OS | 偽造collector輸出、phone-home、時間（1970） |
| 惡意log／report內容提供者 | 在IPA／OS輸出塞HTML、token、路徑穿越 |
| 跨scope使用者 | 猜job_id／Idempotency-Key查他人資料 |
| DB維運者 | 執行備份回復 |

## 4. 濫用情境與fail-closed控制

| ID | Actor／情境（合成） | baseline控制 | fail-closed預期 | 缺口 |
| --- | --- | --- | --- | --- |
| TM-01 | stale sender：`dispatcher-syn-1`在sending後暫停，lease過期，observer見idle；舊程序恢復後送出延遲請求 | ARCH §3.2(4)(5)；OPS §4.2；AL-02；T-30 | 不啟第二sender、不釋放fence；release需F003 R1～R5；正常完成路徑不需reset／全域撤權 | F003 |
| TM-02 | 平台crash於prepared／sending各切點 | ARCH §3.2；T-29 | 按§5切點表；sending永不重送；prepared接手需F004四條件 | F004 |
| TM-03 | DB維運者回復備份到sending前 | ARCH §4；T-44；AC-21 | 回復窗口內intent與domain全部quarantine；prepared接手禁止；外部對帳後才恢復 | F004 |
| TM-04 | 上游conductor／IPA對erase command自重試；SDK／proxy透明重試 | ARCH §3.2(2)禁止透明重試、§3.3；Runtime §4.2；T-43；AC-20 | 平台呼叫≤1；未有可信dedup證據的上游組合不得qualified／不得native_erase | F004；Q-15 |
| TM-05 | 外部管理員經CLI／BMC更改power，或循合法的undeploy→manage→clean路徑改變狀態 | MVP §9.3；OPS §4.2；EXTERNAL_STATE_DRIFT；AL-03；T-17 | drift保留、停後續mutation、fence保留待對帳；不宣稱平台攔得住 | — |
| TM-06 | operator對未驗證共享域中單節點送OP-14 | MVP §1.3；D-12；T-25/40 | `CAPABILITY_UNVERIFIED`；唯讀；不以DOMAIN_BUSY或全域鎖代替域資格 | F001 |
| TM-07 | client在plan／job request夾明文password、外部URL、shell字串 | MVP §8；§5.4；T-20/35 | backend allowlist拒絕且不持久化／不回顯；只接受secret_ref；UI過濾不算控制 | F002 |
| TM-08 | 惡意log：IPA輸出含`<script>`、token、`../../`archive路徑 | Runtime §1.2；MVP §5.4；T-20 | escape、redaction、拒絕越界解壓；不執行；tty字串不作逐碟完成證據 | — |
| TM-09 | 惡意guest：偽造image hash、重放舊generation的AX JSON、偽phone-home | Runtime §2.2/§2.3 AX-01/02/12；D-11；T-33/34 | correlation／generation／boot_id不符→不放行；phone-home只是訊號；guest marker不當attestation | F011（W-02 fixture） |
| TM-10 | host-key mismatch或無pin；試圖accept-new | Runtime §2.2；T-33 | StrictHostKeyChecking=yes；lab只允許§2.2人工enrollment；production自動bootstrap未定前不自動放行 | Q-07 |
| TM-11 | collector credential到期但既有SSH session續跑、或要求任意command | Runtime §2.1；T-35 | 到期只拒新認證；host-side helper上限（lab候選300s）；forced command；無root fallback | Q-14 |
| TM-12 | 偽造IPA policy JSON `approved=true` | MVP §5.3；Runtime §3.4末段；Q-06 | 布林值不是授權；只維持lab資格，不宣稱量產防重放 | Q-06 |
| TM-13 | operator自批量產erase；approval重放到另一plan | MVP §5.1；D-05/10；AC-03/12；T-15/41 | requester≠approver；digest綁定；consumed execution唯一；lab例外需明示policy | F010；Q-05 |
| TM-14 | approval在ordered clean執行中到期 | Runtime §3.4；T-41 | 已接受的同一固定ordered操作（inspect→RAID delete→逐碟erase）不中斷、不逐碟續批；下一個新operation／外部dispatch依原基準重驗當時有效approval | — |
| TM-15 | 跨scope使用者以猜到的job_id或相同Idempotency-Key查詢 | OPS §4.2；AC-12；T-08/41 | 每次lookup重授權；不回存在性；key不是授權token | F009 |
| TM-16 | 告警鏈路失效時派新erase | Runtime §1.4 AL-08；AC-21；T-28 | 停新破壞派工；既有erase不reset、不釋放fence | — |
| TM-17 | DB clock跳變延長approval | Runtime §3.3；CLOCK_UNCERTAIN；T-31 | 禁止新mutation；deadline不重置 | — |
| TM-18 | 證據保存失敗被誤判成功 | ARCH §4；AL-06；T-38 | 未派工前阻擋；已派工後evidence pending／quarantine，不推定成功 | — |
| TM-19 | 以maintenance_set當隔離或插入電源操作 | OP-16；ARCH §3.3末段 | 未驗證profile禁止；不是平台quarantine | — |
| TM-20 | sanitize進行中要求power_force／停止 | OP-14；OPS §7；D-08；T-16 | 拒絕；stop-after-current-step只停未提交步驟 | — |
| TM-21 | tenant GPU broker member權限被沿用做裸機破壞操作 | MVP §5.1；Q-02 | 服務身分分離；不沿用member角色 | Q-02 |
| TM-22 | 父workflow前段成功、後段gate失敗，被誤記blocked而釋放fence | OPS §4；MVP §9.1 | 不新增state；決定前停用單一父job跨approval持fence | F006 |
| TM-23 | metrics label塞node UUID／WWN造成洩漏與高基數 | Runtime §1.3；T-39 | 固定低基數labels；細節只在受控events | — |

## 5. 提交切點與預期外部呼叫次數

平台對**同一logical step**的外部mutation呼叫次數；不是硬體實際command次數（後者受TB4影響，由T-43量測）。用於W-02 fixture與W-03/W-06 fault test預期；**本輪未執行任何測試**。

| 切點 | 情境 | 平台呼叫次數預期 | 恢復處置 |
| --- | --- | --- | --- |
| C1 | intent commit前crash | 0 | 未admission或無intent；client重送依idempotency回原記錄或新admission |
| C2 | prepared已commit，sending未commit | crash時0；恢復後**最多1** | 取消（0）或滿足F004四條件後單一dispatcher首次dispatch（1） |
| C3 | sending已commit，HTTP未寫出 | 實際0；最終0 | outcome_unknown＋reconciling；永不重送 |
| C4 | HTTP進行中crash／read timeout | 0或1（未知）；**絕不2** | outcome_unknown＋reconciling |
| C5 | 上游已接受，回應未保存 | 1 | reconciling以外部觀察補acknowledged／結果 |
| C6 | acknowledged已保存 | 1 | 繼續觀察completion |
| C7 | DBrestore回到sending前 | **最多1**（原次） | domain quarantine；禁止prepared接手；外部對帳 |
| C8 | completion已觀察、fence release前crash | 1 | 重新評估F003 R1～R5後釋放；不重送 |

「所有fixture都是1次」是錯誤概括：C1/C3為0，C2/C7為最多1，C4為0或1。

## 6. Job狀態與fence處置（威脅面摘要）

詳見FINDINGS F005。要點：
- `blocked`只用於**證明本job無intent進入sending**的提交前gate失敗；否則不能用blocked，也不能據此釋放有外部工作的fence。
- 已提交後的回應遺失／逾時／crash／drift／DBrestore→`reconciling`；無法推論或active_reconcile_window到期→`awaiting_operator`；兩者fence保留，sender資格不明時quarantined。
- `failed`／`succeeded`為append-only終態；後續observation或恢復成功只新增linked紀錄，不覆寫原失敗。
- 父workflow部分提交的狀態歧義見F006，決定前停用該能力。

## 7. 未涵蓋／not_reviewed

- 未取用外部官方文件（Ironic states、OpenSSH、Prometheus、RFC）驗證baseline引用內容：not_reviewed。
- 上游實際retry／callback／power sync有效設定：無實機資料，not_reviewed（Q-15/T-43）。
- 網路flow／ACL（Q-12/LAB）：無artifact，not_reviewed。
- W-02 `openapi.draft.yaml`及8個未讀fixture：not_reviewed。
