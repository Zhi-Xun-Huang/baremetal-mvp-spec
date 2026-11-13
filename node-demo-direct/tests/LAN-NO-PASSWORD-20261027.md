# LAN 免密碼驗收

依使用者要求移除 LAN 隨機連線碼、登入 API、Cookie 驗證及前端登入畫面。
LAN 開啟及重新整理直接載入資料，不會建立計畫或執行硬體工作。

保留私人 LAN／本機 peer、Host／Origin、CSRF、公開檔案路徑限制、逐機器目標、
凍結計畫確認及防重送。API 5380 仍只監聽 loopback；LAN HTTP 仍不能傳送
BMC 入庫／編輯憑證。LAN 使用者可直接查看平台及 ConfigDrive，hardware 模式
仍須逐次確認才會送出操作。

驗證：

- 91 項 Node/API 合成測試全數通過，包括無 Cookie 載入、ConfigDrive CSRF、
  錯誤 Host／Origin、移除 login 端點、路徑穿越及偽裝 localhost 的入庫阻擋。
- Vue/TypeScript 與 Vite build 通過；既有 bundle 大小警告保留。
- 2 項針對性瀏覽器測試通過：直接載入與重新整理不呼叫 login、plans 或 execute；
  未到部署階段／部署完成時不開啟計畫對話框。
- 本地 worker 完成獨立唯讀審查。測試僅用合成資料，不操作實機。

沒有重啟正在使用的 Demo。無硬體工作執行時，以原 LAN 啟動方式重新啟動服務
才會套用新後端及重新打包的畫面；只刷新瀏覽器不會更新既有服務。
