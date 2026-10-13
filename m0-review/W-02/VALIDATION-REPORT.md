# W-02 主 agent 驗證與接收紀錄

版本：0.4.0-candidate｜日期：2026-10-12｜基準：v0.2.0-draft。
**結論：changes_required。** 文件／合成shape可供後續review，沒有M0 sign-off、功能測試或實機資格。

## 1. 派工與失敗處置

| job | backend／範圍 | 結果／主agent處置 |
| --- | --- | --- |
| 05a25a833f9a | Claude訂閱CLI；W-01四檔edit | 候選完成；核對差異/來源，修正blocked release及讀取數量後納入候選 |
| 5b8dc44ae238 | Codex訂閱CLI；W-02A三檔 | 候選完成；YAML/refs/17routes核對後納入候選 |
| 265b676f2cf9 | Codex訂閱CLI；W-02B | 工具20分鐘timeout停止，沒有最終摘要；沒有自動重派或整包合併 |

本輪使用WSL單一coordinator；同時最多2個worker，沒有原生subagent。CLI版本doctor確認codex-cli 0.162.1／Claude Code 2.1.296，subscription_login=true；沒有模型API key或token抽取。

W-02B快照／logs保留。主agent獨立比較派工baseline与source雜湊：無source drift、無刪檔；框架生成COWORK-TASK.md排除，不納入專案。只有經schema/範圍/代表性語義檢查的YAML與JSON被整理；六份配套文件及PROPOSALS由主agent補齊。worker exit或失敗狀態沒有被當成驗收。

## 2. 真正執行的離線檢查

本節為第一輪接收時的結果；第二輪整合後的最新數字與限制見第6節，不將兩輪相同條目重複計為獨立功能測試。

工具：Python3既有環境、PyYAML 6.0.3、jsonschema 4.19.2、Draft2020-12、FormatChecker；refs只允許本地#/components，外部retrieve拒絕。没有安裝工具、網路查詢或新程式檔。

| 檢查 | 結果 |
| --- | --- |
| YAML safe_load | pass |
| 候選method/path與operationId | 17；15 implemented-in-draft、2 deferred/disabled |
| components.schemas | 85；逐schema metaschema檢查無錯 |
| 本地$ref閉合 | 缺失0；外部ref不解析 |
| 合成JSON解析 | 25份 |
| Manifest schema／ID唯一性 | pass；duplicate IDs 0 |
| Manifest schema預期 | 644/644吻合：621正例通過、23預期非法payload被拒 |
| Manifest實際file bytes SHA256 | 不一致0；hash_status=parent_computed |
| OP/T/AX/AL ID索引 | 19/44/12/10；未映射ID 0 |
| 四個ASCII/null/integer/array向量 | 原canonical UTF8的SHA256與有限subset排序核對pass |
| 完整OpenAPI validator | not_executed；未安裝 |
| 完整RFC8785 canonicalizer | not_executed；只核對四個subset，不含一般數值/Unicode算法 |
| API auth、DB/CAS、fault/crash、adapter、collector、hardware | not_executed |

檢查程序：讀OpenAPI→逐schema metaschema及本地pointer閉合→讀manifest→安全file路徑/JSONpointer→以schema_ref驗payload→比較expected_valid→重算filehash→檢查ID缺漏。Manifest不自我hash。相同payload可能被rootbundle、子record與request各驗一次，644是**驗證條目數，不是644個獨立功能測試**。

## 3. 主agent額外修正

- W01 blocked release不能只依R4；需外部／sender／背景／衝突／durable證據。
- W02 ReasonCode新碼明示proposal，不改共享registry。
- W02-P101：OP01未綁定asset target與node/timeout null形狀；修OP01成對case並加缺asset identity負例；其他physical操作仍須node。
- Manifest從待算改為實際檔案hash；全部新編輯後重驗。
- 更新API/Error/Idempotency/DataModel/fixture說明與此報告；撤回旧完整性、固定90天/30分鐘TTL與错误AX/AL宣稱。

## 4. 覆蓋不能超稱

19個OP有成對shape，44個T有輸入/facts/聲明預期及schema引用，AX/AL/timer都有索引。但case中的facts、bool、record_refs是合成測試資料，不能證明實際gates、去重、可信身份、同execution關聯或硬體完成。

W02-F102保持open：跨record ID/scope/generation/foreign-key equality與完整expected_behavior逐情境review未執行；generic示例ref不能當同job證據。需要W-03/W-06 simulator和獨立contract review，不能因schema數量多就宣稱行為正確。

W01 F005/006/007/008/010、Q05父流程／取消出口、Q04資格enum、真實Owner与Q01～15接受仍未關閉。新增HTTP/TTL/role等維持proposed，未知能力停用。共同baseline及Q登錄未修改。

## 5. 安全與外部動作

變更僅m0-review/W-01與m0-review/W-02；保留原快照與logs，無原始資料夾清理／刪除。
沒有OpenStack/BMC/SSH/IPA、硬體、憑證、部署或migration操作；沒有自動接受Q決策。外部model傳輸只用人類已授權規格包/合成資料/提示與CLI訂閱。

## 6. 第二輪 edit／關聯核對與主 agent 整合（2026-10-12）

### 6.1 派工、scope及source drift

doctor再次確認baremetal-mvp-spec、WSL單一coordinator、Codex/Claude訂閱登入。同時兩個外部CLI worker，沒有原生subagent、API key或token抽取。

| job | 指定交付 | cowork_result／主agent處置 |
| --- | --- | --- |
| 2cce0625e997／Claude | W-01 DECISION-PROPOSALS、OWNER-DECISION-PACKET | 完成兩檔，無越界或source drift；主agent修正「停止可直接failed」與「not_started證明無既存資料」等不成立推論，才納入候選 |
| 8856c8568416／Codex | W-02 RELATIONSHIP-CONTRACT、relationship-cases；必要時linked-recovery | 只新增前兩檔，linked-recovery bytes未改；source drift只有主agent同時整理的W-01三檔，非W-02重疊。核對scope、diff、完整快照、來源及契約依賴後納入候選 |

exit 0不是任務驗收。兩份交付都是候選，Q與能力未被接受。W-01新增的Q04/Q05選項不被當成W-02已核准基準；W-02 P103也不反向決定父workflow/cancellation或qualification enum。

主agent將新增envelope/sidecar schema移至openapi.draft.yaml的RelationshipBundle，另設RelationshipBase/Case alias；刪去Markdown中的重複schema副本。本輪只追加合成fixture契約，沒有新增API入口或改Job/Plan正式欄位。更新manifest、Proposals、DataModel、fixture說明與兩包接收紀錄。

### 6.2 實際離線結果（整合後）

工具為既有Python 3.14.4、PyYAML 6.0.3、jsonschema 4.19.2、Draft2020-12及FormatChecker。全程唯讀inline檢查，沒有新增validator程式、安裝工具或網路retrieve；檔案修改經apply_patch。

| 檢查 | 實際結果 |
| --- | --- |
| YAML／本地$ref／schema metaschema | pass；88 named schemas，缺失ref與metaschema錯誤0 |
| 既有API method/path | 17，未新增端點；15 implemented-in-draft、2 deferred/disabled |
| JSON／manifest預期 | 26份JSON；662/662吻合，639正形狀、23預期非法payload拒絕 |
| 全部JSON strict parsing | 26份通過；拒絕duplicate keys及NaN/Infinity，無此類非法輸入 |
| Manifest schema／ID唯一性／實際bytes SHA256 | pass；不一致0，全部parent_computed；manifest不自我hash |
| OP/T/AX/AL索引 | 19/44/12/10，缺漏0；只代表映射 |
| RelationshipBundle及16個重建RelationshipBase | 全部schema-valid；包括故意錯接的負例 |
| 來源hash與四項enrichment還原 | pass；還原後與未改linked-recovery完全一致，原failed job保留 |
| 固定topology／source_refs精確集合／pointer解析／15個scalar單欄位修改 | pass；來源引用錯誤0 |
| 16個關聯rule／170個clause，全rule每case執行 | 16/16預期吻合：1正例無違反、15負例各精確命中W02-V001～015 |
| 完整OpenAPI validator／完整RFC8785 JCS | not_executed，工具未安裝；第一輪四個subset紀錄不升級成完整JCS |
| Auth、DB/CAS、fault simulator、dispatcher/adapter、OS collector、實機 | not_executed |

662包含bundle/base/case等可能重疊驗證條目，不是662個獨立功能測試。關聯16case則先重建、驗schema，再以固定equal/not_equal規則比較實際operand，最後才比expected oracle；不執行fixture中的文字、URI或任意code。

### 6.3 契約依賴、未覆蓋及不變條件

- W01-F005/006/007仍open：Owner packet列選項、差異、角色與門檻，不挑選已接受方案。單父job跨approval持fence仍停用；逐操作jobs不因此自動取得實機授權。
- Approval在operation啟動時消耗；同native_erase ordered inspect→delete→逐碟操作不逐碟續批。sending永不重送，未知保留隔離，安全停止不能捏造operation失敗。M3 lab不是production。
- W02-F102已補限定的一組graph，不是關閉finding。R016（artifact/digest/criterion/intent）沒有專屬负例；原deployment steps/fences、profile/input refs、AX run、erase/use/release generations與其餘datasets尚未完整join。
- 六組ContractCase共219case、217使用共用示例refs；保持schema example定位，不能據此宣稱同一execution關聯。這不是217個行為測試失敗。
- released fence是合成歷史記錄；criterion、artifact ref與digest的相等只驗所屬關聯，不能證明sender已隔離、外部/背景工作已終止、證據真實durable或沒有衝突。單圖未涵蓋完整node/domain all-or-none acquisition。
- 不含可信身分/authz、DB唯一性、批准真正消耗時點、runtime重送次數、實際物理完成或purge資格；所有Q與Owner核准仍未取得。

### 6.4 本輪輸入／輸出bytes SHA256

| 檔案 | 整合後SHA256 |
| --- | --- |
| openapi.draft.yaml | 58a36db5bcb5ddb172b71630e3b1dbc3d2935bc3f31e473cc13860dd57bd9f9c |
| fixtures/linked-recovery.json（未改） | 965f67fad84c182d2951a55600f8c399bf1b727e6924812c95ba1db37df9f92c |
| fixtures/relationship-cases.json | 9c1ca6301307fd5b738cb1d71a233ab053d96b1ed71d8843c30ad41b4b1072e1 |
| fixtures/manifest.json | 30e93ef6cd7f86ba9ad21dfce5c8cdaf6ccc5798450428966d55ac1c244e3bbc |

相對本輪dispatch前49檔，整合只新增3檔、修改8檔，全部在W-01/W-02候選範圍；無刪檔。共同基準10檔＋任務書2檔hash保持不變。cowork快照與logs保留，不自動合併或重派。

### 6.5 下一個有界工作

1. Owner先審OWNER-DECISION-PACKET中的Q05-CX/PW、Q04-ENUM/PURGE；實際Owner/approver仍TBD，未核准不套baseline diff。
2. 可先做W-02離線edit：補R016專屬負例、artifact重複/錯digest與缺ref，並擴充immutable profile/input/generation閉合；只動W-02候選schema/fixtures/關聯契約。不得把新增bool/facts當可信資格。
3. W-01限定review新負例是否保留原失敗、未知與fence條件；W-03實機dispatcher/adapter仍不派工。實作或實機需另定範圍及授權。

整體結論維持changes_required；這輪可交付設計候選及實際離線結果，沒有M0 sign-off、Q接受、runtime/lab或production-qualified聲明。

## 7. 第三輪：worker 主導 R016 補齊與返工（2026-10-12）

本節是最新批次；第2/6節保留前兩輪歷史。使用WSL cowork、訂閱登入；兩個角色（Claude作者、Codex reviewer），最多同時2個CLI工作，無原生subagent或模型API key。

### 7.1 派工、返工及主agent邊界

| job | 交付／處置 |
| --- | --- |
| cededfb7a527／Claude edit | 四個R016新負例與v2 schema/docs；核心離線檢查通過，但未讀必讀基準，引用缺章節，退回作者 |
| fa0a2a3df2bc／Claude repair | 作者補基準閱讀／精確引用、相容性與過時F102文字；保留初稿缺失紀錄 |
| 505afaf52f34／Codex review | 獨立復算20案例/666 manifest；前一快照兩項必要文件修正與一項advisory，原文保存ROUND3-PEER-REVIEW.md |
| 3df3d13835e7／Claude repair | 作者修正P006不要求artifact全域唯一、未查環境不能宣稱無consumer、既有Job/Plan schema存在的措辭 |
| 37bf0b05cfcb／Claude closeout | 作者修正manifest pending歷史／現況與peer finding對應；沒有自行接受 |

Claude是一份初稿＋三次有具體finding的返工，不是失敗自動盲重試。案例、schema與內容修正全由Claude撰寫；主agent只核對scope/source drift/差異、機械納入原worker patch、更新manifest索引/hash、執行唯讀validator並保存驗收紀錄，沒有代改worker的案例或敘述。

source drift已分類：fa0 repair只有主agent更新的manifest；Codex reviewer旗標是並行Claude後續修正的三份Markdown；closeout只有新增peer回傳檔。均非worker編輯檔的重疊漂移；套patch前逐檔確認source仍等於各job baseline。所有快照/logs與原始review結論保留。

### 7.2 真正執行結果

- 主agent：88個schema metaschema、448個本地ref、26份strict JSON、666/666 manifest schema預期（643合法shape／23預期非法payload拒絕）、全部filehash吻合；OP/T/AX/AL映射19/44/12/10。
- 關聯：20/20重建graph皆schema-valid；1正例、19負例符合預期；新增RC017～020各只命中W02-V016。全部16規則／170clause對每份graph執行，共3400次clause evaluation，不把expected當predicate。
- 第一個job保存的v1 baseline與source相比，base/rules/舊16case完全保留；YAML只有RelationshipBundle的版本const、cases min/max及case regex四欄變動，其他schema/API paths未變。
- v1對v1、v2對v2通過；v1對v2、v2對v1拒絕。Fixture資料新增不等於envelope schema向後相容；未查任何部署consumer。
- Codex獨立檢查復現20案例／666預期與hash、source copy還原、原failed結果；其快照沒有v1原檔，因此歷史preservation diff仍由主agent持有證據，不冒稱peer獨立驗過。
- 工具為既有Python 3.14.4、PyYAML 6.0.3、jsonschema 4.19.2、Draft2020-12/FormatChecker；没有工具安裝、網路retrieve或persistent validator。原始結果見ROUND3-VALIDATION.json；全OpenAPI/fullJCS/runtime/DB/auth/實機仍not_executed。

### 7.3 Finding處置與限定結論

peer:R3-F001（未查consumer就說不存在）與F002（P006誤作唯一性規則），對應Claude3df修正；F003（manifest pending）對應37bf修正。主agent逐段核對實際差異，確認三項在本候選已處理。Codex原始快照結論仍為changes_required，沒有替它宣稱已重新review修正版；worker的閱讀/no-shell描述屬worker回報，不與獨立validator證據混為一談。

本有界R016增量可作下一階段離線設計候選；W-02整包仍changes_required，W02-F102/P103與Q/Owner接受未關閉。RC020的拒絕依据是release-to-evidence ref不相等，不是全域artifact唯一性。Matching refs/digests不能證明artifact內容、durability、授權或sender隔離，也不能釋放fence。

下一包只補immutable profile/input/snapshot-ref的關聯閉合及負例，再由獨立reviewer驗收；不連線實機、不派W-03、不自動採Q決策。共同基準及W-01未改，沒有清理或刪除任何檔案。

本輪關鍵bytes SHA256：openapi.draft.yaml `e275a4d859c3b44e2b08d23337d3b40bcc0b8f6d8a59ce93c7b91c82b654064e`；relationship-cases.json `179b3e3a806dc23a82d26c612412a18deca3f09d016bdd6dd51ab4a9dae23ce4`；manifest.json `20d32b59d253a3fbfcb1e4ca17caa55acc46dc6ab47db685e258ba1e0804b028`。這是文件bytes身份，不是物理擦除證據。

## 8. 第四輪：profile/input 閉合、隔離工具驗證與有限收斂（2026-10-12）

本節為最新 primary 驗收紀錄；前面各輪的 not_executed／工具未安裝及歷史 hash 不覆蓋或刪除。本輪仍用 WSL 單一 cowork coordinator、既有訂閱登入，Claude 作者與 Codex reviewer 最多兩個 worker；沒有原生 subagent、模型 API key 或實機連線。

### 8.1 派工、差異及 primary 邊界

| job | 處置 |
| --- | --- |
| d2f5e9285154／Claude edit | P104 的 profile/input/snapshot 合成 graph、13 rules／105 clauses／12 cases、三個追加 schema 及候選文件 |
| de1cd515c32c／Codex review | 獨立復算 graph、manifest 及完整 OpenAPI；三項文件 finding；原文保存 ROUND4-PEER-REVIEW.md |
| d7670be500b4／Claude repair | 修正 R4-F001 工具現況、F002 有界 key 分離描述、F003 acceptance object→null 的 schema 語義；新增有限 CONTRACT-CLOSEOUT.md |
| a98fd753d557／Claude closeout repair | 修正 R4-C001 finding／Owner packet 引用、C002 reason code 與 API/model 提案分類、C003 M1 唯讀與 M2/M3 mutation 門檻 |

實質案例、schema 及敘述均由 Claude 撰寫及返工；primary 僅審查、原樣機械套用已核對 worker patch、更新 manifest/hash、執行唯讀驗證及保存本紀錄。沒有把 exit 0 當驗收通過。初稿及首個 repair 無 source drift；peer 的 drift 是 primary 新增 ROUND4-REGRESSION.json；最後 repair 的 drift 是 primary 更新該結果及 manifest，均未重疊 worker 的兩份 Markdown。每次套 patch 前核對修改檔與各 job baseline bytes 相同。所有快照／logs 保留。

### 8.2 實際執行結果與邊界

| 檢查 | 結果 |
| --- | --- |
| 完整 OpenAPI 3.1 validator | 0 error；91 schemas、17 method/path；既有 88 schemas 及全部 routes 與初始快照相同 |
| strict JSON／manifest | 27 份 fixture JSON；680/680 預期吻合：657 合法 shape、23 預期非法 payload 拒絕；實際 bytes hash 不符 0 |
| OP/T/AX/AL 映射 | 19/44/12/10；僅索引完整，不代表行為測試通過 |
| 原 relationship graph | 20/20 case、16 rules／170 clauses；3400 次 clause evaluation，原失敗／linked recovery 保留 |
| 新 P104 profile/input graph | 12/12 case、13 rules／105 clauses；1260 次 clause evaluation；重建 graph 皆 schema-valid，預期違反精確吻合 |
| RFC8785 函式庫實測 | 24 個合法 IEEE754 數值向量、4 個既有 ASCII canonical bytes/hash 向量、3 個排序／missing-null probes 通過；6 個非法函式庫輸入被拒 |
| 應用 request digest／authz／DB/CAS／runtime fault／dispatcher／實機 | not_executed；不因函式庫或 schema pass 而升級 |

合計 32 關聯 case、4660 次 clause evaluation，不是 680 個獨立功能測試，也不是 T-01～44 行為驗收。PR013 僅固定位置的 14 個 ref-name 不等與一個 version 不等條件，不是一般 registry 的 `(ref,version)` 唯一性演算法。PR012／PR013 無專屬負例；acceptance ref 的 object→null 本身 schema-valid，未納入只因有界 scalar mutation 範圍。相等的合成 digest 不證明真實 bytes、授權、durability、fence release 或硬體資格。

工具實測使用獨立 venv `/tmp/aidc-contract-validation-r4-20261012-0832`：openapi-spec-validator 0.9.0、rfc8785 0.1.4、PyYAML 6.0.3、jsonschema 4.26.0；完整 resolved inventory 見 ROUND4-TOOLS-VALIDATION.json。使用者在初稿 dispatch 後同意隔離安裝及 WSL 套件；WSL 僅新增固定版 python3.14-venv、python3-pip-whl、python3-setuptools-whl 三項支援套件，沒有 upgrade／remove。既有全域 PyYAML 6.0.3／jsonschema 4.19.2／referencing 0.36.2 未變。Windows target 安裝嘗試失敗後改用 WSL，未做清理或刪除。驗證階段禁止網路 connect，只讀本地資料。

完整 OAS 是文件 validator 的通過結果；RFC8785 是真實函式庫及選定向量的通過結果，不是所有輸入的形式證明，更不是應用 canonicalization 已實作。Python 超安全範圍 integer 的拒絕是函式庫限制，不可推導全部 IEEE754 值皆非法。工具依據：[OpenAPI validator 官方文件](https://python-openapi.org/openapi-spec-validator/docs/latest/python.html)、[rfc8785 套件](https://pypi.org/project/rfc8785/)、[RFC8785](https://www.rfc-editor.org/rfc/rfc8785)。

### 8.3 Finding 處置、證據時點及候選結論

primary 對照實際 diff，確認 peer R4-F001～003 在本候選已處理；另外 R4-C001～003 的引用／分類／M1 唯讀範圍也已核對。W-01 FINDINGS 的 F008/F010 本文及 Owner packet §1 與 §6、MVP-SPEC §10.1 的 M1 列支持修訂內容。worker 自述只 grep 的閱讀限制保留在 ROUND4-DELIVERY §9；primary 不把此自述升級成 worker 全文閱讀。原 peer 結論仍 changes_required，不宣稱 peer 重新 review 修正版。

ROUND4-PROFILE-VALIDATION.json 與工具結果保留初次執行時點；ROUND4-REGRESSION.json 是 PR013 description-only 修訂及 14 筆 manifest hash 更新後的重跑結果。base／clauses／cases 未因該描述修訂改動；最後修訂只有兩份 Markdown，未變動已驗證 YAML/JSON。

| 最新檔案 | bytes SHA256 |
| --- | --- |
| openapi.draft.yaml | ebf92fc96f908a6a4634ff83f8a54d7c4aa93bb700651dc0a01063ad9c886b33 |
| fixtures/profile-input-cases.json | fe646955fb34ab1c4fc2f29eb511666703da257cbc69bb2ca107893ccb74d2b7 |
| fixtures/relationship-cases.json（未改） | 179b3e3a806dc23a82d26c612412a18deca3f09d016bdd6dd51ab4a9dae23ce4 |
| fixtures/manifest.json | a9032d8f0d4615c07823dc2c4224ae03ce27aca1092bd99af6b47e6e70a94de3 |

本輪有界技術增量可作下一階段候選輸入；整包 W-02 仍 changes_required，P104 proposed、F101 應用部分與 F102 其餘 closure 未關閉。依 CONTRACT-CLOSEOUT，停止無止境增加 fixtures，下一步由人類決定 M1 mock UI 或真實唯讀範圍、技術棧及 Owner；真實資料需 Q-01/02/03/11/12 等適用政策審查。M1 不執行可變 jobs／dispatcher／native erase；Q-05 的能力停用預設不足以授權 mutation，M2/M3 另需適用 gates、測試及人類核准。

所有 Q 保持 open，無共同 baseline 或 W-01 變更，無 M0 sign-off、runtime/lab 通過、production-qualified 或實機操作授權。沒有刪檔。
