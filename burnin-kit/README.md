# AIDC burnin-kit（W-15 / T15）

映像內的單次 GPU 跑測程式。只用 Python 3.12 標準函式庫；本包沒有建置／發布映像，也沒有執行實機測試。`completed` 只代表測試流程與收集完成，**不代表 GPU 通過**；pass／warn／fail 的證據判定由 T16 的獨立判定模組負責。

## 模組

| 模組 | 職責 |
|---|---|
| `cmdline.py` | 讀取可注入路徑的 kernel cmdline、五參數驗證、遮蔽 token 的物件 |
| `commands.py` | `Commands` protocol、不使用 shell 的 `SubprocessCommands`、精確 argv 合成 `FakeCommands` |
| `collect.py` | NVIDIA XML、modinfo、GPU index CSV 與 Xid 解析；未知值保留 null |
| `dcgm_normalize.py` | 保守解析 category → test → entity result，不認得則空 results＋原因碼 |
| `upload.py` | UTF-8 JSON、SHA256、Bearer、有限重試、禁止 HTTP redirect |
| `runner.py` | checkpoint、driver／MIG 檢查、hostengine 管理、diag、事後收集與 console 摘要 |

匯入上述模組不會執行命令、連線、操作 GPU 或讀取 cmdline。只有明確呼叫 `run()` / `main()` / 模組進入點才會啟動流程。

## 進入點與映像整合

將 `aidc_burnin` 目錄放入映像 Python 搜尋路徑，或以 `burnin-kit/` 為工作目錄：

```text
python3 -m aidc_burnin.runner
```

kernel cmdline 必須全部提供：

| 參數 | 格式 |
|---|---|
| `aidc.report_endpoint` | http／https 根網址，可有尾端 `/`；不允許帳密、path、query、fragment、空白 |
| `aidc.report_token` | 64 個小寫 hex 字元；只能用於本次 node/run/burnin 上傳 |
| `aidc.run_id` | canonical UUID |
| `aidc.node_uuid` | canonical Ironic node UUID |
| `aidc.level` | 1、2、3 或 4，必填；不自行補預設值 |

缺少、重複或不合法參數一律 `BURNIN_ARGS_MISSING`，不跑測、不上傳。token 的 repr／str 被遮蔽，不使用命令列參數或環境變數向外部命令傳送 token。

**build-time provenance**：建置方需在記憶體 rootfs 內提供 `/etc/aidc-burnin-image.json`：

```json
{"name":"SYNTHETIC-EXAMPLE","version":"synthetic-v1","driver_version":"580.105.08"}
```

這是建置紀錄，不是新增的 runtime 參數，也不是實機資訊。name／version 缺失不啟動 GPU 命令；driver_version 缺失或與模組／NVML 不同時不啟動壓測。檔案內不要放 token／憑證。建置方仍需完成載入 open driver、停用其他 DCGM 自動服務、遮罩 FM、live root、不掛本機磁碟、一次性 systemd unit 及網路就緒順序；本包不處理這些建置設定。

## 執行與 checkpoint

1. 讀 modinfo、NVIDIA XML 與 query CSV 作 metadata；發布 `booted`，只放映像與 driver 資訊，GPU 陣列尚為空。
2. 確認 `Dual MIT/GPL`、driver 版本三方一致、有 NVIDIA GPU；MIG 已開啟則停止，不切換模式。
3. `nv-hostengine -b 127.0.0.1 --pid /run/aidc-burnin-nvhostengine.pid`；DCGM 版本需辨識為 4.x；收集 Xid baseline，發布 `baseline`。
4. 發布 `diag_running`，執行 `dcgmi diag -r LEVEL -j -t SECONDS --debugLevel DEBUG`（只為產生 nvvs.log 供心跳讀取目前測試；不改變測試內容），一次使用預設全 GPU 範圍，不建立自訂群組或修改 MIG。
5. 事後重收 XML、query CSV 與 Xid；以 GPU UUID 對照並核對 index／PCI／serial／model，保存各 GPU 的 after。
6. 只對自己成功啟動的 hostengine 使用同一專用 PID 檔停止；不使用 pkill，不關機、不擦除、不部署 OS。
7. 成功完成流程發布 `completed`；其他路徑發布 `failed`，保留原因碼與已取得的快照。最後 console 印一行 `BURNIN_SUMMARY`（不含 token）。

GPU index 以 query CSV 的 UUID 與 PCI 位址綁定，不依 `/dev` 編號、XML 排列或 Linux minor number。XML 的 ECC、MIG 不支援時為 `unsupported`；ECC 計數 null，不能當作 0。未知 remap／PCIe／溫度／功耗欄位也保留 null，不捏造完整能力。

| 等級 | 契約整體 deadline | diag 指令及 client timeout |
|---|---:|---:|
| 1 | 1200 秒 | 300 秒 |
| 2 | 2700 秒 | 1800 秒 |
| 3 | 9000 秒 | 8100 秒 |
| 4 | 21600 秒 | 20700 秒 |

其他命令均為 30 秒；停止 daemon 的 client 預算為 40 秒，容納其內部最多 30 秒的停止等待。diag 逾時不重跑；保留可取得的 partial-output SHA256、raw=null、raw_truncated=true，原因為 DIAG_TIMEOUT。整體 deploy／開機 deadline 由 Demo worker 管理，這裡沒有自行關機或收尾 Ironic 的功能。

## DCGM JSON 正規化：來源與已知限制

主要依據：

- [NVIDIA/DCGM v4.4.1 Diag.cpp](https://github.com/NVIDIA/DCGM/blob/v4.4.1/dcgmi/Diag.cpp)：`HelperJsonBuildOutput`、entity results 與 test summary 的組裝流程。
- [NVIDIA/DCGM master NvvsJsonStrings.h](https://github.com/NVIDIA/DCGM/blob/master/nvvs/include/NvvsJsonStrings.h)：實際字串鍵；本次沒有成功取得 v4.4.1 同名 header，不能宣稱 literal keys 已逐一與該 tag 驗證。
- [NVIDIA DCGM JSON output 說明](https://docs.nvidia.com/datacenter/dcgm/latest/reference/command-line-reference/dcgmi/index.html#json-output)：官方未承諾穩定的版本化 JSON schema。

目前只接受明確的 `DCGM Diagnostic.test_categories[].tests[]` 家族：每個 test 有 name、results 或 test_summary，result 有 status 及可識別的 entity。Pass/Warn/Fail/Skip 按字面正規化；明確寫出的 Not Supported／not_supported 轉為 not_supported（相容輸入，不宣稱 4.4.1 一定會產生此拼法）。CPU/MIG entity 不誤當實體 GPU；全域 test_summary 使用 gpu_index=null，避免遺漏全域失敗。

未知 root、缺欄位、未知 status／entity、無測試、runtime_error 或超過可處理範圍時，**整份 results 留空**且 `DIAG_OUTPUT_UNPARSED`，不保留一部分 Pass 假裝完整。若有可識別的 Overall Result 字串，也保留為全域結果，不忽略其 Fail。原文與 SHA 仍保留；每個 fixture 都以 `synthetic-` 命名，沒有使用實機 capture。首次實機仍須核對安裝版本的真實 JSON、global result 與 DCGM entity ID／NVML index 對應。這個 adapter 是有界相容實作，不是「支援所有 DCGM 4.x schema」的聲明。

NVVS 的 226／205 非零狀態且有明確 Fail result 時，保留為 completed 的失敗測試證據；不把測試失敗偽裝成 runner 故障或通過。其他非零狀態、或明確不支援但無結果，分別產生 INTERNAL_ERROR／DIAG_UNSUPPORTED。測試狀態與 exit_code 均供 T16 判定，不能僅依 completed 或 exit 0 判健康。

命令與 hostengine 參數另參考 [dcgmi diag](https://docs.nvidia.com/datacenter/dcgm/latest/reference/command-line-reference/dcgmi/dcgmi-diag.html)、[nv-hostengine](https://docs.nvidia.com/datacenter/dcgm/latest/reference/command-line-reference/nv-hostengine.html)。較新文件的額外選項不會默默加到本包的固定 argv；實際 4.x 二進位與目標卡的相容性仍待建置方／實機試跑。

## 上傳

POST `{endpoint}/ipa-reports/v1/{node_uuid}/{run_id}/burnin`。body 為完整快照，seq 嚴格遞增，JSON UTF-8 compact/sorted，header 帶 JSON content type、body SHA256、Bearer token。

- 只有網路錯誤／5xx 重試。I2「重試最多三次、5／15／45 秒」在此解讀為**首次加三次重試，最多四次 HTTP 嘗試**；不在最後一次失敗後多睡一次。
- 4xx／3xx 不重試；輸出固定 HTTP 狀態，不輸出 URL、headers、response body、例外原文或 token。禁止自動 redirect，亦不讀環境 HTTP proxy，防止 Bearer 被轉送到另一來源。
- 每個 checkpoint 上傳失敗都不改變後續診斷流程；completed／failed 仍各自嘗試上傳。接收端須維持多 checkpoint 與相同 SHA 的冪等語意，不能在第一個 booted 後立即作廢 token。
- raw 原文超過 512 KiB、JSON escaping 使整個 body 超限、或原文／解碼 JSON 包含 token，則 raw=null、raw_truncated=true，仍保留原始輸出 SHA。正規化資訊會先遮蔽再裁切，避免切出 token 片段。
- 若仍過大，先去除非判定用的 info；仍無法符合上限則改送精簡 INTERNAL_ERROR failed，不送超限快照。uploader 也會獨立拒絕超限、node/run 錯綁或含 token 的 body。
- HTTPS 使用標準憑證驗證，沒有略過驗證或自行降級。I1 沒有 CA pin 參數，本包沒有虛構 pin 已完成；HTTPS CA／pin 的後續契約需主 agent 整合。

## 原因碼

| 原因碼 | 意義 |
|---|---|
| BURNIN_ARGS_MISSING | 五參數缺失／重複／不合法；不跑、不傳 |
| DRIVER_LOAD_FAILED | modinfo、SMI 或 GPU metadata 不可用／無 GPU |
| DRIVER_NOT_OPEN_MODULE | module license 不是 Dual MIT/GPL |
| DRIVER_MISMATCH | 模組、NVML、建置紀錄不一致，或 driver 在測試中改變 |
| MIG_ENABLED | 偵測到 MIG 開啟；不執行 diag、不切換 MIG |
| HOSTENGINE_START_FAILED | daemon 啟動失敗或逾時 |
| DIAG_TIMEOUT | diag 達到等級預算 |
| DIAG_OUTPUT_UNPARSED | 未識別 JSON；空 results，不能判通過 |
| DIAG_UNSUPPORTED | DCGM 4.x 不可用，或無可用測試／不支援返回碼 |
| GPU_COUNT_MISMATCH | 跑測後 GPU UUID 集合不一致（包含等數量替換） |
| INTERNAL_ERROR | 其他執行、身分、映像 metadata、收集或清理錯誤 |
| IMAGE_HASH_MISMATCH | 保留給主 agent 的 initrd/squashfs 校驗步驟；本 runner 沒有 hash 輸入，不假裝已驗證映像 |

upload 自身的 UPLOAD_* 是傳輸結果，不改變 GPU 診斷結果；console 統計 upload_failures。沒有任何自動重跑 diag、關機、修改模式或操作磁碟的程式。

## 測試

在 `baremetal-mvp-spec/`：

```text
python -m unittest discover -s burnin-kit/tests -v
```

測試只用標準函式庫、合成 XML／JSON、FakeCommands 與假 opener／uploader。真實 subprocess 邊界以 mock 驗證 shell=False 與 timeout，**不啟動 nv-hostengine、nvidia-smi 或 dcgmi，也不發送 HTTP**。
