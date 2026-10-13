# 規格變更紀錄

## M0 派工準備補件 — 2026-10-08

維持v0.2.0-draft功能基準，不增加FR/OP/G/AC/T或自動啟動實作。

- 新增M0決策／Owner登錄表及W-01/W-02任務書（各自文件版本0.1草案）；實際Owner／承辦人與核准仍TBD，工作狀態not_started。
- Q-12拆分單機lab網路與48櫃容量子交付；不假設四個實體網路，不新增Q編號。
- 任務書明列review／OpenAPI／Error JSON／Idempotency-Key、離線fixtures、輸出工作區、驗收與跨模型合併規則；約定輸出尚未建立。
- 同步修正文案簡繁及移除中文deep-anchor跨文件依賴；不改功能／安全語義。

## 0.2.0-draft — 2026-10-08

依協作模型回饋補齊實作契約；所有變更仍是draft，沒有實機mutation、服務部署或量產資格升級。

- 新增 `RUNTIME-CONTRACTS.md`：P0 structured events、低基數metrics、AL-01至AL-10告警；受限SSH與可信host-key enrollment、AX-01至AX-12固定驗收；versioned timeout profile、計時起點／重啟／到期語義；自訂IPA相容與升級／撤銷／回退。
- 新增 `ARCHITECTURE.md`：元件與最小拓撲；單一mutation dispatcher、多唯讀observer、durable DB intent/fence；明示DB epoch不提供downstream fencing、禁止未知sender自動failover。
- 新增 `GLOSSARY.md` 與 `TRACEABILITY.md`，統一術語並建立Gate↔AC↔Test索引。
- FR由16增至18（新增FR-17可觀測性、FR-18IPA維護）；AC由15增至21；T由26增至44。OP仍19、G仍11；既有ID不重新編號。
- 更正maintenance語義：未知erase時不以泛用maintenance_set代替平台隔離；實際上游retry、callback、power-sync、maintenance副作用需資格審查。
- Q-07由完全未定轉成「首版受限SSH草案＋trusted bootstrap待資格」；Q-01技術棧仍未定。新增監控owner、timer／collector與IPA維護責任的待決事項。
- P0取消預設多sender／自動HA派工；保持可安全停住、不明結果不重送。後續批次／HA仍需另行資格設計。

## 0.1.0-draft — 2026-10-08

初版MVP功能規格、19操作／六維狀態模型、11安全Gates、不可變plan/approval/job、26測試情境與模型協作交接。
