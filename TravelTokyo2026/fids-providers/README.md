# 模組化機場即時航班轉接器（Modular Airport FIDS Providers）

本資料夾與 `.github/scripts/fids_providers/` 將**各機場官方即時航班資料源（FIDS）**獨立拆分為單一職責的轉接器（Adapter），不僅服務本專案的去回程雙機場（桃園 `TPE` ⇄ 成田 `NRT`）即時看板，亦可直接複製至其他旅遊或航班追蹤專案重複使用。

---

## 一、檔案架構一覽

### 1. 後端同步模組（建議搭配 GitHub Actions / Cron 定時產出同網域 JSON，避開瀏覽器 CORS 限制）
- `.github/scripts/fids_providers/tpe_taoyuan.py`：**桃園國際機場（TPE）** 獨立 Python 模組（解析官方 `a_flight_v4.txt` Big5 CSV）。
- `.github/scripts/fids_providers/nrt_narita.py`：**東京成田國際機場（NRT）** 獨立 Python 模組（串接官方 `/api/bff/searchFlight/` JSON API，支援 `locale=zh-tw` 繁體中文）。
- `.github/scripts/sync_flights.py`：多機場協調器，依行程航班的 `depAirport` 與 `arrAirport` 自動呼叫對應模組並合併寫入 `flight-status.json`（單一機場逾時或維護時獨立降級、互不影響）。

### 2. 前端瀏覽器備援模組（免打包、純靜態網頁直接載入）
- `fids-providers/fids-registry.js`：跨專案通用註冊表（`window.AirportFidsRegistry`）與班號正規化／時戳驗證工具。
- `fids-providers/tpe-provider.js`：註冊 `"TPE"` 前端解析與擷取器。
- `fids-providers/nrt-provider.js`：註冊 `"NRT"` 前端解析與擷取器。

---

## 二、統一標準輸出格式（Normalized Airport Leg Schema）

所有機場模組（無論底層是 CSV、BFF JSON 或 ODPT API）均輸出完全一致的欄位結構：

| 欄位名稱 | 型別 | 說明與範例 |
| --- | --- | --- |
| `airportCode` | `string` | 機場 IATA 代碼（如 `"TPE"`、`"NRT"`） |
| `airportName` | `string` | 機場顯示名稱（如 `"桃園國際機場"`、`"東京成田國際機場"`） |
| `direction` | `"D" \| "A"` | `"D"`＝該機場出發（Departure）、`"A"`＝該機場抵達（Arrival） |
| `code` | `string` | 正規化班號（自動去除前導 0，如 `"JX0801"` ➔ `"JX801"`） |
| `terminal` | `string` | 完整航廈名稱（如 `"T1 第一航廈"`、`"成田 T2 第二航廈"`） |
| `terminalShort` | `string` | 精簡航廈代碼（如 `"T1"`、`"T2"`） |
| `gate` | `string` | 該機場之出發登機門或抵達停靠機門（如 `"63"`、`"A6"`） |
| `counter` | `string` | 出發報到櫃台代號（僅 `direction: "D"`，如 `"Q"`、`"6"`） |
| `baggage` | `string` | 抵達行李轉盤號碼（僅 `direction: "A"`，如 `"01"`） |
| `lobby` | `string` | 抵達入境大廳（僅 `direction: "A"`，如成田 `"到達大廳B"`） |
| `schedDateIso` | `string` | 表訂日期 `YYYY-MM-DD` |
| `schedClock` | `string` | 表訂時間 `HH:MM`（24 小時制） |
| `estDateIso` | `string` | 預計／實際日期 `YYYY-MM-DD`（支援跨午夜 `+1日` 推算） |
| `estClock` | `string` | 預計／實際時間 `HH:MM` |
| `statusRaw` | `string` | 官方狀態原文（如 `"準時ON TIME"`、`"已起飛"`、`"已經到達"`） |
| `aircraft` | `string` | 機型代碼（若有提供） |
| `officialPublishedAt` | `string \| Date \| null` | 官方檔案真實發布時間（HTTP `Last-Modified`） |
| `syncedAt` | `string` | 伺服器同步時間（ISO-8601 UTC） |
| `sourceName` | `string` | 資料來源標示文字 |

---

## 三、在其他專案直接複用的方式

### 1. Python 後端單獨呼叫任一機場模組
將 `fids_providers/` 資料夾複製到新專案後即可直接查詢：

```python
from fids_providers import fetch_tpe_flight_legs, fetch_nrt_flight_legs

# 查詢成田出發航班（例如回程 JX801 或 BR197）
nrt_data = fetch_nrt_flight_legs([
    {"key": "return_dep", "flightCode": "JX801", "direction": "D", "targetDate": "2026-12-26"}
])
print(nrt_data["legs"]["return_dep"])  # 直接取得成田航廈、報到櫃台 Q、登機門 63、狀態等標準欄位
```

### 2. 純靜態 HTML 前端載入
在 `app.js` 之前依序引入需要的機場模組即可（不需用到的機場可不載入）：

```html
<script src="./fids-providers/fids-registry.js"></script>
<script src="./fids-providers/tpe-provider.js"></script>
<script src="./fids-providers/nrt-provider.js"></script>
```

呼叫統一介面：

```javascript
const legs = await window.AirportFidsRegistry.fetchLegsByAirport([
  { key: "JX801:dep:NRT", airportCode: "NRT", direction: "D", flightCode: "JX801", targetDate: "2026-12-26" },
  { key: "JX801:arr:TPE", airportCode: "TPE", direction: "A", flightCode: "JX801", targetDate: "2026-12-26" }
], { isSimulated: false });
```

---

## 四、未來擴充其他日本／台灣機場之實務建議

日後若建立其他地區旅遊專案，只需新增對應的 `<iata>_provider.py` / `<iata>-provider.js` 並輸出上述標準欄位：

1. **東京羽田（`HND`）／日本各大機場跨機場整合（ODPT 公共交通開放資料中心）**：
   - 若專案涵蓋羽田、成田等多座日本機場，可至日本官方 [Public Transportation Open Data Center (ODPT)](https://developer.odpt.org/) 免費申請 `acl:consumerKey`，於 GitHub Actions Secrets 注入金鑰呼叫 `odpt:FlightInformationDeparture`／`odpt:FlightInformationArrival`，再轉為本架構的標準欄位寫入靜態 `flight-status.json`（前端完全不暴露金鑰）。
2. **大阪關西（`KIX`）／福岡（`FUK`）／新千歲（`CTS`）**：
   - 與成田機場相同，日本主要國際機場官網多採無狀態 BFF JSON 端點且未開放瀏覽器 CORS；建議一律採用**「GitHub Actions 後端排程抓取寫入 Repo JSON ＋ 前端優先讀 GitHub Raw JSON」**雙通道模式，既免伺服器費用又完全不受瀏覽器跨網域限制。
3. **高雄小港（`KHH`）／台北松山（`TSA`）**：
   - 可串接交通部民航局／TDX 運輸資料流通服務平臺（OAuth2 Client Credentials 放於 GitHub Actions Secrets），轉為同一套 `Normalized Leg Schema` 即可無縫套用現有看板 UI。
