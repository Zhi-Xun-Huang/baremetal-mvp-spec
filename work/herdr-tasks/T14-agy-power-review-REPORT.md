# W-14 電源控制與強制關機回饋唯讀審查報告（T14）

- **審查日期**：2026-11-03
- **審查範圍**：`baremetal-mvp-spec/node-demo-direct/` 內與電源控制（`power`）、強制關機回饋（`forceOffFallback`）及多版本 ConfigDrive 相關之變更（唯讀審查，未修改任何程式檔）
- **測試執行結果**：
  - `python -m unittest discover -s tests -p "test_*.py"`：**224 tests 全部通過（OK）**
  - `npm test`：**176 tests 全部通過（0 fail）**

---

## 一、發現問題與風險清單（依嚴重度排序）

### 1. 【高】`power_change` 的 `finally` 區塊在電源指令逾時或結果未知時，若恢復 `disable_power_off` 被 Ironic 409 拒絕（或拋錯），會覆蓋原電源例外並將 `unknown` 降級誤判為 `failed`（解除 quarantine 隔離鎖），且在部分拒絕路徑下會留下 `disable_power_off=false`

- **嚴重度**：**高**
- **位置**：
  - `node-demo-direct/server/remote.py:1251-1264`（`power_change` 的 `try ... finally`）
  - `node-demo-direct/server/remote.py:86-96`（`wait_state` 設定全域 `_LAST_STEP`）
  - `node-demo-direct/server/remote.py:1532-1542`（`run()` 例外處理與 `_LAST_STEP` 覆寫 `outcome`）
- **具體觸發情境**：
  ```python
  # remote.py:1258-1264
  try:
      api_call('ironic','baremetal','node','power',verb,p['nodeUuid'],*flags,timeout=420 if '--soft' in flags else 360,write=True)
  finally:
      if lift:
          api_call('ironic','baremetal','node','set',p['nodeUuid'],'--disable-power-off',write=True)
          require(read_node(p)['disable_power_off'] is True,'POWER_OFF_LOCK_RESTORE_NOT_CONFIRMED')
          event('已恢復 disable_power_off。')
  ```
  這裡同時存在 **三個互相疊加的缺陷**：
  1. **場景 A（Ironic 仍在執行關機，PATCH 被 409 拒絕 → 原異常被吞沒且遺留 `disable_power_off=false`）**：
     - 節點原本 `disable_power_off=True`，操作者執行 `soft-off` 或 `off`。
     - 第 1254 行已將 `disable_power_off` 設為 `False`。
     - 第 1259 行 `api_call(..., 'power', 'off', ...)` 在網路抖動或等待逾時（例如 `wait_state` 超過 360s/420s 仍處於 `target_power_state='power off'` 或 `reservation` 鎖定中）時，拋出 `CliFailure(outcome='timeout')`（或 submit 時 HTTP 503/timeout 拋出 `ApiFailure(outcome='unknown')`）。
     - 進入 `finally:`（第 1262 行），立即無條件呼叫 `patch_node` 設定 `--disable-power-off`。此時 Ironic conductor 仍在處理電源狀態變更並持有節點鎖（或 `target_power_state` 非空），Ironic 對 `PATCH /v1/nodes/<uuid>` 回傳 **HTTP 409 Conflict**。
     - `openstack_api.py:63-66` 將 HTTP 409 分類為 `ApiFailure(..., outcome='rejected')`，`api_call`（`remote.py:120`）轉拋 `CliFailure('OPENSTACK_WRITE_REJECTED', outcome='rejected')`。
     - **後果 1**：`disable_power_off` 恢復失敗，節點在 Ironic 上**永久停留在 `disable_power_off=False`**（直到下次重新部署）。
     - **後果 2（若發生在 `set_node_power_state` 網路逾時、尚未寫入 `_LAST_STEP` 時）**：Python 的 `finally` 拋出新例外會**完全覆蓋**原本 `try` 區塊的 `CliFailure(outcome='unknown')`。外層 `run()`（`remote.py:1535-1541`）收到 `finally` 的 `error.outcome == 'rejected'`（此時 `_LAST_STEP` 為 `None`），將整個工作判定為 `jobStatus='failed'`、`quarantine=False`、`writeApplied=False`！但實際上 `--enable-power-off` 與 `power off` 都已經送出且電源可能正在關閉，卻沒有進入 `unknown` 隔離鎖，違反「寫入後結果未知必須鎖定並由 `check` 核對」的不變量。
  2. **場景 B（電源指令在 Ironic 明確失敗或拒絕，但 `finally` 讀回失敗將 `unknown` 誤標為 `failed`）**：
     - 若第 1259 行 `power off` 正常完成（`_LAST_STEP={'outcome': 'done', ...}`），接著在 `finally` 第 1262 行 `patch_node('--disable-power-off')` 發生網路 timeout（拋出 `CliFailure(outcome='unknown')`），或第 1263 行 `read_node(p)` 拋出 `RuntimeError('POWER_OFF_LOCK_RESTORE_NOT_CONFIRMED')`：
     - 當第 1263 行拋出 `RuntimeError` 時，`getattr(error, 'outcome', None)` 為 `None`，且 `_LAST_STEP` 為 `'done'`，因此 `run()`（`remote.py:1535-1538`）得出 `outcome = None` → **`job_outcome = 'failed'`**（而非 `'unknown'`），即使電源已經改變且 `disable_power_off` 狀態未確認，工作卻不會進入 `unknown` 隔離。
  3. **場景 C（第 1259 行 `set_node_power_state` 被 409 `rejected` 時，`_LAST_STEP` 記為 `writeApplied=False`，隨後 `finally` 的 `patch_node` 若 timeout 變成 `unknown`，卻被 `_LAST_STEP` 強制改回 `rejected` / `failed`）**：
     - 若第 1259 行 `set_node_power_state` 被 Ironic 拒絕（`_LAST_STEP={'outcome': 'failed', 'writeApplied': False}`），接著進入 `finally` 執行 `patch_node('--disable-power-off')` 時發生網路逾時（`outcome='unknown'`，`disable_power_off` 是否恢復未知）。
     - 在 `run()` 第 1536–1538 行：因為 `_LAST_STEP.get('writeApplied') is False`，`run()` 強制把 `outcome` 覆寫為 `'rejected'`，`job_outcome='failed'`、`writeApplied=False`！這直接吞掉了 `finally` 中 `patch_node` 結果未知（`unknown`）的事實，且欺騙呼叫端 `writeApplied=False`（事實上前面的 `--enable-power-off` 早已寫入成功）。
- **建議修法**：
  1. 在 `power_change` 的 `try ... finally` 中捕獲並保留原始例外（`primary_error`），且在 `finally` 恢復 `--disable-power-off` 失敗時：
     - 將恢復失敗明確轉換為 `CliFailure('POWER_OFF_LOCK_RESTORE_UNCERTAIN', ..., outcome='unknown')`，確保一旦 `lift` 已經寫入 `--enable-power-off`（`WRITES=True`），任何後續失敗或恢復未確認都**至少**以 `outcome='unknown'` 收斂，絕不能因為 `_LAST_STEP` 是 `writeApplied=False` 或 `RuntimeError` 無 `outcome` 而退回 `failed` / `writeApplied=False`。
     - 若 `try` 區塊已拋出例外，且 `finally` 也拋出例外，應合併兩者並取最保守的 `unknown` outcome（同時在事件中記錄 `disable_power_off` 尚未恢復，提示操作者稍後核對）。
  2. 在 `power_change(p, 'check')`（`remote.py:1244-1246`）中：當操作者透過 `check` 解除上次 `unknown` 的電源工作時，若節點處於 `provision_state == 'active'` 且 `disable_power_off` 因上次中斷而遺留為 `False`，目前 `check` 完全不檢查也不提示 `disable_power_off` 被遺留解除。建議至少在 `powerView`（`controller.mjs:569`）或 `check` 事件中提示「注意：`active` 節點目前 `disable_power_off=false`」，或在確認關機完成後補回。

---

### 2. 【中】`_LAST_STEP` 全域變數在單一工作包含多個 `wait_state` 步驟時從未重置，且在步驟完成後若後續非 `wait_state` 操作失敗，會導致錯誤分類與 `writeApplied` 失真

- **嚴重度**：**中**
- **位置**：
  - `node-demo-direct/server/remote.py:93-95`（`wait_state` 結尾的 `_LAST_STEP=result` 與 `raise CliFailure(...)`）
  - `node-demo-direct/server/remote.py:732-745`（`graceful_off` 捕獲 `CliFailure` 後繼續執行）
  - `node-demo-direct/server/remote.py:1535-1542`（`run()` 結尾用 `_LAST_STEP` 覆蓋 `outcome`）
- **具體觸發情境**：
  1. **場景 A（`graceful_off` 捕獲 soft-off `CliFailure` 後，在送出 hard-off 前失敗）**：
     - 在 `graceful_off`（`remote.py:734-744`）中，`api_call(..., 'power', 'off', ..., '--soft', '--power-timeout', '300')` 內部呼叫 `wait_state`。
     - 當 soft-off 在 Ironic 端超時並設定 `last_error` 時，`wait_state` 的 `done(n)`（第 83 行）回傳 `'failed:CLI_WRITE_RESULT_UNCERTAIN'`，因此 `engine.step` 回傳 `result = {'outcome': 'failed', 'writeApplied': True, ...}`，並賦值給全域 **`_LAST_STEP = result`**（第 94 行），隨即拋出 `CliFailure(..., outcome='failed')`。
     - 或是當 soft-off 在 `wait_state` 輪詢逾時（360s 內 Ironic 剛結束 transition 但 local engine 剛好 timeout）時，**`_LAST_STEP = {'outcome': 'timeout', ...}`**。
     - `graceful_off` 捕獲 `CliFailure` 後（第 739 行），執行：
       ```python
       n=read_node(p)
       require(n['power_state']=='power on' and not n['target_power_state'],'GRACEFUL_SHUTDOWN_NOT_CONFIRMED')
       ```
     - 若此時 `read_node(p)` 正常讀回，但 `require(..., 'GRACEFUL_SHUTDOWN_NOT_CONFIRMED')` 因節點狀態不符而拋出 `RuntimeError('GRACEFUL_SHUTDOWN_NOT_CONFIRMED')`，**`_LAST_STEP` 仍然保留著 soft-off 步驟留下的 `result`**：
       - 若 soft-off 是因為提交時被 Ironic HTTP 409 拒絕（`_LAST_STEP = {'outcome': 'failed', 'writeApplied': False}`），但前面 `ensure_ipa` 或 `set_clean_policy` 其實已經做過 `patch_node`（`WRITES = True`），`run()` 第 1536–1541 行卻因為 `_LAST_STEP.get('writeApplied') is False` 把**整個工作**的 `outcome` 強制設為 `'rejected'`、**`writeApplied = False`**！這會覆蓋掉前面步驟 `WRITES = True` 的事實，讓外層誤以為整個工作沒有任何寫入生效。
  2. **場景 B（前一個 `wait_state` 被 `rejected` 並被捕獲，後續步驟拋出 `unknown` 卻被 `_LAST_STEP` 降級為 `rejected`）**：
     - 在 `graceful_off` 中，若 soft-off 的 `set_node_power_state` 因某種原因被 409 拒絕（此時 `engine.step` 回傳 `{'outcome': 'failed', 'writeApplied': False}`，`_LAST_STEP` 被設為該字典），`graceful_off` 捕獲 `CliFailure` 後執行 `read_node(p)`，接著檢查通過並呼叫 hard-off；若在進入 hard-off 的 `engine.step` 之前（或未來任何捕獲 `CliFailure` 的分支中）發生非 `wait_state` 的 `ApiFailure(outcome='unknown')`，`run()` 第 1536 行檢查 `if _LAST_STEP and _LAST_STEP.get('outcome') != 'done':`，會直接用舊的 `_LAST_STEP` 覆蓋新的 `error.outcome`！
- **至於審查清單詢問的「soft off 超時留下的 `last_error` 是否會讓後續 `manageable()`／`idle()` 失敗」**：
  - 經查 `remote.py:720-721`（`manageable()`）與 `remote.py:474-481`（`idle()`）：
    - `idle()` **不檢查** `last_error`。
    - `manageable()` 確實嚴格檢查 `n['last_error'] is None or (_RECOVERED_ERROR is not None and n['last_error']==_RECOVERED_ERROR)`（第 721 行），且 `wait_state` 的 `done(n)`（第 80–83 行）也會在 `n.get('last_error')` 非空時判定失敗。
    - **為何在正常情況下不會卡住**：當 `graceful_off` 改送強制關機 `api_call('ironic','baremetal','node','power','off',...)` 時，Ironic API 在接受新的 `PUT /v1/nodes/{node_ident}/states/power` 請求（`conductor.manager.change_node_power_state`）時會在設定 `target_power_state` 的同時將 `node.last_error = None` 清空（`fake_openstack.py:89-90` 亦模擬此行為）。
    - **潛在邊界風險**：在真實 Ironic（非同步 RPC `topic` 投遞給 conductor）中，`PUT /v1/nodes/{uuid}/states/power` 回傳 `202 Accepted` 時，API 端已設定 `target_power_state`，但若 `last_error` 是由 conductor thread 在處理電源轉換或結束時才清除，而 `jobengine.py` 在 `submit()` 後**立即（0 秒延遲）執行第一次 `read()`**，若第一次 `read()` 觀察到 `target_power_state='power off'` 但舊的 `last_error`（例如 `'Soft power off timed out'`）尚未被清除，`wait_state` 的 `done(n)`（`remote.py:82`）：
      ```python
      if n.get('last_error') or (not power and (str(state).endswith('failed') or state=='error')):
          return 'failed:DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE' if expected=='active' else 'failed:CLI_WRITE_RESULT_UNCERTAIN'
      ```
      **會在 `target_power_state` 仍在進行中時，因為讀到舊的 `last_error` 而立刻把正在進行的 hard power off 誤判為 `'failed:CLI_WRITE_RESULT_UNCERTAIN'`！**
      查看 `remote.py:80-83` 可知：當 `target_power_state`（或 `target_provision_state`）**不為 `None`**（代表新指令剛送出、Ironic 正在執行轉換）時，`done(n)` 卻沒有先判斷 `if n.get('target_power_state' if power else 'target_provision_state'): return False`，而是直接檢查 `if n.get('last_error'): return 'failed:...'`！
- **建議修法**：
  1. 在 `remote.py:79-84` 的 `wait_state.done(n)` 中，必須先確認目標轉態已結束（`target` 為空），再根據 `last_error` 判定失敗：
     ```python
     def done(n):
         state = n.get('power_state' if power else 'provision_state')
         target = n.get('target_power_state' if power else 'target_provision_state')
         if target and not settled_target(n):
             return False
         if state == expected and not target and not n.get('last_error'):
             return True
         if n.get('last_error') or (not power and (str(state).endswith('failed') or state == 'error')):
             return 'failed:DEPLOY_FAILED_RETAIN_OS_AND_EVIDENCE' if expected == 'active' else 'failed:CLI_WRITE_RESULT_UNCERTAIN'
         return False
     ```
  2. 在 `graceful_off` 捕獲 `CliFailure` 並決定進入 fallback 時（`remote.py:739`），應顯式清除 `_LAST_STEP = None`，且 `run()` 第 1536–1541 行在 `WRITES is True` 時絕不可因單一步驟的 `writeApplied is False` 而將整個工作的 `writeApplied` 設為 `False`。

---

### 3. 【低】`Controller.runPower` 對 worker 事件與錯誤訊息未經過 `this._redactTokens()` 過濾，且未透傳 `result.failure.phase` 診斷事件

- **嚴重度**：**低**（防禦縱深一致性問題）
- **位置**：`node-demo-direct/server/controller.mjs:597-615`
- **具體觸發情境**：
  - 對比 `Controller.run()`（`controller.mjs:408, 411, 423-424, 448`）與 `Controller.runPower()`（`controller.mjs:598-599, 603, 613`）：
    1. `run()` 對所有 `e.message`、`result.reason`、`error.message` 均呼叫 `this._redactTokens(...)`；而 `runPower()` 直接寫入 `e.message`、`String(result.reason ?? '')` 與 `error.message`。雖然 `power` 工作本身不會簽發 `reportUpload` token，但若同一個 `Controller` 先前執行過工作並因 `unknown` 保留了未過期的 `this.activeRuns` token，使用一致的 `_redactTokens` 可維持防洩漏不變量。
    2. `run()` 在第 423–424 行會檢查 `result.failure?.phase` 並寫入固定格式的診斷事件（如 `CLI 階段：ironic.baremetal.node.power；...`），而 `runPower()` 省略了這段，導致電源指令在 `enable-power-off`、`power` 或恢復 `disable-power-off` 階段失敗時，UI 工作事件缺少具體的 `ironic.baremetal.node.set` vs `ironic.baremetal.node.power` 階段提示。
- **建議修法**：
  - 在 `runPower()` 中比照 `run()` 對 `e.message`、`result.reason`、`error.message` 套用 `this._redactTokens(...)`，並在 `!result.ok` 時加上 `result.failure?.phase` 的固定格式事件記錄。

---

## 二、逐項檢查確認清單（含「已查無問題」項目）

### 檢查項目 1：`remote.py` — `api_call` 電源指令映射、`power_change`、`graceful_off`
1. **`api_call` 的 `baremetal node power on|off|reboot <uuid> [--soft --power-timeout N]` 映射**：
   - **結果**：**已查無問題**（`node-demo-direct/server/remote.py:182-194`、`node-demo-direct/server/openstack_api.py:315-321`、`node-demo-direct/tests/test_openstack_api.py:245-261`）。
   - **佐證**：
     - `verb` 嚴格限定為 `('on', 'off', 'reboot')`，`--soft` 僅允許搭配 `'off'` 與 `'reboot'`（`on --soft` 會被 `require(not soft or verb in ('off','reboot'), 'UNSUPPORTED_CLI_COMMAND')` 攔截）。
     - Ironic target 精確映射為 `'power on'`、`'power off'`、`'soft power off'`、`'rebooting'`、`'soft rebooting'`。
     - 硬電源目標（`on`/`off`/`reboot`）不帶 `timeout` 參數（`soft_timeout=None` → `body={'target': target}`）；軟電源目標帶 `timeout=soft_timeout`（300 秒）。
     - 本地等待 `deadline` 正確設為 `soft_timeout + 60`（360 秒）或硬目標 `300` 秒。
2. **`power_change(p, target)` 與 `finally` 區塊**：
   - `check` 分支（`remote.py:1244-1246`）在任何寫入前直接返回目前 `n['power_state']`，`WRITES` 保持 `False`：**已查無問題**。
   - `finally` 區塊恢復 `--disable-power-off` 的異常覆蓋與狀態分類風險：**有問題（見上方「發現問題 1【高】」）**。
3. **`graceful_off(p, why)` 與 `_FORCE_OFF_FALLBACK`**：
   - `_FORCE_OFF_FALLBACK` 在 `run()`（`remote.py:1522, 1528, 1549`）中於每次呼叫時從 `request.get('forceOffFallback') is True` 初始化，並在 `finally` 中完整還原前值：**已查無問題**。
   - 當 `_FORCE_OFF_FALLBACK` 為 `True` 且軟關機拋出 `CliFailure` 時，會先 `read_node(p)` 確認 `n['power_state'] == 'power on' and not n['target_power_state']` 才改送強制關機：**邏輯存在 `_LAST_STEP` 殘留與 `wait_state.done(n)` 對舊 `last_error` 未等待 `target_power_state` 清空的風險（見上方「發現問題 2【中】」）**。

---

### 檢查項目 2：`controller.mjs` & `domain.mjs` — `power` 工作生命週期、`forceOffFallback`、`shutdownMayBeNeeded`
1. **`power()` / `runPower()` / `powerView()` 狀態機與重試隔離**：
   - **結果**：**已查無問題**（`node-demo-direct/server/controller.mjs:182, 208, 460-463, 547-619`、`node-demo-direct/server/domain.mjs:96-97`、`node-demo-direct/server/store.mjs:81-118`）。
   - **佐證**：
     - `power` 工作寫入同一個 `jobs` 資料表，享有與生命周期工作相同的排他鎖（`store.begin` 檢查 `this.unresolved()`，若有 `queued`/`running` 或未處理的 `unknown` 工作則拒絕）。
     - 當 `power` 工作結果為 `unknown` 時：`store.unresolved()` 回傳該筆 `power` 工作，`stagesFor`（`domain.mjs:97`）會阻擋所有生命周期步驟並顯示 `「上次電源操作結果未確認；請到 KVM 分頁按「核對電源狀態」。」`。
     - `powerView`（`controller.mjs:553-568`）在 `pending.action === 'power'` 時將 `view.retryOf` 設為 `pending.id`，並在 `targets` 中開放 `'check'`（若節點已 settled 亦開放對應電源動作），且 `store.begin` 透過 `retryOf` 將原 `unknown` 的 `power` 工作標記 `retried_by`，解除隔離鎖。
     - `resumeJob`（`controller.mjs:463`）明確判斷 `if (!jobRow || jobRow.status !== 'unknown' || jobRow.action === 'power' ...) return null`，且 `power_change` 的 `check` 不經過 `engine.step`，因此啟動時 `resumeSubmittedJobsOnStartup` 也不會誤續跑 `power`。
2. **`execute()` 的 `forceOffFallback` 與 `domain.mjs` 的 `preparePlan.shutdownMayBeNeeded`**：
   - **結果**：**已查無問題**（`node-demo-direct/server/domain.mjs:149`、`node-demo-direct/server/controller.mjs:347-348, 373, 378, 400`、`node-demo-direct/server/server.mjs:258`）。
   - **佐證**：
     - `preparePlan` 僅在 `['prepare', 'recycle'].includes(action) || (!!stage.retryOf && ['inspect', 'erase', 'ready', 'deploy'].includes(action))` 時設定 `shutdownMayBeNeeded: true`，與 `remote.py` 中實際會呼叫 `retire()` 或 `recover_retry()` → `graceful_off()` 的條件完全一致。
     - `execute()` 驗證 `typeof value.forceOffFallback !== 'boolean'`（當有傳入時）以及 `if (value.forceOffFallback && !plan.shutdownMayBeNeeded) throw new Error('此步驟不會關機，不接受強制關機選項')`。

---

### 檢查項目 3：ConfigDrive 改為隨時可編輯（`configEditable = true`）與多版本管理
- **審查問題**：運維在 `deploy` 執行中另存或切換版本，是否可能改變正在執行工作的 ConfigDrive bytes（檢查 `run()` 何時讀檔、`execute()` 何時比對版本）？
- **結果**：**已查無問題**（`node-demo-direct/server/controller.mjs:184-186, 321-325, 368, 372-373, 391-394, 621-671`、`node-demo-direct/server/remote.py:344-355, 1463`、`node-demo-direct/tests/backend.test.mjs:614-633`）。
- **佐證**：
  1. **準備與確認比對**：`prepare('deploy')` 時將當下 active 的 `this.configDriveVersion()`（含 `id` 與 `sha256`）凍結寫入 `plan.configDrive`（`controller.mjs:321`）。`execute()` 在進入 `store.begin()` 前（第 368 行）檢查 `JSON.stringify(plan.configDrive) !== JSON.stringify(this.configDriveVersion())`，若在準備計畫後、按確認執行前有人另存或切換了版本，`execute()` 會立即拒絕。
  2. **開始執行時同步讀檔**：`execute()` 第 373 行呼叫 `void this.run(begun.id, plan, ...)`。由於 JavaScript 單執行緒執行模型，`run()` 的同步前段（第 377–397 行）會在 `execute()` 的第一個 `await`（第 398 行 `await this.bridge.invoke(...)`）讓出事件迴圈**之前**同步執行完畢！
  3. **不可變檔案與 SHA-256 雙重鎖定**：
     - 在第 391–394 行（讓出事件迴圈前），`run()` 已根據 `plan.configDrive`（而非全域當前 active 版本）從磁碟讀取對應檔案 `configdrive-<version.id>.json`（由 `saveConfigDriveVersion` 以 `wx` flag 寫入，每個版本 UUID 獨立且不可覆寫），驗證 SHA-256 後轉為 `dataBase64` 放進 `configDriveSelection`。
     - 遠端／worker 端 `bind_configdrive(p, selection)`（`remote.py:344-355`）會再次驗證 `hashlib.sha256(data).hexdigest() == selection['sha256']`，並寫入該工作專屬的 `BATCH/'selected-configdrive.json'`。
     - 因此，即使運維人員在 `deploy` 工作執行期間呼叫 `saveConfigDrive` 或 `activateConfigDrive`，也只會新增檔案並更新 SQLite `kv` 中的 `configDrive` 指標，**完全不可能改變正在執行的 `deploy` 工作所使用的 ConfigDrive bytes**（`tests/backend.test.mjs:614-633` 亦有測試覆蓋此行為）。

---

### 檢查項目 4：互斥與競態條件（`power` 工作、Fleet `executingNodes`、`store.begin`）
- **審查問題**：`power` 工作與 Fleet `executingNodes`、`store.begin` 之間有無競態？
- **結果**：**已查無問題**（`node-demo-direct/server/fleet.mjs:136-161`、`node-demo-direct/server/controller.mjs:372-374, 572-590`、`node-demo-direct/server/store.mjs:81-118`）。
- **佐證**：
  1. **Fleet 層同步鎖（`executingNodes`）**：
     - 在 `fleet.mjs:147-161` 中，`power` 與 `execute` 在進入任何 `await`（如 `Controller.power` 的 `await this.refresh()` 或 `Controller.execute` 的 `await this.refresh()`）之前，**同步**檢查 `if (this.executingNodes.has(id))` 並立即呼叫 `this.executingNodes.add(id)`。
     - 同節點的 `prepare`、`saveConfigDrive`、`activateConfigDrive`、`saveAsset`、`startCycle`、`accept` 以及跨節點行政操作（`editIdle`、`removalIdle`、`idle`）也都會檢查 `this.executingNodes`。
     - 因此同一個節點絕對無法同時進入兩個 `power()`、兩個 `execute()`，或一個 `power()` 加一個 `execute()` 的異步前置檢查視窗。
  2. **Controller / Store 層交易鎖（`store.begin`）**：
     - 即使不透過 `Fleet` 而直接呼叫 `Controller`（如在單元測試中），若兩個並發呼叫同時通過了 `await this.refresh()`，當它們到達同步的 `this.store.begin(...)` 時，SQLite `BEGIN IMMEDIATE` 交易會透過 `this.unresolved()` 檢查是否已有 `queued`/`running`/`unknown` 工作；第二個到達的呼叫會在 `store.begin()` 拋出 `'已有執行中或結果未知的工作，不會重複送出'`（`store.mjs:96`），不會產生雙重派工。

---

### 檢查項目 5：資訊洩漏檢查（provider 原文、token、ConfigDrive 內容）
- **審查問題**：有無任何地方把 provider 原文、token、ConfigDrive 內容寫進 event 或 log？
- **結果**：**除上方「發現問題 3【低】」（`runPower` 缺少 `_redactTokens` 呼叫）外，其餘路徑已查無洩漏問題**。
- **佐證**：
  1. **Provider 原文隔離**：
     - `openstack_api.py:45-55` 的 `ApiFailure` 僅使用固定字串（`'OPENSTACK_WRITE_REJECTED'` / `'CLI_WRITE_RESULT_UNCERTAIN'` / `'CLI_READ_FAILED'`）作為例外訊息，從不將 openstacksdk 或 HTTP response body 字串化。
     - `openstack_api.py:192-195, 231-232` 對所有寫入操作（包含 `patch_node`、`set_node_power_state`、`set_node_provision_state`）均丟棄回傳的 Node 物件（只回傳 `None`），避免 `driver_info` 內的 BMC 密碼或 `instance_info` 內的 `configdrive` 進入 `jobengine.sqlite` 的 `submit_result`。
     - `remote.py:72-77` 的 `wait_state.read()` 只擷取 10 個公開狀態欄位（`uuid`, `name`, `provision_state`, `target_provision_state`, `power_state`, `target_power_state`, `last_error`, `maintenance`, `clean_step`, `deploy_step`），並對 `last_error` 執行 `sanitized_error()`（過濾 URL 帳密與 `password`/`token`/`authorization`/`secret`）。
  2. **Report Upload Token 遮罩**：
     - `remote.py:219-242` 的 `redact_upload()` 會將所有 `_REPORT_UPLOAD` 內的 token 替換為 `<redacted:sha256[:12]>`，並套用於 `event()`、`save()` 及 `run()` 的 `reason`。
     - `controller.mjs:38-44` 的 `_redactTokens()` 亦在 Node 端對 `run()` 及 `resumeJob()` 的事件與狀態摘要進行二次遮罩（建議依「發現問題 3」補齊至 `runPower()`）。
  3. **ConfigDrive 內容隔離**：
     - `controller.mjs:206` 的 `state().configDrive` 只暴露 `{ id, sha256, sizeBytes, savedAt, label, editable, versions }` 元資料，從不包含 `text` 或 `dataBase64`；ConfigDrive 內容僅能由明確授權的 `POST /demo-api/configdrive/read` 讀取。
     - `remote.py:165` 的 `baremetal node deploy --config-drive` 透過 `/proc/self/fd/<fd>` 將檔案內容讀入記憶體後傳給 `set_node_provision_state(..., config_drive=...)`，不會將 ConfigDrive 內容寫入 `jobengine` 的 `intent_json`、`submit_result` 或 `observed_json`。
