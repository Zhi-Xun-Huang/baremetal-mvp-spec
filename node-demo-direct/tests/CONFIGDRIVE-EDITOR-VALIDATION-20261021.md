# 第 5 步 ConfigDrive 編輯器

## 範圍

完成本輪擦除／OS 儲存配置後、部署前，第 5 步可明確開啟 ConfigDrive JSON 編輯器。只有開啟編輯器才讀內容；儲存建立本地新版本，不覆寫 Kolla 原檔、不執行主機操作。執行中、未知結果及已部署流程不能儲存。

限制 256 KiB，驗證 JSON 頂層欄位與固定 meta_data.uuid。user_data 可含 Cloud-init 字串；不宣稱完成 Cloud-init 語法、映像相容性或 network_data 正確性驗證。Neutron 網路設定不因編輯而改動。

部署計畫只含版本 ID／SHA256／大小與時間，不含原文。儲存另一版本使舊計畫失效；版本比對防止分頁覆寫。單碟與 RAID 部署均在確認後，把精確版本內容經 SSH stdin 傳到新 batch 的 0600 檔，重新核對 SHA256／UUID，再經原 deployment controller 的 ConfigDrive hash／私有 FD 路徑送出。沒有更換 IPA 或繞過部署確認。

## 資料保護

一般 state／jobs／intent 不包含原文、密碼或 base64 內容，讀取與儲存端點套用既有 CSRF、Host、Origin 保護。拒絕任意檔案路徑；新版本檔名為 server 產生的 UUID，讀取再次驗 hash。JSON 格式錯誤不回顯輸入片段。

`.state/configdrives/` 是本機版本檔，不是加密保管庫；Windows 使用帳戶 ACL，遠端 batch 檔為 0600。不可外送真實版本或畫面。這批全在本地實作，未外送 worker，也未讀／寫真實 ConfigDrive 或操作硬體。

## 驗證

- Node 合成後端與版本檔測試 43 項通過：新檔不覆寫、UUID／大小／hash、任意路徑拒絕、版本競態、舊部署計畫失效、單碟與 RAID 精確 bytes 傳遞、秘密不進一般 state／日誌、執行中不可儲存。
- Python fake adapter 67 項通過：固定原檔唯讀與 hash 綁定、新 batch 獨立檔、改 hash／node 拒絕、兩種部署確實使用新 bytes，intent 僅留摘要。
- 隔離瀏覽器完整 30 項回歸通過：明確開啟才讀、另存不部署、不重送、失敗保留草稿、取消清除、已鎖定不可編輯，原功能回歸。
- Vue／TypeScript 與正式編譯通過；既有大 bundle 警告仍存在。

這些是合成驗證，不是實機驗收。啟用需於無執行中工作時重啟 Demo API 並刷新頁面。
