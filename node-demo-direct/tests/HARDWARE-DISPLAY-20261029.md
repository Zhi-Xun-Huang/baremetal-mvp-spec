# 硬體摘要顯示修正

日期：2026-10-29（Asia/Taipei）。本批由本地 workers 協作，沒有外送現場資料、操作實機或切換 IPA。

- GPU 顯示來源依序為 `nvidia.model_name`、盤點 `model_name`、已核對 NVIDIA PCI 型號對照、vendor/device ID；不依節點名稱硬塞型號，不變更原始報告、partial 狀態或驗收結果。
- 對照來源：[NVIDIA 595.84 支援清單](https://download.nvidia.com/XFree86/Linux-x86_64/595.84/README/supportedchips.html)。同 device ID 的 RTX PRO 型號只標示產品家族，不在缺少 subsystem 證據時猜測 Edition。
- 主摘要與入庫資訊的記憶體均顯示四捨五入整數 GiB，原始 bytes 不變。
- BMC 位址從登錄 BMC HTTPS origin 取得，絕不使用部署 IP 補成 BMC；BMC MAC 從 Manager 介面依管理 IP 比對，未知不拿 PXE MAC 代替。
- 可選 BMC 查詢僅限 GET、同來源固定 Redfish 路徑、無重新導向／代理，限制查詢次數、回應大小與等待時間。讀不到或憑證是遮罩時顯示未知；不修改 policy、不將憑證存入狀態或日誌，不影響 frozen snapshot。

驗證：Node 120/120 通過；WSL Python 遠端控制回歸 150/150 通過，新增遮罩密碼測試後 BMC 子集 10/10 通過；型別檢查與打包通過。畫面驗證中，原有三項相關測試通過；新增硬體摘要測試初跑因同時找到兩張資產卡而失敗，改為明確選取目前卡片後通過。

採集器另外新增 lspci 型號欄位，inventory-kit 61/61、採集整合 12/12（worker 驗證）。該採集器尚未嵌入已發布 IPA。本次既有報告顯示可直接使用 Demo 端 PCI 對照，沒有新 IPA 發布或節點切換。
