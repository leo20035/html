(function () {
  "use strict";

  const DATA = window.TRAVEL_DATA;
  const TRIP_ID = (DATA && DATA.tripInfo && DATA.tripInfo.tripId) || "travelTokyo2026";
  const LOCATION_UPDATE_INTERVAL_MS = 60000; // 每 60 秒自動更新一次定位
  const WALK_ROUTE_STORAGE_KEY = `${TRIP_ID}_walkRoutes_v1`;
  const WEATHER_STORAGE_KEY = `${TRIP_ID}_weather_v1`;
  const HOTEL_ROUTE_CACHE_TTL_MS = 14 * 24 * 3600 * 1000; // 飯店步行路線 localStorage 快取效期 14 天
  const USER_ROUTE_CACHE_TTL_MS = 2 * 3600 * 1000;        // 目前位置步行路線快取效期 2 小時
  const ROUTE_RETRY_BACKOFF_MS = [30000, 60000, 120000];  // 失敗指數退避重試：30s -> 60s -> 120s
  const USER_WALK_ROUTE_MAX_METERS = 2500;                // 目前位置 2.5 公里步行範圍內才規劃街道行人路線
  const USER_ROUTE_RECALC_MOVE_METERS = 50;               // 位移超過 50 公尺才重新查詢目前位置步行路線（防 GPS 漂移重算）
  const USER_ROUTE_NEARBY_BATCH_LIMIT = 6;                // 每次背景佇列優先規劃距離最近的 6 間可見超商
  const USER_ROUTE_CACHE_MAX_ENTRIES = 60;
  const GLOBAL_ROUTE_MIN_INTERVAL_MS = 900;               // 全域單一路徑請求最小間隔（飯店＋目前位置＋手動重試共用節流）

  function detectStoreBrandAndCategory(rawName, rawBrand, explicitCategory) {
    const text = `${rawBrand || ""} ${rawName || ""}`;
    const upper = text.toUpperCase();
    if (
      upper.indexOf("7-ELEVEN") !== -1 ||
      upper.indexOf("7-11") !== -1 ||
      upper.indexOf("SEVEN-ELEVEN") !== -1 ||
      text.indexOf("セブン") !== -1
    ) {
      return { category: explicitCategory || "cvs", brand: rawBrand || "7-Eleven" };
    }
    if (
      upper.indexOf("FAMILYMART") !== -1 ||
      upper.indexOf("FAMILY MART") !== -1 ||
      text.indexOf("ファミリーマート") !== -1 ||
      text.indexOf("全家") !== -1
    ) {
      return { category: explicitCategory || "cvs", brand: rawBrand || "FamilyMart" };
    }
    if (upper.indexOf("LAWSON") !== -1 || text.indexOf("ローソン") !== -1) {
      return { category: explicitCategory || "cvs", brand: rawBrand || "Lawson" };
    }
    if (
      upper.indexOf("MINISTOP") !== -1 ||
      text.indexOf("ミニストップ") !== -1 ||
      upper.indexOf("SEICOMART") !== -1 ||
      text.indexOf("セイコーマート") !== -1 ||
      upper.indexOf("NEWDAYS") !== -1
    ) {
      return { category: explicitCategory || "cvs", brand: rawBrand || "便利超商" };
    }
    if (
      upper.indexOf("AEON") !== -1 ||
      text.indexOf("イオン") !== -1 ||
      upper.indexOf("MAXVALU") !== -1 ||
      text.indexOf("マックスバリュ") !== -1 ||
      upper.indexOf("LIFE") !== -1 ||
      text.indexOf("ライフ") !== -1 ||
      text.indexOf("成城石井") !== -1 ||
      text.indexOf("業務スーパー") !== -1 ||
      text.indexOf("イトーヨーカドー") !== -1 ||
      text.indexOf("ドン・キホーテ") !== -1 ||
      upper.indexOf("SUPERMARKET") !== -1 ||
      text.indexOf("超市") !== -1
    ) {
      return { category: explicitCategory || "supermarket", brand: rawBrand || "大型超市" };
    }
    return null;
  }

  // 通用多行程自動正規化引擎：未來提供新行程資料時，自動識別航班、機場、飯店、景點與周邊超商／超市配對
  function normalizeUniversalTravelData(travelData) {
    if (!travelData || typeof travelData !== "object") return;
    const info = (travelData.tripInfo = travelData.tripInfo || {});
    const days = (travelData.days = Array.isArray(travelData.days) ? travelData.days : []);
    const places = (travelData.places = Array.isArray(travelData.places) ? travelData.places : []);
    const hotelIdsFromDays = new Set(days.map((d) => d && d.hotelId).filter(Boolean));
    const regUtils =
      (window.AirportFidsRegistry && window.AirportFidsRegistry.utils) || null;

    places.forEach((p, idx) => {
      if (!p || typeof p !== "object") return;
      if (!p.id) p.id = `place-${idx + 1}`;
      const storeDetected = detectStoreBrandAndCategory(p.name, p.brand, p.category);
      if (!p.category) {
        const nm = `${p.name || ""} ${p.subName || ""}`;
        const up = nm.toUpperCase();
        if (storeDetected) {
          p.category = storeDetected.category;
          if (!p.brand) p.brand = storeDetected.brand;
        } else if (
          (p.code && String(p.code).trim().length === 3) ||
          up.indexOf("AIRPORT") !== -1 ||
          nm.indexOf("機場") !== -1 ||
          nm.indexOf("空港") !== -1
        ) {
          p.category = "airport";
        } else if (
          hotelIdsFromDays.has(p.id) ||
          up.indexOf("HOTEL") !== -1 ||
          up.indexOf("RESORT") !== -1 ||
          up.indexOf("MARRIOTT") !== -1 ||
          up.indexOf("MYSTAYS") !== -1 ||
          nm.indexOf("飯店") !== -1 ||
          nm.indexOf("ホテル") !== -1 ||
          nm.indexOf("旅館") !== -1 ||
          nm.indexOf("溫泉宿") !== -1
        ) {
          p.category = "hotel";
        } else {
          p.category = "spot";
        }
      } else if (storeDetected && !p.brand) {
        p.brand = storeDetected.brand;
      }

      if (!Array.isArray(p.days) || p.days.length === 0) {
        p.days = [p.primaryDay || 1];
      }
      if (!p.primaryDay) {
        p.primaryDay = p.days[0] || 1;
      }
    });

    // 自動為未指定 hotelId 之超商／超市配對距離最近（3.5 公里內）的住宿飯店
    const hotels = places.filter((p) => p.category === "hotel");
    if (hotels.length > 0) {
      places.forEach((p) => {
        if ((p.category === "cvs" || p.category === "supermarket") && !p.hotelId) {
          let bestHotel = null;
          let bestMeters = Infinity;
          hotels.forEach((h) => {
            const R = 6371000;
            const dLat = ((h.lat - p.lat) * Math.PI) / 180;
            const dLng = ((h.lng - p.lng) * Math.PI) / 180;
            const a =
              Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos((p.lat * Math.PI) / 180) *
                Math.cos((h.lat * Math.PI) / 180) *
                Math.sin(dLng / 2) *
                Math.sin(dLng / 2);
            const dist = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
            if (dist < bestMeters) {
              bestMeters = dist;
              bestHotel = h;
            }
          });
          if (bestHotel && bestMeters <= 3500) {
            p.hotelId = bestHotel.id;
            if (!p.days || p.days.length === 0) p.days = bestHotel.days.slice();
            if (!p.primaryDay) p.primaryDay = bestHotel.primaryDay;
          }
        }
      });
    }

    // 自動補齊航班國際 ICAO 呼號、起降城市名稱與機場座標
    const airportPlacesByCode = new Map();
    places
      .filter((p) => p.category === "airport" && p.code)
      .forEach((p) => airportPlacesByCode.set(String(p.code).toUpperCase(), p));

    (info.flights || []).forEach((f, idx) => {
      if (!f || typeof f !== "object") return;
      if (!f.id) f.id = `flight-${idx + 1}`;
      const depCode = String(f.depAirportCode || "").toUpperCase();
      const arrCode = String(f.arrAirportCode || "").toUpperCase();
      f.depAirportCode = depCode;
      f.arrAirportCode = arrCode;
      if (!f.flightDate && f.depIso && f.depIso.length >= 10) {
        f.flightDate = f.depIso.slice(0, 10);
      }
      if (regUtils) {
        f.icaoCallsign = regUtils.deriveIcaoCallsign(f.flightCode, f.icaoCallsign);
        const depMeta = regUtils.getAirportMeta(depCode);
        const arrMeta = regUtils.getAirportMeta(arrCode);
        const depPlace = airportPlacesByCode.get(depCode);
        const arrPlace = airportPlacesByCode.get(arrCode);
        if (!f.depCity) f.depCity = (depMeta && depMeta.city) || depCode;
        if (!f.arrCity) f.arrCity = (arrMeta && arrMeta.city) || arrCode;
        if (typeof f.depLat !== "number") {
          f.depLat = depPlace ? depPlace.lat : depMeta ? depMeta.lat : null;
          f.depLng = depPlace ? depPlace.lng : depMeta ? depMeta.lng : null;
        }
        if (typeof f.arrLat !== "number") {
          f.arrLat = arrPlace ? arrPlace.lat : arrMeta ? arrMeta.lat : null;
          f.arrLng = arrPlace ? arrPlace.lng : arrMeta ? arrMeta.lng : null;
        }
      }
    });
  }

  normalizeUniversalTravelData(DATA);

  // ==================== Application State ====================
  const state = {
    selectedDay: "all",       // "all" | 1..N
    selectedCategory: "all",  // "all" | "hotel" | "spot" | "store" | "airport"
    selectedPlaceId: null,
    mapFlyToken: 0,
    syncMapFilter: true,
    viewMode: "split",        // "itinerary" (全行程) | "split" (圖+行程) | "map" (全地圖)
    mobileFiltersCollapsed: false,
    menuHidden: false,        // true = 純顯示地圖（隱藏選單）
    todayIso: null,           // YYYY-MM-DD (進網頁當下日期)
    todayTripDay: null,       // 若處於旅遊期間則為 1..N，否則為 null

    // Live Flight Status State
    liveFlightData: {},       // keyed by flight.id -> parsed live status object
    flightRefreshTimerId: null,
    flightFetchInFlight: false,
    bannerCollapsed: false,
    daySummaryCollapsed: false,

    // Live Spot & Hotel Weather State (Open-Meteo JMA + ECMWF)
    weatherByPlaceId: {},     // keyed by place.id -> raw Open-Meteo forecast payload + fetchedAt
    weatherFetchedAt: null,
    weatherFetchInFlight: false,
    weatherRefreshTimerId: null,

    // Pedestrian Map Walking Route State (OSRM Foot / Valhalla Pedestrian)
    hotelStoreRoutes: {},     // keyed by `${hotelId}__${storeId}` -> { distanceMeters, durationSeconds, coords, isIndoor }
    userStoreRoutes: {},      // keyed by `${lat4},${lng4}__${storeId}` -> { distanceMeters, durationSeconds, coords, isIndoor, cachedAt }
    userRouteAnchor: null,    // { lat, lng } 位移滿 50m 才更新錨點，避免原地 GPS 微幅漂移重複請求 API
    globalRouteQueueRunning: false,
    lastGlobalRouteNetworkAt: 0,

    // Geolocation State
    trackingEnabled: false,
    followUser: false,
    RequestInFlight: false,
    lastGpsAttemptFailed: false,
    pendingFlyOnGpsFix: false,
    gpsRequestToken: 0,
    userLocation: null,       // { lat, lng, accuracy, updatedAt }
    pollTimerId: null,
    countdownTimerId: null,
    nextUpdateSec: 60,

    // Password-Protected Official Itinerary, Escort & Tour Leader Contact State
    leaderUnlockedData: null, // { name, twPhone, twPhoneDisplay, jpPhone, jpPhoneDisplay, officialMeetBaseUrl, escortPhone, escortPhoneDisplay, dispatchPhone, dispatchPhoneDisplay } | null
    leaderPromptOpen: false,
    leaderPwdError: ""
  };

  // Lookup maps
  const placeById = new Map();
  DATA.places.forEach((p) => placeById.set(p.id, p));

  const dayByNum = new Map();
  DATA.days.forEach((d) => dayByNum.set(d.day, d));

  // ==================== Leaflet Map Initialization ====================
  const osmJapanLayer = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
  });

  const cartoVoyagerLayer = L.tileLayer(
    "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png",
    {
      maxZoom: 19,
      subdomains: "abcd",
      attribution: '&copy; OpenStreetMap &copy; CARTO'
    }
  );

  const esriSatelliteLayer = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    {
      maxZoom: 18,
      attribution: "Tiles &copy; Esri"
    }
  );

  const homeAirportSet = new Set(
    (
      (DATA.tripInfo && Array.isArray(DATA.tripInfo.homeAirportCodes) && DATA.tripInfo.homeAirportCodes) || [
        (DATA.tripInfo &&
          Array.isArray(DATA.tripInfo.flights) &&
          DATA.tripInfo.flights[0] &&
          DATA.tripInfo.flights[0].depAirportCode) ||
          "TPE"
      ]
    ).map((c) => String(c || "").toUpperCase())
  );

  // 通用目的地行程地點判斷（自動排除出發國母港機場，適用於全球任何國家／緯度行程，不再硬編碼 lat > 30）
  function isDestinationItineraryPlace(place) {
    if (!place) return false;
    if (place.category === "airport" && place.code) {
      return !homeAirportSet.has(String(place.code).toUpperCase());
    }
    return true;
  }

  function getInitialDestinationCenter() {
    const destList = DATA.places.filter(isDestinationItineraryPlace);
    const pool = destList.length > 0 ? destList : DATA.places;
    if (!pool || pool.length === 0) return [35.68, 139.76];
    let sumLat = 0;
    let sumLng = 0;
    pool.forEach((p) => {
      sumLat += p.lat;
      sumLng += p.lng;
    });
    return [sumLat / pool.length, sumLng / pool.length];
  }

  const map = L.map("map", {
    center: getInitialDestinationCenter(),
    zoom: 8,
    layers: [osmJapanLayer],
    zoomControl: false
  });

  // 使用者手動拖曳地圖時，立即取消任何尚未完成的單次定位飛行請求，確保視角絕不被拉回
  map.on("dragstart", () => {
    state.mapFlyToken++;
    state.pendingFlyOnGpsFix = false;
  });

  L.control.zoom({ position: "topleft" }).addTo(map);
  L.control.layers(
    {
      "🗺️ 標準街道地圖 (OSM)": osmJapanLayer,
      "🧭 清爽旅遊地圖 (Voyager)": cartoVoyagerLayer,
      "🛰️ 衛星影像地圖 (Esri)": esriSatelliteLayer
    },
    null,
    { position: "topleft" }
  ).addTo(map);

  const markersLayer = L.layerGroup().addTo(map);
  const routeLineLayer = L.layerGroup().addTo(map);
  const distanceLineLayer = L.layerGroup().addTo(map);

  const markerByPlaceId = new Map();
  let userMarker = null;
  let userAccuracyCircle = null;

  // ==================== Utility Functions ====================
  function escapeHtml(str) {
    if (str == null) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Haversine 球面直線距離計算（單位：公尺）
  function calcDistanceMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  function formatDistance(meters) {
    if (meters == null || isNaN(meters)) return "無法計算";
    if (meters < 25) {
      return `約 ${Math.round(meters)} 公尺（館內／緊鄰）`;
    }
    if (meters < 1000) {
      return `約 ${Math.round(meters)} 公尺`;
    }
    if (meters < 50000) {
      return `約 ${(meters / 1000).toFixed(2)} 公里`;
    }
    return `約 ${Math.round(meters / 1000).toLocaleString()} 公里`;
  }

  function formatWalkEstimate(meters) {
    if (meters == null || isNaN(meters)) return "";
    if (meters < 25) return "位於飯店原建築或隔壁連通";
    if (meters <= 2500) {
      const mins = Math.max(1, Math.round(meters / 75));
      return `直線預估步行約 ${mins} 分鐘`;
    }
    const driveMins = Math.max(3, Math.round(meters / 550));
    return `距離較遠（預估車程約 ${driveMins} 分鐘）`;
  }

  function formatTimeHHMMSS(date) {
    if (!date) return "--:--:--";
    return date.toTimeString().slice(0, 8);
  }

  // 取得指定 IANA 時區（Asia/Tokyo 或 Asia/Taipei）之精確年月日與 24 小時制時間欄位
  function getZonedDateParts(dateObj, timeZone) {
    const d = dateObj || new Date();
    try {
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
      });
      const map = {};
      fmt.formatToParts(d).forEach((p) => {
        if (p.type !== "literal") map[p.type] = p.value;
      });
      if (map.year && map.month && map.day) {
        const hh = map.hour === "24" ? "00" : map.hour || "00";
        return {
          year: map.year,
          month: map.month,
          day: map.day,
          hour: hh,
          minute: map.minute || "00",
          second: map.second || "00",
          ms: String(d.getMilliseconds()).padStart(3, "0")
        };
      }
    } catch (_) {
      // fallback to device clock if Intl timeZone unavailable
    }
    return {
      year: String(d.getFullYear()),
      month: String(d.getMonth() + 1).padStart(2, "0"),
      day: String(d.getDate()).padStart(2, "0"),
      hour: String(d.getHours()).padStart(2, "0"),
      minute: String(d.getMinutes()).padStart(2, "0"),
      second: String(d.getSeconds()).padStart(2, "0"),
      ms: String(d.getMilliseconds()).padStart(3, "0")
    };
  }

  // 取得目前行程當地日期與時間（支援 ?datetime=YYYY-MM-DDTHH:mm 精確時間模擬與 ?date=YYYY-MM-DD 日期預覽）
  function getCurrentDateContext() {
    try {
      const params = new URLSearchParams(window.location.search);
      const dtOverride = params.get("datetime");
      const dtPattern = new RegExp("^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2})$");
      const dtMatch = dtOverride ? dtOverride.trim().match(dtPattern) : null;
      if (dtMatch) {
        const y = Number(dtMatch[1]);
        const mo = Number(dtMatch[2]);
        const d = Number(dtMatch[3]);
        const hh = Number(dtMatch[4]);
        const mm = Number(dtMatch[5]);
        const simDt = new Date(y, mo - 1, d, hh, mm, 0, 0);
        if (
          !isNaN(simDt.getTime()) &&
          simDt.getFullYear() === y &&
          simDt.getMonth() === mo - 1 &&
          simDt.getDate() === d
        ) {
          return {
            now: simDt,
            isoDate: `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}`,
            isSimulated: true,
            isDateOnlySim: false
          };
        }
      }

      const override = params.get("date");
      if (override && /^\d{4}-\d{2}-\d{2}$/.test(override)) {
        const parts = override.split("-").map(Number);
        const now = new Date();
        const simDate = new Date(
          parts[0],
          parts[1] - 1,
          parts[2],
          now.getHours(),
          now.getMinutes(),
          now.getSeconds(),
          now.getMilliseconds()
        );
        if (
          !isNaN(simDate.getTime()) &&
          simDate.getFullYear() === parts[0] &&
          simDate.getMonth() === parts[1] - 1 &&
          simDate.getDate() === parts[2]
        ) {
          return { now: simDate, isoDate: override, isSimulated: true, isDateOnlySim: true };
        }
      }
    } catch (_) {
      // ignore URLSearchParams error
    }
    const now = new Date();
    const jst = getZonedDateParts(now, "Asia/Tokyo");
    return {
      now,
      isoDate: `${jst.year}-${jst.month}-${jst.day}`,
      isSimulated: false,
      isDateOnlySim: false
    };
  }

  // 產生點選當下台灣時區（Asia/Taipei）24 小時制時間戳的官方行程說明會連結 (?YYYYMMDDHHmmssfff)，僅於密碼解鎖後取得基底網址
  function buildOfficialLionTravelUrl(dateObj, baseUrl) {
    const cleanBase = String(
      baseUrl ||
        (state.leaderUnlockedData && state.leaderUnlockedData.officialMeetBaseUrl) ||
        ""
    ).trim();
    if (!cleanBase) return "";
    const tpe = getZonedDateParts(dateObj || new Date(), "Asia/Taipei");
    return `${cleanBase}?${tpe.year}${tpe.month}${tpe.day}${tpe.hour}${tpe.minute}${tpe.second}${tpe.ms}`;
  }

  function getGoogleFlightStatusUrl(flight) {
    const q = `${flight.flightCode} 航班狀態`;
    return `https://www.google.com/search?q=${encodeURIComponent(q)}&hl=zh-TW`;
  }

  // 來回航班通用「起飛前 12 小時 ～ 降落後 12 小時」五階段智慧追蹤排程：
  // - 起飛前 12h ～ 起飛前 5h  ：適度追蹤（前端每 20 分鐘／後端每 30 分鐘）
  // - 起飛前 5h  ～ 起飛前 2h  ：密集追蹤（前端每 5 分鐘／後端每 15 分鐘）
  // - 起飛前 2h  ～ 降落後 1h  ：即時追蹤（前端每 1 分鐘／後端每 5 分鐘）
  // - 降落後 1h  ～ 降落後 3h  ：密集追蹤（前端每 5 分鐘／後端每 15 分鐘）
  // - 降落後 3h  ～ 降落後 12h ：適度追蹤（前端每 20 分鐘／後端每 30 分鐘）
  // 若航班延誤，有效降落時間（effectiveArrMs）自動隨最新預計降落時間順延，避免錯失延誤資訊。
  function evaluateFlightTrackingSchedule(flight, dateCtxInput) {
    const ctx =
      dateCtxInput && typeof dateCtxInput === "object" && dateCtxInput.now instanceof Date
        ? dateCtxInput
        : getCurrentDateContext();
    const depMs = flight && flight.depIso ? new Date(flight.depIso).getTime() : NaN;
    const schedArrMs = flight && flight.arrIso ? new Date(flight.arrIso).getTime() : NaN;
    if (isNaN(depMs) || isNaN(schedArrMs)) {
      return {
        active: false,
        tier: "idle",
        tierRank: 9,
        label: "",
        tierSummary: "",
        frontendIntervalMs: null,
        backendIntervalMin: null
      };
    }

    const live = flight && state.liveFlightData ? state.liveFlightData[flight.id] : null;
    const effectiveArrMs =
      live && live.hasLiveOfficial && typeof live.estArrUtcMs === "number" && live.estArrUtcMs > schedArrMs
        ? live.estArrUtcMs
        : schedArrMs;

    const nowMs = ctx.now.getTime();
    const startModerateMs = depMs - 12 * 3600000;
    const startIntensiveMs = depMs - 5 * 3600000;
    const startRealtimeMs = depMs - 2 * 3600000;
    const endRealtimeMs = effectiveArrMs + 1 * 3600000;
    const endIntensiveMs = effectiveArrMs + 3 * 3600000;
    const endModerateMs = effectiveArrMs + 12 * 3600000;

    if (nowMs >= startRealtimeMs && nowMs <= endRealtimeMs) {
      return {
        active: true,
        tier: "realtime",
        tierRank: 1,
        label: "即時追蹤",
        tierSummary: "🔴 即時追蹤（起飛前2h～降落後1h｜每 1 分鐘更新）",
        frontendIntervalMs: 60 * 1000,
        backendIntervalMin: 5
      };
    }
    if (nowMs >= startIntensiveMs && nowMs < startRealtimeMs) {
      return {
        active: true,
        tier: "intensive",
        tierRank: 2,
        label: "起飛前密集追蹤",
        tierSummary: "🟠 密集追蹤（起飛前5~2h｜每 5 分鐘更新）",
        frontendIntervalMs: 5 * 60 * 1000,
        backendIntervalMin: 15
      };
    }
    if (nowMs > endRealtimeMs && nowMs <= endIntensiveMs) {
      return {
        active: true,
        tier: "intensive",
        tierRank: 2,
        label: "降落後密集追蹤",
        tierSummary: "🟠 密集追蹤（降落後1~3h｜每 5 分鐘更新）",
        frontendIntervalMs: 5 * 60 * 1000,
        backendIntervalMin: 15
      };
    }
    if (nowMs >= startModerateMs && nowMs < startIntensiveMs) {
      return {
        active: true,
        tier: "moderate",
        tierRank: 3,
        label: "起飛前適度追蹤",
        tierSummary: "🔵 適度追蹤（起飛前12~5h｜每 20 分鐘更新）",
        frontendIntervalMs: 20 * 60 * 1000,
        backendIntervalMin: 30
      };
    }
    if (nowMs > endIntensiveMs && nowMs <= endModerateMs) {
      return {
        active: true,
        tier: "moderate",
        tierRank: 3,
        label: "降落後適度追蹤",
        tierSummary: "🔵 適度追蹤（降落後3~12h｜每 20 分鐘更新）",
        frontendIntervalMs: 20 * 60 * 1000,
        backendIntervalMin: 30
      };
    }

    // 若使用者以 ?date=YYYY-MM-DD 單純指定航班日預覽（未指定小時），確保任何時段測試都能預覽看板
    if (ctx.isDateOnlySim && ctx.isoDate === flight.flightDate) {
      return {
        active: true,
        tier: "moderate",
        tierRank: 3,
        label: "日期預覽",
        tierSummary: "🧪 日期預覽模式（每 20 分鐘更新）",
        frontendIntervalMs: 20 * 60 * 1000,
        backendIntervalMin: 30
      };
    }

    const isBefore = nowMs < startModerateMs;
    const minsUntilStart = isBefore ? Math.max(1, Math.round((startModerateMs - nowMs) / 60000)) : 0;
    return {
      active: false,
      tier: isBefore ? "standby" : "completed",
      tierRank: 9,
      label: isBefore ? "待命（起飛前12h啟動）" : "已結束追蹤",
      tierSummary: isBefore
        ? `⏳ 將於起飛前 12 小時自動啟動適度追蹤（距啟動約 ${Math.floor(
            minsUntilStart / 60
          )} 小時 ${minsUntilStart % 60} 分）`
        : "✅ 已超過降落後 12 小時追蹤期，背景自動輪詢已停止",
      frontendIntervalMs: null,
      backendIntervalMin: null
    };
  }

  function getFlightWindowStatus(flight, isoDateOrCtx) {
    if (isoDateOrCtx && typeof isoDateOrCtx === "object" && isoDateOrCtx.now instanceof Date) {
      return evaluateFlightTrackingSchedule(flight, isoDateOrCtx);
    }
    return evaluateFlightTrackingSchedule(flight, getCurrentDateContext());
  }

  // 根據當下時間與表定起降時間推算航班時程階段提示
  function describeFlightSchedulePhase(flight, nowDate) {
    const dep = new Date(flight.depIso);
    const arr = new Date(flight.arrIso);
    if (isNaN(dep.getTime()) || isNaN(arr.getTime())) {
      return "請點擊下方 Google 即時航班狀態查看最新起降與登機門資訊";
    }
    const diffToDepMin = Math.round((dep.getTime() - nowDate.getTime()) / 60000);
    const diffToArrMin = Math.round((arr.getTime() - nowDate.getTime()) / 60000);

    if (diffToDepMin > 180) {
      const hrs = Math.floor(diffToDepMin / 60);
      const mins = diffToDepMin % 60;
      return `🕒 距離表定起飛約 ${hrs} 小時 ${mins} 分｜點擊 Google 即時查詢準點與航廈動態`;
    }
    if (diffToDepMin > 0) {
      return `🟡 即將起飛／報到登機時段（距表定起飛約 ${diffToDepMin} 分鐘）｜請以 Google 即時航班狀態確認最新登機門`;
    }
    if (diffToArrMin >= -15) {
      return `✈️ 表定飛行時段中（預計 ${flight.arrTime} 抵達 ${flight.arrAirportCode}）｜可由 Google 查看即時預計抵達時間`;
    }
    return `🛬 已過表定抵達時間（${flight.arrTime}）｜可由 Google 即時航班狀態確認實際降落與航廈資訊`;
  }

  // 三模式檢視切換：itinerary（全行程）｜split（圖＋行程）｜map（全地圖）
  function setWorkspaceViewMode(mode) {
    const validMode = mode === "itinerary" || mode === "map" ? mode : "split";
    state.viewMode = validMode;
    state.menuHidden = validMode === "map";

    const ws = document.getElementById("mainWorkspace");
    const headerMapBtn = document.getElementById("toggleMenuHeaderBtn");
    const headerItinBtn = document.getElementById("toggleFullItineraryHeaderBtn");
    const mapBtn = document.getElementById("toggleMenuMapBtn");

    if (ws) {
      ws.classList.toggle("mode-itinerary", validMode === "itinerary");
      ws.classList.toggle("mode-split", validMode === "split");
      ws.classList.toggle("mode-map", validMode === "map");
      ws.classList.toggle("menu-hidden", validMode === "map");
      if (validMode !== "split") {
        ws.classList.remove("map-expanded");
      }
    }

    if (headerMapBtn) {
      headerMapBtn.classList.toggle("active-toggle", validMode === "map");
      headerMapBtn.textContent = validMode === "map" ? "🧭 圖＋行程" : "🗺️ 純顯示地圖";
    }
    if (headerItinBtn) {
      headerItinBtn.classList.toggle("active-toggle", validMode === "itinerary");
      headerItinBtn.textContent = validMode === "itinerary" ? "🧭 圖＋行程" : "📖 全行程";
    }
    if (mapBtn) {
      mapBtn.classList.toggle("menu-open-cta", validMode === "map");
      mapBtn.textContent = validMode === "map" ? "📋 打開行程選單" : "◀ 隱藏選單（純地圖）";
    }

    document.querySelectorAll("[data-view-mode]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-view-mode") === validMode);
    });

    if (validMode !== "itinerary") {
      map.invalidateSize();
      setTimeout(() => map.invalidateSize(), 80);
      setTimeout(() => map.invalidateSize(), 260);
    }
  }

  function setMenuHidden(hidden) {
    setWorkspaceViewMode(hidden ? "map" : "split");
  }

  function updateMobileFilterSummaryLabel() {
    const labelEl = document.getElementById("mobileFilterSummaryLabel");
    if (!labelEl) return;
    if (!state.mobileFiltersCollapsed) {
      labelEl.textContent = "📅 選擇每日行程（飯店・景點・超商）";
      return;
    }
    const dayPart =
      state.selectedDay === "all"
        ? `全部 ${DATA.days.length} 天`
        : `Day ${state.selectedDay}`;
    const catMap = {
      all: "全部類別",
      hotel: "飯店",
      spot: "景點",
      store: "超商超市",
      airport: "機場"
    };
    labelEl.textContent = `📅 ${dayPart}・${catMap[state.selectedCategory] || "全部"}`;
  }

  function setMobileFiltersCollapsed(collapsed) {
    state.mobileFiltersCollapsed = Boolean(collapsed);
    const sec = document.getElementById("sidebarControlsSection");
    const btn = document.getElementById("toggleFiltersMobileBtn");
    if (sec) sec.classList.toggle("filters-collapsed", state.mobileFiltersCollapsed);
    if (btn) {
      btn.textContent = state.mobileFiltersCollapsed ? "▼ 展開篩選" : "▲ 收合篩選";
    }
    updateMobileFilterSummaryLabel();
  }

  function getGoogleMapsUrl(place, travelMode) {
    if (travelMode) {
      return `https://www.google.com/maps/dir/?api=1&destination=${place.lat},${place.lng}&travelmode=${travelMode}`;
    }
    return `https://www.google.com/maps/search/?api=1&query=${place.lat},${place.lng}`;
  }

  function getCategoryMeta(cat) {
    switch (cat) {
      case "airport":
        return { icon: "✈️", label: "機場", badgeClass: "badge-airport", zoom: 14 };
      case "hotel":
        return { icon: "🏨", label: "住宿飯店", badgeClass: "badge-hotel", zoom: 16 };
      case "spot":
        return { icon: "📍", label: "行程景點", badgeClass: "badge-spot", zoom: 15 };
      case "cvs":
        return { icon: "🏪", label: "便利超商", badgeClass: "badge-cvs", zoom: 17 };
      case "supermarket":
        return { icon: "🛒", label: "大型超市", badgeClass: "badge-supermarket", zoom: 16 };
      default:
        return { icon: "📌", label: "地點", badgeClass: "badge-day", zoom: 15 };
    }
  }

  function matchesCategoryFilter(place, filterCat) {
    if (filterCat === "all") return true;
    if (filterCat === "store") {
      return place.category === "cvs" || place.category === "supermarket";
    }
    return place.category === filterCat;
  }

  function matchesDayFilter(place, filterDay) {
    if (filterDay === "all") return true;
    return Array.isArray(place.days) && place.days.includes(Number(filterDay));
  }

  function getFilteredPlaces() {
    return DATA.places.filter(
      (p) => matchesDayFilter(p, state.selectedDay) && matchesCategoryFilter(p, state.selectedCategory)
    );
  }

  function getPairedHotel(place) {
    if (place.hotelId && placeById.has(place.hotelId)) {
      return placeById.get(place.hotelId);
    }
    // fallback: find nearest hotel
    let nearest = null;
    let minDist = Infinity;
    DATA.places.forEach((p) => {
      if (p.category === "hotel") {
        const d = calcDistanceMeters(place.lat, place.lng, p.lat, p.lng);
        if (d < minDist) {
          minDist = d;
          nearest = p;
        }
      }
    });
    return nearest;
  }

  // ==================== Marker & Popup Creation ====================
  function createPlaceIcon(place) {
    const meta = getCategoryMeta(place.category);
    let shortTag = "";
    if (place.category === "hotel") {
      shortTag = `D${place.primaryDay} 飯店`;
    } else if (place.category === "spot" && place.seq) {
      shortTag = place.seq.replace("Day ", "D");
    } else if (place.category === "airport") {
      shortTag = place.code;
    } else if (place.category === "cvs" || place.category === "supermarket") {
      shortTag = place.brand || meta.label;
    }

    const labelHtml = shortTag ? `<span class="pin-label-tag">${escapeHtml(shortTag)}</span>` : "";

    return L.divIcon({
      className: "custom-pin-wrapper",
      html: `
        <div style="position:relative;display:flex;justify-content:center;">
          ${labelHtml}
          <div class="map-pin ${place.category}">
            <span class="map-pin-inner">${meta.icon}</span>
          </div>
        </div>
      `,
      iconSize: [38, 44],
      iconAnchor: [19, 38],
      popupAnchor: [0, -38]
    });
  }

  function buildPopupHtml(place) {
    const meta = getCategoryMeta(place.category);
    const dayBadge = `Day ${place.days.join(" / Day ")}`;

    if (place.category === "spot") {
      return `
        <div>
          <span class="badge ${meta.badgeClass}">${meta.icon} ${escapeHtml(place.seq || meta.label)}</span>
          <span class="badge badge-day">${escapeHtml(place.tag || dayBadge)}</span>
          <div class="popup-title">${escapeHtml(place.name)}</div>
          <div style="font-size:11.5px;color:#64748b;">📍 ${escapeHtml(place.region || "")}</div>
          <div id="popup-weather-slot">${buildPopupWeatherHtml(place)}</div>
          <div class="popup-section">
            <strong>📖 景點介紹：</strong><br/>
            ${escapeHtml(place.intro)}
          </div>
          <a class="popup-nav-link" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
            🗺️ 開啟 Google Maps 查看位置
          </a>
        </div>
      `;
    }

    if (place.category === "hotel") {
      const tagsHtml = (place.facilityTags || [])
        .map((t) => `<span class="popup-fac-tag">${escapeHtml(t)}</span>`)
        .join("");
      return `
        <div>
          <span class="badge ${meta.badgeClass}">${meta.icon} Day ${place.primaryDay} 住宿飯店</span>
          ${place.isOnsen ? `<span class="badge badge-onsen">♨️ 溫泉飯店</span>` : ""}
          <div class="popup-title">${escapeHtml(place.name)}</div>
          <div style="font-size:12px;color:#475569;font-weight:600;">${escapeHtml(place.zhName || "")}</div>
          <div id="popup-weather-slot">${buildPopupWeatherHtml(place)}</div>
          <div class="popup-section">
            <strong>🛎️ 飯店主要設施：</strong>
            <div class="popup-facilities-tags">${tagsHtml}</div>
          </div>
          <div style="font-size:11.5px;color:#92400e;margin-top:6px;">
            🛒 ${escapeHtml(place.shoppingTip || "")}
          </div>
          <a class="popup-nav-link" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
            🗺️ Google Maps 導航至飯店
          </a>
        </div>
      `;
    }

    if (place.category === "cvs" || place.category === "supermarket") {
      const hotel = getPairedHotel(place);
      const walkSummary = getHotelToStoreRouteDisplay(place, hotel);
      const userSummary = getUserToStoreRouteDisplay(place);

      return `
        <div>
          <span class="badge ${meta.badgeClass}">${meta.icon} ${escapeHtml(place.brand || meta.label)}</span>
          <span class="badge badge-day">Day ${place.primaryDay} 周邊</span>
          <div class="popup-title">${escapeHtml(place.name)}</div>
          <div style="font-size:11.5px;color:#15803d;font-weight:600;">🕒 ${escapeHtml(place.hours || "")}</div>
          <div class="popup-section">
            <div class="popup-dist-item">
              <span>🏨 飯店步行路線<br/><small style="color:#64748b;">${escapeHtml(hotel ? hotel.zhName || hotel.name : "")}</small></span>
              <strong id="popup-live-hotel-route" style="text-align:right;color:#1d4ed8;">
                ${escapeHtml(walkSummary.walkTimeText)}<br/>
                <span style="font-size:11px;color:#475569;">${escapeHtml(walkSummary.routeDistText)}</span>
              </strong>
            </div>
            <hr style="border:none;border-top:1px dashed #cbd5e1;margin:5px 0;"/>
            <div class="popup-dist-item">
              <span>📍 目前位置前往</span>
              <strong id="popup-live-user-dist" style="text-align:right;">${userSummary.popupHtml}</strong>
            </div>
          </div>
          <a class="popup-nav-link" href="${getGoogleMapsUrl(place, "walking")}" target="_blank" rel="noopener">
            🚶 Google Maps 步行路線導航
          </a>
        </div>
      `;
    }

    // Airport
    return `
      <div>
        <span class="badge ${meta.badgeClass}">${meta.icon} 機場 (${escapeHtml(place.code)})</span>
        <div class="popup-title">${escapeHtml(place.name)}</div>
        <div style="font-size:11.5px;color:#4338ca;font-weight:600;">${escapeHtml(place.flightNote || "")}</div>
        <div class="popup-section">${escapeHtml(place.intro || "")}</div>
        <a class="popup-nav-link" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
          🗺️ 開啟 Google Maps
        </a>
      </div>
    `;
  }

  function initMarkers() {
    DATA.places.forEach((place) => {
      const marker = L.marker([place.lat, place.lng], {
        icon: createPlaceIcon(place),
        title: place.name
      });

      marker.bindPopup(() => buildPopupHtml(place), {
        maxWidth: 310,
        autoPanPadding: [30, 30]
      });

      marker.on("click", () => {
        selectPlace(place.id, { fly: false, fromMarker: true });
      });

      markerByPlaceId.set(place.id, marker);
    });
  }

  function refreshMapMarkers() {
    markersLayer.clearLayers();
    routeLineLayer.clearLayers();

    const visiblePlaces = state.syncMapFilter ? getFilteredPlaces() : DATA.places;
    visiblePlaces.forEach((p) => {
      const m = markerByPlaceId.get(p.id);
      if (m) markersLayer.addLayer(m);
    });

    // Always keep selected place marker visible if one is active
    if (state.selectedPlaceId && markerByPlaceId.has(state.selectedPlaceId)) {
      const selMarker = markerByPlaceId.get(state.selectedPlaceId);
      if (!markersLayer.hasLayer(selMarker)) {
        markersLayer.addLayer(selMarker);
      }
    }

    // Draw subtle day route polyline when a specific day is selected
    if (state.selectedDay !== "all") {
      const dayNum = Number(state.selectedDay);
      const totalDaysCount = DATA.days.length || 1;
      const routePoints = [];
      const destAirports = DATA.places.filter(
        (p) => p.category === "airport" && isDestinationItineraryPlace(p)
      );
      const primaryDestAirport = destAirports[0] || null;

      if (dayNum > 1) {
        const prevHotel = DATA.places.find(
          (p) => p.category === "hotel" && p.primaryDay === dayNum - 1 && isDestinationItineraryPlace(p)
        );
        if (prevHotel) routePoints.push([prevHotel.lat, prevHotel.lng]);
      } else if (primaryDestAirport) {
        routePoints.push([primaryDestAirport.lat, primaryDestAirport.lng]);
      }

      DATA.places
        .filter((p) => p.category === "spot" && p.primaryDay === dayNum && isDestinationItineraryPlace(p))
        .forEach((s) => routePoints.push([s.lat, s.lng]));

      const tonightHotel = DATA.places.find(
        (p) => p.category === "hotel" && p.primaryDay === dayNum && isDestinationItineraryPlace(p)
      );
      if (tonightHotel) {
        routePoints.push([tonightHotel.lat, tonightHotel.lng]);
      } else if (dayNum === totalDaysCount && primaryDestAirport) {
        routePoints.push([primaryDestAirport.lat, primaryDestAirport.lng]);
      }

      if (routePoints.length >= 2) {
        L.polyline(routePoints, {
          color: "#2563eb",
          weight: 3,
          opacity: 0.55,
          dashArray: "7, 7"
        }).addTo(routeLineLayer);
      }
    }
  }

  function getDestinationPlacesPool(sourceList) {
    const base = Array.isArray(sourceList) ? sourceList : DATA.places;
    const destOnly = base.filter(isDestinationItineraryPlace);
    return destOnly.length > 0 ? destOnly : base;
  }

  function fitPlacesBoundsOnMap(rawList) {
    state.mapFlyToken++;
    state.pendingFlyOnGpsFix = false;
    const list =
      Array.isArray(rawList) && rawList.length > 0
        ? rawList
        : getDestinationPlacesPool(DATA.places);
    if (list.length === 0) return;

    if (list.length === 1) {
      map.flyTo([list[0].lat, list[0].lng], 15, { duration: 0.8 });
      return;
    }

    const bounds = L.latLngBounds(list.map((p) => [p.lat, p.lng]));
    map.flyToBounds(bounds, { padding: [42, 42], maxZoom: 15, duration: 0.85 });
  }

  function fitVisibleJapanBounds() {
    const source = state.syncMapFilter ? getFilteredPlaces() : DATA.places;
    fitPlacesBoundsOnMap(getDestinationPlacesPool(source));
  }

  // 選擇日期行程全覽：維持目前所選天數，切換類別至「全部」並縮放呈現該日完整行程
  function showSelectedDateOverview() {
    state.selectedCategory = "all";
    state.selectedPlaceId = null;
    distanceLineLayer.clearLayers();
    map.closePopup();
    const scrollBody = document.getElementById("sidebarScrollBody");
    if (scrollBody) scrollBody.scrollTop = 0;

    renderDetailCard(null);
    renderQuickJumpOptions();
    renderCategoryCounts();
    updateMobileFilterSummaryLabel();
    if (state.userLocation) scheduleNearbyVisibleUserStoreRoutes();
    renderPlacesList();
    refreshWeatherUIInDOM();
    refreshMapMarkers();

    const dayPlaces = DATA.places.filter((p) => matchesDayFilter(p, state.selectedDay));
    fitPlacesBoundsOnMap(getDestinationPlacesPool(dayPlaces));
  }

  // 全行程總覽：切換至「全部行程 N天總覽」＋「全部」並縮放呈現目的地完整行程
  function showFullJapanTripOverview() {
    state.selectedDay = "all";
    state.selectedCategory = "all";
    state.selectedPlaceId = null;
    distanceLineLayer.clearLayers();
    map.closePopup();
    const scrollBody = document.getElementById("sidebarScrollBody");
    if (scrollBody) scrollBody.scrollTop = 0;

    renderDetailCard(null);
    renderDayTabs();
    renderDaySummary();
    renderQuickJumpOptions();
    renderCategoryCounts();
    updateMobileFilterSummaryLabel();
    if (state.userLocation) scheduleNearbyVisibleUserStoreRoutes();
    renderPlacesList();
    refreshWeatherUIInDOM();
    refreshMapMarkers();

    const allTab = document.querySelector('.day-tab[data-day="all"]');
    if (allTab) {
      allTab.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
    }

    fitPlacesBoundsOnMap(getDestinationPlacesPool(DATA.places));
  }

  // ==================== Pedestrian Map Walking Route Engine (No Straight Lines) ====================
  function isValidRouteCoordPair(pt) {
    return (
      Array.isArray(pt) &&
      pt.length >= 2 &&
      typeof pt[0] === "number" &&
      typeof pt[1] === "number" &&
      Number.isFinite(pt[0]) &&
      Number.isFinite(pt[1]) &&
      pt[0] >= -90 &&
      pt[0] <= 90 &&
      pt[1] >= -180 &&
      pt[1] <= 180
    );
  }

  function isValidCachedRouteEntry(entry) {
    if (!entry || typeof entry !== "object") return false;
    if (
      typeof entry.distanceMeters !== "number" ||
      !Number.isFinite(entry.distanceMeters) ||
      entry.distanceMeters < 0 ||
      entry.distanceMeters > 200000
    ) {
      return false;
    }
    if (
      typeof entry.durationSeconds !== "number" ||
      !Number.isFinite(entry.durationSeconds) ||
      entry.durationSeconds < 0 ||
      entry.durationSeconds > 86400
    ) {
      return false;
    }
    if (entry.isIndoor === true) {
      return Array.isArray(entry.coords) ? entry.coords.every(isValidRouteCoordPair) : true;
    }
    return (
      Array.isArray(entry.coords) &&
      entry.coords.length >= 2 &&
      entry.coords.every(isValidRouteCoordPair)
    );
  }

  function loadCachedWalkRoutes() {
    try {
      const raw = localStorage.getItem(WALK_ROUTE_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;

      let sourceMap = parsed;
      if (parsed.version === 2 && parsed.routes && typeof parsed.routes === "object") {
        if (
          typeof parsed.savedAt === "number" &&
          Date.now() - parsed.savedAt > HOTEL_ROUTE_CACHE_TTL_MS
        ) {
          localStorage.removeItem(WALK_ROUTE_STORAGE_KEY);
          return;
        }
        sourceMap = parsed.routes;
      }

      const validRoutes = {};
      Object.keys(sourceMap).forEach((k) => {
        if (isValidCachedRouteEntry(sourceMap[k])) {
          validRoutes[k] = sourceMap[k];
        }
      });
      state.hotelStoreRoutes = validRoutes;
    } catch (_) {
      // ignore localStorage read errors
    }
  }

  function saveCachedWalkRoutes() {
    try {
      localStorage.setItem(
        WALK_ROUTE_STORAGE_KEY,
        JSON.stringify({
          version: 2,
          savedAt: Date.now(),
          routes: state.hotelStoreRoutes
        })
      );
    } catch (_) {
      // ignore quota / private mode errors
    }
  }

  function decodeValhallaPolyline6(str) {
    let index = 0;
    let lat = 0;
    let lng = 0;
    const coordinates = [];
    const factor = 1e6;

    while (index < str.length) {
      let b;
      let shift = 0;
      let result = 0;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const dlat = result & 1 ? ~(result >> 1) : result >> 1;
      lat += dlat;

      shift = 0;
      result = 0;
      do {
        b = str.charCodeAt(index++) - 63;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const dlng = result & 1 ? ~(result >> 1) : result >> 1;
      lng += dlng;

      coordinates.push([lat / factor, lng / factor]);
    }
    return coordinates;
  }

  async function fetchPedestrianMapRoute(fromLat, fromLng, toLat, toLng) {
    const surfaceCheckMeters = calcDistanceMeters(fromLat, fromLng, toLat, toLng);
    // 室內／同棟直通不需發送外部網路請求，直接回傳不佔用節流時槽
    if (surfaceCheckMeters < 18) {
      return {
        isIndoor: true,
        distanceMeters: Math.max(5, Math.round(surfaceCheckMeters)),
        durationSeconds: 45,
        coords: []
      };
    }

    // 全域統一節流閘門：確保飯店預抓、目前位置佇列、手動重試與斷線重連之間皆至少間隔 900ms，絕不併發衝擊公開路由伺服器
    const elapsedSinceLastNet = Date.now() - state.lastGlobalRouteNetworkAt;
    if (state.lastGlobalRouteNetworkAt > 0 && elapsedSinceLastNet < GLOBAL_ROUTE_MIN_INTERVAL_MS) {
      await new Promise((resolve) =>
        setTimeout(resolve, GLOBAL_ROUTE_MIN_INTERVAL_MS - elapsedSinceLastNet)
      );
    }

    try {
      // 1. 優先使用 OpenStreetMap 官方社群行人專用路徑引擎 (OSRM routed-foot)
      try {
        const osrmUrl =
          `https://routing.openstreetmap.de/routed-foot/route/v1/foot/` +
          `${fromLng.toFixed(6)},${fromLat.toFixed(6)};${toLng.toFixed(6)},${toLat.toFixed(6)}` +
          `?overview=full&geometries=geojson&steps=false`;
        const resp = await fetchWithTimeout(osrmUrl, {}, 6500);
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.code === "Ok" && Array.isArray(data.routes) && data.routes[0]) {
            const r = data.routes[0];
            const coords =
              r.geometry && Array.isArray(r.geometry.coordinates)
                ? r.geometry.coordinates.map((pt) => [pt[1], pt[0]])
                : [];
            if (coords.length >= 2) {
              return {
                isIndoor: false,
                distanceMeters: Math.round(r.distance),
                durationSeconds: Math.round(r.duration),
                coords
              };
            }
          }
        }
      } catch (_) {
        // fallback to Valhalla pedestrian router
      }

      // 2. 備援：Valhalla OpenStreetMap 行人坡度路徑引擎 (costing: pedestrian)
      try {
        const payload = {
          locations: [
            { lat: fromLat, lon: fromLng },
            { lat: toLat, lon: toLng }
          ],
          costing: "pedestrian",
          units: "kilometers"
        };
        const valhallaUrl = `https://valhalla1.openstreetmap.de/route?json=${encodeURIComponent(
          JSON.stringify(payload)
        )}`;
        const resp = await fetchWithTimeout(valhallaUrl, {}, 7000);
        if (resp.ok) {
          const data = await resp.json();
          if (data && data.trip && data.trip.summary && Array.isArray(data.trip.legs) && data.trip.legs[0]) {
            const coords = decodeValhallaPolyline6(data.trip.legs[0].shape || "");
            if (coords.length >= 2) {
              return {
                isIndoor: false,
                distanceMeters: Math.round(data.trip.summary.length * 1000),
                durationSeconds: Math.round(data.trip.summary.time),
                coords
              };
            }
          }
        }
      } catch (_) {
        // both routing servers unreachable
      }

      return null;
    } finally {
      state.lastGlobalRouteNetworkAt = Date.now();
    }
  }

  function formatRouteWalkMinutes(durationSeconds, isIndoor) {
    if (isIndoor) return "步行約 1 分鐘內（館內直達）";
    if (durationSeconds == null || isNaN(durationSeconds)) return "計算步行時間中...";
    const mins = Math.max(1, Math.round(durationSeconds / 60));
    if (mins >= 60) {
      const h = Math.floor(mins / 60);
      const m = mins % 60;
      return `步行約 ${h} 小時 ${m} 分鐘`;
    }
    return `步行約 ${mins} 分鐘`;
  }

  function formatMapRouteDistance(meters, isIndoor) {
    if (isIndoor) return `館內 1F 直通（約 ${meters} 公尺）`;
    if (meters == null || isNaN(meters)) return "規劃地圖路徑中...";
    if (meters < 1000) return `地圖路徑 約 ${Math.round(meters)} 公尺`;
    return `地圖路徑 約 ${(meters / 1000).toFixed(2)} 公里`;
  }

  function isUnwalkableMountainStore(place) {
    return /不建議步行|無法步行|需開車/.test(String(place.walkBadge || "") + String(place.note || ""));
  }

  function getHotelToStoreRouteKey(hotel, store) {
    return `${hotel.id}__${store.id}`;
  }

  // 僅當使用者實際移動超過 50 公尺時才更新步行路線起點錨點，避免原地 GPS 微幅漂移每 60 秒重複請求 API
  function resolveUserRouteAnchor(userLoc) {
    if (!userLoc) return null;
    if (
      !state.userRouteAnchor ||
      calcDistanceMeters(
        userLoc.lat,
        userLoc.lng,
        state.userRouteAnchor.lat,
        state.userRouteAnchor.lng
      ) >= USER_ROUTE_RECALC_MOVE_METERS
    ) {
      state.userRouteAnchor = {
        lat: userLoc.lat,
        lng: userLoc.lng
      };
    }
    return state.userRouteAnchor;
  }

  function getUserToStoreRouteKey(userLoc, store) {
    const anchor = resolveUserRouteAnchor(userLoc) || userLoc;
    return `${anchor.lat.toFixed(4)},${anchor.lng.toFixed(4)}__${store.id}`;
  }

  function getValidCachedUserRoute(uKey) {
    const entry = state.userStoreRoutes[uKey];
    if (!entry) return null;
    if (
      !isValidCachedRouteEntry(entry) ||
      (entry.cachedAt && Date.now() - entry.cachedAt > USER_ROUTE_CACHE_TTL_MS)
    ) {
      delete state.userStoreRoutes[uKey];
      return null;
    }
    return entry;
  }

  const pendingHotelRouteKeys = new Set();
  const failedHotelRouteMeta = new Map(); // key -> { failedAt, attempts, waitMs, coolingDown, timerId }
  const pendingUserRouteKeys = new Set();
  const failedUserRouteMeta = new Map();  // key -> { failedAt, attempts, waitMs, coolingDown, timerId }
  const globalRouteQueue = [];            // 全域單一優先節流佇列（飯店路線＋目前位置路線＋手動重試共用）
  const globalRouteTaskByKey = new Map(); // taskKey -> task
  let globalRouteTaskSeq = 0;

  function sortGlobalRouteQueue() {
    globalRouteQueue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
  }

  function countQueuedUserRouteTasks() {
    let count = 0;
    for (let i = 0; i < globalRouteQueue.length; i++) {
      if (globalRouteQueue[i].kind === "user") count++;
    }
    return count;
  }

  function pruneStaleQueuedUserRouteTasks(keepStoreIdSet) {
    for (let i = globalRouteQueue.length - 1; i >= 0; i--) {
      const t = globalRouteQueue[i];
      if (t.kind === "user" && !t.started && !t.forceRetry && !keepStoreIdSet.has(t.storeId)) {
        globalRouteQueue.splice(i, 1);
        globalRouteTaskByKey.delete(t.taskKey);
        t.resolve(null);
      }
    }
  }

  async function drainGlobalRouteQueue() {
    if (state.globalRouteQueueRunning) return;
    state.globalRouteQueueRunning = true;
    try {
      while (globalRouteQueue.length > 0) {
        sortGlobalRouteQueue();
        const task = globalRouteQueue.shift();
        if (!task) continue;
        task.started = true;
        let result = null;
        try {
          result = await task.execute(task);
        } catch (_) {
          result = null;
        } finally {
          globalRouteTaskByKey.delete(task.taskKey);
          task.resolve(result);
        }
      }
    } finally {
      state.globalRouteQueueRunning = false;
    }
  }

  function enqueueGlobalPedestrianRouteTask({ taskKey, kind, storeId, priority, forceRetry, execute }) {
    const existing = globalRouteTaskByKey.get(taskKey);
    if (existing) {
      if (!existing.started) {
        if (priority < existing.priority) existing.priority = priority;
        if (forceRetry) existing.forceRetry = true;
        sortGlobalRouteQueue();
      }
      return existing.promise;
    }

    let resolvePromise;
    const promise = new Promise((res) => {
      resolvePromise = res;
    });
    const task = {
      taskKey,
      kind,
      storeId,
      priority,
      seq: ++globalRouteTaskSeq,
      forceRetry: Boolean(forceRetry),
      started: false,
      promise,
      resolve: resolvePromise,
      execute
    };
    globalRouteTaskByKey.set(taskKey, task);
    globalRouteQueue.push(task);
    sortGlobalRouteQueue();
    drainGlobalRouteQueue();
    return promise;
  }

  function getRouteBackoffMs(attempts) {
    const idx = Math.min(Math.max(0, (attempts || 1) - 1), ROUTE_RETRY_BACKOFF_MS.length - 1);
    return ROUTE_RETRY_BACKOFF_MS[idx];
  }

  function isRouteFailureCoolingDown(metaMap, key) {
    const meta = metaMap.get(key);
    if (!meta || !meta.coolingDown) return false;
    const waitMs = meta.waitMs || getRouteBackoffMs(meta.attempts);
    if (Date.now() - meta.failedAt < waitMs) {
      return true;
    }
    if (meta.timerId) {
      clearTimeout(meta.timerId);
      meta.timerId = null;
    }
    // 冷卻期結束：僅解除 coolingDown 並保留 attempts 計數，使連續失敗時退避間隔正確依 30s -> 60s -> 120s 遞增
    meta.coolingDown = false;
    return false;
  }

  function clearSingleRouteFailure(metaMap, key) {
    const meta = metaMap.get(key);
    if (meta && meta.timerId) clearTimeout(meta.timerId);
    metaMap.delete(key);
  }

  function clearAllRouteFailures(metaMap) {
    metaMap.forEach((meta) => {
      if (meta && meta.timerId) clearTimeout(meta.timerId);
    });
    metaMap.clear();
  }

  function recordRouteFailureWithAutoRetry(metaMap, key, onAutoRetry) {
    const prev = metaMap.get(key);
    if (prev && prev.timerId) clearTimeout(prev.timerId);
    const attempts = (prev && typeof prev.attempts === "number" ? prev.attempts : 0) + 1;
    const waitMs = getRouteBackoffMs(attempts);
    const entry = {
      failedAt: Date.now(),
      attempts,
      waitMs,
      coolingDown: true,
      timerId: null
    };
    entry.timerId = setTimeout(() => {
      const current = metaMap.get(key);
      if (current === entry) {
        current.coolingDown = false;
        current.timerId = null;
      }
      if (typeof onAutoRetry === "function") {
        onAutoRetry();
      }
    }, waitMs);
    metaMap.set(key, entry);
  }

  function isStoreCurrentlyRelevantInUI(storeId) {
    if (state.selectedPlaceId === storeId) return true;
    return Boolean(
      document.querySelector(`[data-store-hotel-tag="${storeId}"], [data-live-store-id="${storeId}"], [data-hotel-near-store="${storeId}"]`)
    );
  }

  function getHotelToStoreRouteDisplay(store, hotel) {
    if (!hotel) {
      return {
        ready: false,
        walkTimeText: "無對應飯店",
        routeDistText: "--",
        isWarn: false,
        route: null
      };
    }
    const key = getHotelToStoreRouteKey(hotel, store);
    const route = state.hotelStoreRoutes[key] || null;
    const isWarn = isUnwalkableMountainStore(store);

    if (!route) {
      if (isRouteFailureCoolingDown(failedHotelRouteMeta, key)) {
        const meta = failedHotelRouteMeta.get(key);
        const retrySec = meta ? Math.max(5, Math.ceil((meta.waitMs - (Date.now() - meta.failedAt)) / 1000)) : 30;
        const straightMeters = calcDistanceMeters(hotel.lat, hotel.lng, store.lat, store.lng);
        return {
          ready: true,
          isFallback: true,
          walkTimeText: store.walkBadge
            ? `🚶 ${store.walkBadge}`
            : `📏 ${formatWalkEstimate(straightMeters)}`,
          routeDistText: `直線參考 ${formatDistance(straightMeters)}（路徑忙碌，約 ${retrySec}s 後自動重試）`,
          isWarn,
          route: null
        };
      }
      return {
        ready: false,
        walkTimeText: "🚶 規劃地圖路線中...",
        routeDistText: "依道路計算中...",
        isWarn,
        route: null
      };
    }

    return {
      ready: true,
      walkTimeText: `🚶 ${formatRouteWalkMinutes(route.durationSeconds, route.isIndoor)}`,
      routeDistText: formatMapRouteDistance(route.distanceMeters, route.isIndoor),
      isWarn,
      route
    };
  }

  function getUserToStoreRouteDisplay(store) {
    if (!state.userLocation) {
      return {
        isFallback: false,
        valueText: "尚未取得定位",
        subHtml: "請點擊上方「定位中」或「📍 定位我的位置」計算距離",
        miniTagText: "📍 距目前 待定位",
        popupHtml: `<span style="color:#d97706;">尚未取得定位</span>`
      };
    }

    const roughMeters = calcDistanceMeters(
      store.lat,
      store.lng,
      state.userLocation.lat,
      state.userLocation.lng
    );

    // 僅於目前位置 2.5 公里步行可達範圍內才排入行人路由佇列，避免遠距或跨區產生過多無效 API 請求
    if (roughMeters > USER_WALK_ROUTE_MAX_METERS) {
      const farText = formatDistance(roughMeters);
      const farNote =
        roughMeters > 50000
          ? "目前位於跨區／海外（進入當地 2.5km 步行範圍內將自動依道路規劃步行時間）"
          : `${escapeHtml(formatWalkEstimate(roughMeters))}（進入 2.5km 步行範圍內將自動規劃街道步行路線）`;
      return {
        isFallback: false,
        valueText: farText,
        subHtml: `${farNote}<br/>⏱️ ${formatTimeHHMMSS(
          state.userLocation.updatedAt
        )} 更新（每60秒自動更新）`,
        miniTagText: `📍 距目前 ${farText}`,
        popupHtml: `${escapeHtml(farText)}<br/><span style="font-size:10.5px;color:#64748b;">(${
          roughMeters > 50000 ? "跨區遠距" : escapeHtml(formatWalkEstimate(roughMeters))
        }｜${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新)</span>`
      };
    }

    const uKey = getUserToStoreRouteKey(state.userLocation, store);
    const uRoute = getValidCachedUserRoute(uKey);
    if (!uRoute) {
      const roughText = formatDistance(roughMeters);
      const roughWalk = formatWalkEstimate(roughMeters);

      if (isRouteFailureCoolingDown(failedUserRouteMeta, uKey)) {
        const meta = failedUserRouteMeta.get(uKey);
        const retrySec = meta ? Math.max(5, Math.ceil((meta.waitMs - (Date.now() - meta.failedAt)) / 1000)) : 30;
        return {
          isFallback: true,
          valueText: roughText,
          subHtml: `${escapeHtml(roughWalk)}（路徑忙碌，先顯示直線參考，約 ${retrySec}s 後自動重試）<br/>⏱️ ${formatTimeHHMMSS(
            state.userLocation.updatedAt
          )} 更新`,
          miniTagText: `📍 距目前 ${roughText}`,
          popupHtml: `${escapeHtml(roughText)}<br/><span style="font-size:10.5px;color:#64748b;">(${escapeHtml(
            roughWalk
          )}｜${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新)</span>`
        };
      }

      // 不在渲染函式內直接併發打 API，改交由全域統一優先節流佇列（每秒最多 1 筆），等待期間先顯示直線預估避免空白
      if (state.selectedPlaceId === store.id || countQueuedUserRouteTasks() < USER_ROUTE_NEARBY_BATCH_LIMIT) {
        enqueueUserStoreRoute(store.id, state.selectedPlaceId === store.id);
      }
      const isActivelyFetching = pendingUserRouteKeys.has(uKey) || state.selectedPlaceId === store.id;
      return {
        isFallback: false,
        valueText: isActivelyFetching ? "規劃步行路線中..." : roughText,
        subHtml: `正在依地圖道路規劃步行路線（${escapeHtml(roughWalk)}）...`,
        miniTagText: isActivelyFetching ? "📍 規劃步行路線中..." : `📍 距目前 ${roughText}`,
        popupHtml: `<span style="color:#0284c7;">規劃地圖步行路徑中（${escapeHtml(roughText)}）...</span>`
      };
    }

    const wTime = formatRouteWalkMinutes(uRoute.durationSeconds, uRoute.isIndoor);
    const rDist = formatMapRouteDistance(uRoute.distanceMeters, uRoute.isIndoor);
    return {
      isFallback: false,
      valueText: `🚶 ${wTime}`,
      subHtml: `<strong>${escapeHtml(rDist)}</strong><br/>⏱️ ${formatTimeHHMMSS(
        state.userLocation.updatedAt
      )} 更新（位移滿50m自動重算）`,
      miniTagText: `📍 目前${wTime} (${rDist.replace("地圖路徑 ", "")})`,
      popupHtml: `🚶 ${escapeHtml(wTime)}<br/><span style="font-size:10.5px;color:#64748b;">(${escapeHtml(
        rDist
      )}｜${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新)</span>`
    };
  }

  function ensureHotelToStoreRoute(store, forceRetry = false, priorityOverride = null) {
    const hotel = getPairedHotel(store);
    if (!hotel) return Promise.resolve(null);
    const key = getHotelToStoreRouteKey(hotel, store);
    if (!forceRetry && state.hotelStoreRoutes[key]) {
      return Promise.resolve(state.hotelStoreRoutes[key]);
    }
    if (!forceRetry && isRouteFailureCoolingDown(failedHotelRouteMeta, key)) {
      return Promise.resolve(null);
    }
    if (forceRetry) {
      clearSingleRouteFailure(failedHotelRouteMeta, key);
      refreshStoreRoutesUIInDOM(store.id);
    }

    const priority =
      typeof priorityOverride === "number"
        ? priorityOverride
        : forceRetry
        ? 0
        : state.selectedPlaceId === store.id
        ? 1
        : 2;

    return enqueueGlobalPedestrianRouteTask({
      taskKey: `hotel:${key}`,
      kind: "hotel",
      storeId: store.id,
      priority,
      forceRetry,
      execute: async (task) => {
        if (!task.forceRetry && state.hotelStoreRoutes[key]) {
          return state.hotelStoreRoutes[key];
        }
        if (!task.forceRetry && isRouteFailureCoolingDown(failedHotelRouteMeta, key)) {
          return null;
        }
        pendingHotelRouteKeys.add(key);
        if (task.forceRetry) {
          clearSingleRouteFailure(failedHotelRouteMeta, key);
          refreshStoreRoutesUIInDOM(store.id);
        }
        try {
          const route = await fetchPedestrianMapRoute(hotel.lat, hotel.lng, store.lat, store.lng);
          if (route) {
            clearSingleRouteFailure(failedHotelRouteMeta, key);
            state.hotelStoreRoutes[key] = route;
            saveCachedWalkRoutes();
          } else {
            recordRouteFailureWithAutoRetry(failedHotelRouteMeta, key, () => {
              if (isStoreCurrentlyRelevantInUI(store.id)) {
                ensureHotelToStoreRoute(store, false, state.selectedPlaceId === store.id ? 1 : 2);
              }
            });
          }
          refreshStoreRoutesUIInDOM(store.id);
          return route;
        } finally {
          pendingHotelRouteKeys.delete(key);
        }
      }
    });
  }

  function ensureUserToStoreRoute(store, forceRetry = false, priorityOverride = null) {
    if (!state.userLocation) return Promise.resolve(null);
    const roughMetersNow = calcDistanceMeters(
      store.lat,
      store.lng,
      state.userLocation.lat,
      state.userLocation.lng
    );
    if (roughMetersNow > USER_WALK_ROUTE_MAX_METERS) return Promise.resolve(null);

    const initialKey = getUserToStoreRouteKey(state.userLocation, store);
    const initialCached = getValidCachedUserRoute(initialKey);
    if (!forceRetry && initialCached) return Promise.resolve(initialCached);
    if (!forceRetry && isRouteFailureCoolingDown(failedUserRouteMeta, initialKey)) {
      return Promise.resolve(null);
    }
    if (forceRetry) {
      clearSingleRouteFailure(failedUserRouteMeta, initialKey);
      refreshStoreRoutesUIInDOM(store.id);
    }

    const priority =
      typeof priorityOverride === "number"
        ? priorityOverride
        : forceRetry
        ? 0
        : state.selectedPlaceId === store.id
        ? 1
        : 2;

    return enqueueGlobalPedestrianRouteTask({
      taskKey: `user:${store.id}`,
      kind: "user",
      storeId: store.id,
      priority,
      forceRetry,
      execute: async (task) => {
        if (!state.userLocation) return null;
        const roughMeters = calcDistanceMeters(
          store.lat,
          store.lng,
          state.userLocation.lat,
          state.userLocation.lng
        );
        if (roughMeters > USER_WALK_ROUTE_MAX_METERS) return null;

        const anchor = resolveUserRouteAnchor(state.userLocation) || state.userLocation;
        const key = getUserToStoreRouteKey(state.userLocation, store);
        const cached = getValidCachedUserRoute(key);
        if (!task.forceRetry && cached) return cached;
        if (!task.forceRetry && isRouteFailureCoolingDown(failedUserRouteMeta, key)) return null;

        pendingUserRouteKeys.add(key);
        if (task.forceRetry) {
          clearSingleRouteFailure(failedUserRouteMeta, key);
          refreshStoreRoutesUIInDOM(store.id);
        }
        try {
          const route = await fetchPedestrianMapRoute(
            anchor.lat,
            anchor.lng,
            store.lat,
            store.lng
          );
          if (route) {
            clearSingleRouteFailure(failedUserRouteMeta, key);
            const existingKeys = Object.keys(state.userStoreRoutes);
            if (existingKeys.length >= USER_ROUTE_CACHE_MAX_ENTRIES) {
              delete state.userStoreRoutes[existingKeys[0]];
            }
            state.userStoreRoutes[key] = {
              ...route,
              cachedAt: Date.now()
            };
          } else {
            recordRouteFailureWithAutoRetry(failedUserRouteMeta, key, () => {
              if (state.userLocation && isStoreCurrentlyRelevantInUI(store.id)) {
                enqueueUserStoreRoute(store.id, state.selectedPlaceId === store.id);
              }
            });
          }
          refreshStoreRoutesUIInDOM(store.id);
          return route;
        } finally {
          pendingUserRouteKeys.delete(key);
        }
      }
    });
  }

  // 委派至全域統一優先節流佇列（Priority 0: 手動重試 / 1: 目前選取門市 / 2: 鄰近可見門市 / 3: 背景飯店預載）
  function enqueueUserStoreRoute(storeId, highPriority = false) {
    if (!storeId || !state.userLocation) return Promise.resolve(null);
    const store = placeById.get(storeId);
    if (!store) return Promise.resolve(null);
    return ensureUserToStoreRoute(store, false, highPriority ? 1 : 2);
  }

  function scheduleNearbyVisibleUserStoreRoutes() {
    if (!state.userLocation) return;
    resolveUserRouteAnchor(state.userLocation);

    const nearbyVisible = getFilteredPlaces()
      .filter((p) => p.category === "cvs" || p.category === "supermarket")
      .map((p) => ({
        store: p,
        dist: calcDistanceMeters(p.lat, p.lng, state.userLocation.lat, state.userLocation.lng)
      }))
      .filter((item) => item.dist <= USER_WALK_ROUTE_MAX_METERS)
      .sort((a, b) => a.dist - b.dist)
      .slice(0, USER_ROUTE_NEARBY_BATCH_LIMIT);

    const keepIds = new Set(nearbyVisible.map((item) => item.store.id));
    if (state.selectedPlaceId) {
      const sel = placeById.get(state.selectedPlaceId);
      if (sel && (sel.category === "cvs" || sel.category === "supermarket")) {
        keepIds.add(sel.id);
      }
    }

    // 移除已不在目前篩選視野中的未啟動舊佇列項目，再依「目前選取優先 ➔ 距離由近到遠」排入全域佇列
    pruneStaleQueuedUserRouteTasks(keepIds);

    if (state.selectedPlaceId) {
      const sel = placeById.get(state.selectedPlaceId);
      if (sel && (sel.category === "cvs" || sel.category === "supermarket")) {
        enqueueUserStoreRoute(sel.id, true);
      }
    }
    nearbyVisible.forEach(({ store }) => {
      enqueueUserStoreRoute(store.id, false);
    });
  }

  function refreshStoreRoutesUIInDOM(updatedStoreId) {
    // 1. 更新清單內該超商／超市的步行時間與路徑距離標籤
    const store = placeById.get(updatedStoreId);
    if (store) {
      const hotel = getPairedHotel(store);
      const hDisp = getHotelToStoreRouteDisplay(store, hotel);
      const uDisp = getUserToStoreRouteDisplay(store);

      document.querySelectorAll(`[data-store-hotel-tag="${store.id}"]`).forEach((el) => {
        el.textContent = `🏨 飯店${hDisp.walkTimeText.replace("🚶 ", "")}｜${hDisp.routeDistText.replace("地圖路徑 ", "")}`;
      });
      document.querySelectorAll(`[data-live-store-id="${store.id}"]`).forEach((el) => {
        el.textContent = uDisp.miniTagText;
      });
      document.querySelectorAll(`[data-hotel-near-store="${store.id}"]`).forEach((el) => {
        el.textContent = `${hDisp.walkTimeText.replace("🚶 ", "")}（${hDisp.routeDistText.replace("地圖路徑 ", "")}）➔`;
      });
    }

    // 2. 若目前正點選該超商／超市，即時更新詳細資訊卡、地圖彈窗與地圖上的真實街道折線
    if (state.selectedPlaceId === updatedStoreId && store) {
      const hotel = getPairedHotel(store);
      const hDisp = getHotelToStoreRouteDisplay(store, hotel);
      const uDisp = getUserToStoreRouteDisplay(store);

      const hTimeEl = document.getElementById("detail-hotel-walk-time");
      const hDistEl = document.getElementById("detail-hotel-route-dist");
      if (hTimeEl) hTimeEl.textContent = hDisp.walkTimeText;
      if (hDistEl) hDistEl.textContent = hDisp.routeDistText;

      const uValEl = document.getElementById("detail-live-user-val");
      const uSubEl = document.getElementById("detail-live-user-sub");
      if (uValEl && uSubEl) {
        uValEl.textContent = uDisp.valueText;
        uSubEl.innerHTML = uDisp.subHtml;
      }

      const popupHotelEl = document.getElementById("popup-live-hotel-route");
      if (popupHotelEl) {
        popupHotelEl.innerHTML = `${escapeHtml(hDisp.walkTimeText)}<br/><span style="font-size:11px;color:#475569;">${escapeHtml(
          hDisp.routeDistText
        )}</span>`;
      }
      const popupUserEl = document.getElementById("popup-live-user-dist");
      if (popupUserEl) {
        popupUserEl.innerHTML = uDisp.popupHtml;
      }

      const shouldShowRetryBtn = Boolean(hDisp.isFallback || uDisp.isFallback);
      const retryBtnEl = document.getElementById("retryWalkRouteBtn");
      const hasRetryBtn = Boolean(retryBtnEl);
      const manualRetryBusy = Boolean(retryBtnEl && retryBtnEl.disabled);
      if (!manualRetryBusy && shouldShowRetryBtn !== hasRetryBtn) {
        renderDetailCard(store);
      }

      renderActualWalkingPolylines(store);
    }
  }

  // 在地圖上繪製真實街道步行路線折線（絕不使用兩點直線！）
  function renderActualWalkingPolylines(place) {
    distanceLineLayer.clearLayers();
    if (!place || (place.category !== "cvs" && place.category !== "supermarket")) {
      return;
    }

    const hotel = getPairedHotel(place);
    if (hotel) {
      // 確保對應飯店標記同時顯示於地圖上方便對照起終點
      const hotelMarker = markerByPlaceId.get(hotel.id);
      if (hotelMarker && !markersLayer.hasLayer(hotelMarker)) {
        markersLayer.addLayer(hotelMarker);
      }

      const key = getHotelToStoreRouteKey(hotel, place);
      const hRoute = state.hotelStoreRoutes[key];
      if (hRoute && Array.isArray(hRoute.coords) && hRoute.coords.length >= 2) {
        // 白色外框底線 + 寶藍色街道步行虛線
        L.polyline(hRoute.coords, {
          color: "#ffffff",
          weight: 8,
          opacity: 0.92,
          lineCap: "round",
          lineJoin: "round"
        }).addTo(distanceLineLayer);

        const walkPoly = L.polyline(hRoute.coords, {
          color: "#1d4ed8",
          weight: 4.5,
          opacity: 0.95,
          dashArray: "8, 8",
          lineCap: "round",
          lineJoin: "round"
        }).addTo(distanceLineLayer);

        const wTime = formatRouteWalkMinutes(hRoute.durationSeconds, hRoute.isIndoor);
        const rDist = formatMapRouteDistance(hRoute.distanceMeters, hRoute.isIndoor);
        walkPoly.bindTooltip(`🏨 飯店步行路線：${wTime}（${rDist}）`, { sticky: true });
      }
    }

    // 若使用者在當地（2.5km 內）且已取得真實街道步行路徑，繪製天藍色目前位置步行路線（絕不畫直線）
    if (state.userLocation) {
      const uKey = getUserToStoreRouteKey(state.userLocation, place);
      const uRoute = getValidCachedUserRoute(uKey);
      if (uRoute && Array.isArray(uRoute.coords) && uRoute.coords.length >= 2) {
        L.polyline(uRoute.coords, {
          color: "#ffffff",
          weight: 7,
          opacity: 0.9,
          lineCap: "round",
          lineJoin: "round"
        }).addTo(distanceLineLayer);

        const userPoly = L.polyline(uRoute.coords, {
          color: "#0284c7",
          weight: 4,
          opacity: 0.95,
          dashArray: "5, 7",
          lineCap: "round",
          lineJoin: "round"
        }).addTo(distanceLineLayer);

        const uwTime = formatRouteWalkMinutes(uRoute.durationSeconds, uRoute.isIndoor);
        const urDist = formatMapRouteDistance(uRoute.distanceMeters, uRoute.isIndoor);
        userPoly.bindTooltip(`📍 目前位置步行路線：${uwTime}（${urDist}）`, { sticky: true });
      }
    }
  }

  function drawStoreDistanceLines(place) {
    distanceLineLayer.clearLayers();
    if (!place || (place.category !== "cvs" && place.category !== "supermarket")) {
      return;
    }

    // 先繪製目前已快取的真實街道步行折線，若尚未快取則立即向地圖路徑引擎請求後自動補繪
    renderActualWalkingPolylines(place);
    ensureHotelToStoreRoute(place);
    if (state.userLocation) {
      enqueueUserStoreRoute(place.id, true);
    }
  }

  // 背景溫和預先載入各飯店至周邊超商／超市的真實街道步行路線（統一排入全域最低優先序 Priority 3，與目前位置佇列共用 900ms 節流器）
  function startGentleStoreRoutesPrefetch() {
    const stores = DATA.places.filter((p) => p.category === "cvs" || p.category === "supermarket");
    for (let i = 0; i < stores.length; i++) {
      const store = stores[i];
      const hotel = getPairedHotel(store);
      if (!hotel) continue;
      const key = getHotelToStoreRouteKey(hotel, store);
      if (state.hotelStoreRoutes[key]) continue;
      ensureHotelToStoreRoute(store, false, 3);
    }
  }

  // ==================== UI Rendering ====================
  function renderDayTabs() {
    const container = document.getElementById("dayTabs");
    const totalDays = DATA.days.length;
    let html = `
      <button type="button" class="day-tab ${state.selectedDay === "all" ? "active" : ""}" data-day="all">
        <span>全部行程</span>
        <span class="tab-sub">${totalDays}天總覽</span>
      </button>
    `;

    DATA.days.forEach((d) => {
      const active = Number(state.selectedDay) === d.day ? "active" : "";
      const isToday = state.todayTripDay === d.day;
      const todayBadge = isToday ? `<span class="today-pill">今日</span>` : "";
      html += `
        <button type="button" class="day-tab ${active}" data-day="${d.day}">
          <span>Day ${d.day}${todayBadge}</span>
          <span class="tab-sub">${escapeHtml(d.date)}</span>
        </button>
      `;
    });

    container.innerHTML = html;
    container.querySelectorAll(".day-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.getAttribute("data-day");
        state.selectedDay = val === "all" ? "all" : Number(val);
        const scrollBody = document.getElementById("sidebarScrollBody");
        if (scrollBody) scrollBody.scrollTop = 0;
        renderDayTabs();
        renderDaySummary();
        renderQuickJumpOptions();
        renderCategoryCounts();
        updateMobileFilterSummaryLabel();
        if (state.userLocation) scheduleNearbyVisibleUserStoreRoutes();
        renderPlacesList();
        refreshWeatherUIInDOM();
        refreshMapMarkers();
        fitVisibleJapanBounds();
      });
    });
  }

  function getCompactSpotTitle(rawName) {
    return String(rawName || "")
      .replace(/（[^）]*）/g, "")
      .replace(/\([^)]*\)/g, "")
      .trim();
  }

  function buildDayBannerWeatherOverviewHtml(dayNum) {
    const d = dayByNum.get(dayNum);
    if (!d) return "";

    // 取得當日所有行程景點；若為 Day 1 無觀光景點則顯示當晚成田入住飯店天氣
    let dayTargets = DATA.places.filter(
      (p) => p.category === "spot" && p.primaryDay === dayNum
    );
    let sectionTitle = `🌤️ 當日景點即時天氣（可左右滑動點選）`;

    if (dayTargets.length === 0) {
      dayTargets = DATA.places.filter(
        (p) => p.category === "hotel" && p.primaryDay === dayNum
      );
      sectionTitle = `🌤️ 當日住宿地區即時天氣`;
    }

    if (dayTargets.length === 0) return "";

    const chipsHtml = dayTargets
      .map((spot) => {
        const s = resolvePlaceForecastForDay(spot, dayNum, "spot");
        const prefix = spot.category === "hotel" ? "🏨" : "📍";
        const shortName = getCompactSpotTitle(spot.name);
        const hasWeatherRecord = Boolean(state.weatherByPlaceId[spot.id]);
        if (!s || s.tMin == null || s.tMax == null) {
          const emptyMsg = hasWeatherRecord ? "預報未提供" : "載入中...";
          return `
            <button type="button" class="day-weather-chip" data-banner-jump="${spot.id}">
              <span class="day-weather-spot-name">${prefix} ${escapeHtml(shortName)}</span>
              <span class="day-weather-spot-stats" style="color:#64748b;">${emptyMsg}</span>
            </button>
          `;
        }
          const snowChipHtml =
            s.snowDepthCm != null && s.snowDepthCm > 0
              ? `<span style="color:#312e81;">❄️${s.snowDepthCm}cm</span>`
              : "";
          const refChipTag = !s.isTripDateForecast
            ? `<span style="color:#b45309;">(參考${escapeHtml(s.refShortDate)})</span>`
            : "";
          return `
          <button type="button" class="day-weather-chip" data-banner-jump="${spot.id}" title="${escapeHtml(spot.name)}｜點選跳往地圖位置">
            <span class="day-weather-spot-name">${prefix} ${escapeHtml(shortName)}</span>
            <span class="day-weather-spot-stats">
              ${refChipTag}
              <span>${s.wmo.icon}</span>
              <span>${s.tMin}°~${s.tMax}°C</span>
              <span style="color:#0284c7;">💧${escapeHtml(formatPopText(s.pop))}</span>
              ${snowChipHtml}
            </span>
          </button>
        `;
      })
      .join("");

    const timeTag = state.weatherFetchedAt
      ? `${formatTimeHHMMSS(state.weatherFetchedAt)} 更新`
      : "更新中";

    return `
      <div class="day-weather-overview">
        <div class="day-weather-overview-head">
          <span>${escapeHtml(sectionTitle)}</span>
          <span style="display:inline-flex;align-items:center;gap:5px;">
            <span style="font-size:10px;font-weight:600;color:#64748b;">${timeTag}</span>
            <button type="button" class="weather-refresh-btn" data-refresh-weather="1">🔄</button>
          </span>
        </div>
        <div class="day-weather-chips">${chipsHtml}</div>
      </div>
    `;
  }

  function bindDaySummaryWeatherActions(weatherSlotEl) {
    if (!weatherSlotEl) return;
    weatherSlotEl.querySelectorAll("[data-banner-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.getAttribute("data-banner-jump");
        if (pid) selectPlace(pid, { fly: true });
      });
    });
    bindWeatherCardActions(weatherSlotEl, null);
  }

  function bindDaySummaryToggleAction(bannerEl) {
    if (!bannerEl) return;
    const toggleBtn = bannerEl.querySelector("#toggleDaySummaryBtn");
    if (toggleBtn) {
      toggleBtn.addEventListener("click", () => {
        state.daySummaryCollapsed = !state.daySummaryCollapsed;
        renderDaySummary();
      });
    }
  }

  function renderDaySummary() {
    const banner = document.getElementById("daySummaryBanner");
    if (state.selectedDay === "all") {
      banner.classList.add("hidden");
      return;
    }
    const d = dayByNum.get(Number(state.selectedDay));
    if (!d) {
      banner.classList.add("hidden");
      return;
    }

    banner.classList.remove("hidden");

    if (state.daySummaryCollapsed) {
      banner.innerHTML = `
        <div class="day-summary-toprow">
          <div class="day-summary-title">📅 Day ${d.day}｜${escapeHtml(d.date)}：${escapeHtml(d.shortTitle)}</div>
          <button type="button" class="day-summary-toggle-btn" id="toggleDaySummaryBtn">▼ 餐食＆天氣</button>
        </div>
      `;
      bindDaySummaryToggleAction(banner);
      return;
    }

    banner.innerHTML = `
      <div class="day-summary-toprow">
        <div class="day-summary-title">📅 Day ${d.day}｜${escapeHtml(d.date)}：${escapeHtml(d.shortTitle)}</div>
        <button type="button" class="day-summary-toggle-btn" id="toggleDaySummaryBtn">▲ 收合</button>
      </div>
      <div class="day-summary-meals">
        🍱 <strong>早：</strong>${escapeHtml(d.meals.breakfast)} ｜
        <strong>午：</strong>${escapeHtml(d.meals.lunch)} ｜
        <strong>晚：</strong>${escapeHtml(d.meals.dinner)}
      </div>
      <div id="dayBannerWeatherSlot">${buildDayBannerWeatherOverviewHtml(d.day)}</div>
    `;
    bindDaySummaryToggleAction(banner);
    bindDaySummaryWeatherActions(banner.querySelector("#dayBannerWeatherSlot"));
  }

  function renderQuickJumpOptions() {
    const select = document.getElementById("quickJumpSelect");
    let html = `<option value="">🎯 快速選擇每天的飯店／景點／超商（點選直接跳轉地圖）...</option>`;

    const daysToRender =
      state.selectedDay === "all"
        ? DATA.days
        : DATA.days.filter((d) => d.day === Number(state.selectedDay));

    const lastDayNum = DATA.days.length || 8;
    daysToRender.forEach((d) => {
      const dayItems = DATA.places.filter((p) => {
        if (state.selectedDay !== "all") return p.days.includes(d.day);
        if (p.category === "airport") return p.days.includes(d.day) || d.day === 1 || d.day === lastDayNum;
        return p.primaryDay === d.day;
      });

      // Order: Airport/Spots/Hotel/Stores
      const orderWeight = { airport: 1, spot: 2, hotel: 3, supermarket: 4, cvs: 5 };
      dayItems.sort((a, b) => (orderWeight[a.category] || 9) - (orderWeight[b.category] || 9));

      if (dayItems.length > 0) {
        html += `<optgroup label="Day ${d.day}｜${escapeHtml(d.date)} ${escapeHtml(d.shortTitle)}">`;
        dayItems.forEach((item) => {
          const meta = getCategoryMeta(item.category);
          const selected = state.selectedPlaceId === item.id ? "selected" : "";
          const prefix =
            item.category === "hotel"
              ? `${meta.icon} [住宿飯店] `
              : item.category === "spot"
              ? `${meta.icon} [${item.seq || "景點"}] `
              : `${meta.icon} [${meta.label}] `;
          html += `<option value="${item.id}" ${selected}>${escapeHtml(prefix + item.name)}</option>`;
        });
        html += `</optgroup>`;
      }
    });

    select.innerHTML = html;
  }

  function renderCategoryCounts() {
    const dayFiltered = DATA.places.filter((p) => matchesDayFilter(p, state.selectedDay));
    const counts = {
      all: dayFiltered.length,
      hotel: dayFiltered.filter((p) => p.category === "hotel").length,
      spot: dayFiltered.filter((p) => p.category === "spot").length,
      store: dayFiltered.filter((p) => p.category === "cvs" || p.category === "supermarket").length,
      airport: dayFiltered.filter((p) => p.category === "airport").length
    };

    const defs = [
      { key: "all", label: `全部 (${counts.all})` },
      { key: "hotel", label: `🏨 飯店 (${counts.hotel})` },
      { key: "spot", label: `📍 景點 (${counts.spot})` },
      { key: "store", label: `🏪 超商超市 (${counts.store})` },
      { key: "airport", label: `✈️ 機場 (${counts.airport})` }
    ];

    const container = document.getElementById("categoryFilters");
    container.innerHTML = defs
      .map(
        (c) => `
        <button type="button" class="cat-pill ${state.selectedCategory === c.key ? "active" : ""}" data-cat="${c.key}">
          ${escapeHtml(c.label)}
        </button>
      `
      )
      .join("");

    container.querySelectorAll(".cat-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedCategory = btn.getAttribute("data-cat");
        renderCategoryCounts();
        updateMobileFilterSummaryLabel();
        if (state.userLocation) scheduleNearbyVisibleUserStoreRoutes();
        renderPlacesList();
        refreshWeatherUIInDOM();
        refreshMapMarkers();
      });
    });

    document.getElementById("resultCountText").textContent = `共顯示 ${ getFilteredPlaces().length } 個地點`;
  }

  function renderPlacesList() {
    const container = document.getElementById("placesList");
    const filtered = getFilteredPlaces();

    if (filtered.length === 0) {
      container.innerHTML = `
        <div style="text-align:center;padding:30px 16px;color:#64748b;font-size:13px;">
          此篩選條件下沒有符合的地點，請切換其他天數或類別。
        </div>
      `;
      return;
    }

    // Group by Day when viewing all days, or order cleanly within selected day
    const daysOrder =
      state.selectedDay === "all"
        ? DATA.days.map((d) => d.day)
        : [Number(state.selectedDay)];

    const orderWeight = { airport: 1, spot: 2, hotel: 3, supermarket: 4, cvs: 5 };
    let html = "";

    daysOrder.forEach((dayNum) => {
      const dayInfo = dayByNum.get(dayNum);
      const groupItems = filtered.filter((p) => {
        if (state.selectedDay === "all") {
          return p.primaryDay === dayNum;
        }
        return p.days.includes(dayNum);
      });

      if (groupItems.length === 0) return;

      groupItems.sort((a, b) => (orderWeight[a.category] || 9) - (orderWeight[b.category] || 9));

      if (state.selectedDay === "all") {
        html += `
          <div class="day-group-header">
            <span>Day ${dayNum}｜${escapeHtml(dayInfo ? dayInfo.date : "")}</span>
            <span style="font-weight:500;font-size:11px;color:#475569;">${groupItems.length} 個地點</span>
          </div>
        `;
      }

      groupItems.forEach((place) => {
        const meta = getCategoryMeta(place.category);
        const isActive = state.selectedPlaceId === place.id ? "active" : "";

        let subDesc = "";
        let extraBadges = "";

        if (place.category === "hotel") {
          subDesc = `${place.zhName}｜設施：${(place.facilityTags || []).slice(0, 4).join("、")}…`;
          if (place.isOnsen) {
            extraBadges = `<span class="badge badge-onsen">♨️ 溫泉</span>`;
          }
        } else if (place.category === "spot") {
          subDesc = place.intro;
          extraBadges = `<span class="badge badge-day">${escapeHtml(place.seq || `Day ${place.primaryDay}`)}</span>`;
        } else if (place.category === "airport") {
          subDesc = place.flightNote || place.intro;
        } else if (place.category === "cvs" || place.category === "supermarket") {
          subDesc = `${place.walkBadge || ""}｜${place.hours || ""}`;
        }

        // Distance & Walking Time mini tags for convenience stores / supermarkets, or Weather mini badge for spots / hotels
        let distTagsHtml = "";
        if (place.category === "cvs" || place.category === "supermarket") {
          const hotel = getPairedHotel(place);
          const hDisp = getHotelToStoreRouteDisplay(place, hotel);
          const uDisp = getUserToStoreRouteDisplay(place);

          distTagsHtml = `
            <div class="place-card-dist-row">
              <span class="mini-dist-tag" data-store-hotel-tag="${place.id}">
                🏨 飯店${escapeHtml(hDisp.walkTimeText.replace("🚶 ", ""))}｜${escapeHtml(
            hDisp.routeDistText.replace("地圖路徑 ", "")
          )}
              </span>
              <span class="mini-dist-tag gps" data-live-store-id="${place.id}">
                ${escapeHtml(uDisp.miniTagText)}
              </span>
            </div>
          `;
        } else if (place.category === "spot" || place.category === "hotel") {
          distTagsHtml = `
            <div class="place-card-dist-row" data-weather-badge-slot="${place.id}">
              ${buildMiniWeatherBadgeHtml(place)}
            </div>
          `;
        }

        html += `
          <div class="place-card ${isActive}" data-place-id="${place.id}">
            <div class="place-icon-box ${place.category}">${meta.icon}</div>
            <div class="place-card-body">
              <div class="place-card-top">
                <span class="badge ${meta.badgeClass}">${escapeHtml(place.brand || meta.label)}</span>
                ${extraBadges}
                <button type="button" class="place-map-jump-btn" data-focus-map="${place.id}" title="切換至地圖查看此地點位置">
                  🗺️ 地圖
                </button>
              </div>
              <div class="place-card-title">${escapeHtml(place.name)}</div>
              <div class="place-card-desc">${escapeHtml(subDesc)}</div>
              ${distTagsHtml}
            </div>
          </div>
        `;
      });
    });

    container.innerHTML = html;

    container.querySelectorAll("[data-focus-map]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = btn.getAttribute("data-focus-map");
        if (state.viewMode === "itinerary") {
          setWorkspaceViewMode("split");
        }
        selectPlace(id, { fly: true });
      });
    });

    container.querySelectorAll(".place-card").forEach((card) => {
      card.addEventListener("click", () => {
        const id = card.getAttribute("data-place-id");
        selectPlace(id, { fly: state.viewMode !== "itinerary" });
      });
    });
  }

  // ==================== Detail Panel Rendering ====================
  function renderDetailCard(place) {
    const wrapper = document.getElementById("detailCardWrapper");
    if (!place) {
      wrapper.classList.add("hidden");
      wrapper.innerHTML = "";
      return;
    }

    const meta = getCategoryMeta(place.category);
    const dayObj = dayByNum.get(place.primaryDay);
    const dayLabel = dayObj ? `Day ${dayObj.day} (${dayObj.date})` : `Day ${place.primaryDay}`;

    let bodyHtml = "";
    const photoHtml = place.image
      ? `<img class="detail-photo" src="${escapeHtml(place.image)}" alt="${escapeHtml(place.name)}" loading="lazy" />`
      : "";

    // 1. 景點詳細介紹
    if (place.category === "spot") {
      const defaultSubRegion =
        (DATA.tripInfo && DATA.tripInfo.defaultSubRegionName) ||
        (DATA.tripInfo && DATA.tripInfo.destinationRegionName) ||
        "旅遊地區";
      bodyHtml = `
        <div id="detail-weather-slot">${buildDetailWeatherCardHtml(place)}</div>
        ${photoHtml}
        <div class="detail-meta-list">
          <div>📍 <strong>所在地區：</strong>${escapeHtml(place.region || defaultSubRegion)}</div>
          <div>🏷️ <strong>行程安排：</strong>${escapeHtml(place.tag || "景點參觀")}</div>
        </div>
        <div class="detail-intro-box">
          <div style="font-weight:700;color:#be123c;margin-bottom:4px;">📖 景點介紹</div>
          <div>${escapeHtml(place.intro)}</div>
        </div>
        <div class="detail-actions" style="flex-wrap:wrap;">
          <button type="button" class="action-link-btn secondary" data-focus-detail-map="${place.id}">
            🗺️ 在地圖查看位置
          </button>
          <a class="action-link-btn" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
            🧭 Google Maps 導航
          </a>
        </div>
      `;
    }

    // 2. 飯店設施清單與周邊超商（自動彙整 7-Eleven セブン-イレブン、FamilyMart、Lawson 與大型超市）
    else if (place.category === "hotel") {
      const tagsHtml = (place.facilityTags || [])
        .map((t) => `<span class="facility-chip">${escapeHtml(t)}</span>`)
        .join("");

      const groupsHtml = (place.facilities || [])
        .map(
          (g) => `
          <div class="facility-group">
            <div class="facility-group-title">${escapeHtml(g.category)}</div>
            <ul>
              ${g.items.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}
            </ul>
          </div>
        `
        )
        .join("");

      const nearbyStores = DATA.places
        .filter((p) => (p.category === "cvs" || p.category === "supermarket") && p.hotelId === place.id)
        .map((store) => {
          const disp = getHotelToStoreRouteDisplay(store, place);
          const sortMeters = disp.route
            ? disp.route.distanceMeters
            : calcDistanceMeters(place.lat, place.lng, store.lat, store.lng);
          return { store, disp, sortMeters };
        })
        .sort((a, b) => a.sortMeters - b.sortMeters);

      const brandCounts = new Map();
      nearbyStores.forEach(({ store }) => {
        const bName =
          store.category === "supermarket"
            ? `🛒 超市 (${store.brand || "超市"})`
            : `🏪 ${store.brand || "超商"}`;
        brandCounts.set(bName, (brandCounts.get(bName) || 0) + 1);
      });
      const brandSummaryHtml =
        brandCounts.size > 0
          ? `<div class="store-brand-summary">${Array.from(brandCounts.entries())
              .map(
                ([bLabel, cnt]) =>
                  `<span class="store-brand-pill">${escapeHtml(bLabel)} ×${cnt}</span>`
              )
              .join("")}</div>`
          : "";

      const storesHtml =
        nearbyStores.length > 0
          ? `
          <div class="nearby-stores-box">
            <div class="nearby-stores-title">🏪 飯店周邊超商（7-11・FamilyMart・LAWSON）＆超市步行時間：</div>
            ${brandSummaryHtml}
            <div class="nearby-store-btns">
              ${nearbyStores
                .map(({ store, disp }) => {
                  if (!disp.ready) ensureHotelToStoreRoute(store);
                  const rightLabel = disp.ready
                    ? `${disp.walkTimeText.replace("🚶 ", "")}（${disp.routeDistText.replace("地圖路徑 ", "")}）➔`
                    : "計算步行路線中 ➔";
                  return `
                  <button type="button" class="nearby-store-btn ${store.category === "supermarket" ? "market" : ""}" data-jump-store="${store.id}">
                    <span>${store.category === "supermarket" ? "🛒" : "🏪"} ${escapeHtml(store.name)}</span>
                    <span data-hotel-near-store="${store.id}" style="white-space:nowrap;margin-left:6px;">${escapeHtml(rightLabel)}</span>
                  </button>
                `;
                })
                .join("")}
            </div>
          </div>
        `
          : "";

      bodyHtml = `
        <div id="detail-weather-slot">${buildDetailWeatherCardHtml(place)}</div>
        ${photoHtml}
        <div class="detail-meta-list">
          <div>📍 <strong>地址：</strong>${escapeHtml(place.address)}</div>
          <div>📞 <strong>電話：</strong><a href="tel:${escapeHtml(place.tel)}">${escapeHtml(place.tel)}</a></div>
          ${place.onsenNote ? `<div style="color:#dc2626;font-weight:600;">♨️ ${escapeHtml(place.onsenNote)}</div>` : ""}
        </div>

        <div style="font-size:13px;font-weight:700;color:#1e3a8a;margin-top:8px;">🛎️ 飯店館內設施一覽：</div>
        <div class="facility-tags-wrap">${tagsHtml}</div>
        <div class="facility-groups">${groupsHtml}</div>

        <div class="shopping-tip-box">
          <strong>🛍️ 周邊環境與採買建議：</strong><br/>
          ${escapeHtml(place.shoppingTip)}
        </div>
        ${storesHtml}
        <div class="detail-actions" style="flex-wrap:wrap;">
          <button type="button" class="action-link-btn secondary" data-focus-detail-map="${place.id}">
            🗺️ 在地圖查看位置
          </button>
          <a class="action-link-btn" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
            🧭 Google Maps 飯店位置
          </a>
        </div>
      `;
    }

    // 3. 超商＆超市（依真實地圖步行路徑顯示飯店步行時間、道路距離 ＆ 距離目前定位位置）
    else if (place.category === "cvs" || place.category === "supermarket") {
      const hotel = getPairedHotel(place);
      const hDisp = getHotelToStoreRouteDisplay(place, hotel);
      const uDisp = getUserToStoreRouteDisplay(place);

      if (!hDisp.ready) {
        ensureHotelToStoreRoute(place);
      }

      const slopeWarnHtml = hDisp.isWarn
        ? `<div style="color:#b45309;font-weight:700;margin-top:3px;">⚠️ 山區／坡道路段（${escapeHtml(
            place.walkBadge || "不建議夜間步行"
          )}）</div>`
        : "";

      bodyHtml = `
        <div class="distance-grid">
          <div class="distance-box hotel-dist">
            <div class="distance-label">🏨 飯店前往所需步行時間（地圖路徑）</div>
            <div class="distance-value" id="detail-hotel-walk-time">${escapeHtml(hDisp.walkTimeText)}</div>
            <div class="distance-sub">
              <strong id="detail-hotel-route-dist" style="color:#1e40af;">${escapeHtml(hDisp.routeDistText)}</strong><br/>
              起點：${escapeHtml(hotel ? hotel.zhName || hotel.name : "")}
              ${slopeWarnHtml}
            </div>
          </div>

          <div class="distance-box user-dist" id="detail-live-user-box">
            <div class="distance-label">📍 目前定位位置前往</div>
            <div class="distance-value" id="detail-live-user-val">${escapeHtml(uDisp.valueText)}</div>
            <div class="distance-sub" id="detail-live-user-sub">${uDisp.subHtml}</div>
          </div>
        </div>

        <div class="detail-meta-list">
          <div>🕒 <strong>營業時間：</strong>${escapeHtml(place.hours || "請依現場公告為準")}</div>
          <div>📍 <strong>門市地址：</strong>${escapeHtml(place.address || "")}</div>
        </div>

        <div class="shopping-tip-box" style="background:#f0fdf4;border-color:#bbf7d0;color:#14532d;">
          💡 <strong>採買與路線提醒：</strong>${escapeHtml(place.note || "")}
        </div>

        <div class="detail-actions" style="flex-wrap:wrap;">
          <button type="button" class="action-link-btn secondary" data-focus-detail-map="${place.id}">
            🗺️ 在地圖查看路線
          </button>
          <a class="action-link-btn" href="${getGoogleMapsUrl(place, "walking")}" target="_blank" rel="noopener">
            🚶 Google Maps 步行導航
          </a>
          ${
            hotel
              ? `<button type="button" class="action-link-btn secondary" data-jump-hotel="${hotel.id}">🏨 跳回當日飯店</button>`
              : ""
          }
          ${
            hDisp.isFallback || uDisp.isFallback
              ? `<button type="button" class="action-link-btn secondary" id="retryWalkRouteBtn">🔄 重新規劃路線</button>`
              : ""
          }
          ${
            !state.userLocation
              ? `<button type="button" class="action-link-btn secondary" id="detailLocateNowBtn">📍 立即定位</button>`
              : ""
          }
        </div>
      `;
    }

    // 4. 機場資訊
    else if (place.category === "airport") {
      const dateCtx = getCurrentDateContext();
      const activeFlightsForAirport = (DATA.tripInfo.flights || []).filter((f) => {
        const win = getFlightWindowStatus(f, dateCtx.isoDate);
        return win.active && (f.depAirportCode === place.code || f.arrAirportCode === place.code);
      });

      const embeddedBoardsHtml = activeFlightsForAirport
        .map((f) => {
          const win = getFlightWindowStatus(f, dateCtx.isoDate);
          return buildOnScreenFidsBoardHtml(f, win, dateCtx);
        })
        .join("");

      bodyHtml = `
        ${photoHtml}
        <div class="detail-meta-list">
          <div>✈️ <strong>航班與集合資訊：</strong>${escapeHtml(place.flightNote || "")}</div>
          <div>📍 <strong>所在地區：</strong>${escapeHtml(place.region || "")}</div>
        </div>
        ${embeddedBoardsHtml}
        <div class="detail-intro-box" style="border-left-color:#6366f1;">
          <div style="font-weight:700;color:#4338ca;margin-bottom:4px;">✈️ 機場說明</div>
          <div>${escapeHtml(place.intro || "")}</div>
        </div>
        <div class="detail-actions" style="flex-wrap:wrap;">
          <a class="action-link-btn" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
            🗺️ 在 Google Maps 開啟
          </a>
        </div>
      `;
    }

    wrapper.classList.remove("hidden");
    wrapper.innerHTML = `
      <div class="detail-card">
        <div class="detail-card-header">
          <div>
            <div class="detail-badges">
              <span class="badge ${meta.badgeClass}">${meta.icon} ${escapeHtml(place.brand || meta.label)}</span>
              <span class="badge badge-day">${escapeHtml(place.seq || dayLabel)}</span>
              ${place.isOnsen ? `<span class="badge badge-onsen">♨️ 關東五溫泉巡禮</span>` : ""}
            </div>
            <div class="detail-title">${escapeHtml(place.name)}</div>
            ${place.zhName ? `<div class="detail-subtitle">${escapeHtml(place.zhName)}</div>` : ""}
            ${place.subName ? `<div class="detail-subtitle">${escapeHtml(place.subName)}</div>` : ""}
          </div>
          <button type="button" class="close-detail-btn" id="closeDetailBtn" title="關閉詳細資訊">✕</button>
        </div>
        ${bodyHtml}
      </div>
    `;
    wrapper.scrollTop = 0;

    document.getElementById("closeDetailBtn").addEventListener("click", () => {
      state.selectedPlaceId = null;
      distanceLineLayer.clearLayers();
      map.closePopup();
      renderDetailCard(null);
      renderPlacesList();
      renderQuickJumpOptions();
    });

    wrapper.querySelectorAll("[data-focus-detail-map]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.getAttribute("data-focus-detail-map");
        if (state.viewMode === "itinerary") {
          setWorkspaceViewMode("split");
        }
        selectPlace(pid, { fly: true });
      });
    });

    wrapper.querySelectorAll("[data-jump-store]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectPlace(btn.getAttribute("data-jump-store"), { fly: state.viewMode !== "itinerary" });
      });
    });

    wrapper.querySelectorAll("[data-jump-hotel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectPlace(btn.getAttribute("data-jump-hotel"), { fly: state.viewMode !== "itinerary" });
      });
    });

    const locateBtn = document.getElementById("detailLocateNowBtn");
    if (locateBtn) {
      locateBtn.addEventListener("click", () => {
        startLocationTracking({ flyToUser: false });
      });
    }

    const retryRouteBtn = document.getElementById("retryWalkRouteBtn");
    if (retryRouteBtn) {
      retryRouteBtn.addEventListener("click", () => {
        retryRouteBtn.textContent = "⏳ 重新規劃中...";
        retryRouteBtn.disabled = true;
        const p1 = ensureHotelToStoreRoute(place, true);
        const p2 = state.userLocation ? ensureUserToStoreRoute(place, true) : Promise.resolve(null);
        Promise.allSettled([p1, p2]).finally(() => {
          if (state.selectedPlaceId === place.id) {
            renderDetailCard(place);
          }
        });
      });
    }

    bindFidsBoardActions(wrapper);
    bindWeatherCardActions(wrapper, place);

    // 若該景點或飯店尚未取得氣象資料，立即單點補抓
    if ((place.category === "spot" || place.category === "hotel") && !state.weatherByPlaceId[place.id]) {
      fetchSinglePlaceWeather(place);
    }
  }

  // ==================== Place Selection ====================
  function selectPlace(placeId, options = {}) {
    const { fly = true, fromMarker = false } = options;
    const place = placeById.get(placeId);
    if (!place) return;

    state.selectedPlaceId = placeId;
    const meta = getCategoryMeta(place.category);

    // Ensure marker is on map
    const marker = markerByPlaceId.get(placeId);
    if (marker && !markersLayer.hasLayer(marker)) {
      markersLayer.addLayer(marker);
    }

    drawStoreDistanceLines(place);
    renderDetailCard(place);
    renderPlacesList();
    renderQuickJumpOptions();

    // 將選單捲動容器平滑移至詳細資訊卡片開頭，避免拉動外層手機視窗並保持下方清單可繼續下滑
    const detailWrapper = document.getElementById("detailCardWrapper");
    const scrollBody = document.getElementById("sidebarScrollBody");
    if (scrollBody && detailWrapper && !detailWrapper.classList.contains("hidden")) {
      scrollBody.scrollTo({
        top: Math.max(0, detailWrapper.offsetTop - scrollBody.offsetTop),
        behavior: "smooth"
      });
    }

    if (fly) {
      const alreadyThere =
        map.getCenter().distanceTo([place.lat, place.lng]) < 5 && map.getZoom() === meta.zoom;
      if (alreadyThere) {
        if (marker) marker.openPopup();
      } else {
        state.pendingFlyOnGpsFix = false;
        const flyToken = ++state.mapFlyToken;
        map.flyTo([place.lat, place.lng], meta.zoom, {
          duration: 0.85
        });
        if (marker) {
          map.once("moveend", () => {
            if (state.mapFlyToken === flyToken && state.selectedPlaceId === placeId) {
              marker.openPopup();
            }
          });
        }
      }
    } else if (marker && !marker.isPopupOpen()) {
      marker.openPopup();
    }
  }

  // ==================== Geolocation (Updates Every 60 Seconds + Click to Refresh Immediately) ====================
  function updateGpsStatusUI(statusType, text) {
    const dot = document.getElementById("gpsDot");
    const label = document.getElementById("gpsStatusText");
    const toggleBtn = document.getElementById("toggleAutoGpsBtn");

    dot.className = "gps-dot";
    if (statusType === "active") dot.classList.add("active");
    if (statusType === "error") dot.classList.add("error");

    label.textContent = text;

    if (state.trackingEnabled) {
      toggleBtn.classList.add("active-toggle");
      toggleBtn.textContent = "🔄 60秒自動更新：開";
    } else {
      toggleBtn.classList.remove("active-toggle");
      toggleBtn.textContent = "⏸️ 60秒自動更新：關";
    }
  }

  function refreshLiveDistancesInDOM() {
    if (!state.userLocation) return;

    // 定位成功後移除詳細資訊卡內的「立即定位」按鈕，保持介面狀態一致
    const detailLocateBtn = document.getElementById("detailLocateNowBtn");
    if (detailLocateBtn) {
      detailLocateBtn.remove();
    }

    // 依距離由近到遠將 2.5km 內可見超商排入單一節流佇列（位移未滿 50m 時直接命中快取、0 重複請求）
    scheduleNearbyVisibleUserStoreRoutes();

    // 1. 更新所有可見超商／超市的目前位置距離與地圖步行時間標籤
    document.querySelectorAll("[data-live-store-id]").forEach((el) => {
      const pid = el.getAttribute("data-live-store-id");
      const p = placeById.get(pid);
      if (p) {
        const uDisp = getUserToStoreRouteDisplay(p);
        el.textContent = uDisp.miniTagText;
      }
    });

    // 2. 更新目前已開啟的超商／超市詳細資訊卡與地圖彈出視窗
    if (state.selectedPlaceId) {
      const sel = placeById.get(state.selectedPlaceId);
      if (sel && (sel.category === "cvs" || sel.category === "supermarket")) {
        enqueueUserStoreRoute(sel.id, true);
        const uDisp = getUserToStoreRouteDisplay(sel);

        const valEl = document.getElementById("detail-live-user-val");
        const subEl = document.getElementById("detail-live-user-sub");
        if (valEl && subEl) {
          valEl.textContent = uDisp.valueText;
          subEl.innerHTML = uDisp.subHtml;
        }

        const popupLiveEl = document.getElementById("popup-live-user-dist");
        if (popupLiveEl) {
          popupLiveEl.innerHTML = uDisp.popupHtml;
        }

        renderActualWalkingPolylines(sel);
      }
    }
  }

  function renderUserMarkerOnMap() {
    if (!state.userLocation) return;
    const { lat, lng, accuracy, updatedAt } = state.userLocation;
    const popupContent = `
      <div>
        <span class="badge" style="background:#e0f2fe;color:#0369a1;">🔵 目前定位位置</span>
        <div class="popup-title">您的即時位置</div>
        <div style="font-size:12px;color:#334155;margin-top:4px;">
          緯度：${lat.toFixed(6)}<br/>
          經度：${lng.toFixed(6)}<br/>
          精準度：約 ±${Math.round(accuracy)} 公尺<br/>
          更新時間：${formatTimeHHMMSS(updatedAt)}（每 60 秒自動更新）
        </div>
      </div>
    `;

    if (!userMarker) {
      const gpsIcon = L.divIcon({
        className: "custom-pin-wrapper",
        html: `
          <div class="user-gps-marker">
            <div class="user-gps-ring"></div>
            <div class="user-gps-core"></div>
          </div>
        `,
        iconSize: [22, 22],
        iconAnchor: [11, 11],
        popupAnchor: [0, -12]
      });

      userMarker = L.marker([lat, lng], {
        icon: gpsIcon,
        zIndexOffset: 1000
      }).addTo(map);
      // autoPan: false 防止每 60 秒背景執行 setPopupContent / setLatLng 更新定位時間時，Leaflet 自動把地圖視角拉回目前位置！
      userMarker.bindPopup(popupContent, { autoPan: false });

      userAccuracyCircle = L.circle([lat, lng], {
        radius: Math.min(Math.max(accuracy || 25, 15), 2500),
        color: "#0284c7",
        weight: 1.2,
        fillColor: "#38bdf8",
        fillOpacity: 0.14
      }).addTo(map);
    } else {
      userMarker.setLatLng([lat, lng]);
      const popupObj = userMarker.getPopup();
      if (popupObj) {
        popupObj.options.autoPan = false;
      }
      userMarker.setPopupContent(popupContent);
      userAccuracyCircle.setLatLng([lat, lng]);
      userAccuracyCircle.setRadius(Math.min(Math.max(accuracy || 25, 15), 2500));
    }
  }

  function pollUserLocation(flyOnFix = false, isManualImmediate = false) {
    if (!("geolocation" in navigator)) {
      updateGpsStatusUI("error", "此瀏覽器不支援 GPS 定位");
      return;
    }
    const requestWantsFly = Boolean(flyOnFix);
    if (requestWantsFly) {
      state.pendingFlyOnGpsFix = true;
    }
    if (state.RequestInFlight && !isManualImmediate) return;

    if (isManualImmediate) {
      updateGpsStatusUI("active", "🔄 正在即時更新目前位置...");
    }

    const reqToken = ++state.gpsRequestToken;
    const flyStartMapToken = state.mapFlyToken;
    state.RequestInFlight = true;
    navigator.geolocation.getCurrentPosition(
      (position) => {
        if (reqToken !== state.gpsRequestToken) return;
        state.RequestInFlight = false;
        state.lastGpsAttemptFailed = false;
        const nowMs = Date.now();
        const rawTs =
          position && typeof position.timestamp === "number" ? position.timestamp : 0;
        const fixTime =
          rawTs > 0 && Math.abs(nowMs - rawTs) < 3600 * 1000 ? new Date(rawTs) : new Date(nowMs);
        state.userLocation = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: position.coords.accuracy || 20,
          updatedAt: fixTime
        };
        state.nextUpdateSec = 60;

        renderUserMarkerOnMap();
        refreshLiveDistancesInDOM();

        if (state.trackingEnabled) {
          updateGpsStatusUI(
            "active",
            `定位中（${formatTimeHHMMSS(state.userLocation.updatedAt)}｜${state.nextUpdateSec}s・點選即時更新）`
          );
        } else {
          updateGpsStatusUI(
            "idle",
            `已更新位置（${formatTimeHHMMSS(state.userLocation.updatedAt)}・點選再次更新）`
          );
        }

        // 僅當「使用者已開啟🎯視角跟隨定位」或「本次是由📍定位我的位置按鈕主動觸發且期間未再拖曳地圖」時才移動地圖視角
        const manualFlyStillValid = Boolean(
          requestWantsFly && state.pendingFlyOnGpsFix && state.mapFlyToken === flyStartMapToken
        );
        state.pendingFlyOnGpsFix = false;
        const shouldFly = Boolean(state.followUser || manualFlyStillValid);

        if (shouldFly) {
          const targetZoom = Math.max(map.getZoom(), 15);
          const distFromCenter = map
            .getCenter()
            .distanceTo([state.userLocation.lat, state.userLocation.lng]);
          if (distFromCenter < 12 && map.getZoom() >= targetZoom) {
            if (manualFlyStillValid && userMarker) userMarker.openPopup();
          } else {
            const flyToken = ++state.mapFlyToken;
            map.flyTo([state.userLocation.lat, state.userLocation.lng], targetZoom, {
              duration: 0.85
            });
            if (manualFlyStillValid && userMarker) {
              map.once("moveend", () => {
                if (state.mapFlyToken === flyToken) userMarker.openPopup();
              });
            }
          }
        }
      },
      (err) => {
        if (reqToken !== state.gpsRequestToken) return;
        state.RequestInFlight = false;
        state.pendingFlyOnGpsFix = false;
        if (err.code === 1) {
          // PERMISSION_DENIED
          stopLocationTracking();
          updateGpsStatusUI("error", "定位權限未允許（點選重新授權定位）");
        } else {
          state.lastGpsAttemptFailed = true;
          state.nextUpdateSec = 60;
          const retryMsg = state.userLocation
            ? `定位訊號取得中，${state.nextUpdateSec}s 後重試（目前沿用 ${formatTimeHHMMSS(
                state.userLocation.updatedAt
              )} 位置・可點選重試）`
            : `定位訊號取得中，${state.nextUpdateSec}s 後重試（可點選立即重試）`;
          updateGpsStatusUI("error", retryMsg);
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 8500
      }
    );
  }

  // 支援點選「定位中」狀態膠囊立即更新目前位置，並重設 60 秒自動更新計時器
  function triggerImmediateLocationRefresh(flyToUser = false) {
    if (!state.trackingEnabled) {
      startLocationTracking({ flyToUser });
      return;
    }
    if (state.pollTimerId) clearInterval(state.pollTimerId);
    state.nextUpdateSec = 60;
    pollUserLocation(flyToUser, true);
    state.pollTimerId = setInterval(() => {
      if (state.trackingEnabled) {
        pollUserLocation(false, false);
      }
    }, LOCATION_UPDATE_INTERVAL_MS);
  }

  function startLocationTracking(options = {}) {
    const { flyToUser = false } = options;
    if (!("geolocation" in navigator)) {
      updateGpsStatusUI("error", "此裝置不支援定位功能");
      return;
    }

    state.trackingEnabled = true;
    state.nextUpdateSec = 60;
    updateGpsStatusUI("active", "正在取得目前 GPS 位置...");

    if (state.pollTimerId) clearInterval(state.pollTimerId);
    if (state.countdownTimerId) clearInterval(state.countdownTimerId);

    // 立即定位一次
    pollUserLocation(flyToUser, true);

    // 每 60 秒更新一次定位位置
    state.pollTimerId = setInterval(() => {
      if (state.trackingEnabled) {
        pollUserLocation(false, false);
      }
    }, LOCATION_UPDATE_INTERVAL_MS);

    // 每秒更新倒數顯示，讓使用者清楚看到 60 秒更新週期；若最近一次定位失敗則保留錯誤警示狀態並同步倒數重試秒數
    state.countdownTimerId = setInterval(() => {
      if (!state.trackingEnabled) return;
      state.nextUpdateSec = Math.max(1, state.nextUpdateSec - 1);
      if (state.RequestInFlight) return;
      if (state.lastGpsAttemptFailed) {
        const retryMsg = state.userLocation
          ? `定位訊號取得中，${state.nextUpdateSec}s 後重試（目前沿用 ${formatTimeHHMMSS(
              state.userLocation.updatedAt
            )} 位置・可點選重試）`
          : `定位訊號取得中，${state.nextUpdateSec}s 後重試（可點選立即重試）`;
        updateGpsStatusUI("error", retryMsg);
      } else if (state.userLocation) {
        updateGpsStatusUI(
          "active",
          `定位中（${formatTimeHHMMSS(state.userLocation.updatedAt)}｜${state.nextUpdateSec}s・點選即時更新）`
        );
      }
    }, 1000);
  }

  function stopLocationTracking() {
    state.trackingEnabled = false;
    state.followUser = false;
    state.pendingFlyOnGpsFix = false;
    state.lastGpsAttemptFailed = false;
    state.gpsRequestToken++;
    state.RequestInFlight = false;
    document.getElementById("followUserBtn").classList.remove("follow-on");

    if (state.pollTimerId) {
      clearInterval(state.pollTimerId);
      state.pollTimerId = null;
    }
    if (state.countdownTimerId) {
      clearInterval(state.countdownTimerId);
      state.countdownTimerId = null;
    }
    updateGpsStatusUI("idle", "自動定位已暫停（點選此處可立即定位）");
  }

  // ==================== Real-Time Local Weather Engine (Open-Meteo JMA + ECMWF) ====================
  function getWmoWeatherInfo(code) {
    if (code == null || code === "" || Number.isNaN(Number(code))) {
      return { icon: "❔", text: "預報未提供", isSnow: false, isUnknown: true };
    }
    const c = Number(code);
    switch (c) {
      case 0:
        return { icon: "☀️", text: "晴朗", isSnow: false };
      case 1:
        return { icon: "🌤️", text: "大致晴朗", isSnow: false };
      case 2:
        return { icon: "⛅", text: "晴時多雲", isSnow: false };
      case 3:
        return { icon: "☁️", text: "陰天", isSnow: false };
      case 45:
      case 48:
        return { icon: "🌫️", text: "有霧", isSnow: false };
      case 51:
      case 53:
      case 55:
        return { icon: "🌦️", text: "毛毛雨", isSnow: false };
      case 56:
      case 57:
        return { icon: "🌨️", text: "凍毛毛雨", isSnow: true };
      case 61:
        return { icon: "🌧️", text: "小雨", isSnow: false };
      case 63:
        return { icon: "🌧️", text: "中雨", isSnow: false };
      case 65:
        return { icon: "🌧️", text: "大雨", isSnow: false };
      case 66:
      case 67:
        return { icon: "🌨️", text: "凍雨", isSnow: true };
      case 71:
        return { icon: "❄️", text: "小雪", isSnow: true };
      case 73:
        return { icon: "❄️", text: "中雪", isSnow: true };
      case 75:
        return { icon: "❄️", text: "大雪", isSnow: true };
      case 77:
        return { icon: "❄️", text: "雪粒", isSnow: true };
      case 80:
      case 81:
      case 82:
        return { icon: "🌦️", text: "短暫陣雨", isSnow: false };
      case 85:
      case 86:
        return { icon: "🌨️", text: "陣雪", isSnow: true };
      case 95:
      case 96:
      case 99:
        return { icon: "⛈️", text: "雷陣雨", isSnow: false };
      default:
        return { icon: "🌤️", text: "多雲時晴", isSnow: false };
    }
  }

  function getTargetDayInfoForPlace(place) {
    let dayNum = place.primaryDay || 1;
    if (
      state.selectedDay !== "all" &&
      Array.isArray(place.days) &&
      place.days.includes(Number(state.selectedDay))
    ) {
      dayNum = Number(state.selectedDay);
    }
    const dayObj = dayByNum.get(dayNum);
    return {
      dayNum,
      isoDate: dayObj ? dayObj.isoDate : "2026-12-19",
      dateLabel: dayObj ? dayObj.date : `Day ${dayNum}`
    };
  }

  function addOneDayIso(isoDate) {
    const parts = isoDate.split("-").map(Number);
    const dt = new Date(parts[0], parts[1] - 1, parts[2] + 1);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const d = String(dt.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function metersToSnowDepthCm(valMeters) {
    if (valMeters == null || isNaN(valMeters)) return null;
    if (valMeters <= 0) return 0;
    const cm = valMeters * 100;
    if (cm < 0.1) return 0;
    return cm >= 10 ? Math.round(cm) : Math.round(cm * 10) / 10;
  }

  function formatPopText(pop, withLabel = false) {
    if (pop == null || Number.isNaN(Number(pop))) {
      return withLabel ? "降雨機率 未提供" : "--";
    }
    return withLabel ? `降雨機率 ${pop}%` : `${pop}%`;
  }

  function resolvePlaceForecastForDay(place, dayNum, roleType) {
    const raw = state.weatherByPlaceId[place.id];
    if (!raw || !raw.daily || !Array.isArray(raw.daily.time) || raw.daily.time.length === 0) {
      return null;
    }

    const dayObj = dayByNum.get(dayNum);
    let targetIso = dayObj ? dayObj.isoDate : null;
    if (!targetIso && dayNum > 1) {
      const prevObj = dayByNum.get(dayNum - 1);
      if (prevObj) targetIso = addOneDayIso(prevObj.isoDate);
    }
    if (!targetIso) targetIso = "2026-12-19";

    const dateLabel = dayObj ? dayObj.date : targetIso.slice(5).replace("-", "/");
    const dateCtx = getCurrentDateContext();

    let dayIdx = raw.daily.time.indexOf(targetIso);
    let isTripDateForecast = true;

    if (dayIdx === -1) {
      isTripDateForecast = false;
      // 若已超過行程日期範圍（例如未來年份瀏覽），入住日回退至今日，隔日回退至明日
      const fallbackBaseIso =
        roleType === "hotel-nextday" ? addOneDayIso(dateCtx.isoDate) : dateCtx.isoDate;
      dayIdx = raw.daily.time.indexOf(fallbackBaseIso);
      if (dayIdx === -1) {
        dayIdx = Math.min(roleType === "hotel-nextday" ? 3 : 2, raw.daily.time.length - 1);
      }
    }

    const activeIso = raw.daily.time[dayIdx];
    const wmo = getWmoWeatherInfo(raw.daily.weather_code ? raw.daily.weather_code[dayIdx] : null);
    const tMax = raw.daily.temperature_2m_max ? raw.daily.temperature_2m_max[dayIdx] : null;
    const tMin = raw.daily.temperature_2m_min ? raw.daily.temperature_2m_min[dayIdx] : null;
    const appMax = raw.daily.apparent_temperature_max
      ? raw.daily.apparent_temperature_max[dayIdx]
      : null;
    const appMin = raw.daily.apparent_temperature_min
      ? raw.daily.apparent_temperature_min[dayIdx]
      : null;
    const rawPop =
      raw.daily.precipitation_probability_max &&
      raw.daily.precipitation_probability_max[dayIdx] != null
        ? Number(raw.daily.precipitation_probability_max[dayIdx])
        : null;
    const pop = rawPop != null && !Number.isNaN(rawPop) ? Math.round(rawPop) : null;

    const rawSnow =
      raw.daily.snowfall_sum && raw.daily.snowfall_sum[dayIdx] != null
        ? Number(raw.daily.snowfall_sum[dayIdx])
        : null;
    const snowCm =
      rawSnow != null && !Number.isNaN(rawSnow) ? Math.round(rawSnow * 10) / 10 : null;

    const windMax =
      raw.daily.wind_speed_10m_max && raw.daily.wind_speed_10m_max[dayIdx] != null
        ? raw.daily.wind_speed_10m_max[dayIdx]
        : null;

    // 計算當日預估最大地面積雪厚度 (由 hourly.snow_depth 公尺換算為公分 cm)
    let snowDepthCm = null;
    if (
      raw.hourly &&
      Array.isArray(raw.hourly.time) &&
      Array.isArray(raw.hourly.snow_depth)
    ) {
      let maxDepthMeters = null;
      for (let i = 0; i < raw.hourly.time.length; i++) {
        const tStr = raw.hourly.time[i];
        if (typeof tStr === "string" && tStr.indexOf(activeIso) === 0) {
          const v = raw.hourly.snow_depth[i];
          if (v != null && !isNaN(v)) {
            if (maxDepthMeters == null || v > maxDepthMeters) {
              maxDepthMeters = v;
            }
          }
        }
      }
      if (maxDepthMeters != null) {
        snowDepthCm = metersToSnowDepthCm(maxDepthMeters);
      }
    }

    // 依角色擷取三個關鍵時段分時預報（含分時積雪厚度）
    const periods = [];
    if (raw.hourly && Array.isArray(raw.hourly.time)) {
      let checkpoints;
      if (roleType === "hotel-checkin") {
        checkpoints = [
          { label: "入住 15:00", timeKey: `${activeIso}T15:00` },
          { label: "晚餐 18:00", timeKey: `${activeIso}T18:00` },
          { label: "夜間 21:00", timeKey: `${activeIso}T21:00` }
        ];
      } else if (roleType === "hotel-nextday") {
        checkpoints = [
          { label: "清晨 07:00", timeKey: `${activeIso}T07:00` },
          { label: "退房 09:00", timeKey: `${activeIso}T09:00` },
          { label: "中午 12:00", timeKey: `${activeIso}T12:00` }
        ];
      } else {
        checkpoints = [
          { label: "上午 09:00", timeKey: `${activeIso}T09:00` },
          { label: "下午 14:00", timeKey: `${activeIso}T14:00` },
          { label: "傍晚 18:00", timeKey: `${activeIso}T18:00` }
        ];
      }

      checkpoints.forEach((cp) => {
        const hIdx = raw.hourly.time.indexOf(cp.timeKey);
        if (hIdx !== -1) {
          const hw = getWmoWeatherInfo(
            raw.hourly.weather_code ? raw.hourly.weather_code[hIdx] : null
          );
          const ht =
            raw.hourly.temperature_2m && raw.hourly.temperature_2m[hIdx] != null
              ? `${Math.round(raw.hourly.temperature_2m[hIdx])}°C`
              : "--";
          const rawHp =
            raw.hourly.precipitation_probability &&
            raw.hourly.precipitation_probability[hIdx] != null
              ? Number(raw.hourly.precipitation_probability[hIdx])
              : null;
          const hpStr =
            rawHp != null && !Number.isNaN(rawHp) ? `💧${Math.round(rawHp)}%` : "💧--";
          const hSnowCm =
            raw.hourly.snow_depth && raw.hourly.snow_depth[hIdx] != null
              ? metersToSnowDepthCm(raw.hourly.snow_depth[hIdx])
              : null;
          const popAndSnowStr =
            hSnowCm != null && hSnowCm > 0 ? `${hpStr}・❄️${hSnowCm}cm` : hpStr;
          periods.push({
            label: cp.label,
            icon: hw.icon,
            tempStr: ht,
            popStr: popAndSnowStr
          });
        }
      });
    }

    // 目前當地即時實況（含目前即時地面積雪厚度）
    let currentSummary = null;
    if (raw.current && raw.current.temperature_2m != null) {
      const cw = getWmoWeatherInfo(raw.current.weather_code);
      currentSummary = {
        icon: cw.icon,
        text: cw.text,
        temp: Math.round(raw.current.temperature_2m * 10) / 10,
        apparent:
          raw.current.apparent_temperature != null
            ? Math.round(raw.current.apparent_temperature * 10) / 10
            : null,
        humidity: raw.current.relative_humidity_2m,
        wind: raw.current.wind_speed_10m != null ? Math.round(raw.current.wind_speed_10m) : null,
        snowDepthCm:
          raw.current.snow_depth != null ? metersToSnowDepthCm(raw.current.snow_depth) : null
      };
    }

    const isToday = activeIso === dateCtx.isoDate;
    const tripShortDate = dateLabel.split(" ")[0];
    const refShortDate = activeIso.slice(5).replace("-", "/");
    const dayDisplayTag = dayObj ? `Day ${dayNum}・${dateLabel}` : dateLabel;
    let headerLabel;
    let unavailNotice = "";

    if (roleType === "hotel-checkin") {
      if (isTripDateForecast) {
        headerLabel = `🌙 入住當日預報（${dayDisplayTag}）`;
      } else {
        headerLabel = `📍 飯店當地目前參考天氣（${refShortDate}）`;
        unavailNotice = `⏳ 行程入住日（${dayDisplayTag}）預報尚未發布或已過期，以下為當地目前最新氣象參考（${refShortDate}）：`;
      }
    } else if (roleType === "hotel-nextday") {
      if (isTripDateForecast) {
        headerLabel = `🌅 隔日退房當地預報（${dayDisplayTag}）`;
      } else {
        headerLabel = `📍 飯店當地隔日參考天氣（${refShortDate}）`;
        unavailNotice = `⏳ 隔日退房日（${dayDisplayTag}）預報尚未發布或已過期，以下為當地隔日最新氣象參考（${refShortDate}）：`;
      }
    } else {
      if (isTripDateForecast) {
        headerLabel = isToday
          ? `今日當地天氣預報（${dateLabel}）`
          : `行程當日當地預報（${dayDisplayTag}）`;
      } else {
        headerLabel = `📍 當地目前參考天氣（${refShortDate}）`;
        unavailNotice = `⏳ 行程當日（${dayDisplayTag}）預報尚未發布或已過期，以下為當地目前最新氣象參考（${refShortDate}）：`;
      }
    }

    const shortDateTag = isTripDateForecast ? tripShortDate : refShortDate;

    return {
      dayNum,
      dayDisplayTag,
      isTripDateForecast,
      tripShortDate,
      refShortDate,
      unavailNotice,
      headerLabel,
      shortDateTag,
      wmo,
      tMax: tMax != null ? Math.round(tMax) : null,
      tMin: tMin != null ? Math.round(tMin) : null,
      appMax: appMax != null ? Math.round(appMax) : null,
      appMin: appMin != null ? Math.round(appMin) : null,
      pop,
      snowCm,
      snowDepthCm,
      windMax: windMax != null ? Math.round(windMax) : null,
      elevation: raw.elevation != null ? Math.round(raw.elevation) : null,
      periods,
      current: currentSummary,
      fetchedAt: raw.fetchedAt
    };
  }

  function resolvePlaceForecastSummary(place) {
    if (place.category === "hotel") {
      return resolvePlaceForecastForDay(place, place.primaryDay, "hotel-checkin");
    }
    const target = getTargetDayInfoForPlace(place);
    return resolvePlaceForecastForDay(place, target.dayNum, "spot");
  }

  function getHotelCheckoutFallbackMeta(place) {
    const checkoutDayNum = (place.primaryDay || 1) + 1;
    const checkoutDayObj = dayByNum.get(checkoutDayNum);
    let checkoutIso = checkoutDayObj ? checkoutDayObj.isoDate : null;
    if (!checkoutIso) {
      const checkinObj = dayByNum.get(place.primaryDay || 1);
      checkoutIso = checkinObj ? addOneDayIso(checkinObj.isoDate) : "2026-12-20";
    }
    const dateLabel = checkoutDayObj
      ? checkoutDayObj.date
      : checkoutIso.slice(5).replace("-", "/");
    const shortDate = dateLabel.split(" ")[0];
    const displayTag = checkoutDayObj ? `Day ${checkoutDayNum}・${dateLabel}` : dateLabel;
    return { checkoutDayNum, shortDate, displayTag };
  }

  function buildClothingAdvice(summary, nextDaySummary) {
    if (!summary) return "";
    const validNext =
      nextDaySummary && nextDaySummary.tMin != null && nextDaySummary.tMax != null
        ? nextDaySummary
        : null;
    const nextMissingData = Boolean(
      nextDaySummary && (nextDaySummary.tMin == null || nextDaySummary.tMax == null)
    );
    const primaryIsRef = !summary.isTripDateForecast;
    const nextIsRef = Boolean(validNext && !validNext.isTripDateForecast);
    const isRefAdvice = primaryIsRef || nextIsRef;

    const tips = [];
    const min1 = summary.tMin != null ? summary.tMin : 5;
    const min2 = validNext && validNext.tMin != null ? validNext.tMin : min1;
    const lowestMin = Math.min(min1, min2);
    const maxDepth = Math.max(
      summary.snowDepthCm || 0,
      validNext && validNext.snowDepthCm != null ? validNext.snowDepthCm : 0
    );
    const anySnow =
      maxDepth > 0 ||
      (summary.snowCm || 0) > 0 ||
      summary.wmo.isSnow ||
      Boolean(validNext && ((validNext.snowCm || 0) > 0 || validNext.wmo.isSnow));
    const maxPop = Math.max(
      summary.pop != null ? summary.pop : -1,
      validNext && validNext.pop != null ? validNext.pop : -1
    );

    if (maxDepth >= 1) {
      tips.push(
        isRefAdvice
          ? `❄️ 參考時段預估地面積雪約 ${maxDepth} cm，屆時若氣溫相近建議穿著防滑防水鞋靴並備妥手套、毛帽`
          : `❄️ 預估地面積雪約 ${maxDepth} cm，請務必穿著防滑防水鞋靴並備妥手套、毛帽`
      );
    } else if (anySnow) {
      tips.push(
        isRefAdvice
          ? "❄️ 當地參考時段有降雪或薄雪機會，建議準備防滑保暖鞋靴與手套、毛帽"
          : "❄️ 住宿／行程期間預報有降雪或薄雪機會，請穿著防滑保暖鞋靴並備妥手套、毛帽"
      );
    } else if (lowestMin <= 0) {
      tips.push("🧣 最低溫達冰點上下，建議厚羽絨外套＋發熱衣、圍巾手套與暖暖包");
    } else if (lowestMin <= 6) {
      tips.push("🧥 早晚寒冷，建議保暖大衣或羽絨衣搭配洋蔥式穿法（室內暖氣強）");
    } else {
      tips.push("👕 氣溫偏涼舒適，建議長袖毛衣搭配防風保暖外套");
    }

    if (maxPop >= 40 && !anySnow) {
      tips.push(`☔ 最高降雨機率 ${maxPop}%，建議隨身攜帶摺疊傘`);
    }

    const coreAdvice = tips.join("；");
    if (primaryIsRef) {
      const refRange =
        validNext && nextIsRef && validNext.refShortDate !== summary.refShortDate
          ? `${summary.refShortDate}～${validNext.refShortDate}`
          : summary.refShortDate;
      const tripRange =
        validNext && validNext.tripShortDate && validNext.tripShortDate !== summary.tripShortDate
          ? `${summary.tripShortDate}～${validNext.tripShortDate}`
          : summary.tripShortDate;
      return `【參考氣象穿搭建議｜僅供參考】依當地近期參考天氣（${refRange}）推估：${coreAdvice}（${tripRange} 行程日預報尚未發布或已過期，出發前請再確認正式預報）。`;
    }
    if (nextIsRef && validNext) {
      return `【含參考氣象穿搭建議｜退房日僅供參考】結合入住日（${summary.tripShortDate}）預報與隔日（${validNext.refShortDate}）當地參考天氣推估：${coreAdvice}（退房日 ${validNext.tripShortDate} 預報尚未發布）。`;
    }
    if (nextMissingData && nextDaySummary && nextDaySummary.tripShortDate) {
      return `${coreAdvice}（註：隔日退房 ${nextDaySummary.tripShortDate} 預報尚未發布，目前僅依入住日預報評估）。`;
    }
    return `${coreAdvice}。`;
  }

  function buildMiniWeatherBadgeHtml(place) {
    const hasRecord = Boolean(state.weatherByPlaceId[place.id]);
    if (place.category === "hotel") {
      const s1 = resolvePlaceForecastForDay(place, place.primaryDay, "hotel-checkin");
      const s2 = resolvePlaceForecastForDay(place, place.primaryDay + 1, "hotel-nextday");
      if (!s1 || s1.tMin == null || s1.tMax == null) {
        return `<span class="mini-weather-tag">${
          hasRecord ? "❔ 飯店預報資料未提供" : "🌤️ 飯店跨日氣象載入中..."
        }</span>`;
      }
      const snow1 =
        (s1.snowDepthCm || 0) > 0 || (s1.snowCm || 0) > 0 || s1.wmo.isSnow ? "snow" : "";
      const sd1 = s1.snowDepthCm != null && s1.snowDepthCm > 0 ? ` ❄️積雪${s1.snowDepthCm}cm` : "";
      const label1 = s1.isTripDateForecast
        ? `🌙 入住 ${escapeHtml(s1.shortDateTag)}`
        : `⏳ 入住 ${escapeHtml(s1.tripShortDate)} 未發布｜目前參考(${escapeHtml(s1.refShortDate)})`;
      let html = `
        <span class="mini-weather-tag ${snow1}">
          ${label1} ${s1.wmo.icon} ${s1.tMin}°~${s1.tMax}°C 💧${escapeHtml(formatPopText(s1.pop))}${escapeHtml(sd1)}
        </span>
      `;
      if (s2 && s2.tMin != null && s2.tMax != null) {
        const snow2 =
          (s2.snowDepthCm || 0) > 0 || (s2.snowCm || 0) > 0 || s2.wmo.isSnow ? "snow" : "";
        const sd2 = s2.snowDepthCm != null && s2.snowDepthCm > 0 ? ` ❄️積雪${s2.snowDepthCm}cm` : "";
        const label2 = s2.isTripDateForecast
          ? `🌅 隔日 ${escapeHtml(s2.shortDateTag)}`
          : `⏳ 退房 ${escapeHtml(s2.tripShortDate)} 未發布｜隔日參考(${escapeHtml(s2.refShortDate)})`;
        html += `
          <span class="mini-weather-tag ${snow2}">
            ${label2} ${s2.wmo.icon} ${s2.tMin}°~${s2.tMax}°C 💧${escapeHtml(formatPopText(s2.pop))}${escapeHtml(sd2)}
          </span>
        `;
      } else {
        const coMeta = getHotelCheckoutFallbackMeta(place);
        html += `
          <span class="mini-weather-tag">
            ⏳ 退房 ${escapeHtml(coMeta.shortDate)} 預報尚未發布
          </span>
        `;
      }
      return html;
    }

    const s = resolvePlaceForecastSummary(place);
    if (!s || s.tMin == null || s.tMax == null) {
      return `<span class="mini-weather-tag">${
        hasRecord ? "❔ 當地預報資料未提供" : "🌤️ 當地氣象載入中..."
      }</span>`;
    }
    const snowClass =
      (s.snowDepthCm || 0) > 0 || (s.snowCm || 0) > 0 || s.wmo.isSnow ? "snow" : "";
    const sdStr = s.snowDepthCm != null && s.snowDepthCm > 0 ? ` ｜ ❄️積雪 ${s.snowDepthCm}cm` : "";
    const datePrefix = s.isTripDateForecast
      ? escapeHtml(s.shortDateTag)
      : `⏳ ${escapeHtml(s.tripShortDate)} 未發布｜目前參考(${escapeHtml(s.refShortDate)})`;
    return `
      <span class="mini-weather-tag ${snowClass}">
        ${s.wmo.icon} ${datePrefix} ${escapeHtml(s.wmo.text)} ${s.tMin}°~${s.tMax}°C ｜ 💧${escapeHtml(
      formatPopText(s.pop)
    )}${escapeHtml(sdStr)}
      </span>
    `;
  }

  function buildPopupWeatherHtml(place) {
    const hasRecord = Boolean(state.weatherByPlaceId[place.id]);
    if (place.category === "hotel") {
      const s1 = resolvePlaceForecastForDay(place, place.primaryDay, "hotel-checkin");
      const s2 = resolvePlaceForecastForDay(place, place.primaryDay + 1, "hotel-nextday");
      if (!s1 || s1.tMin == null || s1.tMax == null) {
        return `<div class="popup-weather-box">${
          hasRecord ? "❔ 飯店預報資料未提供" : "🌤️ 正在取得飯店跨日天氣預報..."
        }</div>`;
      }
      const sd1 = s1.snowDepthCm != null && s1.snowDepthCm > 0 ? `・❄️積雪 ${s1.snowDepthCm}cm` : "";
      const sd2 =
        s2 && s2.snowDepthCm != null && s2.snowDepthCm > 0 ? `・❄️積雪 ${s2.snowDepthCm}cm` : "";
      const coMeta = getHotelCheckoutFallbackMeta(place);
      const s2HasTemp = Boolean(s2 && s2.tMin != null && s2.tMax != null);
      const s2MissingTripForecast = !s2HasTemp || !s2.isTripDateForecast;
      const checkoutTripShort = s2 && s2.tripShortDate ? s2.tripShortDate : coMeta.shortDate;

      let unavailLine = "";
      if (!s1.isTripDateForecast && s2MissingTripForecast) {
        unavailLine = `<span style="color:#b45309;font-weight:700;">⏳ 入住日（${escapeHtml(
          s1.tripShortDate
        )}）與退房日（${escapeHtml(checkoutTripShort)}）預報尚未發布／已過期</span><br/>`;
      } else if (!s1.isTripDateForecast) {
        unavailLine = `<span style="color:#b45309;font-weight:700;">⏳ 入住日（${escapeHtml(
          s1.tripShortDate
        )}）預報尚未發布／已過期</span><br/>`;
      } else if (s2MissingTripForecast) {
        unavailLine = `<span style="color:#b45309;font-weight:700;">⏳ 退房日（${escapeHtml(
          checkoutTripShort
        )}）預報尚未發布／已過期</span><br/>`;
      }

      const prefix1 = s1.isTripDateForecast
        ? `🌙 入住 ${escapeHtml(s1.shortDateTag)}`
        : `📍 目前參考（${escapeHtml(s1.refShortDate)}）`;
      const prefix2 =
        s2 && s2.isTripDateForecast
          ? `🌅 隔日 ${escapeHtml(s2.shortDateTag)}`
          : s2
          ? `📍 隔日參考（${escapeHtml(s2.refShortDate)}）`
          : "";
      const nextLine = s2HasTemp
        ? `<br/><strong>${prefix2}：${s2.wmo.icon} ${s2.tMin}°C ～ ${s2.tMax}°C（${escapeHtml(
            s2.wmo.text
          )}・💧${escapeHtml(formatPopText(s2.pop))}${escapeHtml(sd2)}）</strong>`
        : `<br/><span style="color:#b45309;font-weight:700;">🌅 退房日（${escapeHtml(
            checkoutTripShort
          )}）：預報尚未發布</span>`;
      const nowSnowPart =
        s1.current && s1.current.snowDepthCm != null && s1.current.snowDepthCm > 0
          ? `・目前積雪 ${s1.current.snowDepthCm}cm`
          : "";
      const nowPart = s1.current
        ? `<br/><span style="color:#475569;">🟢 目前當地實況：${s1.current.temp}°C ${s1.current.icon}${escapeHtml(nowSnowPart)}</span>`
        : "";
      return `
        <div class="popup-weather-box">
          ${unavailLine}<strong>${prefix1}：${s1.wmo.icon} ${s1.tMin}°C ～ ${s1.tMax}°C（${escapeHtml(
        s1.wmo.text
      )}・💧${escapeHtml(formatPopText(s1.pop))}${escapeHtml(sd1)}）</strong>${nextLine}${nowPart}
        </div>
      `;
    }

    const s = resolvePlaceForecastSummary(place);
    if (!s || s.tMin == null || s.tMax == null) {
      return `<div class="popup-weather-box">${
        hasRecord ? "❔ 當地預報資料未提供" : "🌤️ 正在取得當地即時天氣預報..."
      }</div>`;
    }
    const sdPart = s.snowDepthCm != null && s.snowDepthCm > 0 ? `｜❄️ 積雪厚度 ${s.snowDepthCm}cm` : "";
    const nowPart = s.current ? `｜目前 ${s.current.temp}°C ${s.current.icon}` : "";
    const unavailLine = !s.isTripDateForecast
      ? `<span style="color:#b45309;font-weight:700;">⏳ 行程日（${escapeHtml(
          s.tripShortDate
        )}）預報尚未發布／已過期</span><br/>`
      : "";
    const titlePrefix = s.isTripDateForecast
      ? `${s.wmo.icon} ${escapeHtml(s.shortDateTag)} 預報`
      : `📍 目前參考（${escapeHtml(s.refShortDate)}） ${s.wmo.icon}`;
    return `
      <div class="popup-weather-box">
        ${unavailLine}<strong>${titlePrefix}：${s.tMin}°C ～ ${s.tMax}°C（${escapeHtml(
      s.wmo.text
    )}）</strong><br/>
        💧 ${escapeHtml(formatPopText(s.pop, true))}${escapeHtml(sdPart)}${escapeHtml(nowPart)}
      </div>
    `;
  }

  function renderForecastDayBodySection(s, includeElevation) {
    const periodsHtml =
      s.periods.length > 0
        ? `
        <div class="weather-hourly-strip">
          ${s.periods
            .map(
              (p) => `
              <div class="weather-period-box">
                <span class="weather-period-label">${escapeHtml(p.label)}</span>
                <span class="weather-period-temp">${p.icon} ${escapeHtml(p.tempStr)}</span>
                <span class="weather-period-pop">${escapeHtml(p.popStr)}</span>
              </div>
            `
            )
            .join("")}
        </div>
      `
        : "";

    const hasGroundSnow = s.snowDepthCm != null && s.snowDepthCm > 0;
    const hasNewSnow = s.snowCm != null && s.snowCm > 0;
    let snowAlertHtml = "";
    if (hasGroundSnow || hasNewSnow) {
      const dayPrefix = s.isTripDateForecast ? "當日" : "參考日";
      const parts = [];
      if (hasGroundSnow) parts.push(`${s.isTripDateForecast ? "" : "參考日"}地面預估積雪厚度約 ${s.snowDepthCm} cm`);
      if (hasNewSnow) parts.push(`${dayPrefix}新降雪量約 ${s.snowCm} cm`);
      snowAlertHtml = `<div class="weather-snow-alert">❄️ ${parts.join("，")}，外出請留意路面結冰防滑與保暖！</div>`;
    }

    const snowDepthDisplay =
      s.snowDepthCm != null ? `${s.snowDepthCm} cm` : "--";
    const snowDepthStyle =
      s.snowDepthCm != null && s.snowDepthCm > 0 ? "color:#312e81;font-weight:800;" : "";

    return `
      <div class="weather-main-row">
        <div class="weather-hero-left">
          <span class="weather-big-icon">${s.wmo.icon}</span>
          <div>
            <div class="weather-temp-range">${s.tMin}°C ～ ${s.tMax}°C</div>
            <div class="weather-desc-text">
              ${escapeHtml(s.wmo.text)}${
      s.appMin != null && s.appMax != null ? `（體感 ${s.appMin}°～${s.appMax}°C）` : ""
    }
            </div>
          </div>
        </div>

        <div class="weather-metrics-right">
          <span>💧 降雨機率 <strong>${escapeHtml(formatPopText(s.pop))}</strong></span>
          <span style="${snowDepthStyle}">❄️ 積雪厚度 <strong>${escapeHtml(snowDepthDisplay)}</strong></span>
          ${s.windMax != null ? `<span>💨 最大風速 ${s.windMax} km/h</span>` : ""}
          ${
            includeElevation && s.elevation != null
              ? `<span>⛰️ 海拔約 ${s.elevation.toLocaleString()} m</span>`
              : ""
          }
        </div>
      </div>
      ${snowAlertHtml}
      ${periodsHtml}
    `;
  }

  function buildDetailWeatherCardHtml(place) {
    const isHotel = place.category === "hotel";
    const hasRecord = Boolean(state.weatherByPlaceId[place.id]);
    const s = isHotel
      ? resolvePlaceForecastForDay(place, place.primaryDay, "hotel-checkin")
      : resolvePlaceForecastSummary(place);
    const sNext = isHotel
      ? resolvePlaceForecastForDay(place, place.primaryDay + 1, "hotel-nextday")
      : null;

    if (!s || s.tMin == null || s.tMax == null) {
      const statusMsg = hasRecord
        ? "❔ 此日期當地預報溫度資料尚未提供，可點擊右上角「更新」重試或查看氣象廳雲圖。"
        : "🔄 正在連線取得此座標最新當地氣象預報...";
      return `
        <div class="weather-card">
          <div class="weather-card-header">
            <span class="weather-card-title">🌤️ ${isHotel ? "住宿跨日當地天氣預報" : "當日當地天氣預報"}</span>
            <div style="display:inline-flex;align-items:center;gap:5px;">
              <span class="weather-source-tag">日本氣象廳 JMA / ECMWF</span>
              <button type="button" class="weather-refresh-btn" data-refresh-weather="1" title="重新取得最新天氣預報">🔄 更新</button>
            </div>
          </div>
          <div style="font-size:12px;color:#64748b;padding:6px 0;">
            ${statusMsg}
          </div>
        </div>
      `;
    }

    let nextDayBlockHtml = "";
    if (isHotel) {
      if (sNext && sNext.tMin != null && sNext.tMax != null) {
        const nextFallbackNoticeHtml =
          !sNext.isTripDateForecast && sNext.unavailNotice
            ? `<div class="weather-fallback-notice">${escapeHtml(sNext.unavailNotice)}</div>`
            : "";
        nextDayBlockHtml = `
          <div class="weather-nextday-divider">
            <div class="weather-nextday-label">${escapeHtml(sNext.headerLabel)}</div>
            ${nextFallbackNoticeHtml}
            ${renderForecastDayBodySection(sNext, false)}
          </div>
        `;
      } else {
        const coMeta = getHotelCheckoutFallbackMeta(place);
        nextDayBlockHtml = `
          <div class="weather-nextday-divider">
            <div class="weather-nextday-label">🌅 隔日退房當地預報（${escapeHtml(coMeta.displayTag)}）</div>
            <div class="weather-fallback-notice">⏳ 隔日退房日（${escapeHtml(
              coMeta.displayTag
            )}）預報尚未發布或溫度資料未提供，請於接近出發日再更新查看。</div>
          </div>
        `;
      }
    }

    const currentBarHtml = s.current
      ? `
        <div class="weather-live-now-bar">
          <span>🟢 <strong>當地目前即時實況：</strong>${s.current.icon} ${escapeHtml(
          s.current.text
        )} <strong>${s.current.temp}°C</strong>${
          s.current.apparent != null ? `（體感 ${s.current.apparent}°C）` : ""
        }</span>
          <span style="color:#64748b;">${
            s.current.snowDepthCm != null && s.current.snowDepthCm > 0
              ? `目前積雪 ${s.current.snowDepthCm}cm・`
              : ""
          }${s.current.humidity != null ? `濕度 ${s.current.humidity}%` : ""}${
          s.current.wind != null ? `・風速 ${s.current.wind}km/h` : ""
        }</span>
        </div>
      `
      : "";

    const advice = buildClothingAdvice(s, sNext);
    const isRefAdvice =
      !s.isTripDateForecast ||
      Boolean(
        isHotel &&
          (!sNext || !sNext.isTripDateForecast || sNext.tMin == null || sNext.tMax == null)
      );
    const updatedClock = s.fetchedAt ? formatTimeHHMMSS(s.fetchedAt) : "--:--:--";
    const jmaLink = "https://www.jma.go.jp/bosai/weather_map/";

    const fallbackNoticeHtml =
      !s.isTripDateForecast && s.unavailNotice
        ? `<div class="weather-fallback-notice">${escapeHtml(s.unavailNotice)}</div>`
        : "";

    return `
      <div class="weather-card">
        <div class="weather-card-header">
          <span class="weather-card-title">${isHotel && s.isTripDateForecast ? "" : isHotel ? "" : s.isTripDateForecast ? "🌤️ " : ""}${escapeHtml(s.headerLabel)}</span>
          <div style="display:inline-flex;align-items:center;gap:5px;">
            <span class="weather-source-tag" title="資料整合日本氣象廳(JMA)與歐洲中期天氣預報中心(ECMWF)">JMA / Open-Meteo</span>
            <button type="button" class="weather-refresh-btn" data-refresh-weather="1" title="重新取得最新天氣預報">🔄 更新</button>
          </div>
        </div>
        ${fallbackNoticeHtml}

        ${renderForecastDayBodySection(s, true)}
        ${nextDayBlockHtml}
        ${currentBarHtml}
        <div class="weather-advice-bar ${isRefAdvice ? "is-ref-advice" : ""}">💡 ${escapeHtml(advice)}</div>

        <div style="display:flex;align-items:center;justify-content:space-between;margin-top:6px;font-size:10.5px;color:#64748b;">
          <span>⏱️ 最後更新：${updatedClock}（每 15 分鐘自動更新）</span>
          <a href="${jmaLink}" target="_blank" rel="noopener noreferrer" style="color:#0284c7;text-decoration:none;font-weight:700;">
            日本氣象廳雲圖 ➔
          </a>
        </div>
      </div>
    `;
  }

  function bindWeatherCardActions(rootEl, place) {
    if (!rootEl) return;
    rootEl.querySelectorAll("[data-refresh-weather]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        btn.textContent = "⏳ 更新中...";
        fetchAllSpotsAndHotelsWeather(true).finally(() => {
          if (place && state.selectedPlaceId === place.id) {
            refreshWeatherUIInDOM();
          }
        });
      });
    });
  }

  function refreshWeatherUIInDOM() {
    // 0. 更新 daySummaryBanner 內的當日景點即時天氣總覽（僅重綁天氣區塊，避免重複綁定收合按鈕）
    if (state.selectedDay !== "all") {
      const bannerSlot = document.getElementById("dayBannerWeatherSlot");
      if (bannerSlot) {
        bannerSlot.innerHTML = buildDayBannerWeatherOverviewHtml(Number(state.selectedDay));
        bindDaySummaryWeatherActions(bannerSlot);
      }
    }

    // 1. 更新清單內所有可見景點與飯店的迷你天氣徽章（不重置捲軸位置）
    document.querySelectorAll("[data-weather-badge-slot]").forEach((slot) => {
      const pid = slot.getAttribute("data-weather-badge-slot");
      const p = placeById.get(pid);
      if (p) {
        slot.innerHTML = buildMiniWeatherBadgeHtml(p);
      }
    });

    // 2. 更新目前已開啟的景點／飯店詳細卡片與地圖彈出視窗
    if (state.selectedPlaceId) {
      const sel = placeById.get(state.selectedPlaceId);
      if (sel && (sel.category === "spot" || sel.category === "hotel")) {
        const detailSlot = document.getElementById("detail-weather-slot");
        if (detailSlot) {
          detailSlot.innerHTML = buildDetailWeatherCardHtml(sel);
          bindWeatherCardActions(detailSlot, sel);
        }
        const popupSlot = document.getElementById("popup-weather-slot");
        if (popupSlot) {
          popupSlot.innerHTML = buildPopupWeatherHtml(sel);
        }
      }
    }
  }

  function buildOpenMeteoUrl(latsStr, lngsStr) {
    return (
      `https://api.open-meteo.com/v1/forecast?latitude=${latsStr}&longitude=${lngsStr}` +
      `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m,snow_depth` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,precipitation_probability_max,snowfall_sum,wind_speed_10m_max` +
      `&hourly=temperature_2m,precipitation_probability,weather_code,snow_depth` +
      `&forecast_days=16&past_days=2&timezone=Asia%2FTokyo`
    );
  }

  // 同源 Open-Meteo 全球積雪模型請求（補足日本氣象廳 JMA 區域模型未輸出的 snow_depth 地表積雪厚度欄位）
  function buildOpenMeteoSnowDepthUrl(latsStr, lngsStr) {
    return (
      `https://api.open-meteo.com/v1/forecast?latitude=${latsStr}&longitude=${lngsStr}` +
      `&models=gfs_seamless&current=snow_depth&hourly=snow_depth` +
      `&forecast_days=16&past_days=2&timezone=Asia%2FTokyo`
    );
  }

  function mergeOpenMeteoSnowDepth(primaryItem, snowItem) {
    if (!primaryItem || !snowItem) return primaryItem;

    if (primaryItem.current && snowItem.current) {
      if (primaryItem.current.snow_depth == null && snowItem.current.snow_depth != null) {
        primaryItem.current.snow_depth = snowItem.current.snow_depth;
      }
    }

    if (
      primaryItem.hourly &&
      Array.isArray(primaryItem.hourly.time) &&
      snowItem.hourly &&
      Array.isArray(snowItem.hourly.time) &&
      Array.isArray(snowItem.hourly.snow_depth)
    ) {
      const snowByTime = new Map();
      for (let i = 0; i < snowItem.hourly.time.length; i++) {
        const val = snowItem.hourly.snow_depth[i];
        if (val != null) {
          snowByTime.set(snowItem.hourly.time[i], val);
        }
      }

      if (!Array.isArray(primaryItem.hourly.snow_depth)) {
        primaryItem.hourly.snow_depth = new Array(primaryItem.hourly.time.length).fill(null);
      }

      for (let j = 0; j < primaryItem.hourly.time.length; j++) {
        if (primaryItem.hourly.snow_depth[j] == null) {
          const tKey = primaryItem.hourly.time[j];
          if (snowByTime.has(tKey)) {
            primaryItem.hourly.snow_depth[j] = snowByTime.get(tKey);
          }
        }
      }
    }

    return primaryItem;
  }

  function loadCachedWeather() {
    try {
      const raw = localStorage.getItem(WEATHER_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!parsed || !parsed.savedAt || !parsed.byPlaceId || typeof parsed.byPlaceId !== "object") {
        return;
      }
      const savedDate = new Date(parsed.savedAt);
      const ageMs = Date.now() - savedDate.getTime();
      // 保留 12 小時內的氣象快取供山區／弱網環境開啟即刻顯示，超過 14 分鐘仍會在背景自動刷新
      if (isNaN(ageMs) || ageMs < 0 || ageMs > 12 * 3600 * 1000) {
        return;
      }
      const restored = {};
      Object.keys(parsed.byPlaceId).forEach((pid) => {
        const entry = parsed.byPlaceId[pid];
        if (entry && entry.daily) {
          restored[pid] = {
            ...entry,
            fetchedAt: entry.fetchedAt ? new Date(entry.fetchedAt) : savedDate
          };
        }
      });
      if (Object.keys(restored).length > 0) {
        state.weatherByPlaceId = restored;
        state.weatherFetchedAt = savedDate;
      }
    } catch (_) {
      // ignore localStorage read errors
    }
  }

  function saveCachedWeather() {
    try {
      localStorage.setItem(
        WEATHER_STORAGE_KEY,
        JSON.stringify({
          savedAt: (state.weatherFetchedAt || new Date()).toISOString(),
          byPlaceId: state.weatherByPlaceId
        })
      );
    } catch (_) {
      // ignore localStorage quota / private mode errors
    }
  }

  async function fetchSinglePlaceWeather(place) {
    if (!place) return;
    try {
      const latStr = place.lat.toFixed(4);
      const lngStr = place.lng.toFixed(4);
      const [mainRes, snowRes] = await Promise.allSettled([
        fetchWithTimeout(buildOpenMeteoUrl(latStr, lngStr), {}, 7000),
        fetchWithTimeout(buildOpenMeteoSnowDepthUrl(latStr, lngStr), {}, 7000)
      ]);

      if (mainRes.status !== "fulfilled" || !mainRes.value.ok) return;
      const mainJson = await mainRes.value.json();
      const item = Array.isArray(mainJson) ? mainJson[0] : mainJson;

      if (snowRes.status === "fulfilled" && snowRes.value.ok) {
        try {
          const snowJson = await snowRes.value.json();
          const snowItem = Array.isArray(snowJson) ? snowJson[0] : snowJson;
          mergeOpenMeteoSnowDepth(item, snowItem);
        } catch (_) {
          // ignore snow supplement parse error
        }
      }

      if (item && item.daily) {
        state.weatherByPlaceId[place.id] = {
          ...item,
          fetchedAt: new Date()
        };
        saveCachedWeather();
        refreshWeatherUIInDOM();
      }
    } catch (_) {
      // ignore single fetch failure
    }
  }

  async function fetchAllSpotsAndHotelsWeather(force = false) {
    if (state.weatherFetchInFlight) return;
    if (
      !force &&
      state.weatherFetchedAt &&
      Date.now() - state.weatherFetchedAt.getTime() < 14 * 60 * 1000
    ) {
      return;
    }

    const targets = DATA.places.filter((p) => p.category === "hotel" || p.category === "spot");
    if (targets.length === 0) return;

    state.weatherFetchInFlight = true;
    try {
      const lats = targets.map((p) => p.lat.toFixed(4)).join(",");
      const lngs = targets.map((p) => p.lng.toFixed(4)).join(",");

      const [mainRes, snowRes] = await Promise.allSettled([
        fetchWithTimeout(buildOpenMeteoUrl(lats, lngs), {}, 9000),
        fetchWithTimeout(buildOpenMeteoSnowDepthUrl(lats, lngs), {}, 9000)
      ]);

      if (mainRes.status !== "fulfilled" || !mainRes.value.ok) {
        throw new Error("Open-Meteo HTTP unavailable");
      }

      const json = await mainRes.value.json();
      const list = Array.isArray(json) ? json : [json];

      let snowList = [];
      if (snowRes.status === "fulfilled" && snowRes.value.ok) {
        try {
          const snowJson = await snowRes.value.json();
          snowList = Array.isArray(snowJson) ? snowJson : [snowJson];
        } catch (_) {
          snowList = [];
        }
      }

      const now = new Date();
      targets.forEach((place, idx) => {
        const item = list[idx];
        if (item && item.daily) {
          if (snowList[idx]) {
            mergeOpenMeteoSnowDepth(item, snowList[idx]);
          }
          state.weatherByPlaceId[place.id] = {
            ...item,
            fetchedAt: now
          };
        }
      });
      state.weatherFetchedAt = now;
      saveCachedWeather();
      refreshWeatherUIInDOM();
    } catch (_) {
      // 若批次查詢因網路瞬斷失敗，當使用者點選個別景點或飯店時仍會自動觸發單點補抓
    } finally {
      state.weatherFetchInFlight = false;
    }
  }

  // ==================== Real-Time On-Screen Flight Status Engine ====================
  function extractClockHHMM(timeStr, fallbackStr) {
    if (!timeStr) return fallbackStr || "--:--";
    const trimmed = String(timeStr).trim();
    const m = trimmed.match(/(\d{1,2}:\d{2})/);
    return m ? m[1].padStart(5, "0") : fallbackStr || "--:--";
  }

  function parseIsoCalendarUtcMs(isoStr) {
    const s = String(isoStr || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const parts = s.split("-").map(Number);
    const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    if (
      isNaN(dt.getTime()) ||
      dt.getUTCFullYear() !== parts[0] ||
      dt.getUTCMonth() !== parts[1] - 1 ||
      dt.getUTCDate() !== parts[2]
    ) {
      return null;
    }
    return dt.getTime();
  }

  function computeIsoDayDiff(baseIso, targetIso) {
    const b = parseIsoCalendarUtcMs(baseIso);
    const t = parseIsoCalendarUtcMs(targetIso);
    if (b == null || t == null) return 0;
    return Math.round((t - b) / 86400000);
  }

  function formatIsoShortMonthDay(isoStr) {
    if (parseIsoCalendarUtcMs(isoStr) == null) return "";
    return String(isoStr).trim().slice(5).replace("-", "/");
  }

  function classifyFlightStatus(rawStatusText, flight, nowDate, adsbInfo, hasLiveOfficial = true) {
    const s = String(rawStatusText || "").trim();
    const upper = s.toUpperCase();
    const hasInAirAdsb = Boolean(adsbInfo && adsbInfo.inAir);

    // 若明確標記尚無目標航班即時資料（hasLiveOfficial === false），絕不將非目標日期預覽樣本之 statusRaw 當成正式航班狀態（BUG-017G）
    if (hasLiveOfficial === false && s) {
      return {
        badgeText: "🧪 日期預覽｜尚無目標航班即時資料",
        badgeClass: "preview",
        progressPct: 0,
        conflictWarning: ""
      };
    }

    const dep = new Date(flight.depIso);
    const arr = new Date(flight.arrIso);
    const totalMs = Math.max(1, arr.getTime() - dep.getTime());
    const elapsedPct = Math.min(
      96,
      Math.max(5, Math.round(((nowDate.getTime() - dep.getTime()) / totalMs) * 100))
    );

    const isNegatedOrPlanned =
      /尚未|未起飛|未離站|未離場|未出發|未飛|未到達|未抵達|未到|未降落|預計|預定|準備|延後|推遲|ESTIMATED|EXPECTED|SCHEDULED|\bNOT\b|PRE-/.test(
        upper
      );

    // 1. 取消 / 停飛（最高優先，絕不被 ADS-B 訊號覆蓋）
    if (/取消|停飛|CANCEL/.test(upper)) {
      return {
        badgeText: `🔴 ${s}`,
        badgeClass: "cancelled",
        progressPct: 0,
        conflictWarning: hasInAirAdsb
          ? "⚠️ 官方狀態顯示取消，但公開雷達偵測到同呼號訊號，請務必以航空公司與機場櫃台最新公告為準。"
          : ""
      };
    }

    // 2. 已抵達 / 降落（排除「預計抵達／尚未抵達／NOT ARRIVED」等否定或預告字眼）
    if (!isNegatedOrPlanned && /抵達|到達|已到|降落|ARRIVED|LANDED/.test(upper)) {
      return {
        badgeText: `🟣 ${s}`,
        badgeClass: "arrived",
        progressPct: 100,
        conflictWarning: hasInAirAdsb
          ? "⚠️ 官方看板顯示航班已抵達，但公開雷達仍有同呼號空中訊號（可能為後續航段或訊號延遲），請以機場現場看板為準。"
          : ""
      };
    }

    // 3a. 明確延誤 / 時間更改 / 轉降（含成田英文看板 NEW TIME）
    if (
      /延誤|時間更改|改時|晚分|延後|推遲|不準時|非準時|不準點|非準點|轉降|DIVERT|DELAY|TIME CHANGE|NEW TIME|RESCHEDULE|LATE|NOT ON TIME/.test(
        upper
      )
    ) {
      return {
        badgeText: `🟠 ${s}`,
        badgeClass: "delayed",
        progressPct: hasInAirAdsb ? (nowDate >= dep && nowDate <= arr ? elapsedPct : 35) : 5,
        conflictWarning: hasInAirAdsb
          ? "📡 空中雷達偵測到航機飛行中，惟官方狀態有延誤或異動提示，最新起降時間請一併參考機場看板。"
          : ""
      };
    }

    // 3b. 時間未定 / 狀態異常 / 不正常 / 登機門更改（與明確延誤分開標示，不誤判為綠燈準點）
    if (
      /未定|待定|待確認|不正常|非正常|異常|登機門更改|登機口變更|變更|CHANGE|TBD|PENDING|HOLD|ABNORMAL|IRREGULAR/.test(
        upper
      )
    ) {
      return {
        badgeText: `🟡 ${s}`,
        badgeClass: "pending",
        progressPct: hasInAirAdsb ? (nowDate >= dep && nowDate <= arr ? elapsedPct : 35) : 5,
        conflictWarning: hasInAirAdsb
          ? "📡 空中雷達偵測到航機飛行中，惟官方狀態待確認或有異動提示，請留意機場最新公告。"
          : ""
      };
    }

    // 4. 實際起飛 / 已飛 / 離站（排除「尚未起飛／預計起飛／NOT DEPARTED」等字眼）
    if (
      !isNegatedOrPlanned &&
      /出發|已飛|起飛|離站|離場|飛行中|DEPARTED|AIRBORNE|IN FLIGHT|EN ROUTE|TAKEOFF/.test(upper)
    ) {
      return {
        badgeText: `✈️ ${s}`,
        badgeClass: "airborne",
        progressPct: nowDate >= dep ? elapsedPct : 35,
        conflictWarning: ""
      };
    }

    // 4b. 登機完畢 / 登機結束 / 艙門關閉（含成田官方「登機完畢 / GATE CLOSE」，區別於開放登機中之 boarding）
    if (
      !/尚未|未關閉|未結束|\bNOT\b/.test(upper) &&
      /登機完畢|登機結束|截止登機|停止登機|關閉登機|艙門關閉|關艙|GATE CLOSE|GATE CLOSED|BOARDING CLOSED|BOARDING ENDED|DOOR CLOSED/.test(
        upper
      )
    ) {
      return {
        badgeText: `🔵 ${s}`,
        badgeClass: "gateclosed",
        progressPct: hasInAirAdsb ? (nowDate >= dep ? elapsedPct : 35) : 18,
        conflictWarning: ""
      };
    }

    // 5. 登機中 / 前往登機口 / 最後召集（含成田官方「請前往登機口 / GO TO GATE / 最後登機廣播」，排除「登機手續」與否定字詞）
    if (
      !/尚未|未登機|未開放|未開始|暫緩|登機手續|\bNOT\b/.test(upper) &&
      /登機|前往登機口|前往登機門|最後召集|催促|艙門|BOARDING|FINAL CALL|GATE OPEN|LAST CALL|GO TO GATE|PROCEED TO GATE/.test(
        upper
      )
    ) {
      return {
        badgeText: `🔵 ${s}`,
        badgeClass: "boarding",
        progressPct: 10,
        conflictWarning: ""
      };
    }

    // 6. 報到中 / 辦理登機手續 / 開放櫃台（排除否定字詞）
    if (
      !/尚未|未報到|未開放|未開始|\bNOT\b/.test(upper) &&
      /報到|登機手續|櫃台|櫃檯|CHECK-IN|CHECK IN|CHECKING IN/.test(upper)
    ) {
      return {
        badgeText: `🔵 ${s}`,
        badgeClass: "checkin",
        progressPct: 5,
        conflictWarning: ""
      };
    }

    // 7. 明確準時 / 準點（嚴格排除「不正常／非準時／NOT ON TIME」等否定字詞）
    if (!/不|非|未|\bNOT\b/.test(upper) && /準時|準點|正常|ON TIME|ONTIME/.test(upper)) {
      if (hasInAirAdsb) {
        return {
          badgeText: `✈️ ${s}（飛行中）`,
          badgeClass: "airborne",
          progressPct: nowDate >= dep && nowDate <= arr ? elapsedPct : 55,
          conflictWarning: ""
        };
      }
      return {
        badgeText: `🟢 ${s}`,
        badgeClass: "ontime",
        progressPct: 4,
        conflictWarning: ""
      };
    }

    // 8. 其他非空未知或預告狀態字串（如「尚未起飛」、「預計起飛」、「洽航空公司」）：以中性燈號原樣呈現，不誤標綠燈
    if (s) {
      return {
        badgeText: `⚪ ${s}`,
        badgeClass: "unknown",
        progressPct: 0,
        conflictWarning: ""
      };
    }

    // 9. 官方狀態欄為空白時：若有即時 ADS-B 空中訊號則顯示飛行中，否則僅中性提示表定參考（絕不假裝已抵達 100%）
    if (hasInAirAdsb) {
      return {
        badgeText: "✈️ 空中飛行中 IN AIR",
        badgeClass: "airborne",
        progressPct: nowDate >= dep && nowDate <= arr ? elapsedPct : 55,
        conflictWarning: ""
      };
    }
    if (!hasLiveOfficial) {
      return {
        badgeText: "⚪ 尚無即時連線（依表定時刻顯示）",
        badgeClass: "scheduled",
        progressPct: 0,
        conflictWarning: ""
      };
    }
    if (dep.getTime() - nowDate.getTime() <= 180 * 60000 && dep.getTime() > nowDate.getTime()) {
      return {
        badgeText: "🔵 表定報到時段（待機場更新狀態）",
        badgeClass: "checkin",
        progressPct: 5,
        conflictWarning: ""
      };
    }
    return {
      badgeText: "⚪ 表定時刻（待機場公布即時狀態）",
      badgeClass: "scheduled",
      progressPct: 0,
      conflictWarning: ""
    };
  }

  function parseValidOfficialTimestamp(rawVal, maxAgeMs = 7 * 24 * 3600 * 1000) {
    if (!rawVal) return null;
    const d = rawVal instanceof Date ? rawVal : new Date(rawVal);
    const ms = d.getTime();
    if (isNaN(ms)) return null;
    const ageMs = Date.now() - ms;
    if (ageMs < -5 * 60000 || ageMs > maxAgeMs) return null;
    return d;
  }

  function extractHttpLastModifiedDate(resp) {
    try {
      if (!resp || !resp.headers || typeof resp.headers.get !== "function") return null;
      const lm = resp.headers.get("last-modified");
      return parseValidOfficialTimestamp(lm);
    } catch (_) {
      return null;
    }
  }

  // 雙機場（起飛機場 depLeg ＋ 抵達機場 arrLeg）狀態優先序合併器：
  // 1. 若其中一端為實際目標航班日資料、另一端為不同日預覽樣本，維持目標日期資料優先，絕不以預覽樣本覆蓋（BUG-017F / BUG-017G）。
  // 2. 若兩端皆非目標航班日期（僅有預覽樣本），絕不將預覽樣本狀態或進度作為目標航班正式狀態，統一回傳中性「日期預覽｜尚無目標航班即時資料」與 0% 進度（BUG-017G）。
  // 3. 雙端皆為目標航班日資料時：取消 > 抵達端已到達 > 延誤 > 待確認 > 已起飛 > 登機完畢(GATE CLOSE) > 登機中(含 GO TO GATE) > 報到中 > 準點。
  function resolveDualLegFlightStatus(depLeg, arrLeg, flight, nowDate, adsbInfo, hasLiveOfficial) {
    const depHasLeg = Boolean(depLeg && typeof depLeg === "object");
    const arrHasLeg = Boolean(arrLeg && typeof arrLeg === "object");
    const depRaw = depHasLeg && depLeg.statusRaw ? String(depLeg.statusRaw).trim() : "";
    const arrRaw = arrHasLeg && arrLeg.statusRaw ? String(arrLeg.statusRaw).trim() : "";

    const depMatchesTarget = Boolean(
      depHasLeg && !depLeg.isDemoSample && depLeg.schedDateIso === flight.flightDate
    );
    const arrMatchesTarget = Boolean(
      arrHasLeg && !arrLeg.isDemoSample && arrLeg.schedDateIso === flight.flightDate
    );

    if (depMatchesTarget && !arrMatchesTarget) {
      return classifyFlightStatus(depRaw, flight, nowDate, adsbInfo, true);
    }
    if (arrMatchesTarget && !depMatchesTarget) {
      return classifyFlightStatus(arrRaw, flight, nowDate, adsbInfo, true);
    }
    if (!depMatchesTarget && !arrMatchesTarget) {
      if (depHasLeg || arrHasLeg) {
        return {
          badgeText: "🧪 日期預覽｜尚無目標航班即時資料",
          badgeClass: "preview",
          progressPct: 0,
          conflictWarning: ""
        };
      }
      return classifyFlightStatus("", flight, nowDate, adsbInfo, false);
    }

    if (!depRaw && !arrRaw) {
      return classifyFlightStatus("", flight, nowDate, adsbInfo, true);
    }
    if (depRaw && !arrRaw) {
      return classifyFlightStatus(depRaw, flight, nowDate, adsbInfo, true);
    }
    if (!depRaw && arrRaw) {
      return classifyFlightStatus(arrRaw, flight, nowDate, adsbInfo, true);
    }

    const cDep = classifyFlightStatus(depRaw, flight, nowDate, adsbInfo, true);
    const cArr = classifyFlightStatus(arrRaw, flight, nowDate, adsbInfo, true);

    if (cDep.badgeClass === "cancelled") return cDep;
    if (cArr.badgeClass === "cancelled") return cArr;
    if (cArr.badgeClass === "arrived") return cArr;
    if (cDep.badgeClass === "delayed") return cDep;
    if (cArr.badgeClass === "delayed") return cArr;
    if (cDep.badgeClass === "pending") return cDep;
    if (cArr.badgeClass === "pending") return cArr;
    if (cDep.badgeClass === "airborne") return cDep;
    if (cArr.badgeClass === "airborne") return cArr;
    if (cDep.badgeClass === "gateclosed") return cDep;
    if (cDep.badgeClass === "boarding") return cDep;
    if (cDep.badgeClass === "checkin") return cDep;
    if (cDep.badgeClass === "ontime") return cDep;
    if (cArr.badgeClass === "ontime") return cArr;
    return cDep;
  }

  // 相容封裝：委派至獨立拆分之桃園機場模組 (window.AirportFidsRegistry -> TPE)
  function parseTaoyuanFidsTxt(rawText, dateCtx, metaOptions = {}) {
    const reg = window.AirportFidsRegistry;
    const tpeProvider = reg && reg.getProvider("TPE");
    if (!tpeProvider || typeof tpeProvider.parseCsv !== "function") return {};

    const queries = (DATA.tripInfo.flights || []).map((f) => ({
      key: f.id,
      flightCode: f.flightCode,
      direction: f.depAirportCode === "TPE" ? "D" : "A",
      targetDate: f.flightDate
    }));
    return tpeProvider.parseCsv(rawText, queries, {
      ...metaOptions,
      isSimulated: Boolean(dateCtx && dateCtx.isSimulated)
    });
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 5500) {
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const resp = await fetch(
        url,
        controller ? { ...options, signal: controller.signal } : options
      );
      if (timer) clearTimeout(timer);
      return resp;
    } catch (err) {
      if (timer) clearTimeout(timer);
      throw err;
    }
  }

  // 建立航班 JSON 候選網址（優先並行讀取 GitHub Raw 最新提交檔以繞開 GITHUB_TOKEN 不觸發 GitHub Pages 重部署之限制，並保留同網域備援）
  function buildFlightStatusJsonCandidates() {
    const ts = Date.now();
    const candidates = [];
    try {
      const host = String(window.location.hostname || "").toLowerCase();
      const pathParts = String(window.location.pathname || "")
        .split("/")
        .filter((seg) => seg && !seg.endsWith(".html"));
      if (host.endsWith(".github.io")) {
        const owner = host.replace(/\.github\.io$/, "");
        if (owner && pathParts.length >= 1) {
          const repo = pathParts[0];
          const subDir = pathParts.slice(1).join("/");
          const relJson = subDir ? `${subDir}/flight-status.json` : "flight-status.json";
          candidates.push({
            url: `https://raw.githubusercontent.com/${owner}/${repo}/main/${relJson}?t=${ts}`,
            isRaw: true
          });
        }
      }
    } catch (_) {
      // ignore URL parse error
    }

    const defaultRaw = `https://raw.githubusercontent.com/leo20035/html/main/TravelTokyo2026/flight-status.json?t=${ts}`;
    if (!candidates.some((c) => c.url.indexOf("raw.githubusercontent.com/leo20035/html/") !== -1)) {
      candidates.push({ url: defaultRaw, isRaw: true });
    }
    candidates.push({ url: `./flight-status.json?t=${ts}`, isRaw: false });
    return candidates;
  }

  // 先過濾掉異常未來時間戳（超過 +5 分鐘）或逾時超過 120 分鐘之無效候選，再依 updatedAt 由新到舊排序，避免異常時間戳排第一導致有效備援被略過
  function selectFreshFlightStatusPayloads(rawPayloads, nowMs = Date.now()) {
    if (!Array.isArray(rawPayloads)) return [];
    return rawPayloads
      .filter((item) => {
        if (
          !item ||
          !item.json ||
          typeof item.json.flights !== "object" ||
          item.json.flights === null
        ) {
          return false;
        }
        if (typeof item.tsMs !== "number" || !Number.isFinite(item.tsMs)) {
          return false;
        }
        const ageMinutes = (nowMs - item.tsMs) / 60000;
        return ageMinutes >= -5 && ageMinutes <= 120;
      })
      .sort((a, b) => b.tsMs - a.tsMs);
  }

  function inspectSyncedLegFromJson(
    rawLeg,
    flight,
    fallbackAirportCode,
    fallbackDir,
    metaCtx,
    isLegacyFlatTpe = false
  ) {
    if (rawLeg === null || rawLeg === undefined) {
      return { leg: null, rejectedAsInvalidOrExpired: false };
    }
    if (typeof rawLeg !== "object" || Array.isArray(rawLeg)) {
      return { leg: null, rejectedAsInvalidOrExpired: true };
    }
    const schedIso = String(rawLeg.schedDateIso || "").trim();
    if (!schedIso || !/^\d{4}-\d{2}-\d{2}$/.test(schedIso)) {
      return { leg: null, rejectedAsInvalidOrExpired: true };
    }

    const apCode = String(rawLeg.airportCode || fallbackAirportCode || "").toUpperCase();
    const hasAirportsDict = Boolean(
      metaCtx && metaCtx.airportsMeta && typeof metaCtx.airportsMeta === "object"
    );
    const apMeta =
      hasAirportsDict &&
      metaCtx.airportsMeta[apCode] &&
      typeof metaCtx.airportsMeta[apCode] === "object"
        ? metaCtx.airportsMeta[apCode]
        : null;
    const allowLegacyTpeFallback = Boolean(
      isLegacyFlatTpe && !hasAirportsDict && apCode === "TPE" && metaCtx && metaCtx.isLegacyTpePayload
    );

    // 各航段與所屬機場獨立判斷同步時效（BUG-017C）：
    // 1. 若航段本身帶有 syncedAt，必須直接通過 120 分鐘效期驗證（過期或無效即拒絕，絕不用機場或頂層時戳掩蓋）。
    // 2. 若航段未帶 syncedAt，僅可採用所屬機場之 airports[apCode].syncedAt（舊版單一桃園扁平 JSON 則保留相容）。
    // 3. 若缺少有效之個別航段及所屬機場同步時戳，立即拒絕並允許前端備援查詢，絕不直接視為有效即時資料。
    const hasOwnLegSync =
      rawLeg.syncedAt !== undefined &&
      rawLeg.syncedAt !== null &&
      String(rawLeg.syncedAt).trim() !== "";
    const hasApSync = Boolean(
      apMeta &&
        apMeta.syncedAt !== undefined &&
        apMeta.syncedAt !== null &&
        String(apMeta.syncedAt).trim() !== ""
    );

    let rawSyncCandidate = null;
    if (hasOwnLegSync) {
      rawSyncCandidate = rawLeg.syncedAt;
    } else if (hasApSync) {
      rawSyncCandidate = apMeta.syncedAt;
    } else if (allowLegacyTpeFallback) {
      rawSyncCandidate = metaCtx.officialSyncedAt;
    }

    const legSyncAt = parseValidOfficialTimestamp(rawSyncCandidate, 120 * 60000);
    if (!legSyncAt) {
      return { leg: null, rejectedAsInvalidOrExpired: true };
    }

    const isSimulated = Boolean(metaCtx && metaCtx.isSimulated);
    if (schedIso !== flight.flightDate && !isSimulated) {
      return { leg: null, rejectedAsInvalidOrExpired: false };
    }

    const hasOwnPub =
      rawLeg.officialPublishedAt !== undefined &&
      rawLeg.officialPublishedAt !== null &&
      String(rawLeg.officialPublishedAt).trim() !== "";
    const rawPubCandidate = hasOwnPub
      ? rawLeg.officialPublishedAt
      : apMeta && apMeta.officialPublishedAt
      ? apMeta.officialPublishedAt
      : allowLegacyTpeFallback
      ? metaCtx.defaultPublishedAt
      : null;
    const legPubAt = parseValidOfficialTimestamp(rawPubCandidate, 24 * 3600 * 1000);

    return {
      leg: {
        ...rawLeg,
        airportCode: apCode,
        direction: String(rawLeg.direction || fallbackDir || "D").toUpperCase(),
        isDemoSample: schedIso !== flight.flightDate,
        officialPublishedAt: legPubAt,
        officialSyncedAt: legSyncAt,
        officialUpdatedAt: legPubAt || legSyncAt,
        sourceName:
          apCode === "NRT"
            ? metaCtx && metaCtx.isRaw
              ? "成田機場官方資料 (NRT GitHub Raw 同步)"
              : "成田機場官方資料 (NRT GitHub 同步)"
            : metaCtx && metaCtx.isRaw
            ? "桃園機場官方資料 (TPE GitHub Raw 同步)"
            : "桃園機場官方資料 (TPE GitHub 同步)"
      },
      rejectedAsInvalidOrExpired: false
    };
  }

  function normalizeSyncedLegFromJson(
    rawLeg,
    flight,
    fallbackAirportCode,
    fallbackDir,
    metaCtx,
    isLegacyFlatTpe = false
  ) {
    return inspectSyncedLegFromJson(
      rawLeg,
      flight,
      fallbackAirportCode,
      fallbackDir,
      metaCtx,
      isLegacyFlatTpe
    ).leg;
  }

  function evaluateLegFreshness(leg, airportCode, roleLabel) {
    const ap = String(airportCode || "").toUpperCase();
    const apShortName = ap === "NRT" ? "成田 NRT" : ap === "TPE" ? "桃機 TPE" : ap;
    if (!leg) {
      return {
        airportCode: ap,
        apShortName,
        roleLabel,
        hasLeg: false,
        isDemoSample: false,
        schedDateIso: "",
        publishedAt: null,
        syncedAt: null,
        refAt: null,
        ageMin: null,
        isStale: false,
        summaryText: `${apShortName} 尚無即時資料`,
        staleWarnText: ""
      };
    }

    const pubAt =
      leg.officialPublishedAt instanceof Date && !isNaN(leg.officialPublishedAt.getTime())
        ? leg.officialPublishedAt
        : null;
    const syncAt =
      leg.officialSyncedAt instanceof Date && !isNaN(leg.officialSyncedAt.getTime())
        ? leg.officialSyncedAt
        : null;
    const refAt = pubAt || syncAt;
    const ageMin = refAt ? Math.max(0, Math.round((Date.now() - refAt.getTime()) / 60000)) : null;
    const ageTag = ageMin != null ? (ageMin <= 1 ? "1 分鐘內" : `${ageMin} 分鐘前`) : "";
    const isStale = Boolean(!leg.isDemoSample && ageMin != null && ageMin > 30);

    let summaryText;
    if (pubAt && syncAt) {
      summaryText = `${apShortName} 官方發布 ${formatTimeHHMMSS(pubAt)}（${ageTag}）・同步 ${formatTimeHHMMSS(
        syncAt
      )}`;
    } else if (pubAt) {
      summaryText = `${apShortName} 官方發布 ${formatTimeHHMMSS(pubAt)}（${ageTag}）`;
    } else if (syncAt) {
      summaryText = `${apShortName} 伺服器同步 ${formatTimeHHMMSS(
        syncAt
      )}（${ageTag}，官方未附發布時戳）`;
    } else {
      summaryText = `${apShortName} 即時擷取（官方發布時間未知）`;
    }

    const staleBasis = pubAt ? "官方發布" : "伺服器同步";
    const staleWarnText = isStale
      ? `${roleLabel}（${apShortName}）資料距${staleBasis}已 ${ageMin} 分鐘`
      : "";

    return {
      airportCode: ap,
      apShortName,
      roleLabel,
      hasLeg: true,
      isDemoSample: Boolean(leg.isDemoSample),
      schedDateIso: leg.schedDateIso || "",
      publishedAt: pubAt,
      syncedAt: syncAt,
      refAt,
      ageMin,
      isStale,
      summaryText,
      staleWarnText
    };
  }

  // 協調讀取「桃園機場 (TPE)」與「成田機場 (NRT)」獨立模組資料：
  // 1. 優先由 GitHub Actions 雙源同步 JSON 讀取起降雙端 (depLeg + arrLeg)
  // 2. 依各機場獨立紀錄同步狀態（BUG-017B）：桃園查無目標航班絕不阻擋成田機場獨立查詢，反之亦然
  async function fetchDualAirportOfficialFids(activeFlights, dateCtx) {
    const flightsToResolve =
      Array.isArray(activeFlights) && activeFlights.length > 0
        ? activeFlights
        : DATA.tripInfo.flights || [];
    const isSimulated = Boolean(dateCtx && dateCtx.isSimulated);
    const byFlightId = {};
    const freshOfficialSyncedAirports = new Set();
    const rejectedBackendLegKeys = new Set();

    try {
      const candidates = buildFlightStatusJsonCandidates();
      const settled = await Promise.allSettled(
        candidates.map(async (cand) => {
          const resp = await fetchWithTimeout(cand.url, { cache: "no-store" }, 4000);
          if (!resp.ok) return null;
          const json = await resp.json();
          if (!json || !json.updatedAt || !json.flights) return null;
          const tsMs = new Date(json.updatedAt).getTime();
          if (isNaN(tsMs)) return null;
          return { json, tsMs, isRaw: cand.isRaw };
        })
      );

      const nowMs = Date.now();
      const fulfilledPayloads = settled
        .filter((r) => r.status === "fulfilled" && r.value)
        .map((r) => r.value);
      const freshPayloads = selectFreshFlightStatusPayloads(fulfilledPayloads, nowMs);

      for (let pIdx = 0; pIdx < freshPayloads.length; pIdx++) {
        const best = freshPayloads[pIdx];
        const json = best.json;
        const officialSyncedAt = new Date(best.tsMs);
        const defaultPublishedAt = parseValidOfficialTimestamp(
          json.officialPublishedAt,
          24 * 3600 * 1000
        );
        const flightRecords = Object.values(json.flights || {}).filter(
          (r) => r && typeof r === "object"
        );
        const hasDualLegStructure = flightRecords.some(
          (r) => "depLeg" in r || "arrLeg" in r || "depAirportCode" in r || "arrAirportCode" in r
        );
        const isLegacyTpePayload = Boolean(
          !json.airports && json.syncedFromOfficial && !hasDualLegStructure
        );

        const metaCtx = {
          isSimulated,
          isRaw: best.isRaw,
          officialSyncedAt,
          defaultPublishedAt,
          airportsMeta: json.airports || null,
          isLegacyTpePayload
        };

        // 逐機場獨立紀錄是否已由後端成功直連同步且仍在 120 分鐘效期內
        if (json.airports && typeof json.airports === "object") {
          Object.keys(json.airports).forEach((apKey) => {
            const apInfo = json.airports[apKey];
            if (
              apInfo &&
              apInfo.ok === true &&
              parseValidOfficialTimestamp(apInfo.syncedAt, 120 * 60000)
            ) {
              freshOfficialSyncedAirports.add(String(apKey).toUpperCase());
            }
          });
        } else if (isLegacyTpePayload) {
          // 舊版單一機場扁平 JSON 僅代表 TPE 已同步，NRT 仍須允許前端獨立補抓
          freshOfficialSyncedAirports.add("TPE");
        }

        let matchedAny = false;
        flightsToResolve.forEach((f) => {
          const rec = json.flights[f.flightCode];
          if (rec !== undefined && rec !== null && typeof rec !== "object") {
            rejectedBackendLegKeys.add(`${f.id}:dep`);
            rejectedBackendLegKeys.add(`${f.id}:arr`);
            return;
          }
          if (!rec || typeof rec !== "object") return;

          const hasDualKeysOnRec =
            "depLeg" in rec || "arrLeg" in rec || "depAirportCode" in rec || "arrAirportCode" in rec;

          const depCheck = inspectSyncedLegFromJson(
            rec.depLeg,
            f,
            f.depAirportCode,
            "D",
            metaCtx,
            false
          );
          const arrCheck = inspectSyncedLegFromJson(
            rec.arrLeg,
            f,
            f.arrAirportCode,
            "A",
            metaCtx,
            false
          );
          let depLeg = depCheck.leg;
          let arrLeg = arrCheck.leg;

          if (depCheck.rejectedAsInvalidOrExpired) {
            rejectedBackendLegKeys.add(`${f.id}:dep`);
          }
          if (arrCheck.rejectedAsInvalidOrExpired) {
            rejectedBackendLegKeys.add(`${f.id}:arr`);
          }

          // 相容舊版單一桃園機場扁平結構之 flight-status.json
          if (!hasDualKeysOnRec && !depLeg && !arrLeg) {
            if (f.depAirportCode === "TPE") {
              const legCheck = inspectSyncedLegFromJson(rec, f, "TPE", "D", metaCtx, true);
              depLeg = legCheck.leg;
              if (legCheck.rejectedAsInvalidOrExpired) {
                rejectedBackendLegKeys.add(`${f.id}:dep`);
              }
            } else if (f.arrAirportCode === "TPE") {
              const legCheck = inspectSyncedLegFromJson(rec, f, "TPE", "A", metaCtx, true);
              arrLeg = legCheck.leg;
              if (legCheck.rejectedAsInvalidOrExpired) {
                rejectedBackendLegKeys.add(`${f.id}:arr`);
              }
            }
          }

          if (depLeg || arrLeg || rec.telemetry) {
            const prevPair = byFlightId[f.id] || {
              depLeg: null,
              arrLeg: null,
              telemetry: null,
              routeMeta: null
            };
            byFlightId[f.id] = {
              depLeg: prevPair.depLeg || depLeg,
              arrLeg: prevPair.arrLeg || arrLeg,
              telemetry: prevPair.telemetry || (!isSimulated && rec.telemetry ? rec.telemetry : null),
              routeMeta: prevPair.routeMeta || rec.routeMeta || null
            };
            matchedAny = true;
          }
        });

        if (
          matchedAny &&
          flightsToResolve.every((f) => byFlightId[f.id] && byFlightId[f.id].depLeg && byFlightId[f.id].arrLeg)
        ) {
          break;
        }
      }
    } catch (_) {
      // fallback to frontend modular providers below
    }

    // 2. 針對尚未取得之個別機場端點（起飛端或抵達端分開檢查）：
    //    若該端在後端 JSON 因過期(>120m)或缺少有效時戳遭拒絕（rejectedBackendLegKeys），
    //    即使 freshOfficialSyncedAirports 已記錄該機場同步成功，仍必須允許該端獨立進行前端備援查詢（BUG-017C）。
    const reg = window.AirportFidsRegistry;
    if (reg) {
      const missingQueries = [];
      flightsToResolve.forEach((f) => {
        const current = byFlightId[f.id] || { depLeg: null, arrLeg: null };
        const depAp = String(f.depAirportCode || "").toUpperCase();
        const arrAp = String(f.arrAirportCode || "").toUpperCase();
        const depRejected = rejectedBackendLegKeys.has(`${f.id}:dep`);
        const arrRejected = rejectedBackendLegKeys.has(`${f.id}:arr`);

        if (
          !current.depLeg &&
          reg.getProvider(depAp) &&
          (isSimulated || depRejected || !freshOfficialSyncedAirports.has(depAp))
        ) {
          missingQueries.push({
            key: `${f.id}:dep`,
            flightId: f.id,
            role: "depLeg",
            airportCode: depAp,
            direction: "D",
            flightCode: f.flightCode,
            targetDate: f.flightDate
          });
        }
        if (
          !current.arrLeg &&
          reg.getProvider(arrAp) &&
          (isSimulated || arrRejected || !freshOfficialSyncedAirports.has(arrAp))
        ) {
          missingQueries.push({
            key: `${f.id}:arr`,
            flightId: f.id,
            role: "arrLeg",
            airportCode: arrAp,
            direction: "A",
            flightCode: f.flightCode,
            targetDate: f.flightDate
          });
        }
      });

      if (missingQueries.length > 0) {
        const fetchedLegs = await reg.fetchLegsByAirport(missingQueries, { isSimulated });
        missingQueries.forEach((q) => {
          const leg = fetchedLegs[q.key];
          if (leg) {
            if (!byFlightId[q.flightId]) {
              byFlightId[q.flightId] = { depLeg: null, arrLeg: null };
            }
            byFlightId[q.flightId][q.role] = leg;
          }
        });
      }
    }

    return byFlightId;
  }

  // 僅於「實際搭機追蹤時段（起飛前 2 小時至有效降落後 3 小時）」啟用即時航機定位雷達，避免非當班機號誤判
  function isFlightInLiveRadarWindow(flight, dateCtx) {
    if (!flight || (dateCtx && dateCtx.isSimulated)) return false;
    const depMs = new Date(flight.depIso).getTime();
    const schedArrMs = new Date(flight.arrIso).getTime();
    if (isNaN(depMs) || isNaN(schedArrMs)) return false;
    const live = state.liveFlightData ? state.liveFlightData[flight.id] : null;
    const effArrMs =
      live && live.hasLiveOfficial && typeof live.estArrUtcMs === "number" && live.estArrUtcMs > schedArrMs
        ? live.estArrUtcMs
        : schedArrMs;
    const nowMs = Date.now();
    return nowMs >= depMs - 2 * 3600000 && nowMs <= effArrMs + 3 * 3600000;
  }

  // 委派至獨立拆分之 Tier-1 國際公開航空模組（Flightradar24 -> FlightAware -> 全球 ADS-B / OpenSky）
  async function fetchInternationalFlightData(activeFlights, radarEligibleFlights, dateCtx) {
    const reg = window.AirportFidsRegistry;
    if (!reg || typeof reg.fetchInternationalFlights !== "function") {
      return {};
    }
    const liveRadarIds = new Set((radarEligibleFlights || []).map((f) => f.id));
    return reg.fetchInternationalFlights(activeFlights, {
      isSimulated: Boolean(dateCtx && dateCtx.isSimulated),
      liveRadarIds
    });
  }

  function mergePrimaryAndSupplementLeg(primaryLeg, supplementLeg) {
    if (!primaryLeg) return supplementLeg || null;
    if (!supplementLeg) return primaryLeg;
    const merged = { ...primaryLeg };
    [
      "terminal",
      "terminalShort",
      "gate",
      "counter",
      "baggage",
      "lobby",
      "schedClock",
      "estClock",
      "statusRaw",
      "aircraft",
      "officialPublishedAt"
    ].forEach((k) => {
      if (!merged[k] && supplementLeg[k]) {
        merged[k] = supplementLeg[k];
      }
    });
    return merged;
  }

  const AIRPORT_DISPLAY_LABELS = {
    TPE: { termPrefix: "桃機", gatePrefix: "桃園", city: "台北桃園", full: "桃園國際機場" },
    TSA: { termPrefix: "松山", gatePrefix: "松山", city: "台北松山", full: "台北松山機場" },
    KHH: { termPrefix: "高機", gatePrefix: "高雄", city: "高雄小港", full: "高雄國際機場" },
    RMQ: { termPrefix: "中機", gatePrefix: "台中", city: "台中清泉崗", full: "台中國際機場" },
    NRT: { termPrefix: "成田", gatePrefix: "成田", city: "東京成田", full: "東京成田國際機場" },
    HND: { termPrefix: "羽田", gatePrefix: "羽田", city: "東京羽田", full: "東京羽田國際機場" },
    KIX: { termPrefix: "關西", gatePrefix: "關西", city: "大阪關西", full: "大阪關西國際機場" },
    FUK: { termPrefix: "福岡", gatePrefix: "福岡", city: "福岡", full: "福岡國際機場" },
    CTS: { termPrefix: "新千歲", gatePrefix: "新千歲", city: "札幌新千歲", full: "新千歲機場" },
    OKA: { termPrefix: "那霸", gatePrefix: "那霸", city: "沖繩那霸", full: "那霸國際機場" },
    NGO: { termPrefix: "中部", gatePrefix: "名古屋", city: "名古屋中部", full: "中部國際機場" },
    ICN: { termPrefix: "仁川", gatePrefix: "仁川", city: "首爾仁川", full: "仁川國際機場" },
    BKK: { termPrefix: "曼谷", gatePrefix: "曼谷", city: "曼谷", full: "曼谷蘇凡納布機場" },
    SIN: { termPrefix: "樟宜", gatePrefix: "樟宜", city: "新加坡", full: "新加坡樟宜機場" }
  };

  function getUniversalAirportDisplay(apCode, fallbackCity) {
    const code = String(apCode || "").toUpperCase();
    if (AIRPORT_DISPLAY_LABELS[code]) return AIRPORT_DISPLAY_LABELS[code];
    const regMeta =
      window.AirportFidsRegistry &&
      window.AirportFidsRegistry.utils &&
      window.AirportFidsRegistry.utils.getAirportMeta
        ? window.AirportFidsRegistry.utils.getAirportMeta(code)
        : null;
    const city = fallbackCity || (regMeta && regMeta.city) || code;
    const full = (regMeta && regMeta.name) || `${city}機場`;
    return { termPrefix: city, gatePrefix: city, city, full };
  }

  function scheduleNextFlightRefresh() {
    if (state.flightRefreshTimerId) {
      clearTimeout(state.flightRefreshTimerId);
      state.flightRefreshTimerId = null;
    }
    const dateCtx = getCurrentDateContext();
    const flights = (DATA.tripInfo && DATA.tripInfo.flights) || [];
    let bestIntervalMs = null;

    flights.forEach((f) => {
      const sched = evaluateFlightTrackingSchedule(f, dateCtx);
      if (sched.active && typeof sched.frontendIntervalMs === "number") {
        if (bestIntervalMs === null || sched.frontendIntervalMs < bestIntervalMs) {
          bestIntervalMs = sched.frontendIntervalMs;
        }
      }
    });

    if (bestIntervalMs !== null) {
      state.flightRefreshTimerId = setTimeout(() => {
        refreshAllLiveFlightStatuses();
      }, bestIntervalMs);
    } else {
      // 非追蹤期（早於起飛前 12h 或晚於降落後 12h）：不發送任何外部 API 請求，僅每 5 分鐘在本地檢查是否已跨入起飛前 12 小時
      state.flightRefreshTimerId = setTimeout(() => {
        const checkCtx = getCurrentDateContext();
        const anyNowActive = flights.some(
          (f) => evaluateFlightTrackingSchedule(f, checkCtx).active
        );
        updateHeaderFlightBadge();
        if (anyNowActive) {
          refreshAllLiveFlightStatuses();
        } else {
          renderSidebarLiveFlightBanner();
          scheduleNextFlightRefresh();
        }
      }, 5 * 60 * 1000);
    }
  }

  async function refreshAllLiveFlightStatuses(options = {}) {
    const forceAll = Boolean(options && options.forceAll);
    const dateCtx = getCurrentDateContext();
    const allFlights = (DATA.tripInfo && DATA.tripInfo.flights) || [];
    const targetFlights = forceAll
      ? allFlights
      : allFlights.filter((f) => evaluateFlightTrackingSchedule(f, dateCtx).active);

    updateHeaderFlightBadge();
    if (targetFlights.length === 0 || state.flightFetchInFlight) {
      renderSidebarLiveFlightBanner();
      scheduleNextFlightRefresh();
      return;
    }

    state.flightFetchInFlight = true;
    targetFlights.forEach((f) => {
      if (!state.liveFlightData[f.id]) {
        state.liveFlightData[f.id] = { loading: true };
      } else {
        state.liveFlightData[f.id].loading = true;
      }
    });
    renderSidebarLiveFlightBanner();

    const radarEligibleFlights = targetFlights.filter((f) =>
      isFlightInLiveRadarWindow(f, dateCtx)
    );

    // 優先查詢 Tier-1 國際航班模組（Flightradar24 / FlightAware / 全球公開 ADS-B），其次以 Tier-2 各機場官方模組備援與補充櫃台／轉盤
    const [intlById, fidsById] = await Promise.all([
      fetchInternationalFlightData(targetFlights, radarEligibleFlights, dateCtx),
      fetchDualAirportOfficialFids(targetFlights, dateCtx)
    ]);

    const now = new Date();
    targetFlights.forEach((f) => {
      const intlEntry = intlById[f.id] || {};
      const fidsPair = fidsById[f.id] || { depLeg: null, arrLeg: null, telemetry: null };
      const depLeg = mergePrimaryAndSupplementLeg(intlEntry.depLeg, fidsPair.depLeg);
      const arrLeg = mergePrimaryAndSupplementLeg(intlEntry.arrLeg, fidsPair.arrLeg);
      const anyLeg = depLeg || arrLeg;
      const adsb = intlEntry.telemetry || fidsPair.telemetry || null;

      const schedDepDefault = extractClockHHMM(f.depTime, "--:--");
      const schedArrDefault = extractClockHHMM(f.arrTime, "--:--");

      let schedDepClock = schedDepDefault;
      let estDepClock = schedDepDefault;
      let schedArrClock = schedArrDefault;
      let estArrClock = schedArrDefault;
      let depDayOffset = 0;
      let arrDayOffset = 0;
      let estDepShortDate = "";
      let estArrShortDate = "";
      let estArrUtcMs = null;

      const depDisp = getUniversalAirportDisplay(f.depAirportCode, f.depCity);
      const arrDisp = getUniversalAirportDisplay(f.arrAirportCode, f.arrCity);
      const isOutbound = homeAirportSet.has(String(f.depAirportCode || "").toUpperCase());
      let depTermShort = f.depTerminalDefault || (isOutbound ? "T1" : "T2");
      let arrTermShort = f.arrTerminalDefault || (isOutbound ? "T2" : "T1");

      if (depLeg) {
        schedDepClock = depLeg.schedClock || schedDepDefault;
        estDepClock = depLeg.estClock || schedDepClock;
        depTermShort =
          depLeg.terminalShort ||
          (depLeg.terminal
            ? depLeg.terminal.replace(new RegExp(`^${depDisp.termPrefix}\\s*`), "").split(" ")[0]
            : depTermShort);
        const baseDepIso = depLeg.schedDateIso || f.flightDate;
        const targetDepIso = depLeg.estDateIso || baseDepIso;
        depDayOffset = computeIsoDayDiff(baseDepIso, targetDepIso);
        if (depDayOffset !== 0) {
          estDepShortDate = formatIsoShortMonthDay(targetDepIso);
        }
      }

      if (arrLeg) {
        schedArrClock = arrLeg.schedClock || schedArrDefault;
        estArrClock = arrLeg.estClock || schedArrClock;
        arrTermShort =
          arrLeg.terminalShort ||
          (arrLeg.terminal
            ? arrLeg.terminal.replace(new RegExp(`^${arrDisp.termPrefix}\\s*`), "").split(" ")[0]
            : arrTermShort);
        const baseArrIso = arrLeg.schedDateIso || f.flightDate;
        const targetArrIso = arrLeg.estDateIso || baseArrIso;
        arrDayOffset = computeIsoDayDiff(baseArrIso, targetArrIso);
        if (arrDayOffset !== 0) {
          estArrShortDate = formatIsoShortMonthDay(targetArrIso);
        }
        const arrIsoStr = String(f.arrIso || "").trim();
        const tzPart =
          arrIsoStr.length >= 6 && (arrIsoStr[arrIsoStr.length - 6] === "+" || arrIsoStr[arrIsoStr.length - 6] === "-")
            ? arrIsoStr.slice(-6)
            : "Z";
        if (targetArrIso && estArrClock && estArrClock !== "--:--") {
          const parsedEstMs = new Date(`${targetArrIso}T${estArrClock}:00${tzPart}`).getTime();
          if (!isNaN(parsedEstMs)) {
            estArrUtcMs = parsedEstMs;
          }
        }
      }

      const terminal = `${depDisp.termPrefix} ${depTermShort} ➔ ${arrDisp.termPrefix} ${arrTermShort}`;

      const depIsDemo = Boolean(
        depLeg && (depLeg.isDemoSample || (depLeg.schedDateIso && depLeg.schedDateIso !== f.flightDate))
      );
      const arrIsDemo = Boolean(
        arrLeg && (arrLeg.isDemoSample || (arrLeg.schedDateIso && arrLeg.schedDateIso !== f.flightDate))
      );
      const hasAnyDemoLeg = depIsDemo || arrIsDemo;
      const isDemoSample = Boolean(
        anyLeg && (!depLeg || depIsDemo) && (!arrLeg || arrIsDemo)
      );
      const hasLiveOfficial = Boolean(
        (depLeg && !depIsDemo) || (arrLeg && !arrIsDemo)
      );

      const depSampleDate = depLeg && depLeg.schedDateIso ? depLeg.schedDateIso : "";
      const arrSampleDate = arrLeg && arrLeg.schedDateIso ? arrLeg.schedDateIso : "";
      const depSampleShort = depSampleDate
        ? formatIsoShortMonthDay(depSampleDate) || depSampleDate
        : "";
      const arrSampleShort = arrSampleDate
        ? formatIsoShortMonthDay(arrSampleDate) || arrSampleDate
        : "";
      const depStatusRaw = depLeg && depLeg.statusRaw ? String(depLeg.statusRaw).trim() : "";
      const arrStatusRaw = arrLeg && arrLeg.statusRaw ? String(arrLeg.statusRaw).trim() : "";

      const tagDemoVal = (val, isDemoLeg, shortDateStr) => {
        if (!val || val === "待公布") return val || "待公布";
        return isDemoLeg && shortDateStr ? `${val} (${shortDateStr}樣本)` : val;
      };

      let gateLabel;
      let gateTooltip;
      let gate = "待公布";
      let gateIsDemo = false;
      let counterOrBaggageLabel;
      let counterOrBaggageVal;
      let cbIsDemo = false;
      let fourthCellLabel;
      let fourthCellVal;
      let fourthIsDemo = false;

      const defaultAircraftLabel = f.airline ? `${f.airline}客機` : "排定客機";
      const targetLegAircraft =
        (adsb && adsb.aircraft) ||
        (depLeg && !depIsDemo && depLeg.aircraft) ||
        (arrLeg && !arrIsDemo && arrLeg.aircraft) ||
        "";
      const demoAircraftLeg = !targetLegAircraft
        ? (depLeg && depIsDemo && depLeg.aircraft ? depLeg : null) ||
          (arrLeg && arrIsDemo && arrLeg.aircraft ? arrLeg : null)
        : null;
      const demoAircraftShort =
        demoAircraftLeg && demoAircraftLeg.schedDateIso
          ? formatIsoShortMonthDay(demoAircraftLeg.schedDateIso) || demoAircraftLeg.schedDateIso
          : "";
      const knownAircraft = targetLegAircraft
        ? targetLegAircraft
        : demoAircraftLeg
        ? tagDemoVal(demoAircraftLeg.aircraft, true, demoAircraftShort)
        : defaultAircraftLabel;

      const defaultOutboundCounterHint =
        (DATA.tripInfo &&
          DATA.tripInfo.meetup &&
          DATA.tripInfo.meetup.defaultDepCounterHint) ||
        "待公布";

      if (isOutbound) {
        gateLabel = `${depDisp.gatePrefix}出發登機門`;
        gateTooltip = `${depDisp.full}出境登機門`;
        if (depLeg && depLeg.gate) {
          gate = tagDemoVal(depLeg.gate, depIsDemo, depSampleShort);
          gateIsDemo = depIsDemo;
        } else {
          gate = "待公布";
        }

        counterOrBaggageLabel = `${depDisp.gatePrefix}報到櫃台`;
        if (depLeg && depLeg.counter) {
          counterOrBaggageVal = tagDemoVal(`${depLeg.counter} 櫃台`, depIsDemo, depSampleShort);
          cbIsDemo = depIsDemo;
        } else {
          counterOrBaggageVal = defaultOutboundCounterHint;
        }

        const arrParts = [];
        if (arrLeg && arrLeg.gate) arrParts.push(`${arrLeg.gate} 門`);
        if (arrLeg && arrLeg.lobby) arrParts.push(arrLeg.lobby);
        if (arrLeg && arrLeg.baggage) arrParts.push(`${arrLeg.baggage} 號轉盤`);
        if (arrParts.length > 0) {
          fourthCellLabel = `${arrDisp.gatePrefix}抵達機門 / 大廳`;
          fourthCellVal = tagDemoVal(arrParts.join("・"), arrIsDemo, arrSampleShort);
          fourthIsDemo = arrIsDemo;
        } else {
          fourthCellLabel = `${arrDisp.gatePrefix}抵達 / 機型`;
          if (arrLeg) {
            fourthCellVal =
              arrIsDemo && arrSampleShort
                ? `${arrDisp.termPrefix} ${arrTermShort}（${arrSampleShort}樣本待公布）`
                : `${arrDisp.termPrefix} ${arrTermShort}（待公布機門）`;
            fourthIsDemo = arrIsDemo;
          } else {
            fourthCellVal = knownAircraft;
            fourthIsDemo = Boolean(demoAircraftLeg);
          }
        }
      } else {
        const preferTargetArrGate = Boolean(
          arrLeg && !arrIsDemo && arrLeg.gate && (!depLeg || (depIsDemo && !depLeg.gate))
        );
        if (!preferTargetArrGate && (depLeg || !(arrLeg && arrLeg.gate))) {
          gateLabel = `${depDisp.gatePrefix}出發登機門`;
          gateTooltip = `${depDisp.full}出境登機門（請併同現場看板確認）`;
          if (depLeg && depLeg.gate) {
            gate = tagDemoVal(depLeg.gate, depIsDemo, depSampleShort);
            gateIsDemo = depIsDemo;
          } else {
            gate = "待公布";
          }
        } else {
          gateLabel = `${arrDisp.gatePrefix}抵達機門`;
          gateTooltip = `${arrDisp.full}入境停靠機門（${depDisp.gatePrefix}出發登機門請依現場看板為準）`;
          gate = tagDemoVal(arrLeg.gate, arrIsDemo, arrSampleShort);
          gateIsDemo = arrIsDemo;
        }

        counterOrBaggageLabel = `${depDisp.gatePrefix}報到櫃台`;
        if (depLeg && depLeg.counter) {
          counterOrBaggageVal = tagDemoVal(
            `${depDisp.termPrefix} ${depTermShort}・${depLeg.counter} 櫃台`,
            depIsDemo,
            depSampleShort
          );
          cbIsDemo = depIsDemo;
        } else {
          counterOrBaggageVal = "待公布";
        }

        const homeArrParts = [];
        if (arrLeg && arrLeg.baggage) homeArrParts.push(`${arrLeg.baggage} 號轉盤`);
        if (arrLeg && arrLeg.gate && (depLeg && !preferTargetArrGate)) {
          homeArrParts.push(`${arrLeg.gate} 機門`);
        }
        fourthCellLabel = `${arrDisp.termPrefix}行李轉盤`;
        if (homeArrParts.length > 0) {
          fourthCellVal = tagDemoVal(homeArrParts.join("・"), arrIsDemo, arrSampleShort);
          fourthIsDemo = arrIsDemo;
        } else {
          fourthCellVal = "待公布";
        }
      }

      let sourceName = "表定時刻自動推算（待國際平台或機場公布即時異動）";
      const intlProviderLabel = adsb && adsb.provider ? adsb.provider : "";
      if (depLeg && arrLeg) {
        const bothSynced = Boolean(depLeg.officialSyncedAt || arrLeg.officialSyncedAt);
        const intlPrefix = intlProviderLabel ? `${intlProviderLabel} 國際優先 ＋ ` : "";
        sourceName = bothSynced
          ? `${intlPrefix}${depDisp.termPrefix} (${f.depAirportCode}) ＋ ${arrDisp.termPrefix} (${f.arrAirportCode}) 雙機場同步`
          : `${intlPrefix}${depDisp.termPrefix} (${f.depAirportCode}) ＋ ${arrDisp.termPrefix} (${f.arrAirportCode}) 即時連線`;
      } else if (anyLeg) {
        sourceName = intlProviderLabel ? `${intlProviderLabel} ＋ ${anyLeg.sourceName}` : anyLeg.sourceName;
      } else if (adsb && (adsb.inAir || adsb.onGround)) {
        sourceName = `${intlProviderLabel || "國際 ADS-B"} 即時航機追蹤`;
      }

      const depFreshness = evaluateLegFreshness(depLeg, f.depAirportCode, "起飛端");
      const arrFreshness = evaluateLegFreshness(arrLeg, f.arrAirportCode, "抵達端");
      const legsDateMismatch = Boolean(
        depSampleDate && arrSampleDate && depSampleDate !== arrSampleDate
      );

      const classified = resolveDualLegFlightStatus(
        depLeg,
        arrLeg,
        f,
        dateCtx.now,
        adsb,
        hasLiveOfficial
      );

      state.liveFlightData[f.id] = {
        loading: false,
        fetchedAt: now,
        manualLoaded: forceAll,
        estArrUtcMs,
        depFreshness,
        arrFreshness,
        hasLiveOfficial,
        sourceName,
        isDemoSample,
        hasAnyDemoLeg,
        depIsDemo,
        arrIsDemo,
        depSampleDate,
        arrSampleDate,
        depSampleShort,
        arrSampleShort,
        depStatusRaw,
        arrStatusRaw,
        legsDateMismatch,
        badgeText: classified.badgeText,
        badgeClass: classified.badgeClass,
        progressPct: classified.progressPct,
        conflictWarning: classified.conflictWarning || "",
        terminal,
        gateLabel,
        gateTooltip,
        gate,
        gateIsDemo,
        counterOrBaggageLabel,
        counterOrBaggageVal,
        cbIsDemo,
        fourthCellLabel,
        fourthCellVal,
        fourthIsDemo,
        aircraft: knownAircraft,
        schedDepClock,
        estDepClock,
        depDayOffset,
        estDepShortDate,
        schedArrClock,
        estArrClock,
        arrDayOffset,
        estArrShortDate,
        hasDepLeg: Boolean(depLeg),
        hasArrLeg: Boolean(arrLeg),
        adsb
      };
    });

    state.flightFetchInFlight = false;

    renderSidebarLiveFlightBanner();
    const modal = document.getElementById("tripInfoModal");
    if (modal && !modal.classList.contains("hidden")) {
      renderTripInfoModal();
    }
    if (state.selectedPlaceId) {
      const sel = placeById.get(state.selectedPlaceId);
      if (sel && sel.category === "airport") {
        renderDetailCard(sel);
      }
    }

    scheduleNextFlightRefresh();
  }

  function buildOnScreenFidsBoardHtml(flight, win, dateCtx) {
    const live = state.liveFlightData[flight.id];
    const schedDepDefault = extractClockHHMM(flight.depTime, "--:--");
    const schedArrDefault = extractClockHHMM(flight.arrTime, "--:--");

    const badgeClass = live && live.badgeClass ? live.badgeClass : "scheduled";
    const badgeText =
      live && !live.loading && live.badgeText
        ? live.badgeText
        : live && live.loading
        ? "🔄 讀取即時狀態中..."
        : "🟢 準備載入狀態";

    const estDep = (live && live.estDepClock) || schedDepDefault;
    const schedDep = (live && live.schedDepClock) || schedDepDefault;
    const estArr = (live && live.estArrClock) || schedArrDefault;
    const schedArr = (live && live.schedArrClock) || schedArrDefault;
    const depDayOffset = live && typeof live.depDayOffset === "number" ? live.depDayOffset : 0;
    const arrDayOffset = live && typeof live.arrDayOffset === "number" ? live.arrDayOffset : 0;
    const estDepShortDate = live && live.estDepShortDate ? live.estDepShortDate : "";
    const estArrShortDate = live && live.estArrShortDate ? live.estArrShortDate : "";
    const depChanged = estDep !== schedDep || depDayOffset !== 0;
    const arrChanged = estArr !== schedArr || arrDayOffset !== 0;
    const isPurePreview = Boolean(live && (live.isDemoSample || live.badgeClass === "preview"));
    const pct = isPurePreview
      ? 0
      : live && typeof live.progressPct === "number"
      ? live.progressPct
      : 0;

    const depIsDemo = Boolean(live && live.depIsDemo);
    const arrIsDemo = Boolean(live && live.arrIsDemo);
    const depSampleShort =
      live && (live.depSampleShort || (live.depSampleDate && formatIsoShortMonthDay(live.depSampleDate)))
        ? live.depSampleShort || formatIsoShortMonthDay(live.depSampleDate)
        : "";
    const arrSampleShort =
      live && (live.arrSampleShort || (live.arrSampleDate && formatIsoShortMonthDay(live.arrSampleDate)))
        ? live.arrSampleShort || formatIsoShortMonthDay(live.arrSampleDate)
        : "";

    const depOffsetBadgeHtml =
      depDayOffset !== 0
        ? ` <span class="fids-day-offset">${depDayOffset > 0 ? `+${depDayOffset}` : depDayOffset}日</span>`
        : "";
    const arrOffsetBadgeHtml =
      arrDayOffset !== 0
        ? ` <span class="fids-day-offset">${arrDayOffset > 0 ? `+${arrDayOffset}` : arrDayOffset}日</span>`
        : "";
    const depCrossDateHtml =
      depDayOffset !== 0 && estDepShortDate
        ? `<div class="fids-time-date-alert">${escapeHtml(estDepShortDate)} 起飛${
            depIsDemo && depSampleShort ? ` (${escapeHtml(depSampleShort)}樣本)` : ""
          }</div>`
        : "";
    const arrCrossDateHtml =
      arrDayOffset !== 0 && estArrShortDate
        ? `<div class="fids-time-date-alert">${escapeHtml(estArrShortDate)} 抵達${
            arrIsDemo && arrSampleShort ? ` (${escapeHtml(arrSampleShort)}樣本)` : ""
          }</div>`
        : "";

    const depMainClass = depIsDemo ? "preview-sample" : depChanged ? "changed" : "";
    const arrMainClass = arrIsDemo ? "preview-sample" : arrChanged ? "changed" : "";
    const depMainSampleBadgeHtml =
      depIsDemo && depSampleShort
        ? ` <span class="fids-sample-inline-tag">(${escapeHtml(depSampleShort)}樣本${
            depChanged ? "異動" : ""
          })</span>`
        : "";
    const arrMainSampleBadgeHtml =
      arrIsDemo && arrSampleShort
        ? ` <span class="fids-sample-inline-tag">(${escapeHtml(arrSampleShort)}樣本${
            arrChanged ? "異動" : ""
          })</span>`
        : "";

    const depDisp = getUniversalAirportDisplay(flight.depAirportCode, flight.depCity);
    const arrDisp = getUniversalAirportDisplay(flight.arrAirportCode, flight.arrCity);
    const isOutbound = homeAirportSet.has(String(flight.depAirportCode || "").toUpperCase());
    const defaultDepTerm = flight.depTerminalDefault || (isOutbound ? "T1" : "T2");
    const defaultArrTerm = flight.arrTerminalDefault || (isOutbound ? "T2" : "T1");

    const terminal =
      (live && live.terminal) ||
      `${depDisp.termPrefix} ${defaultDepTerm} ➔ ${arrDisp.termPrefix} ${defaultArrTerm}`;
    const gateLabel =
      (live && live.gateLabel) || `${depDisp.gatePrefix}出發登機門`;
    const gateTooltip =
      (live && live.gateTooltip) || `${depDisp.full}出境登機門`;
    const gate = (live && live.gate) || "待公布";
    const gateIsDemo = Boolean(live && live.gateIsDemo);
    const cbLabel =
      (live && live.counterOrBaggageLabel) || `${depDisp.gatePrefix}報到櫃台`;
    const cbVal =
      (live && live.counterOrBaggageVal) ||
      (isOutbound &&
      DATA.tripInfo &&
      DATA.tripInfo.meetup &&
      DATA.tripInfo.meetup.defaultDepCounterHint
        ? DATA.tripInfo.meetup.defaultDepCounterHint
        : "待公布");
    const cbIsDemo = Boolean(live && live.cbIsDemo);
    const fourthCellLabel =
      (live && live.fourthCellLabel) ||
      (isOutbound ? `${arrDisp.gatePrefix}抵達 / 機型` : `${arrDisp.termPrefix}行李轉盤`);
    const fourthCellVal =
      (live && live.fourthCellVal) ||
      (isOutbound ? (flight.airline ? `${flight.airline}客機` : "排定客機") : "待公布");
    const fourthIsDemo = Boolean(live && live.fourthIsDemo);

    const depDemoTagHtml =
      depIsDemo && depSampleShort
        ? ` <span style="color:#fbbf24;">(預覽 ${escapeHtml(depSampleShort)})</span>`
        : "";
    const arrDemoTagHtml =
      arrIsDemo && arrSampleShort
        ? ` <span style="color:#fbbf24;">(預覽 ${escapeHtml(arrSampleShort)})</span>`
        : "";

    const formatLegSampleDetail = (roleText, apCode, sampleDateIso, isDemoLeg, statusRaw, sClock, eClock) => {
      const statusPart = statusRaw ? escapeHtml(statusRaw) : "無狀態字串";
      const timeChanged = Boolean(sClock && eClock && sClock !== eClock);
      const timePart = timeChanged
        ? `時間異動 ${escapeHtml(sClock)}➔${escapeHtml(eClock)}`
        : eClock && eClock !== "--:--"
        ? `預計 ${escapeHtml(eClock)}`
        : "";
      const roleKind = isDemoLeg ? "預覽樣本" : "目標航班";
      return `${roleText} ${escapeHtml(apCode)}〔${escapeHtml(sampleDateIso)} ${roleKind}：${statusPart}${
        timePart ? `・${timePart}` : ""
      }〕`;
    };

    const phaseDesc = describeFlightSchedulePhase(flight, dateCtx.now);
    let telemetryLine = escapeHtml(phaseDesc);
    if (live && live.adsb && live.adsb.inAir) {
      const radarSrc = live.adsb.provider || "國際航跡雷達";
      const regPart = live.adsb.registration ? `｜機身 ${escapeHtml(live.adsb.registration)}` : "";
      const typePart = live.adsb.aircraft ? ` (${escapeHtml(live.adsb.aircraft)})` : "";
      telemetryLine = `📡 <strong>${escapeHtml(radarSrc)} 即時航跡 (${escapeHtml(
        flight.icaoCallsign
      )}${typePart})：</strong>✈️ 空中飛行中${
        live.adsb.altitudeM != null ? `｜高度 ${live.adsb.altitudeM.toLocaleString()} m` : ""
      }${live.adsb.speedKmh != null ? `｜地速 ${live.adsb.speedKmh} km/h` : ""}${regPart}`;
    } else if (live && live.hasAnyDemoLeg) {
      const legDateNotes = [];
      if (live.hasDepLeg && live.depSampleDate) {
        legDateNotes.push(
          formatLegSampleDetail(
            "起飛端",
            flight.depAirportCode,
            live.depSampleDate,
            depIsDemo,
            live.depStatusRaw,
            schedDep,
            estDep
          )
        );
      }
      if (live.hasArrLeg && live.arrSampleDate) {
        legDateNotes.push(
          formatLegSampleDetail(
            "抵達端",
            flight.arrAirportCode,
            live.arrSampleDate,
            arrIsDemo,
            live.arrStatusRaw,
            schedArr,
            estArr
          )
        );
      }
      if (isPurePreview) {
        const mismatchNote = live.legsDateMismatch
          ? " ⚠️ 兩端來自不同日期樣本；"
          : " ";
        telemetryLine = `🧪 <strong>日期預覽模式（目標航班日 ${escapeHtml(
          flight.flightDate
        )} 尚無即時資料）：</strong>${legDateNotes.join(" ｜ ")}${mismatchNote}以上樣本狀態與設施僅供連線測試，非目標日實際航班狀態。`;
      } else {
        telemetryLine = `🧪 <strong>部分航段預覽（目標航班日 ${escapeHtml(
          flight.flightDate
        )}）：</strong>${legDateNotes.join(
          " ｜ "
        )} ⚠️ 兩端來自不同日期，主狀態燈號與航程進度以目標航班日資料為準。`;
      }
    }

    const depFresh = live && live.depFreshness ? live.depFreshness : null;
    const arrFresh = live && live.arrFreshness ? live.arrFreshness : null;
    const staleParts = [];
    if (depFresh && depFresh.isStale && depFresh.staleWarnText) {
      staleParts.push(depFresh.staleWarnText);
    }
    if (arrFresh && arrFresh.isStale && arrFresh.staleWarnText) {
      staleParts.push(arrFresh.staleWarnText);
    }

    let staleOrConflictHtml = "";
    if (live && live.conflictWarning) {
      staleOrConflictHtml = `<div class="fids-stale-warn">${escapeHtml(live.conflictWarning)}</div>`;
    } else if (staleParts.length > 0) {
      staleOrConflictHtml = `<div class="fids-stale-warn">⚠️ ${escapeHtml(
        staleParts.join("；")
      )}，最新登機門、起降與轉盤請以機場現場看板或星宇官網為準。</div>`;
    }

    let updatedStr = "正在連線取得機場即時航班動態...";
    if (live && live.fetchedAt) {
      if ((depFresh && depFresh.hasLeg) || (arrFresh && arrFresh.hasLeg)) {
        const legFreshParts = [];
        if (depFresh) legFreshParts.push(`起飛〔${escapeHtml(depFresh.summaryText)}〕`);
        if (arrFresh) legFreshParts.push(`抵達〔${escapeHtml(arrFresh.summaryText)}〕`);
        updatedStr = `${legFreshParts.join("｜")}・網頁讀取 ${formatTimeHHMMSS(live.fetchedAt)}`;
      } else {
        updatedStr = `${escapeHtml(live.sourceName)}｜網頁檢查 ${formatTimeHHMMSS(live.fetchedAt)}`;
      }
    }

    const reg = window.AirportFidsRegistry;
    const fr24Prov = reg && reg.getInternationalProvider ? reg.getInternationalProvider("FR24") : null;
    const faProv =
      reg && reg.getInternationalProvider ? reg.getInternationalProvider("FLIGHTAWARE") : null;
    const fr24Url =
      fr24Prov && typeof fr24Prov.getTrackingUrl === "function"
        ? fr24Prov.getTrackingUrl(flight)
        : `https://www.flightradar24.com/data/flights/${encodeURIComponent(
            String(flight.flightCode || "").toLowerCase()
          )}`;
    const flightAwareUrl =
      faProv && typeof faProv.getTrackingUrl === "function"
        ? faProv.getTrackingUrl(flight)
        : `https://www.flightaware.com/live/flight/${encodeURIComponent(
            flight.icaoCallsign || flight.flightCode || ""
          )}`;
    const googleUrl = getGoogleFlightStatusUrl(flight);
    const airlineUrl = flight.airlineStatusUrl || "";
    const airlineBtnLabel = flight.airline ? `${flight.airline}官網` : "航空公司官網";

    const depProvider = reg && reg.getProvider ? reg.getProvider(flight.depAirportCode) : null;
    const arrProvider = reg && reg.getProvider ? reg.getProvider(flight.arrAirportCode) : null;
    const depBoardUrl =
      depProvider && typeof depProvider.getBoardUrl === "function"
        ? depProvider.getBoardUrl("D")
        : "";
    const arrBoardUrl =
      arrProvider && typeof arrProvider.getBoardUrl === "function"
        ? arrProvider.getBoardUrl("A")
        : "";
    const depBoardLabel =
      (depProvider && depProvider.shortBoardLabel) || `${depDisp.termPrefix}看板`;
    const arrBoardLabel =
      (arrProvider && arrProvider.shortBoardLabel) || `${arrDisp.termPrefix}看板`;

    const tierInfo = win && win.tierSummary ? win : evaluateFlightTrackingSchedule(flight, dateCtx);
    const tierClass =
      tierInfo.tier === "realtime"
        ? "realtime"
        : tierInfo.tier === "intensive"
        ? "intensive"
        : "moderate";

    return `
      <div class="fids-board">
        <div class="fids-topbar">
          <div class="fids-flight-id">
            <span>✈️ ${escapeHtml(flight.flightCode)}</span>
            <span class="fids-window-tag">${escapeHtml(win.label || tierInfo.label)}</span>
          </div>
          <span class="fids-status-badge ${escapeHtml(badgeClass)}">${escapeHtml(badgeText)}</span>
        </div>
        <div class="fids-tier-strip ${tierClass}">
          <span>${escapeHtml(tierInfo.tierSummary || "📡 智慧分級追蹤中")}</span>
          <span>國際優先 ➔ 機場備援</span>
        </div>

        <div class="fids-body">
          <div class="fids-route-row">
            <div class="fids-airport-col">
              <div class="fids-iata">${escapeHtml(flight.depAirportCode)}</div>
              <div class="fids-city">${escapeHtml(depDisp.city)}</div>
              <div class="fids-time-main ${depMainClass}">預計 ${escapeHtml(estDep)}${depOffsetBadgeHtml}${depMainSampleBadgeHtml}</div>
              ${depCrossDateHtml}
              <div class="fids-time-sched">表訂 ${escapeHtml(schedDep)}${depDemoTagHtml}</div>
            </div>

            <div class="fids-progress-mid ${isPurePreview ? "is-preview" : ""}">
              <span class="fids-plane-icon">✈</span>
              <div class="fids-progress-track">
                <div class="fids-progress-fill" style="width:${pct}%;"></div>
              </div>
              <span style="font-size:10px;color:#94a3b8;text-align:center;">${escapeHtml(flight.duration)}${isPurePreview ? "（預覽）" : ""}</span>
            </div>

            <div class="fids-airport-col right">
              <div class="fids-iata">${escapeHtml(flight.arrAirportCode)}</div>
              <div class="fids-city">${escapeHtml(arrDisp.city)}</div>
              <div class="fids-time-main ${arrMainClass}">預計 ${escapeHtml(estArr)}${arrOffsetBadgeHtml}${arrMainSampleBadgeHtml}</div>
              ${arrCrossDateHtml}
              <div class="fids-time-sched">表訂 ${escapeHtml(schedArr)}${arrDemoTagHtml}</div>
            </div>
          </div>

          <div class="fids-grid">
            <div class="fids-cell">
              <span class="fids-cell-label">航廈</span>
              <span class="fids-cell-val" title="${escapeHtml(terminal)}">${escapeHtml(terminal)}</span>
            </div>
            <div class="fids-cell" title="${escapeHtml(gateTooltip)}">
              <span class="fids-cell-label">${escapeHtml(gateLabel)}</span>
              <span class="fids-cell-val ${gateIsDemo ? "is-demo-val" : ""}" title="${escapeHtml(gate)}">${escapeHtml(gate)}</span>
            </div>
            <div class="fids-cell">
              <span class="fids-cell-label">${escapeHtml(cbLabel)}</span>
              <span class="fids-cell-val ${cbIsDemo ? "is-demo-val" : ""}" title="${escapeHtml(cbVal)}">${escapeHtml(cbVal)}</span>
            </div>
            <div class="fids-cell">
              <span class="fids-cell-label">${escapeHtml(fourthCellLabel)}</span>
              <span class="fids-cell-val ${fourthIsDemo ? "is-demo-val" : ""}" title="${escapeHtml(fourthCellVal)}">${escapeHtml(fourthCellVal)}</span>
            </div>
          </div>

          ${staleOrConflictHtml}
          <div class="fids-telemetry-bar">${telemetryLine}</div>

          <div class="fids-fallback-links">
            <span style="font-size:10.5px;color:#94a3b8;">國際與官方核對連結：</span>
            <a class="fids-backup-link google" href="${fr24Url}" target="_blank" rel="noopener noreferrer">
              📡 Flightradar24
            </a>
            <a class="fids-backup-link google" href="${flightAwareUrl}" target="_blank" rel="noopener noreferrer">
              🛫 FlightAware
            </a>
            <a class="fids-backup-link" href="${googleUrl}" target="_blank" rel="noopener noreferrer">
              🔍 Google 航班
            </a>
            ${
              airlineUrl
                ? `<a class="fids-backup-link" href="${escapeHtml(airlineUrl)}" target="_blank" rel="noopener noreferrer">✈️ ${escapeHtml(airlineBtnLabel)}</a>`
                : ""
            }
            ${
              depBoardUrl
                ? `<a class="fids-backup-link" href="${escapeHtml(depBoardUrl)}" target="_blank" rel="noopener noreferrer">🏢 ${escapeHtml(depBoardLabel)}</a>`
                : ""
            }
            ${
              arrBoardUrl && arrBoardUrl !== depBoardUrl
                ? `<a class="fids-backup-link" href="${escapeHtml(arrBoardUrl)}" target="_blank" rel="noopener noreferrer">🗾 ${escapeHtml(arrBoardLabel)}</a>`
                : ""
            }
          </div>

          <div class="fids-footer">
            <span>📡 ${updatedStr}</span>
            <button type="button" class="fids-refresh-btn" data-refresh-fids="1">🔄 立即更新</button>
          </div>
        </div>
      </div>
    `;
  }

  function bindFidsBoardActions(rootEl) {
    if (!rootEl) return;
    rootEl.querySelectorAll("[data-refresh-fids]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        refreshAllLiveFlightStatuses({ forceAll: btn.getAttribute("data-refresh-fids") === "force" });
      });
    });
  }

  function renderSidebarLiveFlightBanner() {
    const banner = document.getElementById("sidebarLiveFlightBanner");
    if (!banner) return;

    const dateCtx = getCurrentDateContext();
    const activeEntries = (DATA.tripInfo.flights || [])
      .map((f) => ({ flight: f, win: evaluateFlightTrackingSchedule(f, dateCtx) }))
      .filter((item) => item.win.active);

    if (activeEntries.length === 0) {
      banner.classList.add("hidden");
      banner.innerHTML = "";
      return;
    }

    banner.classList.remove("hidden");

    if (state.bannerCollapsed) {
      const codes = activeEntries.map((item) => item.flight.flightCode).join(" / ");
      banner.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;background:#0f172a;color:#fff;padding:7px 12px;border-radius:10px;">
          <span style="font-size:12px;font-weight:700;"><span class="header-live-dot"></span> ✈️ ${escapeHtml(codes)} 即時航班狀態看板</span>
          <button type="button" class="fids-refresh-btn" id="expandFlightBannerBtn">▼ 展開看板</button>
        </div>
      `;
      document.getElementById("expandFlightBannerBtn").addEventListener("click", () => {
        state.bannerCollapsed = false;
        renderSidebarLiveFlightBanner();
      });
      return;
    }

    const bestTier = activeEntries.reduce(
      (acc, cur) => (cur.win.tierRank < acc.tierRank ? cur.win : acc),
      activeEntries[0].win
    );
    const cadenceLabel =
      bestTier.tier === "realtime"
        ? "即時追蹤：每 1 分鐘自動更新"
        : bestTier.tier === "intensive"
        ? "密集追蹤：每 5 分鐘自動更新"
        : "適度追蹤：每 20 分鐘自動更新";

    const boardsHtml = activeEntries
      .map((item) => buildOnScreenFidsBoardHtml(item.flight, item.win, dateCtx))
      .join("");

    banner.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px;margin-bottom:4px;padding:0 2px;">
        <span style="font-size:11.5px;font-weight:800;color:#1e3a8a;">📡 航班動態（${escapeHtml(cadenceLabel)}）</span>
        <button type="button" class="fit-btn" id="collapseFlightBannerBtn">▲ 收合看板</button>
      </div>
      ${boardsHtml}
    `;

    document.getElementById("collapseFlightBannerBtn").addEventListener("click", () => {
      state.bannerCollapsed = true;
      renderSidebarLiveFlightBanner();
    });
    bindFidsBoardActions(banner);
  }

  // ==================== Password-Protected Leader Info (SHA-256 Keystream + MAC) ====================
  const SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];

  function rotr32(x, n) {
    return (x >>> n) | (x << (32 - n));
  }

  function sha256Bytes(msgBytes) {
    const len = msgBytes.length;
    const bitLenHi = Math.floor((len * 8) / 0x100000000);
    const bitLenLo = (len * 8) >>> 0;
    const padLen = (len + 9 + 63) & ~63;
    const buf = new Uint8Array(padLen);
    buf.set(msgBytes, 0);
    buf[len] = 0x80;
    const dv = new DataView(buf.buffer);
    dv.setUint32(padLen - 8, bitLenHi, false);
    dv.setUint32(padLen - 4, bitLenLo, false);

    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;
    const w = new Int32Array(64);

    for (let off = 0; off < padLen; off += 64) {
      for (let i = 0; i < 16; i++) {
        w[i] = dv.getInt32(off + i * 4, false);
      }
      for (let i = 16; i < 64; i++) {
        const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      let f = h5;
      let g = h6;
      let h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
        const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) | 0;
        h = g;
        g = f;
        f = e;
        e = (d + temp1) | 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) | 0;
      }
      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0;
      h5 = (h5 + f) | 0;
      h6 = (h6 + g) | 0;
      h7 = (h7 + h) | 0;
    }

    const out = new Uint8Array(32);
    const outDv = new DataView(out.buffer);
    outDv.setInt32(0, h0, false);
    outDv.setInt32(4, h1, false);
    outDv.setInt32(8, h2, false);
    outDv.setInt32(12, h3, false);
    outDv.setInt32(16, h4, false);
    outDv.setInt32(20, h5, false);
    outDv.setInt32(24, h6, false);
    outDv.setInt32(28, h7, false);
    return out;
  }

  function utf8ToBytes(str) {
    return new TextEncoder().encode(String(str));
  }

  function concatByteArrays(arrays) {
    let total = 0;
    for (let i = 0; i < arrays.length; i++) total += arrays[i].length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (let i = 0; i < arrays.length; i++) {
      out.set(arrays[i], pos);
      pos += arrays[i].length;
    }
    return out;
  }

  function bytesToHexStr(bytes) {
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
  }

  function hexStrToBytes(hex) {
    const clean = String(hex || "").trim();
    const out = new Uint8Array(Math.floor(clean.length / 2));
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  function unlockProtectedLeaderInfo(rawPassword, protectedPayload) {
    if (!protectedPayload || !protectedPayload.saltHex || !protectedPayload.cipherHex || !protectedPayload.tagHex) {
      return null;
    }
    const pwd = String(rawPassword || "").trim();
    if (!pwd) return null;

    try {
      const saltHex = protectedPayload.saltHex;
      const saltBytes = utf8ToBytes(saltHex);
      let dk = sha256Bytes(utf8ToBytes(`${saltHex}:${pwd}`));
      for (let r = 0; r < 4096; r++) {
        dk = sha256Bytes(concatByteArrays([dk, saltBytes]));
      }

      const cipherBytes = hexStrToBytes(protectedPayload.cipherHex);
      const macTagHex = bytesToHexStr(
        sha256Bytes(concatByteArrays([dk, utf8ToBytes(":mac:"), cipherBytes]))
      );
      if (macTagHex !== String(protectedPayload.tagHex).toLowerCase()) {
        return null;
      }

      const plainBytes = new Uint8Array(cipherBytes.length);
      const numBlocks = Math.ceil(cipherBytes.length / 32);
      for (let b = 0; b < numBlocks; b++) {
        const ks = sha256Bytes(concatByteArrays([dk, utf8ToBytes(`:enc:${b}`)]));
        for (let j = 0; j < 32; j++) {
          const idx = b * 32 + j;
          if (idx >= cipherBytes.length) break;
          plainBytes[idx] = cipherBytes[idx] ^ ks[j];
        }
      }

      const jsonText = new TextDecoder("utf-8").decode(plainBytes);
      const parsed = JSON.parse(jsonText);
      if (
        parsed &&
        parsed.name &&
        parsed.twPhone &&
        parsed.jpPhone &&
        parsed.officialMeetBaseUrl &&
        parsed.escortPhone &&
        parsed.dispatchPhone
      ) {
        return parsed;
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  function getEyeSvgMarkup(isOff) {
    if (isOff) {
      return `<svg class="leader-eye-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
    }
    return `<svg class="leader-eye-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`;
  }

  function buildOfficialLinkCardInnerHtml(info) {
    const leaderCfg = (info && info.leader) || {};
    const unlocked = state.leaderUnlockedData;
    const isUnlocked = Boolean(unlocked && unlocked.officialMeetBaseUrl);
    const groupCodePrefix =
      info && info.groupCode
        ? `<span style="user-select:all;">${escapeHtml(info.groupCode)}</span>`
        : "";
    const titleHtml = `<h3>📘 ${groupCodePrefix}官方說明會與完整行程資訊</h3>`;

    if (isUnlocked) {
      const initialOfficialUrl = buildOfficialLionTravelUrl(new Date(), unlocked.officialMeetBaseUrl);
      return `
        ${titleHtml}
        <div style="font-size:12.5px;color:#334155;">
          點選下方按鈕將自動帶入當下最新 24 小時制時間戳記，開啟官方線上說明會與行程表：
        </div>
        <a
          id="officialItineraryLink"
          class="official-itinerary-btn"
          href="${escapeHtml(initialOfficialUrl)}"
          target="_blank"
          rel="noopener noreferrer"
        >
          🔗 開啟官方行程資訊（即時最新連結）
        </a>
        <div id="officialLinkPreview" style="font-size:11px;color:#64748b;margin-top:6px;word-break:break-all;">
          連結格式：${escapeHtml(unlocked.officialMeetBaseUrl)}?[點選當下24小時制時間]
        </div>
      `;
    }

    const maskedHint =
      leaderCfg.maskedOfficialHint ||
      "🔒 官方行程按鈕已隱藏（請由下方「領隊與緊急聯絡資訊」點選眼睛輸入密碼一併顯示）";

    return `
      ${titleHtml}
      <div class="leader-masked-val" style="font-size:12.5px;">${escapeHtml(maskedHint)}</div>
    `;
  }

  function buildMeetupCardInnerHtml(info) {
    const meetup = (info && info.meetup) || {};
    const unlocked = state.leaderUnlockedData;
    const isUnlocked = Boolean(unlocked && unlocked.escortPhone && unlocked.dispatchPhone);

    const escortLineHtml = isUnlocked
      ? `第一航廈 <a href="tel:${escapeHtml(unlocked.escortPhone)}">${escapeHtml(
          unlocked.escortPhoneDisplay
        )}</a>（緊急調度 <a href="tel:${escapeHtml(unlocked.dispatchPhone)}">${escapeHtml(
          unlocked.dispatchPhoneDisplay
        )}</a>）`
      : `<span class="leader-masked-val">${escapeHtml(
          meetup.maskedEscortLine || "第一航廈 09●●-●●●-●●●（緊急調度 09●●-●●●-●●●）"
        )}</span>`;

    return `
      <h3>🚩 出發集合資訊</h3>
      <div><strong>集合時間：</strong>${escapeHtml(meetup.time || "")}</div>
      <div><strong>集合地點：</strong>${escapeHtml(meetup.location || "")}</div>
      <div><strong>送機電話：</strong>${escortLineHtml}</div>
    `;
  }

  function buildLeaderContactInnerHtml(info) {
    const leaderCfg = (info && info.leader) || {};
    const unlocked = state.leaderUnlockedData;
    const isUnlocked = Boolean(unlocked);

    const headerHtml = `
      <div class="leader-card-header">
        <h3>👤 領隊與緊急聯絡資訊</h3>
        <button
          type="button"
          id="toggleLeaderVisibilityBtn"
          class="leader-eye-btn ${isUnlocked ? "unlocked" : ""}"
          title="${isUnlocked ? "同步隱藏官方行程、領隊與送機電話" : "點選眼睛圖示輸入密碼，同步顯示官方行程、領隊與送機電話"}"
          aria-label="${isUnlocked ? "同步隱藏官方行程、領隊與送機電話" : "點選眼睛圖示輸入密碼，同步顯示官方行程、領隊與送機電話"}"
        >
          ${getEyeSvgMarkup(isUnlocked)}
          <span>${isUnlocked ? "隱藏" : "顯示"}</span>
        </button>
      </div>
    `;

    if (isUnlocked) {
      return `
        ${headerHtml}
        <div><strong>領隊姓名：</strong>${escapeHtml(unlocked.name)}</div>
        <div><strong>台灣電話：</strong><a href="tel:${escapeHtml(unlocked.twPhone)}">${escapeHtml(
        unlocked.twPhoneDisplay
      )}</a></div>
        <div><strong>日本電話：</strong><a href="tel:${escapeHtml(unlocked.jpPhone)}">${escapeHtml(
        unlocked.jpPhoneDisplay
      )}</a></div>
      `;
    }

    const maskedName = leaderCfg.maskedName || "● ● ●（點選右上眼睛輸入密碼顯示）";
    const maskedTw = leaderCfg.maskedTwPhone || "09●●-●●●-●●●";
    const maskedJp = leaderCfg.maskedJpPhone || "+81 080-●●●●-●●●●";
    const promptHtml = state.leaderPromptOpen
      ? `
        <form id="leaderUnlockForm" class="leader-unlock-box" autocomplete="off">
          <div class="leader-unlock-row">
            <input
              type="password"
              id="leaderPasswordInput"
              class="leader-pwd-input"
              placeholder="請輸入密碼同步顯示官方行程、領隊與送機電話"
              autocapitalize="none"
              autocomplete="off"
              autocorrect="off"
              spellcheck="false"
            />
            <button type="submit" class="leader-pwd-submit-btn">確認</button>
            <button type="button" id="cancelLeaderPwdBtn" class="leader-pwd-cancel-btn">取消</button>
          </div>
          ${
            state.leaderPwdError
              ? `<div class="leader-pwd-error" role="alert">${escapeHtml(state.leaderPwdError)}</div>`
              : ""
          }
        </form>
      `
      : "";

    return `
      ${headerHtml}
      <div><strong>領隊姓名：</strong><span class="leader-masked-val">${escapeHtml(maskedName)}</span></div>
      <div><strong>台灣電話：</strong><span class="leader-masked-val">${escapeHtml(maskedTw)}</span></div>
      <div><strong>日本電話：</strong><span class="leader-masked-val">${escapeHtml(maskedJp)}</span></div>
      ${promptHtml}
    `;
  }

  function bindOfficialItineraryLinkActions() {
    const officialLinkEl = document.getElementById("officialItineraryLink");
    const previewEl = document.getElementById("officialLinkPreview");
    if (!officialLinkEl) return;

    const refreshOfficialHref = () => {
      const dynamicUrl = buildOfficialLionTravelUrl(new Date());
      if (!dynamicUrl) return;
      officialLinkEl.href = dynamicUrl;
      if (previewEl) {
        previewEl.textContent = `已更新點選時間連結：${dynamicUrl}`;
      }
    };
    officialLinkEl.addEventListener("pointerdown", refreshOfficialHref);
    officialLinkEl.addEventListener("mousedown", refreshOfficialHref);
    officialLinkEl.addEventListener("touchstart", refreshOfficialHref, { passive: true });
    officialLinkEl.addEventListener("focus", refreshOfficialHref);
    officialLinkEl.addEventListener("contextmenu", refreshOfficialHref);
    officialLinkEl.addEventListener("click", refreshOfficialHref);
  }

  function renderProtectedModalCards(options = {}) {
    const officialCardEl = document.getElementById("officialLinkCard");
    const leaderCardEl = document.getElementById("leaderContactCard");
    const meetupCardEl = document.getElementById("meetupInfoCard");
    if (officialCardEl) {
      officialCardEl.innerHTML = buildOfficialLinkCardInnerHtml(DATA.tripInfo);
    }
    if (leaderCardEl) {
      leaderCardEl.innerHTML = buildLeaderContactInnerHtml(DATA.tripInfo);
    }
    if (meetupCardEl) {
      meetupCardEl.innerHTML = buildMeetupCardInnerHtml(DATA.tripInfo);
    }
    bindProtectedModalActions(options);
  }

  function bindProtectedModalActions(options = {}) {
    bindOfficialItineraryLinkActions();

    const leaderCardEl = document.getElementById("leaderContactCard");
    if (!leaderCardEl) return;

    const toggleBtn = leaderCardEl.querySelector("#toggleLeaderVisibilityBtn");
    if (toggleBtn) {
      toggleBtn.addEventListener("click", () => {
        if (state.leaderUnlockedData) {
          state.leaderUnlockedData = null;
          state.leaderPromptOpen = false;
          state.leaderPwdError = "";
          renderProtectedModalCards();
        } else {
          state.leaderPromptOpen = !state.leaderPromptOpen;
          state.leaderPwdError = "";
          renderProtectedModalCards({ focusInput: state.leaderPromptOpen });
        }
      });
    }

    const cancelBtn = leaderCardEl.querySelector("#cancelLeaderPwdBtn");
    if (cancelBtn) {
      cancelBtn.addEventListener("click", () => {
        state.leaderPromptOpen = false;
        state.leaderPwdError = "";
        renderProtectedModalCards();
      });
    }

    const formEl = leaderCardEl.querySelector("#leaderUnlockForm");
    const inputEl = leaderCardEl.querySelector("#leaderPasswordInput");
    if (formEl && inputEl) {
      formEl.addEventListener("submit", (e) => {
        e.preventDefault();
        const payload = DATA.tripInfo && DATA.tripInfo.leader && DATA.tripInfo.leader.protectedPayload;
        const unlocked = unlockProtectedLeaderInfo(inputEl.value, payload);
        if (unlocked) {
          state.leaderUnlockedData = unlocked;
          state.leaderPromptOpen = false;
          state.leaderPwdError = "";
          renderProtectedModalCards();
        } else {
          state.leaderPwdError = "❌ 密碼錯誤，請重新輸入";
          renderProtectedModalCards({ focusInput: true });
        }
      });

      if (options.draftValue != null) {
        inputEl.value = options.draftValue;
      }
      if (options.focusInput) {
        setTimeout(() => {
          inputEl.focus();
          inputEl.select();
        }, 20);
      }
    }
  }

  // ==================== Trip Info Modal ====================
  function updateHeaderFlightBadge() {
    const dateCtx = getCurrentDateContext();
    const anyFlightLive = (DATA.tripInfo.flights || []).some(
      (f) => getFlightWindowStatus(f, dateCtx.isoDate).active
    );
    const btn = document.getElementById("openTripInfoBtn");
    if (btn) {
      btn.innerHTML = anyFlightLive
        ? `<span class="header-live-dot"></span> ✈️ 航班動態＆領隊`
        : `📋 航班＆領隊`;
    }
  }

  function renderTripInfoModal() {
    const info = DATA.tripInfo;
    const body = document.getElementById("tripModalBody");
    const dateCtx = getCurrentDateContext();

    // 若使用者正打開密碼輸入框且背景每 60 秒自動刷新航班看板，保留已輸入的密碼草稿與焦點狀態
    const prevInputEl = document.getElementById("leaderPasswordInput");
    const hadInputFocus = Boolean(prevInputEl && document.activeElement === prevInputEl);
    const prevDraftPwd = prevInputEl ? prevInputEl.value : null;

    const airlineNames = Array.from(
      new Set((info.flights || []).map((f) => f && f.airline).filter(Boolean))
    );
    const flightsHeading =
      airlineNames.length > 0 ? `✈️ 航班參考（${airlineNames.join("／")}）` : "✈️ 航班參考";

    const flightsHtml = (info.flights || [])
      .map((f) => {
        const win = evaluateFlightTrackingSchedule(f, dateCtx);
        const manualLive = state.liveFlightData[f.id];

        let liveStatusSection = "";
        if (win.active || (manualLive && manualLive.manualLoaded)) {
          liveStatusSection = buildOnScreenFidsBoardHtml(f, win, dateCtx);
        } else {
          const fr24Link = `https://www.flightradar24.com/data/flights/${encodeURIComponent(
            String(f.flightCode || "").toLowerCase()
          )}`;
          const faLink = `https://www.flightaware.com/live/flight/${encodeURIComponent(
            f.icaoCallsign || f.flightCode || ""
          )}`;
          const googleUrl = getGoogleFlightStatusUrl(f);
          liveStatusSection = `
            <div class="flight-inactive-note">
              ${escapeHtml(win.tierSummary || "⏳ 非自動追蹤時段")}<br/>
              <span style="font-size:11px;color:#475569;">
                追蹤規則：起飛前 12~5h 適度追蹤 ➔ 前 5~2h 密集追蹤 ➔ 前 2h～降落後 1h 即時追蹤 ➔ 降落後 1~3h 密集追蹤 ➔ 降落後 3~12h 適度追蹤。
              </span>
              <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;align-items:center;">
                <button type="button" class="fit-btn" data-refresh-fids="force">🔄 手動查詢即時動態</button>
                <a href="${fr24Link}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:600;text-decoration:none;">
                  📡 Flightradar24
                </a>
                <a href="${faLink}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:600;text-decoration:none;">
                  🛫 FlightAware
                </a>
                <a href="${googleUrl}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:600;text-decoration:none;">
                  🔍 Google 航班
                </a>
              </div>
            </div>
          `;
        }

        return `
          <div class="flight-row-card">
            <div>
              <span class="badge badge-airport">${escapeHtml(f.type)}</span>
              <strong>${escapeHtml(f.flightNo)}</strong>（飛行時間 ${escapeHtml(f.duration)}）
            </div>
            <div>🛫 起飛：${escapeHtml(f.depTime)} — ${escapeHtml(f.depAirport)}</div>
            <div>🛬 抵達：${escapeHtml(f.arrTime)} — ${escapeHtml(f.arrAirport)}</div>
            ${liveStatusSection}
          </div>
        `;
      })
      .join("");

    const tipsList =
      Array.isArray(info.tips) && info.tips.length > 0
        ? info.tips
        : [
            "自 2026/4/8 起民航局規定每人限隨身攜帶最多 2 顆行動電源（禁止託運），且航程中全程禁止使用與充電。"
          ];
    const tipsSectionHtml = `
      <div class="info-card">
        <h3>${escapeHtml(info.tipsTitle || "💡 旅途與搭機貼心須知")}</h3>
        <ul style="padding-left:18px;">
          ${tipsList.map((t) => `<li>${escapeHtml(t)}</li>`).join("")}
        </ul>
      </div>
    `;

    body.innerHTML = `
      <div class="info-card official-link-card" id="officialLinkCard">
        ${buildOfficialLinkCardInnerHtml(info)}
      </div>

      <div class="info-card" id="leaderContactCard">
        ${buildLeaderContactInnerHtml(info)}
      </div>

      <div class="info-card" id="meetupInfoCard">
        ${buildMeetupCardInnerHtml(info)}
      </div>

      <div class="info-card">
        <h3>${escapeHtml(flightsHeading)}</h3>
        ${flightsHtml}
      </div>

      ${tipsSectionHtml}
    `;

    bindProtectedModalActions({
      draftValue: prevDraftPwd,
      focusInput: hadInputFocus
    });
    bindFidsBoardActions(body);
  }

  // ==================== Event Bindings ====================
  function bindEvents() {
    // Quick jump dropdown
    document.getElementById("quickJumpSelect").addEventListener("change", (e) => {
      const placeId = e.target.value;
      if (placeId) {
        selectPlace(placeId, { fly: true });
      }
    });

    // Map filter sync checkbox
    document.getElementById("syncMapCheckbox").addEventListener("change", (e) => {
      state.syncMapFilter = e.target.checked;
      refreshMapMarkers();
    });

    // Fit current day / Selected Date Overview / Full Japan 8-Day Overview
    document.getElementById("fitDayBoundsBtn").addEventListener("click", () => {
      fitVisibleJapanBounds();
    });

    document.getElementById("selectedDateOverviewBtn").addEventListener("click", () => {
      showSelectedDateOverview();
    });

    document.getElementById("japanOverviewBtn").addEventListener("click", () => {
      showFullJapanTripOverview();
    });

    // 點選頂端「定位中」狀態膠囊立即即時更新目前位置（不強制拉走地圖視角，除非已開啟視角跟隨）
    document.getElementById("gpsStatusPill").addEventListener("click", () => {
      triggerImmediateLocationRefresh(false);
    });

    // Locate me now & fly to user position
    const handleLocateMeClick = () => {
      if (state.userLocation && state.trackingEnabled) {
        const flyToken = ++state.mapFlyToken;
        map.flyTo([state.userLocation.lat, state.userLocation.lng], 16, { duration: 0.85 });
        if (userMarker) {
          map.once("moveend", () => {
            if (state.mapFlyToken === flyToken) userMarker.openPopup();
          });
        }
        // 傳入 flyToUser=true：若新取得的即時座標與舊座標相差超過 12 公尺，定位完成後會自動平滑校正至最新位置
        triggerImmediateLocationRefresh(true);
      } else {
        triggerImmediateLocationRefresh(true);
      }
    };

    document.getElementById("locateMeHeaderBtn").addEventListener("click", handleLocateMeClick);
    document.getElementById("locateMeMapBtn").addEventListener("click", handleLocateMeClick);

    // Toggle 60s auto-polling
    document.getElementById("toggleAutoGpsBtn").addEventListener("click", () => {
      if (state.trackingEnabled) {
        stopLocationTracking();
      } else {
        startLocationTracking({ flyToUser: false });
      }
    });

    // Toggle camera follow user
    document.getElementById("followUserBtn").addEventListener("click", (e) => {
      state.followUser = !state.followUser;
      e.currentTarget.classList.toggle("follow-on", state.followUser);
      if (state.followUser) {
        if (!state.trackingEnabled) {
          startLocationTracking({ flyToUser: true });
        } else if (state.userLocation) {
          map.flyTo([state.userLocation.lat, state.userLocation.lng], Math.max(map.getZoom(), 16));
        }
      }
    });

    // View Mode Toggles (Desktop Header + Mobile Bottom 3-Mode Switcher)
    const handleToggleMenu = () => {
      setWorkspaceViewMode(state.viewMode === "map" ? "split" : "map");
    };
    document.getElementById("toggleMenuHeaderBtn").addEventListener("click", handleToggleMenu);
    document.getElementById("toggleMenuMapBtn").addEventListener("click", handleToggleMenu);
    document.getElementById("hideMenuSidebarBtn").addEventListener("click", () => {
      setWorkspaceViewMode("map");
    });

    const fullItinHeaderBtn = document.getElementById("toggleFullItineraryHeaderBtn");
    if (fullItinHeaderBtn) {
      fullItinHeaderBtn.addEventListener("click", () => {
        setWorkspaceViewMode(state.viewMode === "itinerary" ? "split" : "itinerary");
      });
    }

    document.getElementById("mobileModeItineraryBtn").addEventListener("click", () => {
      setWorkspaceViewMode("itinerary");
    });
    document.getElementById("mobileModeSplitBtn").addEventListener("click", () => {
      setWorkspaceViewMode("split");
    });
    document.getElementById("mobileModeMapBtn").addEventListener("click", () => {
      setWorkspaceViewMode("map");
    });

    const toggleFiltersBtn = document.getElementById("toggleFiltersMobileBtn");
    if (toggleFiltersBtn) {
      toggleFiltersBtn.addEventListener("click", () => {
        setMobileFiltersCollapsed(!state.mobileFiltersCollapsed);
      });
    }

    // Mobile expand/collapse map toggle (legacy fallback button)
    document.getElementById("mobileExpandMapBtn").addEventListener("click", (e) => {
      const ws = document.getElementById("mainWorkspace");
      const expanded = ws.classList.toggle("map-expanded");
      e.currentTarget.textContent = expanded ? "📋 展開清單" : "🗺️ 放大地圖";
      setTimeout(() => map.invalidateSize(), 240);
    });

    // 點擊地圖定位或概覽按鈕時，若目前處於全行程隱藏地圖模式，自動切至圖＋行程以顯示地圖結果
    ["locateMeHeaderBtn", "selectedDateOverviewBtn", "japanOverviewBtn", "fitDayBoundsBtn"].forEach(
      (btnId) => {
        const el = document.getElementById(btnId);
        if (el) {
          el.addEventListener(
            "click",
            () => {
              if (state.viewMode === "itinerary") {
                setWorkspaceViewMode("split");
              }
            },
            true
          );
        }
      }
    );

    // Trip Info Modal (每次開啟時即時依當下日期與時間重新渲染航班狀態與動態連結)
    const modal = document.getElementById("tripInfoModal");
    document.getElementById("openTripInfoBtn").addEventListener("click", () => {
      refreshAllLiveFlightStatuses();
      renderTripInfoModal();
      modal.classList.remove("hidden");
    });
    document.getElementById("closeTripInfoBtn").addEventListener("click", () => {
      state.leaderPromptOpen = false;
      state.leaderPwdError = "";
      modal.classList.add("hidden");
    });
    modal.addEventListener("click", (e) => {
      if (e.target === modal) {
        state.leaderPromptOpen = false;
        state.leaderPwdError = "";
        modal.classList.add("hidden");
      }
    });

    // 網路恢復連線時自動清除路線失敗冷卻並補抓最新氣象與選取路線
    window.addEventListener("online", () => {
      clearAllRouteFailures(failedHotelRouteMeta);
      clearAllRouteFailures(failedUserRouteMeta);
      fetchAllSpotsAndHotelsWeather(false);
      refreshAllLiveFlightStatuses();
      if (state.selectedPlaceId) {
        const sel = placeById.get(state.selectedPlaceId);
        if (sel && (sel.category === "cvs" || sel.category === "supermarket")) {
          ensureHotelToStoreRoute(sel, true);
          if (state.userLocation) ensureUserToStoreRoute(sel, true);
        }
      }
      if (state.userLocation) {
        scheduleNearbyVisibleUserStoreRoutes();
      }
      startGentleStoreRoutesPrefetch();
    });
  }

  // ==================== Unified Browser Tab Favicon (🗾) ====================
  function applyUnifiedBrandFavicon() {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      // 繪製與網頁左上角 .brand-logo 相同的深藍漸層圓角底框
      const grad = ctx.createLinearGradient(0, 0, 64, 64);
      grad.addColorStop(0, "#1e3a8a");
      grad.addColorStop(1, "#2563eb");
      ctx.fillStyle = grad;

      const r = 14;
      ctx.beginPath();
      ctx.moveTo(r, 0);
      ctx.lineTo(64 - r, 0);
      ctx.quadraticCurveTo(64, 0, 64, r);
      ctx.lineTo(64, 64 - r);
      ctx.quadraticCurveTo(64, 64, 64 - r, 64);
      ctx.lineTo(r, 64);
      ctx.quadraticCurveTo(0, 64, 0, 64 - r);
      ctx.lineTo(0, r);
      ctx.quadraticCurveTo(0, 0, r, 0);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = "rgba(255, 255, 255, 0.28)";
      ctx.lineWidth = 2;
      ctx.stroke();

      // 使用瀏覽器原生彩色圖示繪製相同的 🗾
      ctx.font = "40px 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("🗾", 32, 34);

      const pngDataUrl = canvas.toDataURL("image/png");
      let link = document.getElementById("pageFavicon");
      if (!link) {
        link = document.createElement("link");
        link.id = "pageFavicon";
        document.head.appendChild(link);
      }
      link.rel = "icon";
      link.type = "image/png";
      link.href = pngDataUrl;
    } catch (_) {
      // fallback to inline data:image/svg+xml in index.html
    }
  }

  // ==================== Bootstrap ====================
  function detectInitialDayOnEntry() {
    const ctx = getCurrentDateContext();
    state.todayIso = ctx.isoDate;
    const matched = DATA.days.find((d) => d.isoDate === ctx.isoDate);
    if (matched) {
      // 處於旅遊期間（2026/12/19 ～ 2026/12/26）：預設顯示當天行程畫面
      state.todayTripDay = matched.day;
      state.selectedDay = matched.day;
    } else {
      // 非旅遊期間：預設顯示全部行程
      state.todayTripDay = null;
      state.selectedDay = "all";
    }
  }

  function applyUniversalTripBranding() {
    const info = DATA.tripInfo || {};
    const brandIcon = info.brandIcon || "🗾";
    const logoEl = document.getElementById("headerBrandLogo");
    const titleEl = document.getElementById("headerBrandTitle");
    const datesEl = document.getElementById("headerBrandDates");
    const fullOverviewBtn = document.getElementById("japanOverviewBtn");

    if (logoEl) logoEl.textContent = brandIcon;
    if (titleEl && (info.headerTitle || info.title)) {
      titleEl.textContent = info.headerTitle || info.title;
    }
    if (datesEl && info.dateRange) {
      datesEl.textContent = info.dateRange;
    }
    if (info.headerTitle || info.title) {
      document.title = info.headerTitle || info.title;
    }
    if (fullOverviewBtn) {
      const destRegion = info.destinationRegionName || "全區";
      fullOverviewBtn.textContent = `${brandIcon} ${destRegion}行程全覽`;
      fullOverviewBtn.title = `切換至「全部行程 ${DATA.days.length}天總覽」與「全部」並縮放顯示${destRegion}全行程範圍`;
    }
  }

  function init() {
    applyUniversalTripBranding();
    applyUnifiedBrandFavicon();
    loadCachedWalkRoutes();
    loadCachedWeather();
    detectInitialDayOnEntry();

    // 手機外出使用以「📖 全行程」為主（預設滿版清晰呈現每日行程、天氣、飯店周邊超商與航班）；桌面寬螢幕預設「🧭 圖＋行程」分屏
    const preferMobileItinerary =
      typeof window !== "undefined" && typeof window.innerWidth === "number" && window.innerWidth <= 860;
    setWorkspaceViewMode(preferMobileItinerary ? "itinerary" : "split");

    initMarkers();
    renderDayTabs();
    renderDaySummary();
    renderQuickJumpOptions();
    renderCategoryCounts();
    renderPlacesList();
    updateHeaderFlightBadge();
    renderTripInfoModal();
    refreshMapMarkers();
    if (!preferMobileItinerary) {
      fitVisibleJapanBounds();
    }
    bindEvents();

    // 依「起飛前 12h ～ 降落後 12h」五階段智慧排程自動載入與動態調整更新頻率（1分／5分／20分／待命停止）
    refreshAllLiveFlightStatuses();

    // 載入全部飯店與景點當日當地最新天氣預報（Open-Meteo JMA + ECMWF），並每 15 分鐘自動更新
    fetchAllSpotsAndHotelsWeather(false);
    state.weatherRefreshTimerId = setInterval(() => {
      fetchAllSpotsAndHotelsWeather(true);
    }, 15 * 60 * 1000);

    // 若預設切到旅遊當天，將上方天數標籤列捲動至當天按鈕可見位置
    if (state.todayTripDay != null) {
      const activeTab = document.querySelector(`.day-tab[data-day="${state.todayTripDay}"]`);
      if (activeTab) {
        activeTab.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
      }
    }

    // 啟動每 60 秒自動更新定位（僅更新座標與距離，除非開啟🎯視角跟隨定位，否則絕不拉動地圖視角）
    startLocationTracking({ flyToUser: false });

    // 背景溫和預先載入各飯店至周邊超商／超市的真實地圖步行路徑與步行時間
    startGentleStoreRoutesPrefetch();
  }

  init();
})();
