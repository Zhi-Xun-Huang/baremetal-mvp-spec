# W-19 批次設定部署 IP 設計

狀態：已部署至 Demo（2026-11-13 07:02 UTC，`AIDC_BATCH_IP=1`）；2026-11-16 操作者回報：批次設定部署 IP 與批次部署搭配，實機操作沒有問題。

## 1. 目標
像批次 hostname 一樣，一次替多台機器設定部署 IP；之後網路準備（第 5 步）建立的 Neutron 固定 IP port，以及批次部署寫入的 ConfigDrive，都自動使用新 IP。

## 2. 現況
- 部署 IP 存在 Demo 的機器入庫設定（profile 的 `ip`），**不是** Ironic 的欄位。
- 第 5 步網路準備（`remote.py` `network_ready`）以 profile 的 IP、MAC、subnet 建立或復用 Neutron port，attach 成 VIF；已掛的 VIF 若固定 IP 不符會以 `VIF_IDENTITY_CHANGED` 停下。
- 批次部署的 ConfigDrive（`batch-configdrive.mjs`）以 profile 的 IP 產生網路設定；hostname 已可批次指定。
- 單機「編輯入庫設定」已能改 IP，條件：機器閒置（不在使用中的佈建狀態），而且**沒有掛著的網路**（無 VIF、port 未綁定）。否則以 `REGISTRATION_NETWORK_ATTACHED`／`REGISTRATION_NODE_IN_USE` 拒絕。

## 3. 流程
```
批次操作 → 批次設定部署 IP
  ① 選機器、填 IP（起始 IP＋依序遞增，可逐台改）→ 預檢
  ② 核對計畫（每台：舊 IP → 新 IP、是否需要釋放舊網路）
  ③ 確認送出 → 逐台：（需要時）釋放舊網路 → 寫入新 IP 到入庫設定 → 讀回
之後照常：第 5 步網路準備會用新 IP 建 port；批次部署的 ConfigDrive 帶新 IP
```

## 4. 規則
### 可設定的機器
- 閒置、關機、非 maintenance、沒有執行中或結果不明的工作、不在批次保留中、沒有未收尾的跑測、沒有客戶機圍欄。
- 佈建狀態只允許 **manageable、available**、新機的 enroll。**active（已部署）一律不允許**：OS 正在用這個 IP，改了會讓客戶機斷線。

### IP 驗證（預檢與確認時都做）
- 私有 IPv4，落在該機器 subnet 的網段內（向 Neutron 唯讀查詢 subnet CIDR 與保留範圍），不是網路位址、廣播位址或 gateway。
- 批次內不重複；不和其他機器的入庫設定重複。
- Neutron 上沒有其他 port 正在使用這個 IP（屬於這台機器、且就是它自己的舊 port 的情況除外）。
- 新舊 IP 相同的機器視為不變，不做任何寫入。

### 已有網路的機器（第 5 步做過、掛著 VIF）
需要先**釋放舊網路**才能改 IP：解除這台的 VIF、刪除這台的舊固定 IP port，讀回確認後才寫新 IP。只刪除能證明屬於這台機器的 port（MAC、舊 IP、subnet、project 都符合）；其他情況停下。釋放後第 5 步會變成未完成，需要重新做網路準備。

### 確認
- 計畫凍結每台的舊 IP、新 IP、是否釋放舊網路、節點與快照摘要；任何漂移都擋下。
- 確認時勾選維護窗；有需要釋放舊網路的機器時，另勾「我了解這 N 台的舊網路會被解除，之後需要重新做網路準備」。
- 一台失敗只影響那台，其他繼續（不寫磁碟）；結果不明的那台停止並隔離。不自動重試。

### 與其他功能
- 批次部署的 ConfigDrive 在產生計畫時讀取當下的 IP；IP 改變後，已產生但未確認的部署計畫會因漂移失效。
- 單機「編輯入庫設定」維持原樣。

## 5. 實作切分（預計）
| 包 | 內容 | 負責 |
|---|---|---|
| A 後端 | 新轉接器 `batch-ip`（預檢、計畫、入場）；worker 新動作：釋放舊網路、寫 IP（重用入庫設定的寫入與讀回）；Neutron subnet 唯讀查詢；開關 `AIDC_BATCH_IP` | codex |
| B 畫面 | 「批次設定部署 IP」對話框：起始 IP＋遞增、逐台覆寫、衝突即時標示、看板 | agy |
| C 測試 | 對抗測試（IP 衝突、網段、釋放錯 port、漂移）、畫面測試 | codex |
| D 審查 | 唯讀審查 | claude |

## 6. 使用者決定（2026-11-13）
1. 已掛網路的機器：由批次工作自動釋放舊網路（只刪能證明屬於該機器的 port），之後需重做網路準備。
2. IP 填法：起始 IP 依清單順序遞增，可逐台手動覆寫；不做 CSV 匯入。
3. 不在同一個對話框設定 hostname。
4. 方向：先把每個批次步驟做穩，之後再考慮整合成一條批次流程（IP、hostname、部署等一起設定）。

## 7. 實作與驗證紀錄（2026-11-13）
- T85 codex 後端（`batch-ip.mjs`、`set_ip` 子工作、第 5 步失效判定，`controller.mjs` 改 2 行）；T86 agy 畫面；T87 codex 對抗測試（F1 同 MAC 多 port 仍釋放、F2 舊格式 ConfigDrive 失去索引、F3 部分解除後第 5 步卡住且單機仍可部署、F4 結案後無法核對晚到 receipt）；T88 修 F1～F3（部分解除成為持久化失效狀態，`controller.mjs` 452–471 行加入 available→manageable 的修復路徑）；T89 codex 畫面測試 22 項；T90 claude 審查 blocker 0、should-fix 0；T91 agy 修 4 個畫面問題。
- 保留待辦：T87-F4（批次結案後晚到的 receipt 無法由原批次核對；單機圍欄保留，風險低），建議之後補單機唯讀 receipt 核對入口。
- 驗證：Node 1110 項 1108 通過、2 todo（T52-F4、T87-F4）；Python 351 項；Playwright 427 項；`vue-tsc`、建置通過。
- 部署：新增 1 個、更新 13 個 server 檔與 dist；備份 `/root/w19-backup-202611130702.tgz`、`/root/demo.env.before-w19-202611130702`。
- 實機待確認：Neutron 服務身分可讀 subnet／allocation pools 並解除／刪除舊 port；detach 後 port MAC 是否被重設；available→manageable 讀回。

## 8. 後續方向（2026-11-16，使用者提出，尚未排程）
考慮把「批次設定部署 IP」與「批次網路準備（第 5 步）」整合成一個流程：改 IP 之後本來就必須重做網路準備，分成兩個對話框要操作兩次。可能做法：在批次網路準備的對話框中可選擇同時指定新 IP（不改的機器維持原 IP），一次確認後依序執行「釋放舊網路（若有）→ 寫入 IP → 準備網路」。屬於使用者先前提到的「各批次步驟成熟後再整合」的一部分。
