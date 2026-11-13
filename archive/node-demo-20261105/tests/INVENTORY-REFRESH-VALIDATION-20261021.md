# 過期盤點更新入口

第 3 步完成後提供可重複的重新盤點操作，部署前 manageable／available、閒置、已關機且非 maintenance 才可確認。部署成功或本輪回收完成後不再提供，不關閉或退役運作中的 OS。部署被過期盤點擋住時，可由同一彈窗切到重新盤點確認。

原為 available 的節點先 manage，再只執行 inspection clean，保留 RAID／擦除 receipt 與原階段完成紀錄，最後準備固定 IP／VIF 並恢復 available。原為 manageable 則保留該狀態。所有清洗前沿用已核對的 VIF 整理，不刪 Neutron port。

不是修改時間戳或移除 30 分鐘門檻。必須取得真正新採集的盤點及完成後節點狀態，available 復原另需 VIF 結果，否則保存未知結果、不放行部署。失敗後手動重試仍記得恢復 available，不走通用擦除／RAID 重建路徑，不自動重送。

驗證：合成 Node 後端 38 項、Python fake adapter 64 項、隔離瀏覽器回歸 28 項通過，型別／編譯通過。涵蓋過期後部署恢復、RAID／receipt 保留、available 復原、失敗重試、舊盤點不得冒充成功、active／忙碌等限制、入口不自動執行。

只修改本地 Demo 與合成測試，沒有操作實機或修改正在執行的工作，未外送控制 adapter。需在無執行中工作時重啟 Demo API；不需更換 IPA。以上不是實機驗收證明。
