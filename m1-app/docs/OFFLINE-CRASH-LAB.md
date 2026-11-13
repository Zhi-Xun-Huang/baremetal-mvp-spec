# W-06 第三切片：重開網頁與隔離 crash lab

本切片延續使用者授權的純離線實作，介面重設計與實機adapter仍延後。不是M0/正式契約sign-off，也不是可用來接硬體的dispatcher。

## 先驗證重開

主agent對正在使用的127.0.0.1:5173做只讀reload／關閉tab重開：無JavaScript錯誤、無5xx、無POST，不變更nodes/templates/drafts/plans/approvals/jobs/alerts/audit。沒有停止或接管使用者API，沒有快照匯出／截圖或把其資料派給workers。

原offline test使用5180與既有服務衝突，已隔離至5193（memory API）／4183（preview --mode offline-test）；正常pnpm offline仍是5173／5180。測試埠被占用仍退出，不復用其他服務、不改port逃避檢查。新增模擬queued/running/awaiting_operator與approved-plan重新開頁測試；fixture含非法底線曾被sim命名schema拒絕，修正為hyphen並加嚴節點選取assert後11/11通過，並非放寬命名規則。

## 實驗室界線

固定14個情境涵蓋C1～C8及C2-no-isolation/expired/stopped、C4-zero/one、C7-empty/late。每次run使用兩個獨立記憶體SQLite：platform model與external mock ledger；只model-level checkpoint/restore，沒有physical DB backup/restore、process-kill、network/socket/hardware。

平台claim數與mock实际呼叫數不同：C3可是1/0、C7是0/1、C7-empty無job但外部1；這些都不能判成安全重送。C7-late展示DB回復／旗標不能撤銷舊sender記憶體capability，真模型revocation後才阻擋它再送；restore-window不自動解除。

Observer只讀外部mock，不send。ack不等completion；可信當次correlation與completion/release證據須先落platform model，才可能release。catalog expected值僅最後檢查，不控制結果。trace/checks暴露差異，通過只表示模型檢查吻合。

run報告保存於主Engine專屬 `crash_run` kind，不是job/artifact/FenceRelease；不含工作台node_id/job_id，不供eligibility或reconcile引用。不存在從實驗報告解鎖工作台unknown job的路徑。runner在主DB交易外執行，只有報告/audit保存為短交易。get history最多展示最近50份，舊報告不刪除。role selector仍是合成展示，非SSO。

## 使用

重新啟動自己的pnpm offline載入新增API後，開/offline →「故障驗證」→選固定情境→operator「執行故障驗證」。viewer可重讀歷史但不能run；任務pane的sim jobs仍是另一套流程。重新整理／重開只重讀，不自動重跑。舊API尚未支援會提示重啟，不刪DB。後續使用者要求的正常平台文案已套用，見[文案續作驗證](PLATFORM-PRESENTATION-VALIDATION.md)；路由與內部資料模式保持原值。

## Cowork與驗證

Codex工作包只做catalog+5測試；Claude只做harness+tests；claude_ubi只讀候選模型設計，快照未含尚在實作的harness，因此不宣稱code已review。沿用原WSL config/state與4個snapshot_paths，沒有把live-page資料、真正快照／tests／screenshots／dist外送。

主agent逐份看diff/drift並手動納入，執行native/HTTP/Vue/瀏覽器驗證。結果和模型審查F1～F6對帳見[交付報告](OFFLINE-CRASH-VALIDATION.md)；這份操作文件不宣稱全面44T/21AC完成。
