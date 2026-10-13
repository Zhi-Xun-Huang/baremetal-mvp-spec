# W-01 Owner 決策包（Owner Decision Packet）

文件版本：`0.1.0-draft（候選，待主agent／召集人驗收）`｜規格基準：`baremetal-mvp-spec v0.2.0-draft`｜日期：2026-10-12（Asia/Taipei）｜範圍：W01-F005／F006／F007、Q-05、Q-04。

## 0. 狀態聲明（先讀）

- 本檔是**模型起草的候選方案**，供Owner選擇。所有選項狀態皆為`proposed`；**沒有任何Q被accepted**，[M0決策登錄](../../M0-DECISION-REGISTER.md)的Q-04、Q-05仍為`open`；本檔不修改登錄表，也不是人類核准、M0 sign-off、硬體驗證或資格。
- 下列「提案文字diff」**未套用**到shared baseline，也未套用到W-02；套用須由召集人合併，並經Owner與安全／維運review核准。
- 實際Owner、核准人皆`TBD`（登錄表§2：只填角色不滿足Owner指派）。本檔只引用登錄表§3的**建議責任角色**，不填人名。
- 所有test（T-xx）、AC、OP、G的引用都表示「應覆蓋」，**本輪全部未執行**（無mock、無integration、無lab）。
- **預設停用原則**：在對應Owner核准前，本檔所列新能力或新轉移一律維持停用；平台只實作baseline已明列的轉移（見§2.1）。
- 不含secret、真實硬體識別或OpenStack／BMC資料；情境ID皆合成（`*-syn-*`）。

### 0.1 本輪實際閱讀的baseline與W-02輸入

| 文件 | 版本／備註 |
| --- | --- |
| work-packages/W-01-REVIEW-TASK.md | 0.1.0-draft |
| MVP-SPEC.md（§1.3、§5、§7、§8、§9.1、§10） | 0.2.0-draft |
| OPERATIONS-AND-STATES.md（§3、§4、§4.1、§4.2、§5、§6、§7、§8） | 0.2.0-draft |
| RUNTIME-CONTRACTS.md（§3.2、§3.4、§4.2） | 0.2.0-draft |
| ARCHITECTURE.md、GLOSSARY.md、TRACEABILITY.md、COWORK-HANDOFF.md、M0-DECISION-REGISTER.md | 0.2.0-draft／0.1.0-draft（登錄表） |
| m0-review/W-02/PROPOSALS.md、IDEMPOTENCY-CONTRACT.md | 0.4.0-candidate |
| m0-review/W-01/FINDINGS.md、DECISION-PROPOSALS.md | 0.3.0-draft（後者本輪升為0.4.0-draft） |

檔案digest**未計算**（本輪無shell）。W-02的DATA-MODEL／API-CONTRACT／ERROR-CONTRACT／fixtures**本輪未重讀**，§6對它們的影響僅依PROPOSALS與IDEMPOTENCY所述推論，逐行影響待確認。

### 0.2 與前版W-01敘述的更正

1. 前版W-01稱W-02提出「90天／tombstone 30分鐘」候選數字。**已過時**：W-02的W02-P009與IDEMPOTENCY-CONTRACT §1「保存/tombstone」現已移除預設，改由policy reference提供數值。Q-11仍`open`，實際保存／tombstone數值待Q-11 Owner決定。（FINDINGS.md W01-F011「Current」欄仍有舊文字，不在本輪可編輯範圍，待下一輪更新。）
2. F005原建議(A)為「running／awaiting_operator列補cancelled」；本檔§2把方案A**收窄為僅running**（理由見§2.3），F005文字待後續同步。

---

## 1. 決策項索引

| 本檔ID | 對應 | 問題 | 預設（Owner核准前） | 草案建議 |
| --- | --- | --- | --- | --- |
| Q05-CX | W01-F005；W01-P005；Q-05 | running／awaiting_operator→cancelled是否為合法轉移 | 只用§2.1已明列轉移；不新增 | B（刪除隱含語句），搭配Q05-PW-C |
| Q05-PW | W01-F006；W01-P004；Q-05；W02-P102 | 前段operation已提交成功、後段gate失敗時，Operation Job與可選父aggregate如何表達 | 父workflow能力**停用**，以逐操作jobs串接 | C（P0只用逐操作jobs）；A為M3候選 |
| Q04-ENUM | W01-F007；Q-04；W02-P004 | `lab_validated` vs `lab_qualified`；`expired` vs `revoked` | 兩值皆不採為共同enum；W-02兩值標proposal | A（保留`lab_validated`，補`not_assessed`、`revoked`，`expired`與`revoked`分開） |
| Q04-PURGE | Q-04 | native erase完成與獨立purge認證的界線 | 一律不稱purge認證；production擦除另具資格 | P-X（僅文字／UI限制，不新增欄位） |

---

## 2. Q05-CX：取消（cancelled）轉移歧義

### 2.1 現行baseline轉移盤點（OPERATIONS-AND-STATES.md §4表，第101～112行）

**A. 明列（explicit）轉移**——逐字取自「允許的下一狀態／操作」欄：

| 來源state | 明列的下一state |
| --- | --- |
| awaiting_approval | queued；cancelled；blocked |
| queued | preflight；cancelled；blocked |
| preflight | running；blocked；cancelled |
| running | succeeded；failed；reconciling；awaiting_operator |
| reconciling | running；succeeded；failed；awaiting_operator |
| awaiting_operator | reconciling；（證據充分後）failed |
| blocked／succeeded／failed／cancelled | 終態 |

因此**明列進入cancelled的來源只有三個：awaiting_approval、queued、preflight**（皆為未dispatch階段）。

**B. 文字暗示（text-implied）但未入表的轉移**：

| # | 出處 | 文字 | 暗示的邊 | 與明列表的衝突 |
| --- | --- | --- | --- | --- |
| I-1 | OPS §4.1末段 | 「若停止已實際安全完成且所有已執行步驟結果已知，父job可cancelled；否則awaiting_operator／reconciling」 | 父job在running（可能亦含reconciling／awaiting_operator）→cancelled | running列無cancelled；且「否則awaiting_operator」暗示source為running |
| I-2 | OPS §4表cancelled列「進入條件」 | 「未dispatch的工作已撤，**或支援的停止已被確認安全完成**」 | 後半句的來源不限未dispatch階段，等同I-1 | 同上；且「硬體不可中斷step不能被取消」使後半句適用範圍不明 |
| I-3 | OPS §4.1 | stop-after-current-step後「整個workflow結果不是succeeded」 | running→succeeded不可用；若cancelled也不可用，則已停止且全部結果已知的父job沒有明確、語義相符的終態；不能只因停止要求而走awaiting_operator→failed | 見§2.3方案B的後果 |
| I-4（相鄰觀察，非取消議題） | OPS §4表 | awaiting_operator無直接到succeeded，須經reconciling | awaiting_operator→reconciling→succeeded | 未明說但可由明列邊推得；本檔不處理 |

結論：baseline**沒有**running→cancelled的明列邊；I-1、I-2是文字暗示，兩處與表不一致。本檔**不新增state、不默默新增合法邊**。

另一注意：cancelled的語意是「硬體不可中斷step不能被取消；已做完的磁碟操作不回滾」（§4表cancelled列）。若允許running→cancelled，須明示它**不代表已送出的sanitize被撤銷**（OPS §7、AC-14、T-16）。

### 2.2 合成情境

- **S-CX-1**：`job-syn-31`為單一`native_erase` operation，已dispatch；使用者按stop-after-current-step。ordered六碟erase在同一次外部dispatch內，不在碟間停（Runtime §3.4）；operation自然完成且證據齊 → job依表為`succeeded`。cancelled不涉及。
- **S-CX-2**：`wf-syn-05`（若啟用父job）已完成undeploy，stop-after後未開始的steps記`skipped_by_request`，所有已執行步驟結果已知；父job應落何state？（I-1／I-3所指的缺口。）
- **S-CX-3**：`job-syn-32`在awaiting_operator，使用者要求停止；若允許→cancelled，等於以取消掩蓋「無法安全推論」。

### 2.3 選項

| 選項 | 內容 | 利 | 弊／風險 | 需要的前提 |
| --- | --- | --- | --- | --- |
| **Q05-CX-A** 補列窄邊 | 僅在OPS §4表running列補`cancelled`，且條件限定：已收到stop旗標、所有未提交steps為`skipped_by_request`、所有已提交steps結果已知（無`unknown`）、無未決DispatchIntent、已完成對應release證據評估。**不**對reconciling／awaiting_operator開放cancelled | 使「使用者停止、結果全已知」的多step job有非failure終態；與§4.1文字一致 | 新增一條合法轉移（需契約review）；cancelled可能被誤讀成「已撤銷已做磁碟操作」；若條件判定有誤，可能掩蓋未知（以step `unknown`與intent未決為排除條件緩解）；需新增fixture與T-16擴充 | Owner核准；契約review；W-02 replay fixture；`running→cancelled`判定條件的機器可測定義 |
| **Q05-CX-B** 刪除隱含語句（草案建議） | 刪除§4.1「父job可cancelled」與cancelled列「或支援的停止已被確認安全完成」；cancelled回到「僅未dispatch階段」。停止後的job依既有邊走：operation完成→succeeded；結果未知則reconciling／awaiting_operator；只有可信證据證明operation失敗時才可依既有邊進failed | 不新增轉移；與明列表一致；不可能以cancelled掩蓋已送出的不可逆操作 | 多step父job被使用者停止、結果已知但workflow未完成時，沒有非failure終態（現有表沒有對應終態，不得捏造operation失敗）；此缺口由Q05-PW-C（逐操作jobs，每個job各自有終態）消解，若Owner選A／B型父workflow則需補充終態語意 | Owner核准；與Q05-PW選項一致 |
| **Q05-CX-C** 暫不裁決（過渡） | baseline文字不改；實作與eligibility**只用§2.1 A表明列邊**，把I-1、I-2視為非規範；多step父job停止後的stop-after行為依Q05-PW預設（父workflow停用） | 零基準改動；立即安全 | 基準仍自相矛盾；W-02／W-03可能各自詮釋 | 無（此為Owner核准前的預設） |

**W-01草案建議**：Owner決策前一律照C（預設）；baseline合併時採**B**，並與Q05-PW-C綁定。若Owner選擇啟用父workflow（Q05-PW-A），則應重新評估CX-A。不建議把awaiting_operator或reconciling作為cancelled來源，因這兩個state本身代表「未知尚未解決」。

### 2.4 提案文字diff（未套用）

**CX-A diff（OPERATIONS-AND-STATES.md §4表 running列）**

```diff
-| running | 一個或多個step已提交，觀察／驗收中 | succeeded／failed；reconciling；awaiting_operator | 可以有substep等待approval；不可reset／重送未知操作 |
+| running | 一個或多個step已提交，觀察／驗收中 | succeeded／failed；reconciling；awaiting_operator；cancelled（僅限§4.1條件） | 可以有substep等待approval；不可reset／重送未知操作 |
```
```diff
 §4.1 末段
-若停止已實際安全完成且所有已執行步驟結果已知，父job可cancelled；否則awaiting_operator／reconciling。
+若stop旗標已處理、未開始steps皆為skipped_by_request、所有已提交steps結果已知（無unknown）、無未決DispatchIntent，job可由running轉cancelled；cancelled不代表已送出的sanitize或磁碟操作被撤銷。否則awaiting_operator／reconciling。reconciling與awaiting_operator不得直接轉cancelled。
```

**CX-B diff（草案建議）**

```diff
 §4表 cancelled列「進入條件」
-未dispatch的工作已撤，或支援的停止已被確認安全完成
+未dispatch的工作已撤（僅awaiting_approval／queued／preflight階段）
```
```diff
 §4.1 末段
-若停止已實際安全完成且所有已執行步驟結果已知，父job可cancelled；否則awaiting_operator／reconciling。
+停止後續不改變已提交step的結果，也不使job進入cancelled；已提交的operation依§4表既有轉移進入succeeded／failed／reconciling／awaiting_operator。
```

### 2.5 實作影響與驗證（未執行）

- 相關ID：OP-15、OP-17、OP-18；G-04、G-11；AC-08、AC-09、AC-14、AC-21；T-16（stop-after，sanitize持續）、T-29（cancel）、T-31、T-38。
- 預期驗證方法：W-02逐state replay fixture（W-02任務書§5「Job各狀態」）確認**無fixture產生§2.1 A表以外的轉移**（CX-A核准後才允許running→cancelled一條）；W-03未來state-transition單元測試；T-16擴充「已送sanitize時stop，job不進cancelled或明示不撤銷」。均**未執行**。

---

## 3. Q05-PW：父workflow部分提交後段gate失敗

### 3.1 概念區分

| 概念 | 定義（依baseline） | 狀態語彙 |
| --- | --- | --- |
| **Operation Job** | 一個具體執行意圖，對應單一`operation_id`（OP-xx），有自己的plan_digest、approval消耗、fence、DispatchIntent與證據（MVP §7 Job；OPS §4；單operation對應是本候選的限制，不把baseline可選父job語義視為已刪除） | 使用`job_state`十個值；終態append-only |
| **父workflow aggregate（可選）** | `full_reprovision`跨多次approval gate的整體（MVP §9.1）；baseline寫「父job保留控制域fence」，同時說「首版也可逐操作執行」 | **baseline未定義其狀態語彙**；若硬用`job_state`，產生下述歧義 |

### 3.2 歧義情境（合成）

`wf-syn-04`：undeploy（OP-10）與`native_erase`（OP-04）兩個operation已提交且**成功**；post-erase inventory發現`disk-syn-6`的firmware字串改變，G-06不符，下一個子plan（OP-05 raid_build）需重新批准或無法繼續。

- **Operation Job層**：前兩個job各自`succeeded`，**其結果保留，不得回寫改動**（OPS §8(5)，append-only）。尚未建立或已建立但未提交的下一個job：若證明無外部mutation，可為`blocked`（§4表blocked：提交前gate不符且已證明無外部mutation）。**這一層沒有歧義**。
- **父aggregate層**：`blocked`不適用（已有外部mutation）；`failed`不適用（沒有operation失敗）；`awaiting_approval`僅在queued之前；`running→awaiting_operator`語意是「無法安全推論」，但此處結果其實已知。**歧義只存在於父aggregate是否使用`job_state`**。

### 3.3 選項（沿用F006的A／B／C編號）

| 選項 | 內容 | 利 | 弊／風險 | 需要的前提 |
| --- | --- | --- | --- | --- |
| **Q05-PW-A** 獨立orchestration紀錄 | 父workflow是**獨立orchestration紀錄**，**不使用`job_state`**；只列出子Operation Jobs、各自的狀態引用與「停在哪個gate、為何」。每個子job仍照baseline有自己的fence、approval消耗與狀態 | 無歧義；前段成功被忠實保留；不改`job_state`；符合「新盤點造成plan不同時發子plan重新批准」（MVP §9.1） | 需要新資料實體與狀態語彙（命名由契約review定，**本檔不指定enum名**）；W-02需新增schema；子job之間fence如何保持仍需定義（見B） | 契約review；Owner核准；W-02新實體；aggregate不得自帶可傳遞的批准（不能「同意整套」） |
| **Q05-PW-B** 連結的單操作jobs＋fence交接 | 父workflow＝連結的單操作jobs；fence以既有ResourceFence在jobs間**交接**（holder_job_id轉移），不經釋放再取得 | 保持控制域連續持有，不在operation之間留空窗 | 「交接」不在baseline；W-01不能提供低於W01-P001 R1～R5的捷徑——交接證據至少須等價於R1～R5，否則違反「完整R1-R5才釋放」；有舊sender、背景操作（Ironic conductor）在交接點的風險；交接是新契約，需fault matrix | 契約review；Owner核准；交接證據schema；T-30／T-40／T-44擴充 |
| **Q05-PW-C** P0只用逐操作jobs（草案建議） | 不建立父aggregate。每個operation是獨立job：自己取得fence、消耗自己的approval、結束時以**完整R1～R5**釋放fence；「完整流程」只是操作者依證據依賴串接（MVP §9.1「首版也可逐操作執行，成果通過證據依賴串接」，OPS §5.1末段「每個階段可以是獨立job」） | 完全使用baseline既有語彙；每個job終態真實；fence不跨approval持有，與W01-P001一致；無歧義；實作最簡單 | 沒有單一「整套流程」狀態可看（UI可從關聯查詢顯示，但不是權威狀態）；operation之間fence釋放後，需靠drift偵測（T-17）與下一job的G-01～G-05重驗保護 | Owner核准（或接受為預設）；W-02不得出現父job跨approval fixture |

**W-01草案建議**：**P0（M2／M3）採C**。若M3後Owner要求一個權威的「整套流程」視圖，再評估A（優先於B，因B需新增fence交接契約）。B不建議，除非Owner定義等價R1～R5的交接證據。

**預設（Owner核准前）**：父workflow（單一父job跨approval gate持有fence）**能力停用**。提交`full_reprovision`父workflow時，eligibility以既有reason code回應——候選為`CAPABILITY_UNVERIFIED`（或`CAPABILITY_UNSUPPORTED`，兩者baseline §6已存在，語意分開；由契約review擇一，本檔不新增code，也不宣稱已定）。

### 3.4 關鍵不變條件（三個選項共同）

1. **Approval消耗在operation啟動時**（Runtime §3.4、W02-P007）。一次`native_erase`的批准覆蓋固定ordered inspect→RAID delete→六碟erase，不在碟間續批；父aggregate（A）或交接（B）**不得**讓這次批准傳遞到下一個operation。下一個operation／新外部dispatch（含下一phase、retry、power recovery）重驗當時有效批准。
2. **sending永不重送**。後段gate失敗只可能產生「新plan／新job／新approval」，不可重送已sending的intent。
3. **不中斷sanitize**。後段gate失敗發生時若前段native_erase仍進行，只停尚未提交者；不reset、不斷電、不abort。
4. **fence釋放需完整R1～R5**（W01-P001）。任一選項不得以「前一operation成功」或「hardware idle」單獨放行。
5. **不新增job_state、不新增合法轉移**（本節三個選項都不需要）。

### 3.5 提案文字diff（未套用）

**PW-C diff（MVP-SPEC.md §9.1 末段，示意）**

```diff
-此workflow可以跨越多次approval gate，父job保留控制域fence。新盤點造成plan不同時，發出子plan重新批准；不能以最初一次「同意整套流程」自動核准未知盤／新政策。首版也可逐操作執行，成果通過證據依賴串接。
+full_reprovision在首版為逐操作jobs的證據依賴串接；不建立跨approval gate持有fence的單一父job。每個operation自行取得fence、消耗自己的approval，結束時依完整釋放證據（R1～R5）釋放fence。新盤點造成plan不同時，發出子plan重新批准；不能以最初一次「同意整套流程」自動核准未知盤／新政策。父workflow aggregate（若日後啟用）須先通過契約review與Owner核准。
```

**PW-A diff**：§9.1改為「父workflow為獨立orchestration紀錄，不使用job_state；其狀態語彙與子job關係由契約review定義」，並在MVP §7資料模型新增該實體（欄位待W-02提案）。文字不在此預寫，避免替Owner發明enum。

**PW-B diff**：不提供預寫文字（缺交接證據定義，提供即等於默默放寬R1～R5）。

### 3.6 實作影響與驗證（未執行）

- 相關ID：OP-03、OP-04、OP-05、OP-06、OP-07、OP-08、OP-10；G-03、G-05、G-06、G-11；AC-03、AC-09、AC-19；T-07、T-29、T-30、T-40、T-41、T-44；Runtime §3.4；MVP §8末段、§9.1；W-02 DATA-MODEL §1（Approval 0..1 execution／唯一reservation）、WD-12；不沿用前版1..1敘述。
- 預期驗證：契約review確認W-02 fixture**不**出現「父job在前段成功後轉blocked／failed」；eligibility對父workflow回能力停用原因；W-03 mock：operation之間fence釋放需R1～R5齊備（T-30／T-44）。均**未執行**。

---

## 4. Q-04：資格術語正規化與擦除認證界線

### 4.1 現況對照（逐字出處）

| 概念 | MVP-SPEC.md §7 Qualification | COWORK-HANDOFF.md §2 D-10 | M0-DECISION-REGISTER.md §2「能力資格」 | 其他 |
| --- | --- | --- | --- | --- |
| lab層級值 | `lab_validated` | 「`lab_validated`清楚標示」 | `lab_qualified` | GLOSSARY §2 `qualification`：「方法／組合資格…不是執行授權」 |
| production層級值 | `production_qualified` | （量產預設雙人審核） | `production_qualified` | — |
| 初始值 | （無） | — | `not_assessed`（目前值） | — |
| 時間／撤回 | `expired` | — | `revoked` | Runtime §4.1 CompatibilityProfile：「資格／證據／expiry／revocation」；§4.2：revocation禁止新dispatch，不中斷不可逆操作 |

W-02的W02-P004目前把兩個lab標籤都標為proposal，並要求`revoked`／`expired`區分；MVP-SPEC §7說「不等於執行授權」，登錄表§2說「決策accepted不自動推進能力資格」。

### 4.2 語意問題（三條）

1. `lab_validated`與`lab_qualified`是否同一概念？依兩處上下文（MVP §7為Qualification**實體**的狀態；登錄表§2為決策紀錄的**欄位**），指的都是「某硬體／firmware／runtime／method組合在lab下已被驗證」，**看起來是同一概念兩種拼法**；但baseline沒有明說。
2. `expired`與`revoked`是否同一概念？不同：`expired`＝有效期／證據新鮮度／適用範圍條件失效（可能自動導出）；`revoked`＝人為（Owner／安全）明確撤回（缺陷、安全事件）。兩者共同效果：**禁止新dispatch**（Runtime §4.2），**不中斷已進行的不可逆操作、不重送partial erase**。
3. `not_assessed`在登錄表有、MVP §7沒有。

### 4.3 Q04-ENUM選項

| 選項 | 正規化後的值集合 | 影響的baseline位置 | migration含意 | 利／弊 |
| --- | --- | --- | --- | --- |
| **Q04-ENUM-A**（草案建議；同概念假設待Owner確認） | `not_assessed / lab_validated / production_qualified / expired / revoked`。保留MVP §7與D-10的`lab_validated`；補`not_assessed`、`revoked` | M0-DECISION-REGISTER §2（`lab_qualified`→`lab_validated`，補`expired`）；MVP-SPEC §7（補`not_assessed`、`revoked`）；GLOSSARY（新增qualification值說明）；COWORK-HANDOFF D-10**不變** | 變更點少；D-10是「已決定的設計原則」，不動它；登錄表not_started是舊草案當時記錄，不证明目前無資料。本輪不查服務或資料庫；合併前須Owner盤點持久資料、客戶端、fixture與event版本。只有確認沒有既存資料才可只改文件／schema；已有`lab_qualified`紀錄也不得自動等價映射，需明確語義、版本化映射及保留raw/history | 利：改動小、不動D-10；弊：登錄表自己的值要改名 |
| **Q04-ENUM-B** | `not_assessed / lab_qualified / production_qualified / expired / revoked`。全面採`lab_qualified` | MVP-SPEC §7（`lab_validated`→`lab_qualified`，補值）；COWORK-HANDOFF D-10文字（改`lab_qualified`）；登錄表§2補`expired`；GLOSSARY | 需改一個「已決定原則」的字面；文件層改動多一處；W-02 fixture若已用`lab_validated`需改 | 利：與登錄表詞彙一致，且「qualified」與`production_qualified`構詞對稱；弊：動到D-10 |
| **Q04-ENUM-C** | 兩套並存：Qualification實體用MVP §7值；決策紀錄的資格欄用登錄表值；GLOSSARY明列映射 | GLOSSARY新增映射表；兩處baseline不改 | 無文件改名，但每個實作者要維護映射，且`expired`／`revoked`兩個集合各缺一個，映射不完整 | 利：零改名；弊：長期混淆風險最高，不建議 |

**`expired`與`revoked`分開的建議語意**（A、B共通；若Owner選擇合併成單一值，須提出理由）：

| 值 | 觸發 | 恢復 | 效果 |
| --- | --- | --- | --- |
| `expired` | 有效期到、證據TTL過、適用條件（runtime／firmware／IPA hash）超出資格範圍 | 重新驗證後建立**新**Qualification紀錄 | 禁止新dispatch；不中斷已進行操作；不重送partial erase |
| `revoked` | Owner／安全明確撤回 | 需Owner明確核准的新Qualification紀錄；新證據本身不能自動解除 | 同上；Runtime §4.2 revocation語意 |

兩者皆為**新紀錄／事件，不改寫歷史資格紀錄**（呼應登錄表§1「改變已核准契約須新提案，不覆寫歷史」）。具體的Qualification狀態轉移圖不在本檔範圍，若採用須由契約review另提。

### 4.4 Q04-PURGE：native erase完成≠獨立purge認證

baseline立場（均已存在）：MVP §2「政策仍限實驗室，不是獨立purge認證」；MVP §5.3「SATA Sanitize Block Erase、NVMe Format SES=1如實記錄；NVMe Format不改名為NVMe Sanitize」；GLOSSARY §1「native_erase完成不等於獨立purge認證」；T-23；登錄表Q-04「production擦除前另具資格／規範，不把native完成叫認證」；M3 lab≠production（MVP §10.1）。

| 選項 | 內容 | 利／弊 |
| --- | --- | --- |
| **Q04-PURGE-X**（草案建議，M2／M3） | 僅文字與UI限制：EraseEvidence只記method＋當次完成證據（G-08）；任何畫面、API、報告**禁止**出現「purge-certified」類標示；`lab_validated`只表示lab下該method組合已驗證，不得隱含認證。不新增資料欄位 | 零新增；與baseline一致；弊：production若需認證，之後要補 |
| **Q04-PURGE-Y** | 在EraseEvidence或Qualification新增**可選**的外部驗證引用欄（例如獨立驗證報告ref，預設null）；null不代表失敗，有值也不自動授予資格或改變G-08 | 為日後production預留；弊：新欄位需W-02提案與契約review；容易被誤用成「有ref就合格」 |
| **Q04-PURGE-Z** | 規定`production_qualified`的擦除能力**必須**附獨立purge驗證證據 | 對production最嚴；弊：是否需要、保存年限、由誰驗證皆屬Q-04 Owner的合規決定，W-01無依據提供數字或標準，故**僅列選項不建議** |

三者**不得**使 native erase 完成被命名為認證；M3的`lab_validated`**不是**production；Q04-PURGE不影響G-08（逐碟當次完成證據）或OP-04的完成判定。

### 4.5 提案文字diff（未套用，以ENUM-A＋PURGE-X為例）

```diff
 MVP-SPEC.md §7 Qualification
-| Qualification | hardware/firmware/runtime/method適用條件、證據、lab_validated/production_qualified/expired；不等於執行授權 |
+| Qualification | hardware/firmware/runtime/method適用條件、證據、not_assessed/lab_validated/production_qualified/expired/revoked；不等於執行授權；lab_validated不是production資格，也不是獨立purge認證；expired（條件失效）與revoked（明確撤回）分開 |
```
```diff
 M0-DECISION-REGISTER.md §2 能力資格列
-| 能力資格 | not_assessed / lab_qualified / production_qualified / revoked；目前not_assessed | 另行核准的適用能力，不能由決策accepted自動推進 |
+| 能力資格 | not_assessed / lab_validated / production_qualified / expired / revoked；目前not_assessed | 另行核准的適用能力，不能由決策accepted自動推進 |
```
```diff
 GLOSSARY.md §2（新增一列）
+| qualification_status值 | 資格狀態 | lab_validated＝lab下已驗證，非production、非purge認證；expired＝條件／時效失效；revoked＝明確撤回；皆限制未來dispatch，不中斷進行中不可逆操作 |
```

ENUM-B的diff為把上列`lab_validated`換成`lab_qualified`並同步改D-10；不預寫，避免替Owner挑詞。

### 4.6 影響與驗證（未執行）

- 相關ID：OP-04（lab資格標示）、OP-19；G-07、G-08；AC-04、AC-14、AC-20；T-05、T-22、T-23（如實呈現方法，不標purge-certified）、T-32、T-34、T-37（撤銷／rollback）、T-42、T-43；FR-07、FR-18；D-10。
- 預期驗證：enum registry一致性離線比對（W-02 VALIDATION-REPORT，**未執行**）；UI／API字串搜尋無purge-certified標示（W-05／W-06，未執行）；T-37撤銷情境確認已在erase的操作不中斷、不重送（未執行）。

---

## 5. Owner角色、due-gate、前置條件

Owner角色取自登錄表§3的**建議責任角色**；**實際人員皆TBD**，核准人皆TBD。

| 決策 | Accountable角色（實際人員：TBD） | 協作／review角色 | due-gate | 未決時限制 | 前置條件 |
| --- | --- | --- | --- | --- | --- |
| Q05-CX（F005） | 變更治理Owner（Q-05）；平台架構Owner（狀態機） | 安全、維運 | M0（M0出口要求state定稿，MVP §10.1／F005） | 只用§2.1明列邊 | 契約review；與Q05-PW選項一致；W-02 replay fixture |
| Q05-PW（F006、W02-P102） | 變更治理Owner（Q-05）；平台架構Owner | 安全、維運 | M0（停用聲明）；M3（若要啟用父workflow） | 父workflow能力停用，逐操作jobs | 契約review；A／B另需W-02新實體或fence交接證據定義；Q-05的approval_wait類timer（F012）可獨立決定 |
| Q04-ENUM（F007、W02-P004） | 資料安全／合規Owner（Q-04） | 存儲維運、硬體供應商、安全；召集人合併baseline | M0（enum單一來源） | W-02兩值皆標proposal；不授予資格 | 召集人同意修改MVP §7／登錄表§2／GLOSSARY；W-02/W-05同步 |
| Q04-PURGE | 資料安全／合規Owner（Q-04） | 存儲維運、廠商、安全 | M2／M3 lab擦除前明示lab政策；production擦除前另具資格 | 不稱purge認證；production擦除不啟用 | lab政策與授權（另行人類授權，本檔不授權任何實機動作） |

這些是設計決策；**每個Q的核准、實作、驗證、資格是不同欄位**（登錄表§1），核准設計不升級執行資格。

### 5.1 Test／OP／G／AC總表（皆未執行）

| 決策 | OP | G | AC | T |
| --- | --- | --- | --- | --- |
| Q05-CX | OP-15、17、18 | G-04、G-11 | AC-08、09、14、21 | T-16、29、31、38 |
| Q05-PW | OP-03～08、OP-10 | G-03、05、06、11 | AC-03、09、19 | T-07、29、30、40、41、44 |
| Q04-ENUM | OP-04、OP-19 | G-08 | AC-04、20 | T-23、37 |
| Q04-PURGE | OP-04 | G-07、G-08 | AC-04、14、20 | T-05、22、23、32、34、42、43 |

---

## 6. W-02與W-01 proposal交叉對照

| W-02／W-01 ID | 內容 | 與本檔關係 | 若選此選項的影響 |
| --- | --- | --- | --- |
| **W02-P004** | Qualification兩個lab標籤及revoked／expired區分；Q-04；W01-F007；M0統一語義，不自動等價 | 即Q04-ENUM | A：W-02保留`lab_validated`、補`not_assessed`／`revoked`，刪除`lab_qualified`；B：反之；C：W-02維持雙標籤＋映射表。無論哪個，`expired`與`revoked`保持分開值。W-02 enum與W-05顯示字串須同步（具體檔案行號待W-02下一版確認，本輪未重讀） |
| **W02-P102** | 父workflow部分提交與後段gate失敗、停止後續的取消出口；單父job跨approval持fence候選維持停用 | 即Q05-CX＋Q05-PW | W-02現狀（逐操作jobs可依原基準串接、單父job停用）與本檔預設／PW-C一致；若Owner選PW-A，W-02須新增aggregate實體；若選PW-B，須定義fence交接；若選CX-A，W-02須新增running→cancelled replay fixture，若選CX-B則須確認fixture無cancelled從running出現 |
| **W01-P004** | 父workflow部分提交歧義；預設停用單一父job跨approval持fence | 本檔§3的W-01側ID | 不變，僅補指向本檔 |
| **W01-P005** | running／awaiting_operator→cancelled：選項A補列／B刪語句，傾向B | 本檔§2的W-01側ID | 本檔把A收窄為僅running；傾向仍為B |
| W02-P005 | JobStep只存admission reference；client key與logical submission claim分開 | 相鄰；不受影響 | 無 |
| W02-P007 | Approval在operation啟動時消耗；claim；各狀態重放 | 本檔不變條件§3.4(1) | 所有選項皆須保持；PW-A／B不得讓aggregate或交接傳遞批准；WD-12（Approval↔Job不寫死1..1）仍適用 |
| W02-P006／W01-P001 | FenceRelease四種criterion＋artifact／digest／actor；W01-P001為R1～R5 | PW-B／PW-C的釋放條件 | PW-C每個operation結束完整釋放；PW-B交接證據須至少等價；注意W02-P006列「四種criterion」，W01-P001為R1～R5，其中R5（artifact ref＋digest＋actor）在W-02被併入每項欄位，兩者對應方式待契約review確認 |
| W02-P009／Q-11 | 保存／tombstone數值由policy reference提供，不設預設 | 取代前版W-01 90天／30分鐘敘述 | Q-11仍open |
| W02-P003／F001 | ControlDomain資格 | 不受影響 | 無 |

---

## 7. 必須保留的約束（任何選項皆不得違反）

1. **Runtime §3.4**：approval在operation啟動時消耗；覆蓋該次`native_erase`固定ordered inspect→RAID delete→逐碟（六碟）erase，不在碟間續批；已接受執行後approval expiry不中斷sanitize；新operation／新外部dispatch（含下一phase、retry、power recovery）重驗當時有效approval。
2. **`sending`永不重送**（ARCH §3.2(4)、W01-P002）；`prepared`只依W01-P002條件首次dispatch。
3. **完整R1～R5才釋放fence**（W01-P001）；hardware idle、lease到期、憑證撤銷、人工確認皆不單獨充分。
4. **不中斷sanitize**：stop-after-current-step、revocation、timeout、approval expiry、gate失敗皆只停止未提交者；不自動ForceOff、不reset、不abort（OPS §7、AC-14、T-16）。
5. **不新增job_state、不新增合法轉移**；任何需要者走契約review。
6. **原失敗／partial／人工恢復append-only**（OPS §8(5)）；Qualification變更亦為新紀錄。
7. **M3 lab≠production**；`lab_validated`／`lab_qualified`不是production資格，更不是purge認證；native erase完成≠獨立purge認證。
8. **Q仍open**：不得因本檔存在而將任何Q視為accepted；未決時依登錄表§3限制停用。

---

## 8. 未決項、假設與實際檢查

### 8.1 未解決的替代方案

Q05-CX（A／B／C）、Q05-PW（A／B／C）、Q04-ENUM（A／B／C）、Q04-PURGE（X／Y／Z）全部未決。草案建議僅供Owner參考，不具約束力：CX＝B（過渡期C）、PW＝C（M3可評估A）、ENUM＝A、PURGE＝X。

### 8.2 假設

- 假設登錄表的`lab_qualified`與MVP §7的`lab_validated`指同一概念（§4.2）；若Owner認為兩者有意區分（例如「validated＝有證據」vs「qualified＝已核准」），則應選ENUM-C或新增第三值，並重做影響表。
- 本輪沒有查詢既存Qualification資料；登錄表not_started是歷史草案，不能證明無資料。資料遷移／reader相容性須在Owner盤點後決定，現在不宣稱無migration。
- 假設`CAPABILITY_UNVERIFIED`／`CAPABILITY_UNSUPPORTED`可用於父workflow停用回應；是否適當由契約review決定。
- W-02 DATA-MODEL、API-CONTRACT、ERROR-CONTRACT、fixtures本輪未重讀；§6推論不含這些檔案的逐行核對。

### 8.3 本輪實際執行的檢查

- 實際動作：以檔案讀取工具閱讀§0.1所列文件；以搜尋確認m0-review下「90天／30分鐘」出現位置；編輯`m0-review/W-01/DECISION-PROPOSALS.md`、新增本檔。
- **未做**：未計算digest；未執行任何mock／integration／lab；未執行任何腳本、shell、服務或網路；未連線OpenStack／BMC／SSH；未做跨文件機器比對（交叉引用為人工核對）。
- **外部mutation：none。**

### 8.4 仍待處理

- FINDINGS.md W01-F011「Current」欄的90天／30分鐘舊文字，及W01-F005方案A的收窄，待下一輪（本輪僅限兩個檔案）。
- 召集人／Owner：指派實際人員、選擇方案、記錄決策（見§9），再由召集人合併baseline diff。
- W-02：依選擇更新enum、fixture、aggregate／fence交接（若選A／B）。

---

## 9. 決策紀錄骨架（供Owner填寫；登錄表§5模板）

| 欄位 | Q-05（CX／PW） | Q-04（ENUM／PURGE） |
| --- | --- | --- |
| decision_id / record_version | Q-05／TBD | Q-04／TBD |
| accountable_role / actual_owner / contact | 變更治理Owner／TBD／TBD | 資料安全／合規Owner／TBD／TBD |
| decision_status / implementation_status / verification_status / qualification_status | open／not_started／not_tested／not_assessed | open／not_started／not_tested／not_assessed |
| options | CX：A／B／C；PW：A／B／C | ENUM：A／B／C；PURGE：X／Y／Z |
| recommendation（模型草案，非核准） | CX＝B（過渡C）；PW＝C | ENUM＝A；PURGE＝X |
| scope / baseline / affected_ids | v0.2.0-draft；§2、§3、§5.1所列IDs | v0.2.0-draft；§4、§5.1所列IDs |
| enablement_gate / due | M0；父workflow M3 | M0；lab擦除前 |
| evidence_refs / evidence_kind | design（本檔）；mock／integration／lab：無 | design（本檔）；mock／integration／lab：無 |
| approver / accepted_at / decision_digest | TBD／null／null | TBD／null／null |
| residual_risk / rollback / follow_up | §8.4 | §8.4 |
