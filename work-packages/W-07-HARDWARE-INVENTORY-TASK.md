# W-07 通用唯讀硬體採集（候選）

本批 2026-10-15 經使用者授權：只將本任務書與 inventory-kit 的新通用程式、契約、純合成測試送至 UbiLink 作有界實作／審查。禁止實機、SSH、BMC、API、發布、憑證、真正機器快照；禁止再委派。

本工作包不是 W-06 離線 UI，也不是六碟擦除政策。任意磁碟數量、廠牌、GPU／無 GPU 都要保守處理。不執行格式化、擦除、security unlock、sanitize start、自測、RAID、mount、網路重配或載入驅動。能力不明回報 unknown，不推定安全擦除成功。

## 固定契約

`inventory-kit/CONTRACT.md` 為本批介面；禁止 worker 修改。所有資料是合成，沒有現場授權。主 agent 處理 IPA 包裝、控制端取回與 Ironic 寫入；worker 不處理或執行這些。

## 任務切片

1. Collector worker：只可編輯 inventory-kit/aidc_inventory/collector.py、inventory-kit/tests/test_collector.py。CPU／memory／system／GPU／NIC／disk inventory，呼叫 erase.probe_disk。單元測試不得讀主機真硬體。只使用 stdlib。
2. Erase capability worker：只可編輯 inventory-kit/aidc_inventory/erase.py、inventory-kit/tests/test_erase.py。唯讀 ATA／NVMe 能力、狀態解析；SAS／USB／未知必須標 unknown。不得發出破壞命令。只使用 stdlib。
3. Review worker：唯讀審查契約、命令安全、unknown 語意及測試缺口，不能改檔。

每份交付明確列測試「未執行」；由主 agent 執行測試並驗收 diff、source drift。CLI exit 0 不等於驗收。不得宣稱量產資格或擦除認證。
