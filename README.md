# 裸機生命週期平台：MVP 規格包

版本：`0.2.0-draft`。日期：2026-10-08（Asia/Taipei）。狀態：供產品／工程／其他模型協作審查，尚未核准為量產規格，尚未實作本規格。

## 閱讀順序

1. [MVP 功能規格](MVP-SPEC.md)：目標、範圍、畫面、權責、資料模型、API 與驗收。
2. [操作／狀態轉移表](OPERATIONS-AND-STATES.md)：每個操作的起始狀態、門檻、破壞範圍、成功／失敗與恢復限制。
3. [P0執行契約](RUNTIME-CONTRACTS.md)：可觀測性、SSH驗收／12項checks、每階段timeout、IPA相容與維護。
4. [元件與部署架構](ARCHITECTURE.md)：最小拓撲、單一mutationdispatcher、durablefence／stalesender與上游限制。
5. [Gate↔AC↔Test追溯矩陣](TRACEABILITY.md)：覆蓋索引與證據要求，表格不等於測試已通過。
6. [協作交接與工作分解](COWORK-HANDOFF.md)：共享決策、11工作包、44測試情境、待決事項。

輔助：[統一術語](GLOSSARY.md)、[版本變更紀錄](CHANGELOG.md)。本版共18功能、19操作、11Gates、21平台驗收要求；既有IDs不重編號。

## M0 派工準備

- [決策／Owner登錄表](M0-DECISION-REGISTER.md)：Q-01至Q-15的主責角色、協作方、交付與啟用門檻；實際Owner仍TBD。
- [W-01 契約／安全審查任務書](work-packages/W-01-REVIEW-TASK.md)。
- [W-02 API／資料模型任務書](work-packages/W-02-CONTRACT-TASK.md)：包含Error JSON、Idempotency-Key與離線fixtures要求。

新增文件版本為0.1草案，引用既有v0.2規格基準；不增加FR/OP/G/AC/T。兩份任務書各附可複製的協作模型提示；**尚未分派外部工作、啟動W-01/W-02或核准M0出口**。後續輸出路徑只是約定，不能當作已完成artifact。

本包是設計文件，不是可貼入終端執行的完整 runbook，也不是允許擦除／部署實機的授權。

## 最重要的設計界線

- 資產位置、Ironic 狀態、平台任務、驗收／健康度分開管理。
- Ironic `active` 不等於 OS 已驗收；`available` 不等於磁碟已取得合格擦除證據。
- inspection、完整擦除、RAID 重建、OS 重裝是不同操作，不能共用模糊的「重建」按鈕。
- 擦除政策可編輯草稿，但核准版本不可變；改內容／換盤／換 IPA 不能保留舊授權直接放行。
- 逾時／服務重啟／回應遺失先對帳，不重送未知結果的破壞性要求。
- DB fence/epoch不會被BMC/Ironic自動驗證；未知sender未確認停止／隔離前不能自動接手派工。上游retry/power-sync/maintenance也要獨立資格審查。
- 首版驗收採qualified受限SSH與trustedhostbinding；phone-home只作訊號，guest自報hash不是attestation。deadline不能當sanitize取消授權。
- 維護工作與 GPU VM 配置平台分開；確認無工作負載與 PCI allocations 才允許實體主機操作。
- GB300／48 櫃是目標設施背景，不代表現有 x86 HULK 實驗結果已適用 GB300。

## 現有證據與文件

- [既有原生 CLI 手冊](../ironic-lifecycle/OPENSTACK-NATIVE-RUNBOOK.md)：2026-10-06 的操作紀錄，含舊 IPA／政策／狀態，不可當作當前完整真相。
- [IPA 0.2 擦除政策準備紀錄](../ironic-lifecycle/sanitize-integration/verbose-candidate/ERASE-V02-READY-20261007.md)：描述準備時的狀態；後續使用者已回報六顆擦除完成，不能改寫舊紀錄冒充當次完成報告。
- [BMC 實機能力需求](../ironic-lifecycle/BMC-UEFI-BOOT-CAPABILITY-REQUEST-20261007.md)。
- [BMC 韌體離線分析](../bmc-firmware-analysis/REPORT-20261008.md)。
- [GPU bundle 原型](../bundle-mvp/README.md)與[既有 Horizon GPU 面板](../aidc-dashboard/README.md)：不同生命週期域，不在這次文件交付中修改。

本版只查閱工作區紀錄／官方文件並做規格交叉審閱，未查詢最新實機狀態，未建立／更新OpenStack資源、觸發清洗、電源操作或向其他使用者聊天派工。其他模型取得文件後仍須遵守操作者明確授權；本次只驗文件一致性，未執行T測試／collector或監控部署。
