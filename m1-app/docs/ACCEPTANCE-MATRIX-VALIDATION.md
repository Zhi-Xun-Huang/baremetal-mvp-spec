# W-06 第四切片：12AX 驗收矩陣

2026-10-14。本批完成本地 simulator 的逐項故障矩陣與工作台操作，不是正式 44T/21AC sign-off、實機 collector 或 GPU/RDMA 資格。畫面延續使用者指定的一般平台用語，介面重設計保持延後。

## 已交付

- 新增固定 AX-01～12 名稱與 24 個情境：每項各 fail／unknown；加上正常全 pass 共 25 個驗收結果情境。新ID為 ax-01-fail/ax-01-unknown～ax-12-fail/ax-12-unknown，原7個fault不改，dashboard合計31。
- 僅 acceptance_check／reboot_graceful 接受新情境；其他17個operation在freeze前拒絕且不保存plan。fault沿用原frozen plan digest欄位，沒有新增任意report寫入端點。
- 工作台下拉顯示24個中文名稱；變更未凍結operation時，不適用的AX情境回success，既有plan/approval不被修改。新表顯示id、名稱、required、result、waiting、reason_code及generation；舊server缺catalog或check metadata也可使用。
- fail→readiness=failed；只含unknown→readiness=validating；兩者workload_ready=false。job=failed表示「驗收目標未達」，collector step=succeeded且claim=1表示本次本地收集已完成；不等同於未知硬體提交，不新增job state。
- 新失敗／未知報告都有必選12項、原因、received_at_utc、deployment_generation及固定profile/template binding。AX02映像／配方／世代不符、AX05 hostname不符及AX08自然pending，比人工指定情境優先；自然pending保留unknown+waiting與STORAGE_SYNC_PENDING。
- 新核准job可產生新的觀察；原failed job及artifacts不覆寫。write_image／delete_raid／undeploy／graceful_restart清除目前checks投影，原artifact保留；重新部署後舊世代的全pass不再顯示為目前結果。

固定名稱：身分與世代、映像與部署配方、作業系統與開機、Cloud-init、主機與存取、網路、掛載與佈局、RAID與同步、NVIDIA GPU、DOCA與RDMA、安全與執行環境、時間與新鮮度。名称對照RUNTIME-CONTRACTS.md §2.3；這些標籤不證明實際檢測內容已被外部collector驗證。

## 驗證結果

| 檢查 | 本批結果 |
| --- | --- |
| Native Node／SQLite／HTTP | 130/130：原89、catalog5、矩陣35、HTTP1 |
| Vue Vitest | 58/58 |
| TypeScript typecheck／Vite build | 通過；既有大chunk warning保留 |
| Playwright工作台 | 16/16：原13、新AX全矩陣／選項與freeze／舊API兼容3 |
| 來源清單 | BUILD08-ACCEPTANCE-MATRIX.json，69檔，最後零drift |
| 差距表 | 44T、21AC列完整；T-36/AC-17仍為部分 |
| 自有preview | 4173/offline HTTP200；dashboard checks=12、scenarios=24、faults=31 |
| 收尾 | 自有65573 memory API、22959 preview已停止；六個固定預覽／測試埠無listener；cowork active=0 |

Native矩陣涵蓋25基本結果及10個邊界測試：operation範圍、frozen fault tamper、自然recipe/host錯誤優先、RAID等待、舊失敗＋新成功、generation失效、reboot、unknown terminal restart、failed terminal restart、running collector restart。HTTP同時驗證nonce／viewer／schema拒絕、無report路由及catalog。內建v1 profile仍必選12項與RAIDsync，不開N/A或自訂發布。

瀏覽器實際點選24情境、核准、提交、完成，逐列比對result/reason；AX12 unknown screenshot已本地目視。reload後原報告不變；新的全pass job成功不改舊失敗。新fault選項只出現一次且只於支援operation；選擇改變不改已凍結情境。舊API缺欄位沒有pageerror。

原展示13個Playwright案例本輪未重跑，沿用BUILD07紀錄；其程式未改，本輪Vitest58包含展示頁回歸。本輪不宣稱新增了原5173 live服務的重開測試；重新開頁／DB恢復均使用獨立記憶體或本輪自有temporary SQLite。temporary刪除在驗證解析路徑屬於tmpdir及指定sim前綴之後，使用者platform.sqlite未開啟或修改。

## Cowork與主agent納入

使用同一WSL coordinator0.2.2/config/state，max3，snapshot_paths仍為W-06任務書、offline/、src/offline/、OfflineWorkbenchPage.vue。不外送真實localSnapshot.ts／其tests/screenshots/dist／憑證或實機資料。候選diff與source drift經主agent檢查後手動apply_patch，不自動merge。

- Codex d101ee9eaebe：新增catalog與5個測試，完整二檔diff已閱讀。job最終標failed，原因為CLI DNS/串流連線問題；exit0不能視為成功。主agent先檢查輸出只含指定二檔、内容完整、目標檔無drift，再手動納入並執行測試；原快照/logs保留，未自動重試。
- Claude d553b195d8e3：只改工作台。主agent發現legacyFaultOptions直接用31個fault，會讓新24項重複且出现在不支援operation；手動加filter後再驗收。types更新與新增core/tests是已知父端drift，頁面目標未漂移；worker未跑測試。
- claude_ubi c8ab5a21cf05：只讀舊core／第四切片設計，未看後來新增的catalog/core，不稱最終程式審查。E-1～E-5反例均由主agent對照解決，另補驗收running與failed重啟及無report路由。其「22個不支援operation」數字不正確；實際19個operation中有2支援、17不支援，測試依Object.keys(operations)全列拒絕。

## 五個設計反例對帳

| 發現 | 實作／證據 |
| --- | --- |
| E-1 錯operation也接受新fault | freeze前SCENARIO_OPERATION_MISMATCH；17項全部拒絕，plan數不變 |
| E-2 所有unknown誤報儲存等待 | fail＞自然RAIDpending＞其他unknown；OS_ACCEPTANCE_UNKNOWN與step/job/outcome分開驗證 |
| E-3 自然recipe/host fail被unknown降級 | 自然非pass優先，AX02／AX05保留fail |
| E-4 AX08 injected fail蓋掉自然pending | 原unknown、waiting=true與STORAGE_SYNC_PENDING保留 |
| E-5 換generation仍顯示舊全pass | 目前checks清空、workload_ready=false；歷史job/artifact不變 |

## 界線與下一步

沒有真正SSH/host enrollment、可信OS來源、GPU/NIC/IB量測、pure_os/driver_ready/N/A profile差異；checks仍是固定合成報告。正式契約/Q/基準未變；完整T-36/AC-17仍欠真collector資格，不因矩陣通過而標accepted。

下一個有界切片為告警sink degraded/replay（T-28/AC-16），使用独立本地sink模型與故障投遞確認，仍不接實機或真通知服務。

## 使用

在m1-app啟動 `pnpm offline`，開 `http://127.0.0.1:5173/offline`。完成安裝後選「基本驗收」或「正常重開」，在「故障情境」選AX名稱的失敗／未知，凍結計畫→approver核准→operator提交。到「工作流程」查看驗收矩陣明細；有未知或失敗就不標ready。要重新驗收需新計畫／核准／job，舊報告會保留。API需重啟才能載入新catalog，無須刪除SQLite資料。
