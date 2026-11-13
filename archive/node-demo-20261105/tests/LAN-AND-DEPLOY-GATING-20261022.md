# LAN 測試入口與部署按鈕

> 歷史驗收紀錄：LAN 連線碼／Cookie 驗證已依使用者 2026-10-27 要求移除，現行行為見 [LAN 免密碼驗收](LAN-NO-PASSWORD-20261027.md)。以下保留當時結果。

## 修改

- 移除前端對 deploy.enabled 的強制覆蓋；流程未到、服務未啟用、盤點過期、已有工作或部署完成時按鈕停用。onAct 同樣檢查後端 enabled，不建立額外凍結計畫。過期盤點仍由第 3 步更新。
- 新增 pnpm dev:lan 與 pnpm dev:lan:hardware；原 localhost 模式保留。LAN 啟動先檢查 5273 未占用、重新打包，使用原生靜態 gateway，不開放 Vite 專案目錄。
- gateway 綁定 0.0.0.0:5273，但只接受本機／RFC1918 私人 IPv4 客戶端與啟動時本機 Host 白名單。只提供 dist 公開檔及 API 轉送；不提供 server、private、.state、ConfigDrive 或任意路徑。
- API 5280 維持 127.0.0.1。LAN 模式所有 API 需啟動時產生的隨機連線碼，交換 HttpOnly／SameSite=Strict Cookie；重啟即失效。不在網址、localStorage、一般 state 或資料庫公開連線碼。
- 保留 Host／Origin／CSRF 與既有流程確認；登入與瀏覽本身不送硬體操作。HTTP 未加密，只供可信任 LAN，並非正式認證／RBAC。持碼者在 hardware 模式具有同一操作員權限。
- LAN HTTP 不依賴只在安全來源提供的 crypto.randomUUID，改用 crypto.getRandomValues 產生 RFC4122 v4 操作識別碼，不使用 Math.random。

## 驗證

47 項 Node 合成後端／gateway 測試通過：未登入狀態與 ConfigDrive 被擋、連線碼／Cookie、Host／Origin／CSRF、只提供公開檔、私有與 traversal 路徑拒絕，以及既有後端回歸。

32 項隔離瀏覽器回歸通過：部署前後停用、不產生程序外計畫、過期盤點入口保留、LAN 登入與重整、無 randomUUID 的確認送出、原 ConfigDrive／RAID／單碟流程。

Vue／TypeScript、正式編譯及啟動腳本語法檢查通過，既有 bundle 大小警告仍存在。測試均用合成資料與臨時 loopback 端口，未連線實機、未重送操作、未修改防火牆、未停止現有 Demo 或啟動真實 LAN hardware listener。

本機 Wi-Fi 位址檢查為 192.168.1.29；不代表另一台 LAN 電腦已完成實連驗收。需由操作者在無工作執行時停止舊服務，改用 pnpm dev:lan:hardware，分享啟動終端連線碼後從 LAN 測試。DHCP 位址變更需重新啟動。
