# 第 4／5 步 VIF 修正

- 在 inspection、disk-clean、native RAID create/delete 清洗前核對節點與已掛載 VIF，detach 並回讀空集合；不刪除 Neutron port。
- 第 5 步核對盤點與 manageable/off，Neutron 明確回覆舊 port 不存在時，清理本節點孤兒 VIF，重新查詢固定 IP／MAC，再復用或建立並 attach。原有身分、占用及安全政策檢查保留。
- 不把查詢錯誤當成 404；detach 未確認就停止，不送出 clean；網路修復不呼叫 erase／RAID delete/create。
- 所有變更只由新確認的操作入口執行，GET／重整不執行修復。

驗證：Python 合成 fake CLI／mock 57 項通過；Node 後端 32 項通過。覆蓋正常已掛載、未掛載隨機 MAC、孤兒參照、讀取錯誤不 detach、清洗前 detach 順序及未確認 detach 不 clean。未進行任何實機操作，也未外送控制 adapter。
