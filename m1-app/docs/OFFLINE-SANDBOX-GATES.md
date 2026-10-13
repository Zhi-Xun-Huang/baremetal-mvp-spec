# 離線操作取消節點狀態／觀測過期禁止

2026-10-13 使用者要求移除「禁止 — STATE_NOT_ALLOWED、OBSERVATION_STALE」，只適用零實機 I/O simulator。

## 變更

- offline/engine.mjs 的 operation gates 不再依 provision allowed-states或電源目標的現狀產生 STATE_NOT_ALLOWED，不再依 observed_at age產生 OBSERVATION_STALE。
- eligibility、freeze plan、submit與advance preflight使用同一gate，因此是真正可操作，而非UI隱藏文字。
- UI顯示「操作可用性（離線模擬）」與保留檢查的說明，不再誤稱與正式production安全policy等價。
- 沒有重寫歷史blocked plan／job／fence，不改用戶SQLite、不放寬實機授權，不外送本批新快照；本次小修改由主agent本地處理。

## 仍保留

job-state的STATE_NOT_ALLOWED仍有效：unknown/reconciling不能再次advance，terminal不可重送；此與節點provision/power gate不同。必要輸入和inventory TTL、erase proof、RAID/VIF/recovery evidence、maintenance、clock/storage latch、fence、plan revision/generation/profile digest、approval expiry/consume/idempotency都未移除。不會把沒有完整擦除證據的模擬目標標成可建RAID。

profile v1的state_max_age_ms與operations.states仍保留作候選／歷史metadata，但不再執行上述sandbox限制。正式44T/21AC、M0 owner決策／W-02契約沒有被本次修改核准或放寬；原BUILD04/驗收報告是歷史版本。

## 驗證

native測試70/70、Vue單元58/58、離線browser9/9、typecheck/build通過（既有chunk warning仍存在）；新增browser案例確認enroll直接inventory_inspect可完成且列表沒有兩個reason，仍顯示ERASE_EVIDENCE_INCOMPLETE。測試自有的API/preview已停止，不接管使用者服務。

新增offline/tests/sandbox-gates.test.mjs的3cases覆蓋舊observation與亂序state允許、已off目標模擬graceful shutdown、必要輸入／expiry／unknown fence不放寬；既有observe測試同步調整。測試使用isolated/memory DB，不操作既有platform.sqlite。

## 套用

在m1-app重新啟動 `pnpm offline`，刷新 /offline 並按「重新連線」；Node API不會因Vue HMR自動重新載入。原本因舊gate產生的blocked plan需重新凍結，不偷偷更改歷史記錄。不要刪DB或force unlock。
