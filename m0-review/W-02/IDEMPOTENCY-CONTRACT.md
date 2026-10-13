# W-02 Idempotency-Key 候選契約

版本：0.4.0-candidate｜共同基準：v0.2.0-draft｜changes_required。
W02-P007/Q-05及保留政策Q-11尚未接受。本機制只去重平台admission／submission，不提供上游或硬體exactly-once。

## 1. 任務書14項逐項規則

| 題目 | 候選規則／未決界線 |
| --- | --- |
| Endpoint | plans/approvals/jobs/stop/reconcile/recovery/console POST需要key；GET不用；disabled draft/publish授權後拒絕且不消耗key |
| Namespace | JCS序列化tuple：realm、stable principal、scope、HTTP method、route template、實際resource IDs、operation、client key，再SHA-256；不用冒號拼接。token rotation保持同principal，跨realm/scope永不查見他人job |
| 格式 | client生成；1～64 ASCII英數/_/-，case-sensitive；不可放秘密或個資；key不是authorization |
| Canonical | JCS+SHA256 versioned，body与method/route/resources/operation及immutable refs一同綁定；array順序保留、missing≠null。原request摘要與server resolved frozen plan摘要分開，default不能偷偷改原request digest |
| same key/same content | 重驗當下read權，回原job/原已知結果/unknown；永不再dispatch原mutation，不復活過期批准 |
| same key/different content | 409候選＋IDEMPOTENCY_CONFLICT提案；不覆寫、不新建job；不是PLAN_CHANGED |
| 同時提交 | DB unique admission＋短交易CAS，一個job／一個執行reservation，競爭者回同job或受控in-progress；不能只靠Redis/lease |
| expiry/revoked | 未開始operation時重驗有效批准，不符合則保留blocked；已接受fixed ordered clean不中斷；取回原結果需read權，不能重新consume |
| 角色/scope變更 | 每次lookup重授權；失去讀權拒絕且不洩漏存在性；新token不能繞過stable identity去重 |
| Job states/unknown | 十種state均回原資源；unknown保留原intent/fence，不被當retryable |
| 保存/tombstone | unknown intent、job/key/claim與引用證據不可TTL GC；終態由immutable policy ref保存/歸檔。key過期不允許復用舊approval重擦；90天/30分钟不是默認政策 |
| Admission失敗 | auth/schema/gate拒絕不外派；在durable claim之前是否占key、短tombstone數值留W02-P009。若claim已commit，必須回原記錄或隔離，不能當新請求 |
| Crash/response/restore | 以下C1～8；DBrollback窗口不能用prepared或「沒有job」判斷idle |
| Parent/child/recovery | client admission key與logical operation claim分開；新的linked recovery有新plan/approval/key，原failure/intents不改；單父job跨批准能力待Q-05 |

JSON parser須拒絕duplicate keys、NaN/Infinity與不符合選定數值profile的資料（W02-P008）；UUID/WWN用string。JSON Schema不是完整JCS實作。secret bytes不進request/digest；只含版本化ref，其引用權仍重驗。

## 2. DB與外部API的三個界線

1. Admission短交易：固定plan/input版本，unique key namespace＋digest、建立或取回Job、保留approval對execution的唯一reservation。不同principal／新key也不能另占同approval。
2. Operation啟動：重驗未到期／未撤銷批准、scope/gates及sender資格；**此時消耗批准**，在短交易內保存consumed_execution_id與prepared→sending claim。不是排入queued就已consume。reservation不得提前宣稱consumed；Schema之外的唯一性與跨row關係需DB/adapter行為測試。
3. sending durable commit之後才送固定外部API一次；外部API不在DB transaction中。已sending永不重送。回應保存與clientresponse失落分開；未知只對帳。

同一native_erase批准覆蓋fixed ordered inspect→RAID delete→六碟erase（Runtime §3.4），不逐碟續批；目標/版本變化停未開始者，既有不可逆命令觀察到安全終點。下一個新operation／新dispatch另核對批准。

## 3. Replay狀態表

候選submitJob replay分支回200 Job；首次新admission回202 JobAcceptedResponse+Location。後續GET /jobs/{id}回200同一job。權限不符先拒絕，不能回表中的資料。

| 原state | Replay／執行處置 |
| --- | --- |
| awaiting_approval | 回原等待意圖；不能憑重放補批准或外派 |
| queued | 回原queue；dispatcher首次外派仍需批准與所有gate |
| preflight | 回原state；不能產生第二sender／claim |
| running | 回原job及已知進度，不重送 |
| reconciling | 回unknown/原reason，唯讀對帳，fence保留 |
| awaiting_operator | 回原隔離原因；人工按確認不是新授權 |
| blocked | 原未提交拒絕終態；另建合法新plan/job，不能復活原job |
| succeeded | 回原immutable結果與有權可見的證據 |
| failed | 回原failure；linked recovery成功也不覆寫 |
| cancelled | 回安全停止的原結果；不能宣称已送sanitize被撤銷 |

對createPlan/approve/recovery/console等metadata副作用，重放取回原resource reference而非硬套Job schema；原輸送status/body與資源版本亦需durable保存，不把相同內容重新建立一次。

## 4. Crash切點

| 切點 | 知道什麼／呼叫數預期 | 安全處置 |
| --- | --- | --- |
| C1 intent/admission commit前 | 0；沒有durable claim | 驗證DB未restore與無其他claim後可新admission；不猜外部結果 |
| C2 prepared、未sending | crash時0，首次提交最多1 | 舊sender不能再送、未曾sending、无rollback窗口、批准/gates重驗且無stop，才可首次dispatch；不符合則取消或隔離 |
| C3 sending commit後、socket前 | 合成測試實際0，但執行者只能視未知 | outcome_unknown/reconciling；同intent永不重送 |
| C4 HTTP in-flight | 0或1，未知 | 不增加呼叫；fence隔離、只GET |
| C5 上游接受、DB未保存回應 | 1，可信證據尚未落庫 | 對帳補當次ack/completion，不能按state字串猜成功 |
| C6 已保存ack | 1 | 持續觀察completion；ack不是完成 |
| C7 DBrestore回到sending前 | 最多1原呼叫；無可信歷史時未知 | domain quarantine、舊sender隔離、外部對帳；不得重派prepared |
| C8 completion後/release前crash | 1 | 按FenceRelease全部證據重評，不重送 |

worker lease／heartbeat不能延長operation deadline或解除fence。prepared的首次提交不是client replay引起的第二提交。4xx/5xx不能單憑status證明無副作用；「可信未接受」需當次關聯證據。

## 5. 保存與未決項

IdempotencyAdmission、approval execution reservation、DispatchIntent、Job/JobStep、response artifact refs、fence及release evidence各自保存。artifact被unknown/failure引用時不可刪；歸檔仍須保留dedup／批准消耗與查詢權限，不能用GC重設執行歷史。

clientresponse遺失不代表admission未commit；backuprestore不能以查不到key恢復派工。Retention實際時間、admission拒絕是否占key、response重放保存格式及parent cancellation未決，見PROPOSALS W02-P007/P009/P102。full JCS及DB/fault tests未執行。
