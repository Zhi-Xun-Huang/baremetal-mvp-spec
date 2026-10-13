# 給協作模型／工程團隊的交接

版本：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。本文件不是授權模型連線修改實機，也不會自動向其他聊天派工。

## 1. 共同任務

設計內部裸機生命週期平台，整合現有Kolla/Ironic/Glance/Neutron；由單機受控流程擴大至資產／機櫃／未來48櫃GB300。首先review [MVP規格](MVP-SPEC.md)與[操作／狀態表](OPERATIONS-AND-STATES.md)，指出缺口再實作，不從零發明另一套state/operation命名。

0.2補充必讀：[執行契約](RUNTIME-CONTRACTS.md)、[架構與fence限制](ARCHITECTURE.md)、[術語](GLOSSARY.md)、[Gate↔AC↔Test矩陣](TRACEABILITY.md)。這些是共同契約，不是每個模型可另選不同enum／SSH信任／timeout語義的參考材料。

目前HULK x86實驗已測盤點、六碟native erase、RAID1 MAX＋RAID5 MAX＋1GiB EFI、Rocky／Ubuntu driver-ready部署。自訂IPA、資格gate與verbose是已有資產，不能在UI整合時直接換成上游generic erase_devices。BMC BootNext／PXE選USB與power控制仍需廠商驗收。

**先建mock／離線測試，實機mutation逐次取得操作者批准。** 平台產生plan與draft files，不等於允許部署、擦除、電源、資源刪除、修改credentials或production自動化。

## 2. 已決定的設計原則

| 決策ID | 共識基準 |
| --- | --- |
| D-01 | Ironic是provision state權威；平台是job/approval/evidence權威，資產位置後續由NetBox指定欄位管理 |
| D-02 | 六組state分離：asset/provision/power/job/readiness/health，不以active等同健康 |
| D-03 | 本機inspection走readonly clean step；首版不能假設node inspect可用 |
| D-04 | raid_build與os_reinstall不同；undeploy不等於安全擦除 |
| D-05 | published templates、plan、approval綁定的digest不可變；改內容失效舊批准 |
| D-06 | 每次operation guard伺服器重驗；一次性dispatch＋不明結果對帳，非exactly-once承諾 |
| D-07 | 任務鎖／power-domain fence可跨worker crash；外部CLI/BMC可能繞過，需drift處理與入口限制 |
| D-08 | native erase不可中途斷電／reset；停止後續不是取消已送sanitize |
| D-09 | 憑證／tenant token／ConfigDrive機敏內容不進UI、一般日誌或共享規格樣本 |
| D-10 | 量產預設雙人審核；單人lab例外與lab_validated清楚標示 |
| D-11 | 只靠SSHhostkey／hostname／版本號不能證明image，需immutable image/recipe/evidence關聯 |
| D-12 | GB300架構／shared chassis控制域另行資格驗證；不從48racks自行猜node數量與支援能力 |

0.2收斂：P0單一mutationdispatcher、未知sender不自動failover；受限SSH＋trustedhostenrollment與固定AXchecks；版本化timeout／IPA有效上游配置；structuredevents/metrics/alerts皆不能代替gate證據。這是草案基準，跨模型改動須提交contractdiff。

## 3. 可分工的工作包

這是給人類挑選／分派的建議，不是已建立或正在執行的模型任務。技術棧尚未定稿；先提交候選方案與理由，不自行安裝／部署。

| 工作包 | 範圍與交付 | 不應更動／依賴 |
| --- | --- | --- |
| W-01 契約／安全review | 查狀態合法性、信任邊界、role/scope、審核／對帳失敗模型；提出帶D/FR/OP/AC ID的review | 先不寫實機程式；契約改動需共識 |
| W-02 API／資料模型 | OpenAPI草稿、DB ER定義、plan/approval/job/artifact schema與完整mock examples；migration/retention設計 | 不把secret放schema例子；依本包enum與reason_codes |
| W-03 Orchestrator | job/step、durable intent/fence、idempotency、reconciler、stop-after-current-step；mock adapter測試 | 不把timeout當failure已停止；不做未知mutation retry |
| W-04 OpenStack/BMC adapter | 固定版本能力探測、Ironic/Glance/Neutronscope、狀態觀察、限定操作mapping、vendor能力表 | 不升級現用OpenStack；不實作任意shell／通用Redfish PATCH代理 |
| W-05 操作介面 | 三個主畫面、eligibility顯示、影響範圍確認、draft/diff、timeline、KVM入口；先用fixtures | 不硬編放行state；不改sharedAPIcontract；不暴露憑證 |
| W-06 測試／驗收 | 下節負面案例、契約一致性、integration simulator、lab驗收計畫與report格式 | 不默認實驗機資料可刪；不把mock當實機資格 |
| W-07 資產／GB300拓撲（後續） | NetBox欄位、chassis/tray/node、system_uri與shared power-domain mapping、容量測試計畫 | 未驗證shared control只讀；不把GPU VM Placement模型當baremetalstate |
| W-08 診斷／Ansible（後續） | 獨立安全與能力proposal、image資格、資料不寫入限制、固定內容版本 | 本包P1/P2；不混入清洗ramdisk或擴大P0 |
| W-09 可觀測性（P0） | event schema/outbox、metrics label budget、AL告警與通知sink、runbooks、timeout儀表板；提供fault投遞證據 | 不從metric改job／解除fence；與W-03共用durable事件 |
| W-10 驗收collector（P0） | 受限SSH／host enrollment／credential expiry、AX固定checks、boundedJSON、版本化AcceptanceProfile及fixtures | 缺trustedbootstrap不能全自動放行；不以任意rootSSH／phone-home代替 |
| W-11 IPA維護／資格（P0） | ReleaseManifest/CompatibilityProfile、有效upstreamretry/power/maintenance矩陣、lab/canary/rollback、owner與舊成品保留 | 不替換runningjob成品；回退不逆轉erase、不自動升級現環境 |

建議順序：W-01/W-02先定合約；W-09/10/11先提交觀測／信任／相容性schema→W-03/04/05按相同fixtures並行，W-09/10/11落各元件→W-06驗收與收斂→已授權lab驗證。不要多個模型同時編輯同一contract；以變更提案／diff與owner合併。

## 4. 最小mock／驗收情境

全部fixtures必須是合成或已遮罩資料，禁止拷貝完整ConfigDrive／OpenRC／driver_info。

| 測試ID | 輸入情境 | 必須得到的結果 | 關聯 |
| --- | --- | --- | --- |
| T-01 | manageable/off，六碟資格與approval吻合 | 正確單次readonly-inspect／erase階段允許；每個操作獨立門檻 | AC-02/03 |
| T-02 | no-inspect且readonly preset缺失 | 阻擋inspection，不使用含擦除的fallback | AC-02 |
| T-03 | inventory未過TTL但換了一顆serial | IDENTITY_MISMATCH／QUALIFICATION_CHANGED，舊approval失效 | AC-03 |
| T-04 | 盤點stale或改IPA/plugin/source hash | 要重新盤點／review，不把欄位自動填新放行 | AC-03 |
| T-05 | erase只5/6 completed，Ironic manageable | ERASE_EVIDENCE_INCOMPLETE，RAIDbuild與release禁止 | AC-04 |
| T-06 | erase CLItimeout，BMC On，agent仍working | reconciling與fence保留，不能重送／斷電 | AC-09/14 |
| T-07 | 已dispatch後worker crash，結果未寫DB | 恢復只讀對帳；同Idempotency-Key仍是原job | AC-09 |
| T-08 | 同node第二個job或shared domain另一tray reset | NODE_BUSY／DOMAIN_BUSY；資源scope資訊不洩漏 | AC-10/12 |
| T-09 | active但cloud-init failed或RAIDresync pending | 非workload_ready，原始Ironic active仍顯示 | AC-07 |
| T-10 | deploy failed且image/bootloader本次已完成 | 提示BOOT_FAILED_AFTER_WRITE；恢復plan只補開機，不自動rebuild | AC-08 |
| T-11 | power softtimeout | 不轉ForceOff；保持不明／對帳與新授權需求 | AC-11 |
| T-12 | Neutron wrong-scope 404，project-scope有同VIF | RESOURCE_SCOPE_UNVERIFIED，不create／detach重複port | AC-13 |
| T-13 | BootNext不在能力表或沒有runtime驗收 | 指定NIC停用，pending_vendor可見；不猜Boot#### | AC-01 |
| T-14 | approved template編輯一字／plan input改變 | 新版digest、核准失效；舊版本仍可稽核 | AC-03 |
| T-15 | viewer提交erase或operator核准自己的prod job | 403或approval gate拒絕；lab例外另行audit | AC-12 |
| T-16 | 停止後續，當前SATA sanitize已送出 | sanitize持續觀察，下一step不送，不顯示立即取消 | AC-14 |
| T-17 | 外部CLI把node power/state改變 | EXTERNAL_STATE_DRIFT，停止後續mutation | AC-10 |
| T-18 | image改名／SSHhostkey變／hostname正確 | 不當作新映像唯一證明；UUID/hash/recipe證據核對 | AC-06/15 |
| T-19 | current md編號變化，root/EFI UUID與layout正確 | 驗收依身分/容量，不hardcode md125/126 | AC-05 |
| T-20 | 任務log有HTML、token、惡意archive path | escape/redaction/reject，資料不執行、不越界寫入 | AC-06/12 |
| T-21 | provide/undeploy的automated_clean未審核 | 不能讓上游隱性clean進入不可逆階段 | AC-04/10 |
| T-22 | erase成功後再次deploy／客戶寫入再release | 舊erase證據不滿足新release generation | AC-04 |
| T-23 | metadata清洗完成／NVMe Format SES1 | 如實呈現方法，不標sanitize或獨立purge-certified | AC-04 |
| T-24 | 量產機Nova VM off但仍有PCI allocation | WORKLOAD_NOT_DRAINED，不能重開／清洗主機 | AC-10 |
| T-25 | 未確定一個BMC對多tray的Reset範圍 | CAPABILITY_UNVERIFIED；維持唯讀 | AC-01/10 |
| T-26 | 主機時間1970／reportrun/image correlation缺失 | OS_OBSERVATION_UNKNOWN或證據不足，不能以日期／old log通過 | AC-15 |
| T-27 | 每次transition/dispatch/reconcile的events與logs | 固定schema、eventseq與job/step/plan/domain/correlation一致；secret遮罩；原錯誤可追溯 | AC-16/21 |
| T-28 | AL告警觸發、重複event、通知sink失效再恢復 | 觸發／去重／投遞確認，degraded可見；既有erase不reset、不釋放fence；症狀解除不改原job | AC-16/21 |
| T-29 | 在intentcommit前後、sending前後、HTTP送出／回應保存、completion／fencerelease間crash | faultmatrix逐點測；prepared安全取消／未派工可辨；sendingunknown只對帳，提交次數不增加、原結果保留 | AC-08/09/19 |
| T-30 | 派送器precheck後暫停、lease過期、observer看到idle、舊sender恢復 | 不啟動第二sender／不釋放fence；只有sender不能再送且外部已對帳才恢復；不宣稱DBepoch阻擋hardware | AC-09/10/19 |
| T-31 | Timer跨restart、heartbeat不停、DBclock跳變／guest1970、修改timeoutdraft | 原deadline不重置／不追溯修改；CLOCK_UNCERTAIN停新mutation；到期對帳，不ForceOff | AC-09/11/18 |
| T-32 | nativeerase或resync超出觀察budget但仍inprogress，上游callback/maintenance/power政策未驗證 | 不停止hardware；fence保留／告警；不安全或未知upstream組合禁止新破壞dispatch | AC-04/11/14/18/20 |
| T-33 | 無hostpin／mismatch、偽phone-home、錯node但IP相同 | trustedbootstrap不足就unknown／阻擋，phone-home只有訊號，無accept-new或刪knownhosts | AC-01/07/12/17 |
| T-34 | 舊generation/checkJSON重放、nonce錯、OS自報假imagehash、erase報告錯job/run | correlation與可信write/eraseevidence不符，拒絕放行；不把guestmarker當attestation | AC-04/06/15/17 |
| T-35 | collector缺失／權限拒絕／credential到期、JSON過大／錯schema、任意command輸入 | boundedunknown/reject/redaction；無rootfallback、無上傳任意程式、無秘密外洩 | AC-07/12/17 |
| T-36 | AX-01至AX-12逐項fail/unknown；GPU缺卡／driver缺失；pureOSN/A；IBDown而fabric要求不同 | mandatory逐項通過才ready，optional依frozenprofile；pendingRAID不pass；基本driver成功不冒充stress | AC-05/07/17 |
| T-37 | IPA/schema/arch/tool/firmware變化；成品bytes不符manifest；撤銷／rollback／舊job仍引用 | mismatch阻擋；新dispatch重新資格／核准；已在erase不中斷；原refs保留，rollback不重送 | AC-03/06/20 |
| T-38 | DB/secret/audit/artifact失效發生在送出前／後 | 不開始新mutation；已送操作不能臆測成功，保留隔離與evidencepending，恢復後只對帳 | AC-09/19/21 |
| T-39 | 大量不同job/node/WWN/IP/image/actor IDs的events | metricsseries不隨UUID增加；labels無高基數／機敏值；細節仍可在受控events定位 | AC-16 |
| T-40 | 多resource/domain鎖競爭、其中一個取得失敗 | 固定順序、全部取得或全部不取得；無partialownership／同域第二mutation | AC-10/19 |
| T-41 | approval過期／重放／跨scope、已派orderedclean期間過期、collector/artifact越權 | 新dispatch拒絕；原fixedoperation不因expiry中斷；不擴大目標或授權；scope不洩漏 | AC-03/12/17/18 |
| T-42 | 第六碟mounted/swap/holders、非預期RAID、controller/namespace變化、stalepartitionview | 全目標preflight先失敗，不能先擦前五顆；只有qualified刷新且完整重驗後可繼續 | AC-04/20 |
| T-43 | conductor/SDK/proxy重試、同IPAcommand重放、device已completed或inprogress、timeoutcleanup/maintenance | 量測實際hardwarecommand；不重啟nativeerase／reset；無可信dedup/runtimegate的組合不得qualified | AC-04/14/20 |
| T-44 | 平台DBbackuprestore回到submission之前、舊job記錄暫時不可見 | domainquarantine、舊sender隔離與外部對帳後才恢復；不能因回復DB無job就認為idle | AC-09/19/21 |

## 5. 尚待操作者／產品定稿的事項

| ID | 決策 | 建議基準／影響 |
| --- | --- | --- |
| Q-01 | 前端／後端／DB／deployment方式 | 本包不選框架；優先可維護的web stack、durable DB與worker；不直接把既有stdlib單worker pilot當量產 |
| Q-02 | 內部認證是否沿用Keystone/SSO | 需管理角色映射與project/asset scopes；不能用tenant member角色取得BMC/erase |
| Q-03 | NetBox是否已部署／誰管位置 | 首版手動import可先做，保留external IDs；接入後指定欄位權威與衝突owner |
| Q-04 | 量產擦除規範／廠商認證 | native完成≠獨立purge認證；決定資格範圍、證據與保存年限 |
| Q-05 | approval時限／TTL／持有fence等待時限 | 配置且binding身分；時限不能覆蓋實際盤／runtime重驗 |
| Q-06 | agent授權信任模型 | 現有JSONboolean不足量產；決定簽章／nonce／replay防護／key管理，資格測試後才啟用 |
| Q-07 | OS驗收信任bootstrap資格 | 首版選受限SSH草案；lab可信BMC人工host enrollment，production自動hostCA/簽發信任根另定，未驗證不得放行 |
| Q-08 | BMC修復驗收與workaround退出 | BootNext/PXE/softpower由BMC/BIOS協作；待新firmware驗證後能力版本化，不默認全機群 |
| Q-09 | GB300供應商架構與多system mapping | 取得SKU/control-plane資料，確認各tray/sidecar/shared-domain與arch/image資格 |
| Q-10 | 量產維護如何排空Nova／其他租戶工作負載 | 正式owner/drain/approval API；讀不到時阻擋，lab手工attestation不是量產方案 |
| Q-11 | artifact／image保留與刪除政策 | 保留目前引用／恢復版本／失敗證據；archive/export／backup驗證後另授權刪除 |
| Q-12 | 48racks實際node數／並行／網路與image bandwidth | 先盤點拓撲與容量；定每rack/domain canary與限流，不能猜測固定總數 |
| Q-13 | Monitoring／alert接收系統與owner | Prometheus-compatible＋durableeventoutbox為契約；實際產品／通知管道／oncall／retention/SLO另定，不自行安裝 |
| Q-14 | Timeout/AcceptanceProfile lab值與clientcredential到期策略 | 本版起點／語義已定；每個硬體erase/syncbudget、AX期望／容差、server-side撤權須資格，不照抄wait值 |
| Q-15 | IPA／adapter維護owner與升級窗口 | 指定releaseowner、supportedmatrix、canary與舊成品保存；上游配置變更要review，未驗證組合block |

待決事項不會自動觸發追問或阻止文件交付；實作model應先把proposal列為待review，不自行用假定擴大操作權限。

Q責任／分階段限制詳見[M0決策登錄表](M0-DECISION-REGISTER.md)。W-01/W-02的可派工任務書分別為[契約／安全審查](work-packages/W-01-REVIEW-TASK.md)與[API／資料模型](work-packages/W-02-CONTRACT-TASK.md)；目前只建立文件，Actual Owner與承辦人未指派、工作未啟動。

## 6. 每個工作包的交付格式

1. 範圍與使用的D/FR/OP/AC/T IDs。
2. 已完成／未完成／待操作者決定的事項。
3. 所改檔案與新contract欄位；與既有枚舉／其他工作包的相容性。
4. 測試證據：哪些mock、哪些integration、哪些實機；不能互相冒充。
5. 安全檢查／credential handling／外部mutation清單（預設none）。
6. 恢復／migration／rollback與deployment步驟；還需哪些明確授權。

共同合併門檻：功能契約相容、state模型不分歧、負面測試通過、安全review完成。模擬能通過之後，仍另安排有授權的實驗機驗收，不讓模型因「測試」自行重擦客戶磁碟。
