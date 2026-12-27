# 通用多行程互動旅遊地圖 — 新行程建置與自動判斷規範

本架構已改為**通用各國／各地區旅遊行程設計**。未來建立新旅遊專案（例如北海道、關西、九州、沖繩、韓國或歐洲行程）時，無須修改 `app.js`、`styles.css` 或後端 `sync_flights.py`，只需複製資料夾並提供新行程之 `data.js` 即可自動運作。

## 1. 提供新行程資料時的自動判斷與建置規則

1. **自動判斷航班、機場、飯店與景點（`normalizeUniversalTravelData`）**
   - **航班（`tripInfo.flights`）**：提供班號（如 `JX804`、`BR198`、`CI100`、`JL802`）與起降時間／機場代碼（如 `TPE`、`NRT`、`KIX`、`FUK`、`CTS`、`OKA`、`ICN`），系統會自動推導國際 ICAO 呼號、起降城市名稱、航線走廊座標，並自動套用**「起飛前 12 小時 ～ 降落後 12 小時」五階段追蹤排程**及 **Flightradar24 / FlightAware 國際優先 ➔ 機場官方資料備援**。
   - **住宿飯店（`category: "hotel"`）**：依每日住宿自動歸類，抓取入住日與隔日退房日當地雙日氣象與穿搭建議。
   - **行程景點（`category: "spot"`）**：依每日動線順序排列，抓取造訪當日當地氣象與積雪／降雨預報。
2. **每間住宿飯店周邊超商與超市必列規範**
   - 針對每晚住宿飯店，優先检索並列出飯店步行範圍（或最近距離）之以下連鎖超商與超市：
     - **7-Eleven（セブン-イレブン）**
     - **FamilyMart（ファミリーマート／全家）**
     - **Lawson（ローソン）**
     - **大型超市（如 AEON イオン、Life ライフ、MaxValu、成城石井、業務スーパー等）**
   - 若資料未手動填寫 `category`、`brand` 或 `hotelId`，前端引擎亦會自動辨識上述品牌名稱，並自動將超商／超市配對至 3.5 公里內最近的住宿飯店、計算真實街道步行時間與路線折線。
   - 若山區／海崖溫泉飯店周邊道路不適合夜間步行，請於 `walkBadge` 與 `note` 標註「山坡路不建議步行／需開車」，系統會自動顯示琥珀色安全提醒。

## 2. `data.js` 核心欄位範本

```javascript
window.TRAVEL_DATA = {
  tripInfo: {
    tripId: "travelProjectId",            // 獨立 localStorage 快取命名空間
    groupCode: "",                        // 選填：團體編號（顯示於說明會資訊卡標題前方供辨識團別）
    title: "行程完整標題",
    headerTitle: "網頁頂部標題｜互動旅遊地圖",
    brandIcon: "🗾",
    destinationRegionName: "日本",        // 自動套用於「日本行程全覽」按鈕與標題
    defaultSubRegionName: "旅遊地區",
    homeAirportCodes: ["TPE", "TSA", "KHH", "RMQ"], // 自動排除母港機場以聚焦目的地地圖視野
    dateRange: "YYYY/MM/DD ～ YYYY/MM/DD",
    tipsTitle: "💡 旅途與搭機貼心須知",
    tips: [
      "注意事項項目一"
    ],
    flights: [
      {
        id: "flight-out",
        type: "去程",
        airline: "航空公司名稱",
        airlineStatusUrl: "",
        flightCode: "JX804",
        flightDate: "YYYY-MM-DD",
        depIso: "YYYY-MM-DDTHH:mm:00+08:00",
        arrIso: "YYYY-MM-DDTHH:mm:00+09:00",
        depTime: "YYYY/MM/DD HH:mm",
        depAirport: "出發機場名稱",
        depAirportCode: "TPE",
        arrTime: "YYYY/MM/DD HH:mm",
        arrAirport: "抵達機場名稱",
        arrAirportCode: "NRT",
        duration: "3 小時 00 分"
      }
    ]
  },
  days: [ /* Day 1 .. Day N */ ],
  places: [ /* 機場、每晚飯店、每日景點、各飯店周邊 7-Eleven / FamilyMart / Lawson / 超市 */ ]
};
```
