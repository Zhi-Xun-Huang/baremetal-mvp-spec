# M0 決策／Owner 登錄表

文件版本：`0.1.0-draft`｜規格基準：`0.2.0-draft`｜日期：2026-10-08（Asia/Taipei）。

狀態：已建立派工用草案；**實際 Owner 尚未指派、Q-01至Q-15尚未正式核准、W-01/W-02尚未啟動**。本表不代表允許連線、部署、擦除、變更電源或對其他聊天派工。

## 1. 如何使用

本表沿用[Cowork交接](COWORK-HANDOFF.md)的Q-01至Q-15，不重新編號、不增加功能範圍。責任角色是工程／組織分工，不是平台RBAC角色；例如「安全Owner」不自動取得administrator或approver權限。

1. 人類協作召集人填實際Accountable Owner（人類責任人／明確責任團隊）及聯絡入口；模型可填在承辦／reviewer欄，但不取代Accountable或核准人，不能自行冒填別人的承諾。
2. Owner提交選項、理由、風險、待驗證證據、啟用門檻及影響IDs。模型可提案，產品／安全／維運依職責核准。
3. 核准內容寫成有版本的決策紀錄；改變已核准契約須新提案／diff，不覆寫歷史。
4. 決策核准、方案實作、mock/integration驗證、lab資格、production資格是不同欄位，不能一個「完成」全部涵蓋。

不猜完成日期：先記milestone與啟用門檻，實際Owner接手後再估期。`TBD`是未指派／未定，不等於可採預設值放行。

## 2. 狀態與啟動條件

| 維度 | 值／本次狀態 | 含義 |
| --- | --- | --- |
| 文件／任務書 | draft，可供派工 | 有輸入、輸出與驗收門檻，不代表工作開始 |
| 實際承辦人 | unassigned | 責任角色已有建議；姓名／團隊／模型尚TBD |
| 決策 | open / proposed / in_review / accepted / deferred / superseded；目前全部open | 有草案基準的Q仍不是accepted |
| 實作 | not_started / designed / implemented；目前not_started | 不等於已驗證或已取得資格 |
| 驗證 | not_tested / mock_verified / integration_verified；目前not_tested | 逐項列artifact；文件檢查不代替功能測試 |
| 能力資格 | not_assessed / lab_qualified / production_qualified / revoked；目前not_assessed | 另行核准的適用能力，不能由決策accepted自動推進 |
| 工作包 | not_started / in_progress / submitted / changes_requested / accepted；W-01/W-02目前not_started | 需承辦人接手；任務書建立不是派工完成 |

M0可以在所有Q尚未定案時開始review。開始正式協作前至少指定召集人、W-01/W-02承辦人與review入口；本次只備妥文件，不替使用者啟動外部模型工作。

M0出口要求：Q都有**已接受責任的實際Owner**或明示責任團隊；W-01/W-02交付經review；會阻擋下一階段的問題已關閉或明確停用該操作。只填責任角色／TBD不滿足Owner指派。安全性問題不能用deferred＋預設開啟繞過。

## 3. Q-01至Q-15 責任／交付／門檻

所有列的實際承辦人=`TBD`、決策狀態=`open`、核准人=`TBD`；下表只預填建議責任角色。

| ID／決策 | 建議Accountable角色（單一主責） | 協作角色 | 工作包 | 要交付的決策／證據 | 最晚門檻／未決時限制 |
| --- | --- | --- | --- | --- | --- |
| Q-01 技術棧／部署方式 | 平台架構Owner | 後端、前端、維運、安全 | W-01/02/03 | 候選stack與取捨、durableDB／單dispatcher部署、toolchain／版本及故障域ADR | 不阻擋OpenAPI／邏輯模型草案；M1實作／DB實體migration前定案，禁止自行部署 |
| Q-02 認證／角色／scope | 身分與安全Owner | 平台架構、OpenStack維運、產品 | W-01/02/04 | SSO/Keystone映射、actor/asset/project/system-scope、服務帳號與最小權限 | W-02可用合成actor；M1真實資料接入前定案，不暴露admin憑證 |
| Q-03 資產權威／NetBox | 資產管理Owner | DC維運、NetBox維護、平台 | W-02/07 | 欄位權威／唯一binding、位置更新／衝突處理、外部ID／同步模式 | M1手動入庫需有權威；NetBox整合於M4/P1前核准，不雙向盲覆蓋 |
| Q-04 擦除標準／認證 | 資料安全／合規Owner | 存儲維運、硬體供應商、安全 | W-01/06/11 | lab用途界線、逐媒體方法／完成證據、purge聲明限制、量產保存要求 | M2/M3 lab擦除前明示lab政策與授權；production擦除前另具資格／規範，不把native完成叫認證 |
| Q-05 approval／TTL／fence等待 | 變更治理Owner | 安全、平台架構、維運 | W-01/02/03 | requester分離、批准範圍／時限、消耗與重放、等待與停後續規則 | M2新mutation前；expiry不解除fence、不中斷已派sanitize，不套通用預設 |
| Q-06 IPA執行授權信任 | 安全架構Owner | IPA維護、OpenStack維運、平台 | W-01/02/04/11 | execution grant／簽章／nonce／key管理、防重放、bootstrap信任與lab例外界線 | M0審設計；lab例外須限定資格／授權；production防偽／防重放未驗證則不啟用，JSONboolean不作可信授權 |
| Q-07 OS host信任bootstrap | 主機安全Owner | OS映像維護、BMC團隊、維運 | W-01/02/10 | 本次host-key可信enrollment、短期client權限／host-side限制、productionCA初始信任來源 | M2/M3 SSH驗收啟用前驗證模式；lab人工綁定可提案，phone-home／IP／guesthash不足，未知不放行 |
| Q-08 BMC修復／workaround退出 | 硬體／BMC整合Owner | BMC、BIOS、平台adapter、維運 | W-01/04/06 | BootNext/PXE/softpower版本能力與實測、影響域、workaround啟用／退出／回復條件 | 相關BMC操作於M2/M3前限定已驗證profile；未支援指定NIC維持停用，不假設新firmware全通用 |
| Q-09 GB300架構／多system映射 | 機群／硬體架構Owner | 供應商、BMC、DC網路／電源、資產 | W-01/04/07 | SKU/arch/tray/system/control-domain映射與共享電源影響證據 | M0可用HULK單機基準；GB300/共享控制域mutation在M4資格前禁止 |
| Q-10 工作負載排空／所有權 | 雲平台／工作負載Owner | Nova/Placement維運、服務Owner、安全 | W-01/02/03/04 | drain/readiness/approval介面、allocation證據、所有權、人工lab例外 | 每次影響實體主機的操作前；無排空證據則阻擋，VMoff不是釋放PCI |
| Q-11 artifact／image保留 | 維運資料治理Owner | 合規、安全、映像／存儲維護 | W-01/02/09/11 | 保留／加密／存取／刪除／backuprestore；未知intent與被引用版本不可GC | M1真實artifact接入前基本政策；M2前保證durable保存，刪除另授權 |
| Q-12 48櫃容量／網路隔離 | DC網路／容量Owner | OpenStack網路、DC維運、架構、供應商 | W-01/02/04/07 | 下節單機lab flow/ACL/DHCP-PXE權威＋未來rack拓撲／並行／image頻寬／失效域 | M1真實接入前確認相關管理flow；M2/M3核准lab網路，M4批次/48櫃前具容量／隔離證據；未知node數不阻擋M0 |
| Q-13 監控／通知／on-call | 可觀測性／SRE Owner | 平台、維運、安全 | W-02/06/09 | metrics/event/alert產品與owner、sink投遞／去重／runbook、告警鏈路自身監控 | M0可用合成sink；M2新破壞派工前必要告警可用，失效不reset既有erase |
| Q-14 timer／AX profile值與撤權 | OS驗收／可靠性Owner | 存儲、IPA、安全、SRE | W-01/02/06/09/10/11 | 每硬體method/layout的timeout、AX期待／容差／TTL、server-side權限到期與session上限資格 | M2/M3對應操作前；缺erase/sync必要budget則阻擋，不照抄CLIwait值 |
| Q-15 IPA／adapter維護與升級 | IPA／裸機供應Owner | 安全、OpenStack維運、映像維護 | W-01/04/06/11 | supportedmatrix、releaseowner、上游retry/power/maintenance配置、canary／rollback／舊成品保存 | M2用自訂IPA前核對資格；升級與新成品派送前重新review，不覆寫runningjob版本 |

每個Q只設一個Accountable角色；多人協作不等於無人負責。核准角色依議題另列，不預設Owner可以批准自己的破壞操作；產品可核准優先級，不能代替安全／硬體資格或實機授權。

## 4. Q-12 子交付：網路拓撲不能留白

不新增Q ID；把同一決策拆成 `Q-12/LAB` 與 `Q-12/SCALE` 兩份證據。四類網路是**用途／信任區**，不先假定四個實體網路或任意固定VLAN。

| 網路用途 | 必須釐清 | 禁止直接假定 |
| --- | --- | --- |
| BMC management | subnet/VLAN/VRF、TLS/認證、platform→Redfish、operator→KVM、BMC與多system控制域 | 使用者瀏覽器／租戶可直接取BMC secret；BMC USB link是provisioning NIC |
| Provisioning | PXE DHCP/TFTP/HTTP或實際boot方式、NIC/MAC、DNS/route、Ironic/Neutron權威、IPA callback/TLS | 任意第二個DHCP/PXE服務可加入；未知NIC可自動降級啟動 |
| Cleaning | IPA啟動、conductor/agent/image服務流向、隔離與存取範圍、和provisioning共用與否 | 必須物理獨立或一定相同；客戶OS資料網路可任意接入cleaning |
| OS management / tenant | VIF/project/IPAM、SSHcollector来源、DNS/route、交付客戶後collector撤權、管理／租戶邊界 | IP正確等於trustedhost；以外網ping作通用放行 |

`Q-12/LAB` 最小artifact：現況帶來源的拓撲／位址用途清單；flow表（來源、目的、protocol/port、方向、用途、owner、allow/deny、驗證證據）；唯一DHCP/PXE/IPAM權威；控制平面與租戶分界；允許共用網段的理由／限制；未知項與fail-closed能力。文件不能填未驗證的port/VLAN讓人直接貼防火牆。

`Q-12/SCALE` 最小artifact：實際node/architecture/tray數、rack/VRF/失效域、PXE/image服務部署方式、並行／canary／cache、uplink/image頻寬預算、HA與故障測試、與Q-09共享控制域的限制。48櫃數字只是設施背景，不推算固定總機數。

## 5. 各Q的決策紀錄模板

| 欄位 | 初始／填寫要求 |
| --- | --- |
| decision_id / record_version | Q-xx／新版本；不覆寫已核准內容 |
| accountable_role / actual_owner / contact | 上表角色／TBD／TBD；承辦後填可追蹤責任人 |
| decision_status / implementation_status / verification_status / qualification_status | open／not_started／not_tested／not_assessed；核准設計不升級執行資格 |
| drafting_assignee / reviewer | 人類或被人類派工的模型／TBD；不取代Accountable Owner與核准人 |
| options / recommendation / rationale | 至少候選與取捨；不只寫「建議用X」 |
| scope / baseline / affected_ids | lab/production、spec版本、D/FR/G/OP/AC/T refs |
| dependencies / enablement_gate / due | 關聯Q、最晚門檻、實際日期TBD；未決時停用範圍 |
| evidence_refs / evidence_kind | design/mock/integration/lab/vendor，各自注明來源；未有證據不填passed |
| approver / accepted_at / decision_digest | TBD／null／核准後填；模型建議不是人類批准 |
| residual_risk / rollback / follow_up | 未解風險、未來版本／測試、不可逆操作限制 |

## 6. M0 工作包接手表

| 項目 | 建議責任角色 | 實際承辦／核准 | 本次狀態 | 接手入口 |
| --- | --- | --- | --- | --- |
| M0召集／合約合併 | 產品／平台協作召集人 | TBD / TBD | unassigned | 指派人員、維護基準與議題合併；不等同實機operator |
| W-01契約／安全review | 安全／平台架構review Owner | TBD / TBD | not_started | [W-01任務書](work-packages/W-01-REVIEW-TASK.md) |
| W-02 API／資料模型 | API／資料契約Owner | TBD / TBD | not_started | [W-02任務書](work-packages/W-02-CONTRACT-TASK.md) |

W-01/W-02可以以同一baseline並行草稿；W-01問題影響W-02契約時，用proposal/diff協調，不由兩方同時直接改baseline。W-02不得因未有finding就宣稱安全已核准，W-01也不能把未執行實機驗證的設計審查叫硬體qualified。
