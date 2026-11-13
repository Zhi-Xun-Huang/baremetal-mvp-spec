# 部署失敗復原與重新交付（第六切片，2026-10-14）

本輪完成較大的閉環：第8階段已寫入但開機失敗 → 新復原申請 → 另核准 → 復原執行 → 手動第9新驗收 → 重新交付。仍在原部署中心 /deployments；不接實機、不自動批准或跨階段派送。原第8 job 仍 failed，卡片另顯示已復原，不改成假成功。

## 試用

在 m1-app 原服務終端 Ctrl+C，再 pnpm offline，開啟 http://127.0.0.1:5173/deployments。需重啟自己的 API 才載入新端點，不刪 SQLite；本輪沒有替使用者啟停正常5173/5180。

1. operator建立另一張工作單與獨立sim-*目標，展開測試情境選「開機失敗」。
2. 依現有「準備 → approver核准 → operator執行」做前八階段，第8停在寫入完成、開機已知失敗。
3. 中心出現「開機失敗復原」。operator按「申請復原任務」，approver按「核准復原任務」，operator按「執行復原任務」。
4. 此時完成8/9，卡片已復原，但驗收仍未通過。回上方「當前階段操作」準備、另核准、執行第9交付驗收。
5. 新驗收通過當前世代全部12AX後才是9/9、已交付。原安裝失敗與復原任務都可展開紀錄查看。

可另建目標，在復原方式選「結果未知」，再申請/核准/執行。此復原保持隔離，不能重新申請或重送；停止後續／重開網頁也不解除鎖。可以看告警並送出／查回執，但人工已讀不等於任務結果已知。這不是force unlock流程。

## 操作界線與實作

- 原失敗必須來自該單第8 os_deploy，state/original_result failed、BOOT_FAILED_AFTER_WRITE、fence released；沒有其他owner、停止／runtime故障、refs drift才可準備。
- recipe.write_job_id、plan_digest、image id/digest、generation以及原當次完整write/boot-after-write完成證據須匹配。舊單缺boot_recovery_attempts視為[]，GET不偷偷補欄位或派送。
- 新獨立power_on plan綁original_job_id，由新approval批准。復原帳本append-only、最多10次；只有未派送計畫失效可重新準備。任一已派送復原不另派第二個，成功後再run也拒絕。
- 原job state/original_result/reason/steps/events/artifacts保持；Engine僅新增recovery_job_ids關聯。復原成功使install被視為resolved_by_recovery，不把原job改succeeded。
- 新API prepare-recovery {fault:success|unknown-submit}、approve-recovery {}、run-recovery {}；fixed原job由workorder推導，不接受original_job_id/任意fault等外部輸入。沿用nonce/Origin/Host/role/strict JSON shape。
- notify非healthy時，復原prepare/approve/submit/新claim都禁止；已running當前step可完成。stop指向實際recovery child，不停錯原failed job。unknown/程序重啟保留fence與claim，不自動重送。
- admission/approval消耗/original關聯/child fence/record pointer同交易；run每advance各自commit。storage失敗保留DB與已落證據，不提供reset。
- alert歸屬包含復原attempt jobs（含restart告警）；跨單仍404。

### 電源與驗收分開

原core的power_on只更新電源，不把deploy failed變active，也不ready。本輪整合測試發現此缺口後，於**新核准驗收collector**內補本地關聯boot observation：matching original write/known boot-failure證據、已完成released的power_on recovery、相同recipe/refs/generation、power on、非maintenance，且12AX全部pass，才保存boot-recovery-observation並更新active/ready。此證據包含original_job_id/recovery_job_id/acceptance_job_id/current generation，不修改原失敗。

這是固定本地simulator observation，不是SSH／BMC／真OS collector或boot attestation。Power acknowledgement本身仍不能交付；未知／失敗AX不通過。不改正式W-02契約或Q決策。

## 本輪驗證

- Native/HTTP：168/168＝前輪154＋本輪13復原tests＋1 HTTP。涵蓋8個worker候選測試與主端5個追加測試：實際isolated SQLite running/terminal reopen、known currentstep stop/degraded、TTL/10-attempt上限、storage admission rollback、關聯/bootproof/空steps拒絕。
- vue-tsc與Vite build：通過；既有>500kB主bundle警告保留，沒有新安裝／依賴變更。
- Vitest：58/58。
- Workflow browser：24/24＝原21＋新3復原流程；final build/guards又重跑全套。正常復原→新手動驗收、原證據保留、viewer/operator/approver分離、unknown stop/reload no new claim、alert scope、degraded afterapproval不consume、runtime唯讀禁按鈕。
- 原唯讀展示browser：13/13；只有本地測試，不外送匯入資料。
- 截圖：evidence/deployment-recovery-before-acceptance.png、deployment-recovery-delivered.png、deployment-recovery-quarantine.png。主端已目視檢查；IDs/核准紀錄收合，交付後不再提示尚需下一次驗收。
- BUILD10-DEPLOYMENT-RECOVERY.json保存79個本地source雜湊，非外送allowlist。docs/reports保留歷史數字，沒有覆寫前輪報告冒充當次結果。

隔離測試memory API5193/preview4183與display4173由測試runner建立並收尾；真reopen僅主端建立的sim-recovery-restart-* tempdir，刪除前驗resolved父目錄與owned prefix。未讀寫使用者platform.sqlite／實機／credentials。

## Cowork

同一WSL coordinator0.2.2/PID183525，max3，同一state與原四個snapshot_paths，沒有範圍擴張或新coordinator。避開claude訂閱limit，使用：

- claude_ubi 23c0cae1595e：只編輯DeploymentCenter.vue候選；完整未截斷diff由父端逐項review／手動採納。
- claude_ubi f42e6198b8e3：review-only設計與派工當時舊core；沒有final code，不宣稱finalreview或sign-off。
- codex 07f9d593015c：只新增8個復原契約tests，沒有執行測試；父端採納後執行並補5測試與HTTP/browser。

父端修正UI候選computed中ref忘用.value的role/busy/runtime gating問題，browser已驗各角色禁按；加入普通文案、收合技術ID與錯誤原因。UBI P0/P1/P2建議對應proof/refs/generation/approval/child/stop/degraded/alert/legacy/restart測試，不盲目自動merge。最終source drift包括service/engine/server、新tests、UI與本任務書，均是父端本批整合/採納與後续修正；未用舊snapshot覆蓋新source。原snapshots/logs及本輪worker原摘要保留於root outputs/deployment-recovery-20261014。

仍不是正式M1–M3／T/AC accepted、實機adapter/可信collector/SSO/tenant/外部通知/restore或批次部署。完整差距見OFFLINE-COVERAGE-GAPS.md。
