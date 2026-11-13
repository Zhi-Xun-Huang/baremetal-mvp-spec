# T14（agy；原派 glm 因模型不可用未執行）唯讀審查：電源操作／ACPI 關機後備／ConfigDrive 隨時可編輯

派工者：Claude（w1:p3），2026-11-03。**只讀不改檔**。範圍：`node-demo-direct/server/remote.py`、`server/openstack_api.py`、`server/controller.mjs`、`server/domain.mjs`、`server/server.mjs`、`server/fleet.mjs`、`server/fake_openstack.py`、`contracts/demo-api.ts`，以及 `tests/test_openstack_api.py`、`tests/power-configdrive.test.mjs`、`tests/backend.test.mjs` 的相關測試。
禁止：不讀 `.state`／private／`pilot-config.mjs`／真實報告／日誌／憑證；不連線 LXC、實機或 OpenStack；不執行會寫入的指令；不再派工。可以跑 `python -m unittest discover -s tests -p "test_*.py"` 與 `npm test`（在 `node-demo-direct/`）。

## 本批變更（請逐項找錯）
1. `remote.py`：
   - `api_call` 的 `baremetal node power on|off|reboot <uuid> [--soft --power-timeout N]` 固定對應 Ironic target（`power on`／`power off`／`soft power off`／`rebooting`／`soft rebooting`），hard target 不帶 timeout，等待上限 = soft timeout+60 或 300。
   - `power_change(p,target)`：KVM 電源操作；`check` 不寫入只回讀；關機時若 `disable_power_off` 為 true，先 `--enable-power-off` 回讀，送電源指令，**finally** 恢復 `--disable-power-off` 並回讀。
   - `graceful_off(p,why)`：retire／重試前的正常關機；`_FORCE_OFF_FALLBACK`（由請求 `forceOffFallback` 設定，每次 run 重設與還原）為真時，soft off 失敗且 Ironic 已停在 power on、無 target_power_state，才改送 hard off。
2. `controller.mjs`：`power()`／`runPower()`／`powerView()`（電源工作走 jobs 表、互斥、未知結果只能用 `check` 經 retryOf 解除、`resumeJob` 跳過 power）；`execute()` 新增 `forceOffFallback`（只允許 `plan.shutdownMayBeNeeded`）；ConfigDrive 多版本（`configDriveVersions`、`activateConfigDrive`、`readConfigDrive({versionId})`），且 `editable` 改為恆真。
3. `domain.mjs`：`preparePlan` 加 `shutdownMayBeNeeded`；未知 power 工作時的階段提示。

## 特別請檢查
- `power_change` 的 finally：電源指令失敗／逾時時，恢復 disable_power_off 是否可能遮蔽原本的錯誤、或在 Ironic 仍在轉換電源時送 PATCH 被拒；恢復失敗時工作結果是否正確標為 unknown；有無讓節點永久停在 disable_power_off=false 的路徑。
- `graceful_off` 後備：soft off 逾時後 `_LAST_STEP` 被後續成功步驟覆寫，`run()` 的錯誤分類是否仍正確；`last_error` 殘留是否會讓後續 `manageable()`／`idle()` 判斷失敗。
- ConfigDrive 隨時可編輯：部署執行中儲存／切換版本，是否可能改到執行中工作實際寫入的 ConfigDrive（`run()` 何時讀取 bytes、`execute()` 的版本比對）。
- 電源工作與 fleet `executingNodes`、`store.begin` 的互斥是否有競態。
- 任何把 provider 原文、token、ConfigDrive 內容寫進事件或日誌的地方。

## 交付
報告寫 `outputs/herdr-tasks/T14-glm-power-review-REPORT.md`：每個問題標嚴重度（高／中／低）、檔案:行號、具體觸發情境、建議修法；沒問題的項目也寫「已查無問題」。
