# Universal Flight Providers Architecture (International Priority + Airport FIDS Fallback)

本目錄（前端 `fids-providers/` 與後端 `.github/scripts/fids_providers/`）將**各國際航班來源與各機場官方資料源各自獨立拆分為單一檔案**，不綁定單一旅遊行程，可直接複製至未來任何旅遊地圖專案重用。

## 1. 優先順序架構（Tier 1 國際公開資訊優先 ➔ Tier 2 各機場官方資料備援／補充）

1. **Tier 1：國際公開航空資料（適用於全球任何國家與航線）**
   - `fr24-provider.js` / `fr24_provider.py`：**Flightradar24** 獨立模組（支援官方 FR24 REST API `FR24_API_TOKEN` 及免金鑰公開 `data-cloud.flightradar24.com` 航線走廊即時航機位置、機型、機身編號、高度、地速與起降機場比對）。
   - `flightaware-provider.js` / `flightaware_provider.py`：**FlightAware** 獨立模組（支援官方 AeroAPI v4 `FLIGHTAWARE_API_KEY` 全球航廈、登機門、行李轉盤與預計起降時間，並提供直連核對網址）。
   - `adsb-global-provider.js` / `adsb_global_provider.py`：**全球公開 ADS-B 與航線資料庫**獨立模組（整合免金鑰 `adsb.lol`、`adsbdb.com` 與 `OpenSky Network` 動態走廊查詢）。
2. **Tier 2：個別機場官方 FIDS 模組（提供當地報到櫃台代號、行李轉盤與機場看板備援）**
   - `tpe-provider.js` / `tpe_taoyuan.py`：台灣桃園國際機場（`TPE`）獨立模組。
   - `nrt-provider.js` / `nrt_narita.py`：東京成田國際機場（`NRT`）獨立模組。
   - 未來新增其他機場（如 `HND` 羽田、`KIX` 關西、`FUK` 福岡、`CTS` 新千歲、`OKA` 那霸、`ICN` 仁川、`BKK` 曼谷）只需新增單一 `xxx-provider.js` / `xxx_provider.py` 並呼叫 `registerProvider("XXX", ...)` 即可。

## 2. 五階段智慧追蹤排程（去程與回程統一套用）

以每班機表定起飛時間 `T_dep` 與有效降落時間 `T_arr`（若延誤則自動順延至最新預計降落時間）計算：

| 追蹤等級 | 適用時段 | 前端自動刷新 | 後端自動同步 |
| :--- | :--- | :--- | :--- |
| **即時追蹤 (Realtime)** | `T_dep - 2h` ～ `T_arr + 1h` | 每 1 分鐘 | 每 5 分鐘 |
| **密集追蹤 (Intensive)** | `T_dep - 5h` ～ `T_dep - 2h`、`T_arr + 1h` ～ `T_arr + 3h` | 每 5 分鐘 | 每 15 分鐘 |
| **適度追蹤 (Moderate)** | `T_dep - 12h` ～ `T_dep - 5h`、`T_arr + 3h` ～ `T_arr + 12h` | 每 20 分鐘 | 每 30 分鐘 |
| **待命／已結束 (Idle)** | 早於 `T_dep - 12h` 或晚於 `T_arr + 12h` | 不背景輪詢（可手動查詢） | 0 外部請求 |
