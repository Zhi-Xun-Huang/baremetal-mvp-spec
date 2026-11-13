# Demo 經驗回流 MVP（本地證據索引，2026-10-20）

本文件供主agent本地規劃，不列入 cowork 快照。未查詢當前實機，未操作測試中 Demo。
使用已保存的程式／收據及使用者回報，不能把回報或修復單元測試當完整硬體資格。

| 經驗 | 現有證據／界線 | MVP 對應 |
|---|---|---|
| 同內容 checkpoint 不能造成第二顆前撞檔 | 0.3.2報告保存修復及合成回歸，原部分結果保留 | 不可變證據、重複傳送去重與原失敗保留 |
| 新 ramdisk 不代表 kernel 欄位完整 | 已知映像對／SHA核對、空kernel補齊；未知非空拒絕 | recipe inputs需完整、執行前回讀、成功事件須有證據 |
| CLI替身不能萬用成功 | maintenance實際語法與mock差異 | 邊界契約測試、意圖與成功事件分開 |
| 清洗/OS port同網路會造成懸空VIF | 已安裝flat driver清洗port刪除規則、先前日誌與唯讀核對 | provisioning/tenant生命週期分開，unknown不能直接重送 |
| 新盤點未回傳會誤判過期 | ready retry返回遺漏，已修復並同步原時間報告 | 以本次來源run/digest更新觀測，不延長舊報告期限 |
| Rocky driver-ready已在software RAID1開機 | 使用者回報與貼上的lsblk：根目錄/boot在md，EFI在另一md | OS啟動與storage layout證據分開 |
| 兩個成員在線不等於同步完成 | 使用者最後mdstat為71%及EFI DELAYED | 同步中=pending，不能交付通過 |
| GPU驅動辨識不等於GPU壓測通過 | 使用者貼nvidia-smi辨識RTX PRO 6000，沒有負載程序 | driver與workload驗證分開 |

目前尚未收到：兩陣列完整同步後、非降級、重啟後穩定、GPU負載測試、單盤故障開機驗證。
不把RTX PRO/x86兩NVMe結果外推為GB300/48櫃資格。

下一個完整本地功能為W-10交付驗收與證據中心。真實報告留本地，workers只取純合成契約／程式。
原MVP的AX-01～12、approval、fence與工作單state不改寫；新增台帳是更嚴格的獨立交付證據簽核。
