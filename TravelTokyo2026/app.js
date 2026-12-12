(function () {
  "use strict";

  const DATA = window.TRAVEL_DATA;
  const LOCATION_UPDATE_INTERVAL_MS = 60000; // 每 60 秒自動更新一次定位
  const WALK_ROUTE_STORAGE_KEY = "travelTokyo2026_walkRoutes_v1";

  // ==================== Application State ====================
  const state = {
    selectedDay: "all",       // "all" | 1..8
    selectedCategory: "all",  // "all" | "hotel" | "spot" | "store" | "airport"
    selectedPlaceId: null,
    syncMapFilter: true,
    menuHidden: false,        // true = 純顯示地圖（隱藏選單）
    todayIso: null,           // YYYY-MM-DD (進網頁當下日期)
    todayTripDay: null,       // 若處於旅遊期間 12/19~12/26 則為 1..8，否則為 null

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
    userStoreRoutes: {},      // keyed by `${lat4},${lng4}__${storeId}` -> { distanceMeters, durationSeconds, coords, isIndoor }
    routePrefetchRunning: false,

    // Geolocation State
    trackingEnabled: false,
    followUser: false,
    RequestInFlight: false,
    userLocation: null,       // { lat, lng, accuracy, updatedAt }
    pollTimerId: null,
    countdownTimerId: null,
    nextUpdateSec: 60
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

  const map = L.map("map", {
    center: [35.85, 139.35],
    zoom: 8,
    layers: [osmJapanLayer],
    zoomControl: false
  });

  L.control.zoom({ position: "topleft" }).addTo(map);
  L.control.layers(
    {
      "🗺️ 日本漢字街道地圖 (OSM)": osmJapanLayer,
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

  // 取得目前本地日期（支援網址 ?date=YYYY-MM-DD 模擬測試特定日期，未帶參數則取真實當下系統日期）
  function getCurrentDateContext() {
    try {
      const params = new URLSearchParams(window.location.search);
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
        return { now: simDate, isoDate: override, isSimulated: true };
      }
    } catch (_) {
      // ignore URLSearchParams error
    }
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    return { now, isoDate: `${yyyy}-${mm}-${dd}`, isSimulated: false };
  }

  // 產生點選當下 24 小時制時間戳的官方行程說明會連結 (?YYYYMMDDHHmmssfff)
  function buildOfficialLionTravelUrl(dateObj) {
    const d = dateObj || new Date();
    const YYYY = String(d.getFullYear());
    const MM = String(d.getMonth() + 1).padStart(2, "0");
    const DD = String(d.getDate()).padStart(2, "0");
    const HH = String(d.getHours()).padStart(2, "0"); // 24 小時制 (00~23)
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    const fff = String(d.getMilliseconds()).padStart(3, "0");
    const base =
      (DATA.tripInfo && DATA.tripInfo.officialMeetBaseUrl) ||
      "https://www.liontravel.com/html/meet/26/26jtd19jxs.htm";
    return `${base}?${YYYY}${MM}${DD}${HH}${mm}${ss}${fff}`;
  }

  // 產生以 Google 為優先來源的即時航班狀態查詢網址
  function getGoogleFlightStatusUrl(flight) {
    const q = `${flight.flightCode} 航班狀態`;
    return `https://www.google.com/search?q=${encodeURIComponent(q)}&hl=zh-TW`;
  }

  // 判斷某航班在指定日期是否處於「前一天、當天、後一天」即時狀態開放期間
  function getFlightWindowStatus(flight, isoDate) {
    if (!Array.isArray(flight.statusWindow)) {
      return { active: false, label: "" };
    }
    const idx = flight.statusWindow.indexOf(isoDate);
    if (idx === -1) {
      return { active: false, label: "" };
    }
    const labels = ["航班前一天", "航班當天", "航班後一天"];
    return { active: true, windowIndex: idx, label: labels[idx] || "航班期間" };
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

  // 選單隱藏／打開切換（純顯示地圖模式）
  function setMenuHidden(hidden) {
    state.menuHidden = Boolean(hidden);
    const ws = document.getElementById("mainWorkspace");
    const headerBtn = document.getElementById("toggleMenuHeaderBtn");
    const mapBtn = document.getElementById("toggleMenuMapBtn");

    ws.classList.toggle("menu-hidden", state.menuHidden);

    if (headerBtn) {
      headerBtn.classList.toggle("active-toggle", state.menuHidden);
      headerBtn.textContent = state.menuHidden ? "📋 打開選單" : "🗺️ 純顯示地圖";
    }
    if (mapBtn) {
      mapBtn.classList.toggle("menu-open-cta", state.menuHidden);
      mapBtn.textContent = state.menuHidden ? "📋 打開行程選單" : "◀ 隱藏選單（純地圖）";
    }

    map.invalidateSize();
    setTimeout(() => map.invalidateSize(), 80);
    setTimeout(() => map.invalidateSize(), 260);
  }

  function getGoogleMapsUrl(place, travelMode) {
    const query = encodeURIComponent(`${place.name} ${place.address || ""}`.trim());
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
      const routePoints = [];

      // Previous night hotel if Day 2..8
      if (dayNum > 1) {
        const prevHotel = DATA.places.find((p) => p.category === "hotel" && p.primaryDay === dayNum - 1);
        if (prevHotel && prevHotel.lat > 30) routePoints.push([prevHotel.lat, prevHotel.lng]);
      } else {
        const nrt = placeById.get("airport-nrt");
        if (nrt) routePoints.push([nrt.lat, nrt.lng]);
      }

      // Day's spots in order
      DATA.places
        .filter((p) => p.category === "spot" && p.primaryDay === dayNum && p.lat > 30)
        .forEach((s) => routePoints.push([s.lat, s.lng]));

      // Tonight's hotel (or NRT airport on Day 8)
      const tonightHotel = DATA.places.find((p) => p.category === "hotel" && p.primaryDay === dayNum);
      if (tonightHotel) {
        routePoints.push([tonightHotel.lat, tonightHotel.lng]);
      } else if (dayNum === 8) {
        const nrt = placeById.get("airport-nrt");
        if (nrt) routePoints.push([nrt.lat, nrt.lng]);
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

  function fitVisibleJapanBounds() {
    const candidates = (state.syncMapFilter ? getFilteredPlaces() : DATA.places).filter(
      (p) => p.lat > 30 // 聚焦日本關東範圍，避免連同台灣桃園機場縮太小
    );
    const list = candidates.length > 0 ? candidates : DATA.places.filter((p) => p.lat > 30);
    if (list.length === 0) return;

    if (list.length === 1) {
      map.flyTo([list[0].lat, list[0].lng], 15, { duration: 0.8 });
      return;
    }

    const bounds = L.latLngBounds(list.map((p) => [p.lat, p.lng]));
    map.flyToBounds(bounds, { padding: [42, 42], maxZoom: 15, duration: 0.85 });
  }

  // ==================== Pedestrian Map Walking Route Engine (No Straight Lines) ====================
  function loadCachedWalkRoutes() {
    try {
      const raw = localStorage.getItem(WALK_ROUTE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          state.hotelStoreRoutes = parsed;
        }
      }
    } catch (_) {
      // ignore localStorage read errors
    }
  }

  function saveCachedWalkRoutes() {
    try {
      localStorage.setItem(WALK_ROUTE_STORAGE_KEY, JSON.stringify(state.hotelStoreRoutes));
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
    if (surfaceCheckMeters < 18) {
      return {
        isIndoor: true,
        distanceMeters: Math.max(5, Math.round(surfaceCheckMeters)),
        durationSeconds: 45,
        coords: []
      };
    }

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

  function getUserToStoreRouteKey(userLoc, store) {
    return `${userLoc.lat.toFixed(4)},${userLoc.lng.toFixed(4)}__${store.id}`;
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

    // 若使用者目前不在當地（例如在台灣測試，跨海超過 20 公里無行人道路），不繪製直線，顯示遠距提示
    if (roughMeters > 20000) {
      const farText = formatDistance(roughMeters);
      return {
        valueText: farText,
        subHtml: `目前位於跨區／海外（抵達當地 20km 內將自動依地圖道路規劃步行時間）<br/>⏱️ ${formatTimeHHMMSS(
          state.userLocation.updatedAt
        )} 更新（每60秒自動更新）`,
        miniTagText: `📍 距目前 ${farText}`,
        popupHtml: `${escapeHtml(farText)}<br/><span style="font-size:10.5px;color:#64748b;">(跨區遠距｜${formatTimeHHMMSS(
          state.userLocation.updatedAt
        )} 更新)</span>`
      };
    }

    const uKey = getUserToStoreRouteKey(state.userLocation, store);
    const uRoute = state.userStoreRoutes[uKey];
    if (!uRoute) {
      // 觸發非同步地圖行人路線查詢
      ensureUserToStoreRoute(store);
      return {
        valueText: "規劃步行路線中...",
        subHtml: `正在依地圖道路計算目前位置步行路線...`,
        miniTagText: `📍 規劃步行路線中...`,
        popupHtml: `<span style="color:#0284c7;">規劃地圖步行路徑中...</span>`
      };
    }

    const wTime = formatRouteWalkMinutes(uRoute.durationSeconds, uRoute.isIndoor);
    const rDist = formatMapRouteDistance(uRoute.distanceMeters, uRoute.isIndoor);
    return {
      valueText: `🚶 ${wTime}`,
      subHtml: `<strong>${escapeHtml(rDist)}</strong><br/>⏱️ ${formatTimeHHMMSS(
        state.userLocation.updatedAt
      )} 更新（每60秒自動更新）`,
      miniTagText: `📍 目前${wTime} (${rDist.replace("地圖路徑 ", "")})`,
      popupHtml: `🚶 ${escapeHtml(wTime)}<br/><span style="font-size:10.5px;color:#64748b;">(${escapeHtml(
        rDist
      )}｜${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新)</span>`
    };
  }

  async function ensureHotelToStoreRoute(store) {
    const hotel = getPairedHotel(store);
    if (!hotel) return null;
    const key = getHotelToStoreRouteKey(hotel, store);
    if (state.hotelStoreRoutes[key]) {
      return state.hotelStoreRoutes[key];
    }
    const route = await fetchPedestrianMapRoute(hotel.lat, hotel.lng, store.lat, store.lng);
    if (route) {
      state.hotelStoreRoutes[key] = route;
      saveCachedWalkRoutes();
      refreshStoreRoutesUIInDOM(store.id);
    }
    return route;
  }

  const pendingUserRouteKeys = new Set();
  async function ensureUserToStoreRoute(store) {
    if (!state.userLocation) return null;
    const roughMeters = calcDistanceMeters(
      store.lat,
      store.lng,
      state.userLocation.lat,
      state.userLocation.lng
    );
    if (roughMeters > 20000) return null;

    const key = getUserToStoreRouteKey(state.userLocation, store);
    if (state.userStoreRoutes[key]) return state.userStoreRoutes[key];
    if (pendingUserRouteKeys.has(key)) return null;

    pendingUserRouteKeys.add(key);
    try {
      const route = await fetchPedestrianMapRoute(
        state.userLocation.lat,
        state.userLocation.lng,
        store.lat,
        store.lng
      );
      if (route) {
        state.userStoreRoutes[key] = route;
        refreshStoreRoutesUIInDOM(store.id);
      }
      return route;
    } finally {
      pendingUserRouteKeys.delete(key);
    }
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

    // 若使用者在當地（20km 內）且已取得真實街道步行路徑，繪製天藍色目前位置步行路線（絕不畫直線）
    if (state.userLocation) {
      const uKey = getUserToStoreRouteKey(state.userLocation, place);
      const uRoute = state.userStoreRoutes[uKey];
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
      ensureUserToStoreRoute(place);
    }
  }

  // 背景溫和預先載入各飯店至周邊超商／超市的真實街道步行路線（遵守每秒最多 1 次請求禮儀並寫入 localStorage）
  async function startGentleStoreRoutesPrefetch() {
    if (state.routePrefetchRunning) return;
    state.routePrefetchRunning = true;
    const stores = DATA.places.filter((p) => p.category === "cvs" || p.category === "supermarket");

    for (let i = 0; i < stores.length; i++) {
      const store = stores[i];
      const hotel = getPairedHotel(store);
      if (!hotel) continue;
      const key = getHotelToStoreRouteKey(hotel, store);
      if (state.hotelStoreRoutes[key]) continue;

      await ensureHotelToStoreRoute(store);
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
    state.routePrefetchRunning = false;
  }

  // ==================== UI Rendering ====================
  function renderDayTabs() {
    const container = document.getElementById("dayTabs");
    let html = `
      <button type="button" class="day-tab ${state.selectedDay === "all" ? "active" : ""}" data-day="all">
        <span>全部行程</span>
        <span class="tab-sub">8天總覽</span>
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
        if (!s || s.tMin == null || s.tMax == null) {
          return `
            <button type="button" class="day-weather-chip" data-banner-jump="${spot.id}">
              <span class="day-weather-spot-name">${prefix} ${escapeHtml(shortName)}</span>
              <span class="day-weather-spot-stats" style="color:#64748b;">載入中...</span>
            </button>
          `;
        }
        return `
          <button type="button" class="day-weather-chip" data-banner-jump="${spot.id}" title="${escapeHtml(spot.name)}｜點選跳往地圖位置">
            <span class="day-weather-spot-name">${prefix} ${escapeHtml(shortName)}</span>
            <span class="day-weather-spot-stats">
              <span>${s.wmo.icon}</span>
              <span>${s.tMin}°~${s.tMax}°C</span>
              <span style="color:#0284c7;">💧${s.pop}%</span>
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

  function bindDaySummaryWeatherActions(bannerEl) {
    if (!bannerEl) return;
    const toggleBtn = document.getElementById("toggleDaySummaryBtn");
    if (toggleBtn) {
      toggleBtn.addEventListener("click", () => {
        state.daySummaryCollapsed = !state.daySummaryCollapsed;
        renderDaySummary();
      });
    }
    bannerEl.querySelectorAll("[data-banner-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.getAttribute("data-banner-jump");
        if (pid) selectPlace(pid, { fly: true });
      });
    });
    bindWeatherCardActions(bannerEl, null);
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
      bindDaySummaryWeatherActions(banner);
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
    bindDaySummaryWeatherActions(banner);
  }

  function renderQuickJumpOptions() {
    const select = document.getElementById("quickJumpSelect");
    let html = `<option value="">🎯 快速選擇每天的飯店／景點／超商（點選直接跳轉地圖）...</option>`;

    const daysToRender =
      state.selectedDay === "all"
        ? DATA.days
        : DATA.days.filter((d) => d.day === Number(state.selectedDay));

    daysToRender.forEach((d) => {
      const dayItems = DATA.places.filter((p) => {
        if (state.selectedDay !== "all") return p.days.includes(d.day);
        if (p.category === "airport") return d.day === 1 || d.day === 8;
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
      state.selectedDay === "all" ? [1, 2, 3, 4, 5, 6, 7, 8] : [Number(state.selectedDay)];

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

    container.querySelectorAll(".place-card").forEach((card) => {
      card.addEventListener("click", () => {
        const id = card.getAttribute("data-place-id");
        selectPlace(id, { fly: true });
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

    // 1. 景點詳細介紹
    if (place.category === "spot") {
      const photoHtml = place.image
        ? `<img class="detail-photo" src="${escapeHtml(place.image)}" alt="${escapeHtml(place.name)}" loading="lazy" />`
        : "";

      bodyHtml = `
        <div id="detail-weather-slot">${buildDetailWeatherCardHtml(place)}</div>
        ${photoHtml}
        <div class="detail-meta-list">
          <div>📍 <strong>所在地區：</strong>${escapeHtml(place.region || "關東地區")}</div>
          <div>🏷️ <strong>行程安排：</strong>${escapeHtml(place.tag || "景點參觀")}</div>
        </div>
        <div class="detail-intro-box">
          <div style="font-weight:700;color:#be123c;margin-bottom:4px;">📖 景點介紹</div>
          <div>${escapeHtml(place.intro)}</div>
        </div>
        <div class="detail-actions">
          <a class="action-link-btn" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
            🗺️ 在 Google Maps 開啟
          </a>
        </div>
      `;
    }

    // 2. 飯店設施清單與周邊超商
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

      // Find paired nearby stores (依地圖步行路徑排序與顯示步行時間)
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

      const storesHtml =
        nearbyStores.length > 0
          ? `
          <div class="nearby-stores-box">
            <div class="nearby-stores-title">🏪 點選查看飯店周邊超商・超市地圖步行路線與時間：</div>
            <div class="nearby-store-btns">
              ${nearbyStores
                .map(({ store, disp }) => {
                  // 若該路線尚未快取，背景觸發計算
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
        <div class="detail-actions">
          <a class="action-link-btn" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
            🗺️ Google Maps 飯店位置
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

        <div class="detail-actions">
          <a class="action-link-btn" href="${getGoogleMapsUrl(place, "walking")}" target="_blank" rel="noopener">
            🚶 Google Maps 步行導航
          </a>
          ${
            hotel
              ? `<button type="button" class="action-link-btn secondary" data-jump-hotel="${hotel.id}">🏨 跳回當日飯店</button>`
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

    wrapper.querySelectorAll("[data-jump-store]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectPlace(btn.getAttribute("data-jump-store"), { fly: true });
      });
    });

    wrapper.querySelectorAll("[data-jump-hotel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectPlace(btn.getAttribute("data-jump-hotel"), { fly: true });
      });
    });

    const locateBtn = document.getElementById("detailLocateNowBtn");
    if (locateBtn) {
      locateBtn.addEventListener("click", () => {
        startLocationTracking({ flyToUser: false });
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

    // 將選單捲動至詳細資訊卡片開頭，同時保持下方清單可繼續往下滑動瀏覽
    const detailWrapper = document.getElementById("detailCardWrapper");
    if (detailWrapper && !detailWrapper.classList.contains("hidden")) {
      detailWrapper.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    if (fly) {
      const alreadyThere =
        map.getCenter().distanceTo([place.lat, place.lng]) < 5 && map.getZoom() === meta.zoom;
      if (alreadyThere) {
        if (marker) marker.openPopup();
      } else {
        map.flyTo([place.lat, place.lng], meta.zoom, {
          duration: 0.85
        });
        if (marker) {
          map.once("moveend", () => {
            marker.openPopup();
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
        ensureUserToStoreRoute(sel);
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
      userMarker.bindPopup(popupContent);

      userAccuracyCircle = L.circle([lat, lng], {
        radius: Math.min(Math.max(accuracy || 25, 15), 2500),
        color: "#0284c7",
        weight: 1.2,
        fillColor: "#38bdf8",
        fillOpacity: 0.14
      }).addTo(map);
    } else {
      userMarker.setLatLng([lat, lng]);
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
    if (state.RequestInFlight && !isManualImmediate) return;

    if (isManualImmediate) {
      updateGpsStatusUI("active", "🔄 正在即時更新目前位置...");
    }

    state.RequestInFlight = true;
    navigator.geolocation.getCurrentPosition(
      (position) => {
        state.RequestInFlight = false;
        state.userLocation = {
          lat: position.coords.latitude,
          lng: position.coords.longitude,
          accuracy: position.coords.accuracy || 20,
          updatedAt: new Date()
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

        if (flyOnFix || state.followUser) {
          map.flyTo([state.userLocation.lat, state.userLocation.lng], Math.max(map.getZoom(), 15), {
            duration: 0.85
          });
          if (flyOnFix && userMarker) {
            map.once("moveend", () => userMarker.openPopup());
          }
        }
      },
      (err) => {
        state.RequestInFlight = false;
        if (err.code === 1) {
          // PERMISSION_DENIED
          stopLocationTracking();
          updateGpsStatusUI("error", "定位權限未允許（點選重新授權定位）");
        } else {
          state.nextUpdateSec = 60;
          updateGpsStatusUI("error", "定位訊號取得中，60s 後重試（可點選立即重試）");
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

    // 每秒更新倒數顯示，讓使用者清楚看到 60 秒更新週期並可隨時點選即時刷新
    state.countdownTimerId = setInterval(() => {
      if (!state.trackingEnabled) return;
      state.nextUpdateSec = Math.max(1, state.nextUpdateSec - 1);
      if (state.userLocation && !state.RequestInFlight) {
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
    const wmo = getWmoWeatherInfo(raw.daily.weather_code ? raw.daily.weather_code[dayIdx] : 1);
    const tMax = raw.daily.temperature_2m_max ? raw.daily.temperature_2m_max[dayIdx] : null;
    const tMin = raw.daily.temperature_2m_min ? raw.daily.temperature_2m_min[dayIdx] : null;
    const appMax = raw.daily.apparent_temperature_max
      ? raw.daily.apparent_temperature_max[dayIdx]
      : null;
    const appMin = raw.daily.apparent_temperature_min
      ? raw.daily.apparent_temperature_min[dayIdx]
      : null;
    const pop =
      raw.daily.precipitation_probability_max &&
      raw.daily.precipitation_probability_max[dayIdx] != null
        ? raw.daily.precipitation_probability_max[dayIdx]
        : 0;
    const snowCm =
      raw.daily.snowfall_sum && raw.daily.snowfall_sum[dayIdx] != null
        ? raw.daily.snowfall_sum[dayIdx]
        : 0;
    const windMax =
      raw.daily.wind_speed_10m_max && raw.daily.wind_speed_10m_max[dayIdx] != null
        ? raw.daily.wind_speed_10m_max[dayIdx]
        : null;

    // 依角色擷取三個關鍵時段分時預報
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
            raw.hourly.weather_code ? raw.hourly.weather_code[hIdx] : 1
          );
          const ht =
            raw.hourly.temperature_2m && raw.hourly.temperature_2m[hIdx] != null
              ? `${Math.round(raw.hourly.temperature_2m[hIdx])}°C`
              : "--";
          const hp =
            raw.hourly.precipitation_probability &&
            raw.hourly.precipitation_probability[hIdx] != null
              ? raw.hourly.precipitation_probability[hIdx]
              : 0;
          periods.push({
            label: cp.label,
            icon: hw.icon,
            tempStr: ht,
            popStr: `💧${hp}%`
          });
        }
      });
    }

    // 目前當地即時實況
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
        wind: raw.current.wind_speed_10m != null ? Math.round(raw.current.wind_speed_10m) : null
      };
    }

    const isToday = activeIso === dateCtx.isoDate;
    let headerLabel;
    if (roleType === "hotel-checkin") {
      headerLabel = isTripDateForecast
        ? `🌙 入住當日預報（Day ${dayNum}・${dateLabel}）`
        : `🌙 入住當日預報（${activeIso.slice(5).replace("-", "/")}）`;
    } else if (roleType === "hotel-nextday") {
      headerLabel = isTripDateForecast
        ? `🌅 隔日退房當地預報（Day ${dayNum}・${dateLabel}）`
        : `🌅 隔日當地預報（${activeIso.slice(5).replace("-", "/")}）`;
    } else {
      headerLabel = isTripDateForecast
        ? isToday
          ? `今日當地天氣預報（${dateLabel}）`
          : `行程當日當地預報（Day ${dayNum}・${dateLabel}）`
        : `當地最新天氣預報（${activeIso.slice(5).replace("-", "/")}）`;
    }

    const shortDateTag = isTripDateForecast
      ? dateLabel.split(" ")[0]
      : activeIso.slice(5).replace("-", "/");

    return {
      dayNum,
      headerLabel,
      shortDateTag,
      wmo,
      tMax: tMax != null ? Math.round(tMax) : null,
      tMin: tMin != null ? Math.round(tMin) : null,
      appMax: appMax != null ? Math.round(appMax) : null,
      appMin: appMin != null ? Math.round(appMin) : null,
      pop,
      snowCm: Math.round(snowCm * 10) / 10,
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

  function buildClothingAdvice(summary, nextDaySummary) {
    if (!summary) return "";
    const tips = [];
    const min1 = summary.tMin != null ? summary.tMin : 5;
    const min2 = nextDaySummary && nextDaySummary.tMin != null ? nextDaySummary.tMin : min1;
    const lowestMin = Math.min(min1, min2);
    const anySnow =
      summary.snowCm > 0 ||
      summary.wmo.isSnow ||
      (nextDaySummary && (nextDaySummary.snowCm > 0 || nextDaySummary.wmo.isSnow));
    const maxPop = Math.max(summary.pop || 0, nextDaySummary ? nextDaySummary.pop || 0 : 0);

    if (anySnow) {
      tips.push("❄️ 住宿／行程期間預報有降雪機會，請穿著防滑保暖鞋靴並備妥手套、毛帽");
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
    return tips.join("；") + "。";
  }

  function buildMiniWeatherBadgeHtml(place) {
    if (place.category === "hotel") {
      const s1 = resolvePlaceForecastForDay(place, place.primaryDay, "hotel-checkin");
      const s2 = resolvePlaceForecastForDay(place, place.primaryDay + 1, "hotel-nextday");
      if (!s1 || s1.tMin == null || s1.tMax == null) {
        return `<span class="mini-weather-tag">🌤️ 飯店跨日氣象載入中...</span>`;
      }
      const snow1 = s1.snowCm > 0 || s1.wmo.isSnow ? "snow" : "";
      let html = `
        <span class="mini-weather-tag ${snow1}">
          🌙 入住 ${escapeHtml(s1.shortDateTag)} ${s1.wmo.icon} ${s1.tMin}°~${s1.tMax}°C 💧${s1.pop}%
        </span>
      `;
      if (s2 && s2.tMin != null && s2.tMax != null) {
        const snow2 = s2.snowCm > 0 || s2.wmo.isSnow ? "snow" : "";
        html += `
          <span class="mini-weather-tag ${snow2}">
            🌅 隔日 ${escapeHtml(s2.shortDateTag)} ${s2.wmo.icon} ${s2.tMin}°~${s2.tMax}°C 💧${s2.pop}%
          </span>
        `;
      }
      return html;
    }

    const s = resolvePlaceForecastSummary(place);
    if (!s || s.tMin == null || s.tMax == null) {
      return `<span class="mini-weather-tag">🌤️ 當地氣象載入中...</span>`;
    }
    const snowClass = s.snowCm > 0 || s.wmo.isSnow ? "snow" : "";
    return `
      <span class="mini-weather-tag ${snowClass}">
        ${s.wmo.icon} ${escapeHtml(s.shortDateTag)} ${escapeHtml(s.wmo.text)} ${s.tMin}°~${s.tMax}°C ｜ 💧${s.pop}%
      </span>
    `;
  }

  function buildPopupWeatherHtml(place) {
    if (place.category === "hotel") {
      const s1 = resolvePlaceForecastForDay(place, place.primaryDay, "hotel-checkin");
      const s2 = resolvePlaceForecastForDay(place, place.primaryDay + 1, "hotel-nextday");
      if (!s1 || s1.tMin == null || s1.tMax == null) {
        return `<div class="popup-weather-box">🌤️ 正在取得飯店跨日天氣預報...</div>`;
      }
      const nextLine =
        s2 && s2.tMin != null && s2.tMax != null
          ? `<br/><strong>🌅 隔日 ${escapeHtml(s2.shortDateTag)}：${s2.wmo.icon} ${s2.tMin}°C ～ ${s2.tMax}°C（${escapeHtml(
              s2.wmo.text
            )}・💧${s2.pop}%）</strong>`
          : "";
      const nowPart = s1.current
        ? `<br/><span style="color:#475569;">🟢 目前當地實況：${s1.current.temp}°C ${s1.current.icon}</span>`
        : "";
      return `
        <div class="popup-weather-box">
          <strong>🌙 入住 ${escapeHtml(s1.shortDateTag)}：${s1.wmo.icon} ${s1.tMin}°C ～ ${s1.tMax}°C（${escapeHtml(
        s1.wmo.text
      )}・💧${s1.pop}%）</strong>${nextLine}${nowPart}
        </div>
      `;
    }

    const s = resolvePlaceForecastSummary(place);
    if (!s || s.tMin == null || s.tMax == null) {
      return `<div class="popup-weather-box">🌤️ 正在取得當地即時天氣預報...</div>`;
    }
    const nowPart = s.current ? `｜目前實況 ${s.current.temp}°C ${s.current.icon}` : "";
    return `
      <div class="popup-weather-box">
        <strong>${s.wmo.icon} ${escapeHtml(s.shortDateTag)} 預報：${s.tMin}°C ～ ${s.tMax}°C（${escapeHtml(
      s.wmo.text
    )}）</strong><br/>
        💧 降雨機率 ${s.pop}%${s.snowCm > 0 ? `｜❄️ 降雪 ${s.snowCm}cm` : ""}${escapeHtml(nowPart)}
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

    const snowAlertHtml =
      s.snowCm > 0
        ? `<div class="weather-snow-alert">❄️ 預估累積降雪量約 ${s.snowCm} cm，外出請留意路面防滑與保暖！</div>`
        : "";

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
          <span>💧 降雨機率 <strong>${s.pop}%</strong></span>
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
    const s = isHotel
      ? resolvePlaceForecastForDay(place, place.primaryDay, "hotel-checkin")
      : resolvePlaceForecastSummary(place);
    const sNext = isHotel
      ? resolvePlaceForecastForDay(place, place.primaryDay + 1, "hotel-nextday")
      : null;

    if (!s || s.tMin == null || s.tMax == null) {
      return `
        <div class="weather-card">
          <div class="weather-card-header">
            <span class="weather-card-title">🌤️ ${isHotel ? "住宿跨日當地天氣預報" : "當日當地天氣預報"}</span>
            <span class="weather-source-tag">日本氣象廳 JMA / ECMWF</span>
          </div>
          <div style="font-size:12px;color:#64748b;padding:6px 0;">
            🔄 正在連線取得此座標最新當地氣象預報...
          </div>
        </div>
      `;
    }

    const nextDayBlockHtml =
      isHotel && sNext && sNext.tMin != null && sNext.tMax != null
        ? `
        <div class="weather-nextday-divider">
          <div class="weather-nextday-label">${escapeHtml(sNext.headerLabel)}</div>
          ${renderForecastDayBodySection(sNext, false)}
        </div>
      `
        : "";

    const currentBarHtml = s.current
      ? `
        <div class="weather-live-now-bar">
          <span>🟢 <strong>當地目前即時實況：</strong>${s.current.icon} ${escapeHtml(
          s.current.text
        )} <strong>${s.current.temp}°C</strong>${
          s.current.apparent != null ? `（體感 ${s.current.apparent}°C）` : ""
        }</span>
          <span style="color:#64748b;">${
            s.current.humidity != null ? `濕度 ${s.current.humidity}%` : ""
          }${s.current.wind != null ? `・風速 ${s.current.wind}km/h` : ""}</span>
        </div>
      `
      : "";

    const advice = buildClothingAdvice(s, sNext);
    const updatedClock = s.fetchedAt ? formatTimeHHMMSS(s.fetchedAt) : "--:--:--";
    const jmaLink = "https://www.jma.go.jp/bosai/weather_map/";

    return `
      <div class="weather-card">
        <div class="weather-card-header">
          <span class="weather-card-title">${isHotel ? "" : "🌤️ "}${escapeHtml(s.headerLabel)}</span>
          <div style="display:inline-flex;align-items:center;gap:5px;">
            <span class="weather-source-tag" title="資料整合日本氣象廳(JMA)與歐洲中期天氣預報中心(ECMWF)">JMA / Open-Meteo</span>
            <button type="button" class="weather-refresh-btn" data-refresh-weather="1" title="重新取得最新天氣預報">🔄 更新</button>
          </div>
        </div>

        ${renderForecastDayBodySection(s, true)}
        ${nextDayBlockHtml}
        ${currentBarHtml}
        <div class="weather-advice-bar">💡 ${escapeHtml(advice)}</div>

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
    // 0. 更新 daySummaryBanner 內的當日景點即時天氣總覽
    if (state.selectedDay !== "all") {
      const bannerSlot = document.getElementById("dayBannerWeatherSlot");
      const bannerRoot = document.getElementById("daySummaryBanner");
      if (bannerSlot && bannerRoot) {
        bannerSlot.innerHTML = buildDayBannerWeatherOverviewHtml(Number(state.selectedDay));
        bindDaySummaryWeatherActions(bannerRoot);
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
      `&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,apparent_temperature_max,apparent_temperature_min,precipitation_probability_max,snowfall_sum,wind_speed_10m_max` +
      `&hourly=temperature_2m,precipitation_probability,weather_code` +
      `&forecast_days=16&past_days=2&timezone=Asia%2FTokyo`
    );
  }

  async function fetchSinglePlaceWeather(place) {
    if (!place) return;
    try {
      const url = buildOpenMeteoUrl(place.lat.toFixed(4), place.lng.toFixed(4));
      const resp = await fetchWithTimeout(url, {}, 7000);
      if (!resp.ok) return;
      const json = await resp.json();
      const item = Array.isArray(json) ? json[0] : json;
      if (item && item.daily) {
        state.weatherByPlaceId[place.id] = {
          ...item,
          fetchedAt: new Date()
        };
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
      const url = buildOpenMeteoUrl(lats, lngs);

      const resp = await fetchWithTimeout(url, {}, 9000);
      if (!resp.ok) throw new Error("Open-Meteo HTTP " + resp.status);
      const json = await resp.json();
      const list = Array.isArray(json) ? json : [json];
      const now = new Date();

      targets.forEach((place, idx) => {
        const item = list[idx];
        if (item && item.daily) {
          state.weatherByPlaceId[place.id] = {
            ...item,
            fetchedAt: now
          };
        }
      });
      state.weatherFetchedAt = now;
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

  function classifyFlightStatus(rawStatusText, flight, nowDate, adsbInfo) {
    const s = String(rawStatusText || "").trim();
    const upper = s.toUpperCase();

    const dep = new Date(flight.depIso);
    const arr = new Date(flight.arrIso);
    const totalMs = Math.max(1, arr.getTime() - dep.getTime());
    const elapsedPct = Math.min(
      96,
      Math.max(5, Math.round(((nowDate.getTime() - dep.getTime()) / totalMs) * 100))
    );

    if (adsbInfo && adsbInfo.inAir) {
      return {
        badgeText: s ? `✈️ ${s}（飛行中）` : "✈️ 空中飛行中 IN AIR",
        badgeClass: "airborne",
        progressPct: nowDate >= dep && nowDate <= arr ? elapsedPct : 55
      };
    }

    if (/取消|CANCEL/.test(upper)) {
      return { badgeText: `🔴 ${s}`, badgeClass: "cancelled", progressPct: 0 };
    }
    if (/抵達|到達|ARRIVED|LANDED/.test(upper)) {
      return { badgeText: `🟣 ${s}`, badgeClass: "arrived", progressPct: 100 };
    }
    if (/出發|已飛|起飛|離站|DEPARTED|AIRBORNE/.test(upper)) {
      return {
        badgeText: `✈️ ${s}`,
        badgeClass: "airborne",
        progressPct: nowDate >= dep ? elapsedPct : 35
      };
    }
    if (/登機|最後召集|BOARDING|FINAL CALL|GATE OPEN/.test(upper)) {
      return { badgeText: `🔵 ${s}`, badgeClass: "boarding", progressPct: 10 };
    }
    if (/延誤|時間更改|晚分|DELAY|CHANGE|LATE/.test(upper)) {
      return { badgeText: `🟠 ${s}`, badgeClass: "delayed", progressPct: 5 };
    }
    if (/準時|準點|ON TIME/.test(upper)) {
      return { badgeText: `🟢 ${s}`, badgeClass: "ontime", progressPct: 4 };
    }
    if (s) {
      return { badgeText: `🟢 ${s}`, badgeClass: "ontime", progressPct: 4 };
    }

    // 若機場即時檔尚未出現異動字串，依目前時間與表定時間推算預設畫面狀態
    if (nowDate.getTime() > arr.getTime() + 15 * 60000) {
      return { badgeText: "🟣 表定已抵達 SCHEDULED ARRIVED", badgeClass: "arrived", progressPct: 100 };
    }
    if (nowDate.getTime() >= dep.getTime() && nowDate.getTime() <= arr.getTime()) {
      return { badgeText: "✈️ 表定飛行時段中 IN FLIGHT", badgeClass: "airborne", progressPct: elapsedPct };
    }
    if (dep.getTime() - nowDate.getTime() <= 180 * 60000 && dep.getTime() > nowDate.getTime()) {
      return { badgeText: "🔵 報到／準備登機時段 CHECK-IN", badgeClass: "boarding", progressPct: 8 };
    }
    return { badgeText: "🟢 表定準點 SCHEDULED", badgeClass: "scheduled", progressPct: 0 };
  }

  // 解析桃園國際機場官方 a_flight_v4.txt CSV 內容，擷取 JX804 (出境 D) 與 JX801 (入境 A)
  function parseTaoyuanFidsTxt(rawText, dateCtx) {
    const results = {};
    if (!rawText || typeof rawText !== "string") return results;

    const lines = rawText.split(/\r?\n/);
    const rowsByFlightCode = { JX804: [], JX801: [] };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const cols = line.split(",");
      if (cols.length < 14) continue;

      const terminal = (cols[0] || "").trim();
      const direction = (cols[1] || "").trim().toUpperCase(); // D=出境, A=入境
      const carrier = (cols[2] || "").trim().toUpperCase();
      const flightNum = (cols[4] || "").trim().replace(/^0+/, "");

      if (carrier !== "JX") continue;

      const code = `JX${flightNum}`;
      if (code === "JX804" && direction !== "D") continue;
      if (code === "JX801" && direction !== "A") continue;
      if (code !== "JX804" && code !== "JX801") continue;

      const schedDateIso = (cols[6] || "").trim().replace(/\//g, "-");
      const schedClock = extractClockHHMM(cols[7], "");
      const estDateIso = (cols[8] || "").trim().replace(/\//g, "-");
      const estClock = extractClockHHMM(cols[9], schedClock);
      const gate = (cols[5] || "").trim();
      const statusRaw = (cols[13] || "").trim();
      const aircraft = (cols[14] || "").trim();
      const baggage = cols.length > 18 ? (cols[18] || "").trim() : "";
      const counter = cols.length > 19 ? (cols[19] || "").trim() : "";

      rowsByFlightCode[code].push({
        terminal: terminal ? `T${terminal} 第${terminal === "1" ? "一" : "二"}航廈` : "T1 第一航廈",
        direction,
        code,
        gate,
        schedDateIso,
        schedClock,
        estDateIso,
        estClock,
        statusRaw,
        aircraft,
        baggage,
        counter
      });
    }

    (DATA.tripInfo.flights || []).forEach((f) => {
      const candidates = rowsByFlightCode[f.flightCode] || [];
      if (candidates.length === 0) return;

      // 優先嚴格比對行程航班當日 (2026-12-19 / 2026-12-26)
      let matched = candidates.find((r) => r.schedDateIso === f.flightDate);
      let isDemoSample = false;

      // 若使用者透過 ?date=... 在非實際航班週預覽測試，取今日真實同班號即時資料作為畫面展示
      if (!matched && dateCtx && dateCtx.isSimulated) {
        matched = candidates[candidates.length - 1];
        isDemoSample = true;
      }

      if (matched) {
        results[f.id] = {
          ...matched,
          isDemoSample,
          sourceName: "桃園國際機場官方即時航班 (FIDS)"
        };
      }
    });

    return results;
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

  async function fetchTaoyuanOfficialFids(dateCtx) {
    // 1. 優先讀取同網域 GitHub Actions 自動同步之 ./flight-status.json（無 CORS 限制且速度最快）
    try {
      const localResp = await fetchWithTimeout(`./flight-status.json?t=${Date.now()}`, {}, 3500);
      if (localResp.ok) {
        const json = await localResp.json();
        if (json && json.updatedAt && json.flights) {
          const ageMinutes = (Date.now() - new Date(json.updatedAt).getTime()) / 60000;
          if (ageMinutes >= -5 && ageMinutes <= 35) {
            const parsed = {};
            (DATA.tripInfo.flights || []).forEach((f) => {
              const rec = json.flights[f.flightCode];
              if (rec && (rec.schedDateIso === f.flightDate || (dateCtx && dateCtx.isSimulated))) {
                parsed[f.id] = {
                  ...rec,
                  isDemoSample: rec.schedDateIso !== f.flightDate,
                  sourceName: "桃園機場官方即時資料 (GitHub 同步)"
                };
              }
            });
            if (Object.keys(parsed).length > 0) {
              return parsed;
            }
          }
        }
      }
    } catch (_) {
      // ignore if flight-status.json not generated yet
    }

    // 2. 前端直接抓取桃園國際機場官方 Open Data (a_flight_v4.txt，Big5 編碼解碼)
    const tpeUrl = `https://www.taoyuan-airport.com/uploads/flightx/a_flight_v4.txt?t=${Date.now()}`;
    const endpoints = [
      tpeUrl,
      `https://api.allorigins.win/raw?url=${encodeURIComponent(tpeUrl)}`,
      `https://corsproxy.io/?${encodeURIComponent("https://www.taoyuan-airport.com/uploads/flightx/a_flight_v4.txt")}`
    ];

    for (let i = 0; i < endpoints.length; i++) {
      try {
        const resp = await fetchWithTimeout(endpoints[i], {}, 5500);
        if (!resp.ok) continue;
        const buf = await resp.arrayBuffer();
        let decoded = "";
        try {
          decoded = new TextDecoder("big5").decode(buf);
        } catch (_) {
          decoded = new TextDecoder("utf-8").decode(buf);
        }
        if (decoded && decoded.includes("JX")) {
          return parseTaoyuanFidsTxt(decoded, dateCtx);
        }
      } catch (_) {
        // try next endpoint
      }
    }

    return {};
  }

  async function fetchOpenSkyAirborneMap() {
    const mapRes = {};
    try {
      const url = "https://opensky-network.org/api/states/all?lamin=22&lomin=119&lamax=38&lomax=143";
      const resp = await fetchWithTimeout(url, {}, 5000);
      if (!resp.ok) return mapRes;
      const json = await resp.json();
      const states = Array.isArray(json.states) ? json.states : [];

      (DATA.tripInfo.flights || []).forEach((f) => {
        if (!f.icaoCallsign) return;
        const target = f.icaoCallsign.toUpperCase();
        const s = states.find(
          (row) => row && typeof row[1] === "string" && row[1].trim().toUpperCase() === target
        );
        if (s) {
          mapRes[f.id] = {
            inAir: !s[8],
            onGround: Boolean(s[8]),
            lng: s[5],
            lat: s[6],
            altitudeM: s[7] != null ? Math.round(s[7]) : null,
            speedKmh: s[9] != null ? Math.round(s[9] * 3.6) : null
          };
        }
      });
    } catch (_) {
      // ignore network error
    }
    return mapRes;
  }

  async function refreshAllLiveFlightStatuses() {
    const dateCtx = getCurrentDateContext();
    const activeFlights = (DATA.tripInfo.flights || []).filter(
      (f) => getFlightWindowStatus(f, dateCtx.isoDate).active
    );
    if (activeFlights.length === 0 || state.flightFetchInFlight) {
      renderSidebarLiveFlightBanner();
      return;
    }

    state.flightFetchInFlight = true;
    activeFlights.forEach((f) => {
      if (!state.liveFlightData[f.id]) {
        state.liveFlightData[f.id] = { loading: true };
      } else {
        state.liveFlightData[f.id].loading = true;
      }
    });
    renderSidebarLiveFlightBanner();

    const [fidsById, adsbById] = await Promise.all([
      fetchTaoyuanOfficialFids(dateCtx),
      fetchOpenSkyAirborneMap()
    ]);

    const now = new Date();
    activeFlights.forEach((f) => {
      const fids = fidsById[f.id] || null;
      const adsb = adsbById[f.id] || null;
      const schedDepDefault = extractClockHHMM(f.depTime, "--:--");
      const schedArrDefault = extractClockHHMM(f.arrTime, "--:--");

      let schedDepClock = schedDepDefault;
      let estDepClock = schedDepDefault;
      let schedArrClock = schedArrDefault;
      let estArrClock = schedArrDefault;
      let terminal = f.depAirportCode === "TPE" ? "T1 第一航廈" : "成田 T2";
      let gate = "待公布";
      let counterOrBaggageLabel = f.depAirportCode === "TPE" ? "報到櫃台" : "抵達轉盤";
      let counterOrBaggageVal = f.depAirportCode === "TPE" ? "星宇 5 號櫃台" : "待公布";
      let aircraft = "星宇客機";
      let rawStatusText = "";
      let sourceName = "表定時刻自動推算（待機場公布即時異動）";
      let isDemoSample = false;

      if (fids) {
        sourceName = fids.sourceName;
        isDemoSample = Boolean(fids.isDemoSample);
        rawStatusText = fids.statusRaw || "";
        if (fids.aircraft) aircraft = fids.aircraft;
        if (fids.gate) gate = fids.gate;

        if (f.depAirportCode === "TPE") {
          // 去程 JX804 (桃園出境)
          terminal = fids.terminal || terminal;
          schedDepClock = fids.schedClock || schedDepDefault;
          estDepClock = fids.estClock || schedDepClock;
          counterOrBaggageLabel = "桃園報到櫃台";
          counterOrBaggageVal = fids.counter ? `${fids.counter} 櫃台` : "5 號櫃台";
        } else {
          // 回程 JX801 (成田起飛 -> 桃園入境)
          terminal = `成田 T2 ➔ 桃機 ${fids.terminal ? fids.terminal.split(" ")[0] : "T1"}`;
          schedArrClock = fids.schedClock || schedArrDefault;
          estArrClock = fids.estClock || schedArrClock;
          counterOrBaggageLabel = "桃機行李轉盤";
          counterOrBaggageVal = fids.baggage ? `${fids.baggage} 號轉盤` : "待公布";
        }
      }

      if (adsb && adsb.inAir && !fids) {
        sourceName = "公開空域 ADS-B 即時航跡";
      }

      const classified = classifyFlightStatus(rawStatusText, f, dateCtx.now, adsb);

      state.liveFlightData[f.id] = {
        loading: false,
        fetchedAt: now,
        sourceName,
        isDemoSample,
        badgeText: classified.badgeText,
        badgeClass: classified.badgeClass,
        progressPct: classified.progressPct,
        terminal,
        gate,
        counterOrBaggageLabel,
        counterOrBaggageVal,
        aircraft,
        schedDepClock,
        estDepClock,
        schedArrClock,
        estArrClock,
        adsb
      };
    });

    state.flightFetchInFlight = false;

    // 同步更新畫面上所有可見的航班看板（左側主畫面看板、已開啟的航班彈窗、已開啟的機場資訊卡）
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
    const depChanged = estDep !== schedDep;
    const arrChanged = estArr !== schedArr;
    const pct = live && typeof live.progressPct === "number" ? live.progressPct : 0;

    const terminal = (live && live.terminal) || (flight.depAirportCode === "TPE" ? "T1 第一航廈" : "成田 T2");
    const gate = (live && live.gate) || "待公布";
    const cbLabel =
      (live && live.counterOrBaggageLabel) || (flight.depAirportCode === "TPE" ? "報到櫃台" : "行李轉盤");
    const cbVal =
      (live && live.counterOrBaggageVal) || (flight.depAirportCode === "TPE" ? "5 號櫃台" : "待公布");
    const aircraft = (live && live.aircraft) || "星宇客機";

    const phaseDesc = describeFlightSchedulePhase(flight, dateCtx.now);
    let telemetryLine = escapeHtml(phaseDesc);
    if (live && live.adsb && live.adsb.inAir) {
      telemetryLine = `📡 <strong>空中即時雷達 (${escapeHtml(flight.icaoCallsign)})：</strong>✈️ 飛行中${
        live.adsb.altitudeM != null ? `｜高度 ${live.adsb.altitudeM.toLocaleString()} m` : ""
      }${live.adsb.speedKmh != null ? `｜地速 ${live.adsb.speedKmh} km/h` : ""}`;
    } else if (live && live.isDemoSample) {
      telemetryLine = `🧪 <strong>日期預覽模式：</strong>因尚未到達 ${escapeHtml(
        flight.flightDate
      )}，目前畫面示範顯示今日桃園機場真實 <strong>${escapeHtml(flight.flightCode)}</strong> 即時看板資料。`;
    }

    const updatedStr =
      live && live.fetchedAt
        ? `${escapeHtml(live.sourceName)}｜${formatTimeHHMMSS(live.fetchedAt)} 更新`
        : "正在連線取得機場即時航班動態...";

    const googleUrl = getGoogleFlightStatusUrl(flight);
    const starluxUrl = "https://www.starlux-airlines.com/zh-TW/check-in-fly/flight-status";
    const airportUrl =
      flight.depAirportCode === "TPE"
        ? "https://www.taoyuan-airport.com/flight_depart"
        : "https://www.taoyuan-airport.com/flight_arrival";

    return `
      <div class="fids-board">
        <div class="fids-topbar">
          <div class="fids-flight-id">
            <span>✈️ ${escapeHtml(flight.flightCode)}</span>
            <span class="fids-window-tag">${escapeHtml(win.label)}</span>
          </div>
          <span class="fids-status-badge ${escapeHtml(badgeClass)}">${escapeHtml(badgeText)}</span>
        </div>

        <div class="fids-body">
          <div class="fids-route-row">
            <div class="fids-airport-col">
              <div class="fids-iata">${escapeHtml(flight.depAirportCode)}</div>
              <div class="fids-city">${flight.depAirportCode === "TPE" ? "台北桃園" : "東京成田"}</div>
              <div class="fids-time-main ${depChanged ? "changed" : ""}">預計 ${escapeHtml(estDep)}</div>
              <div class="fids-time-sched">表訂 ${escapeHtml(schedDep)}</div>
            </div>

            <div class="fids-progress-mid">
              <span class="fids-plane-icon">✈</span>
              <div class="fids-progress-track">
                <div class="fids-progress-fill" style="width:${pct}%;"></div>
              </div>
              <span style="font-size:10px;color:#94a3b8;">${escapeHtml(flight.duration)}</span>
            </div>

            <div class="fids-airport-col right">
              <div class="fids-iata">${escapeHtml(flight.arrAirportCode)}</div>
              <div class="fids-city">${flight.arrAirportCode === "NRT" ? "東京成田" : "台北桃園"}</div>
              <div class="fids-time-main ${arrChanged ? "changed" : ""}">預計 ${escapeHtml(estArr)}</div>
              <div class="fids-time-sched">表訂 ${escapeHtml(schedArr)}</div>
            </div>
          </div>

          <div class="fids-grid">
            <div class="fids-cell">
              <span class="fids-cell-label">航廈</span>
              <span class="fids-cell-val" title="${escapeHtml(terminal)}">${escapeHtml(terminal)}</span>
            </div>
            <div class="fids-cell">
              <span class="fids-cell-label">登機門 / 機門</span>
              <span class="fids-cell-val">${escapeHtml(gate)}</span>
            </div>
            <div class="fids-cell">
              <span class="fids-cell-label">${escapeHtml(cbLabel)}</span>
              <span class="fids-cell-val" title="${escapeHtml(cbVal)}">${escapeHtml(cbVal)}</span>
            </div>
            <div class="fids-cell">
              <span class="fids-cell-label">機型</span>
              <span class="fids-cell-val" title="${escapeHtml(aircraft)}">${escapeHtml(aircraft)}</span>
            </div>
          </div>

          <div class="fids-telemetry-bar">${telemetryLine}</div>

          <div class="fids-fallback-links">
            <span style="font-size:10.5px;color:#94a3b8;">備用外部核對連結：</span>
            <a class="fids-backup-link google" href="${googleUrl}" target="_blank" rel="noopener noreferrer">
              🔍 Google 航班狀態
            </a>
            <a class="fids-backup-link" href="${starluxUrl}" target="_blank" rel="noopener noreferrer">
              ✈️ 星宇官網
            </a>
            <a class="fids-backup-link" href="${airportUrl}" target="_blank" rel="noopener noreferrer">
              🏢 桃機看板
            </a>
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
        refreshAllLiveFlightStatuses();
      });
    });
  }

  function renderSidebarLiveFlightBanner() {
    const banner = document.getElementById("sidebarLiveFlightBanner");
    if (!banner) return;

    const dateCtx = getCurrentDateContext();
    const activeFlights = (DATA.tripInfo.flights || []).filter(
      (f) => getFlightWindowStatus(f, dateCtx.isoDate).active
    );

    if (activeFlights.length === 0) {
      banner.classList.add("hidden");
      banner.innerHTML = "";
      return;
    }

    banner.classList.remove("hidden");

    if (state.bannerCollapsed) {
      const codes = activeFlights.map((f) => f.flightCode).join(" / ");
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

    const boardsHtml = activeFlights
      .map((f) => {
        const win = getFlightWindowStatus(f, dateCtx.isoDate);
        return buildOnScreenFidsBoardHtml(f, win, dateCtx);
      })
      .join("");

    banner.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:4px;padding:0 2px;">
        <span style="font-size:11.5px;font-weight:800;color:#1e3a8a;">📡 即時航班動態（每 60 秒自動刷新）</span>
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

    const flightsHtml = info.flights
      .map((f) => {
        const win = getFlightWindowStatus(f, dateCtx.isoDate);

        let liveStatusSection = "";
        if (win.active) {
          liveStatusSection = buildOnScreenFidsBoardHtml(f, win, dateCtx);
        } else {
          const winRange = Array.isArray(f.statusWindow)
            ? `${f.statusWindow[0]} ～ ${f.statusWindow[f.statusWindow.length - 1]}`
            : f.flightDate;
          const googleUrl = getGoogleFlightStatusUrl(f);
          liveStatusSection = `
            <div class="flight-inactive-note">
              ⏳ 畫面即時航班狀態看板將於<strong>航班前一天、當天、後一天（${escapeHtml(
                winRange
              )}）</strong>自動開啟顯示。<br/>
              <a href="${googleUrl}" target="_blank" rel="noopener noreferrer" style="color:#2563eb;font-weight:600;text-decoration:none;">
                🔍 備用：前往 Google 查看 ${escapeHtml(f.flightCode)} 航班資訊 ➔
              </a>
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

    const initialOfficialUrl = buildOfficialLionTravelUrl(new Date());

    body.innerHTML = `
      <div class="info-card official-link-card">
        <h3>📘 官方說明會與完整行程資訊</h3>
        <div style="font-size:12.5px;color:#334155;">
          點選下方按鈕將自動帶入當下最新 24 小時制時間戳記，開啟雄獅旅遊官方線上說明會與行程表：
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
          連結格式：https://www.liontravel.com/html/meet/26/26jtd19jxs.htm?[點選當下24小時制時間]
        </div>
      </div>

      <div class="info-card">
        <h3>👤 領隊與緊急聯絡資訊</h3>
        <div><strong>領隊姓名：</strong>${escapeHtml(info.leader.name)}</div>
        <div><strong>台灣電話：</strong><a href="tel:${escapeHtml(info.leader.twPhone)}">${escapeHtml(info.leader.twPhoneDisplay)}</a></div>
        <div><strong>日本電話：</strong><a href="tel:${escapeHtml(info.leader.jpPhone)}">${escapeHtml(info.leader.jpPhoneDisplay)}</a></div>
      </div>

      <div class="info-card">
        <h3>🚩 出發集合資訊</h3>
        <div><strong>集合時間：</strong>${escapeHtml(info.meetup.time)}</div>
        <div><strong>集合地點：</strong>${escapeHtml(info.meetup.location)}</div>
        <div><strong>送機電話：</strong>${escapeHtml(info.meetup.escortTel)}</div>
      </div>

      <div class="info-card">
        <h3>✈️ 航班參考（星宇航空）</h3>
        ${flightsHtml}
      </div>

      <div class="info-card">
        <h3>♨️ 日本泡溫泉貼心須知</h3>
        <ul style="padding-left:18px;">
          <li>入池前請先在座位淋浴區將身體洗淨，全裸入湯（毛巾請勿浸入溫泉池內）。</li>
          <li>空腹、剛用完餐或飲酒後請勿立即泡湯；單次浸泡建議以 15 分鐘內為宜。</li>
          <li>有刺青／紋身者依日本大眾浴場規定通常無法進入大浴場。</li>
          <li>自 2026/4/8 起民航局規定每人限隨身攜帶最多 2 顆行動電源（禁止託運），且航程中全程禁止使用與充電。</li>
        </ul>
      </div>
    `;

    // 綁定官方行程連結：在點選當下即時計算 24 小時制 YYYYMMDDHHmmssfff 時間戳記
    const officialLinkEl = document.getElementById("officialItineraryLink");
    const previewEl = document.getElementById("officialLinkPreview");
    if (officialLinkEl) {
      const refreshOfficialHref = () => {
        const dynamicUrl = buildOfficialLionTravelUrl(new Date());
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

    // Fit current day / Japan bounds
    document.getElementById("fitDayBoundsBtn").addEventListener("click", () => {
      fitVisibleJapanBounds();
    });

    document.getElementById("japanOverviewBtn").addEventListener("click", () => {
      fitVisibleJapanBounds();
    });

    // 點選頂端「定位中」狀態膠囊立即即時更新目前位置（不強制拉走地圖視角，除非已開啟視角跟隨）
    document.getElementById("gpsStatusPill").addEventListener("click", () => {
      triggerImmediateLocationRefresh(false);
    });

    // Locate me now & fly to user position
    const handleLocateMeClick = () => {
      if (state.userLocation && state.trackingEnabled) {
        map.flyTo([state.userLocation.lat, state.userLocation.lng], 16, { duration: 0.85 });
        if (userMarker) {
          map.once("moveend", () => userMarker.openPopup());
        }
        triggerImmediateLocationRefresh(false);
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

    // Menu hide / open toggles (Pure Map Mode)
    const handleToggleMenu = () => {
      setMenuHidden(!state.menuHidden);
    };
    document.getElementById("toggleMenuHeaderBtn").addEventListener("click", handleToggleMenu);
    document.getElementById("toggleMenuMapBtn").addEventListener("click", handleToggleMenu);
    document.getElementById("hideMenuSidebarBtn").addEventListener("click", () => {
      setMenuHidden(true);
    });

    // Mobile expand/collapse map toggle
    document.getElementById("mobileExpandMapBtn").addEventListener("click", (e) => {
      const ws = document.getElementById("mainWorkspace");
      const expanded = ws.classList.toggle("map-expanded");
      e.currentTarget.textContent = expanded ? "📋 展開清單" : "🗺️ 放大地圖";
      setTimeout(() => map.invalidateSize(), 240);
    });

    // Trip Info Modal (每次開啟時即時依當下日期與時間重新渲染航班狀態與動態連結)
    const modal = document.getElementById("tripInfoModal");
    document.getElementById("openTripInfoBtn").addEventListener("click", () => {
      refreshAllLiveFlightStatuses();
      renderTripInfoModal();
      modal.classList.remove("hidden");
    });
    document.getElementById("closeTripInfoBtn").addEventListener("click", () => {
      modal.classList.add("hidden");
    });
    modal.addEventListener("click", (e) => {
      if (e.target === modal) modal.classList.add("hidden");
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

      let appleLink = document.getElementById("appleTouchFavicon");
      if (!appleLink) {
        appleLink = document.createElement("link");
        appleLink.id = "appleTouchFavicon";
        appleLink.rel = "apple-touch-icon";
        document.head.appendChild(appleLink);
      }
      appleLink.href = pngDataUrl;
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

  function init() {
    applyUnifiedBrandFavicon();
    loadCachedWalkRoutes();
    detectInitialDayOnEntry();
    initMarkers();
    renderDayTabs();
    renderDaySummary();
    renderQuickJumpOptions();
    renderCategoryCounts();
    renderPlacesList();
    updateHeaderFlightBadge();
    renderTripInfoModal();
    refreshMapMarkers();
    fitVisibleJapanBounds();
    bindEvents();

    // 若處於航班前一天、當天、後一天，立即在畫面上載入即時航班狀態看板，並每 60 秒自動刷新
    refreshAllLiveFlightStatuses();
    state.flightRefreshTimerId = setInterval(() => {
      refreshAllLiveFlightStatuses();
    }, 60000);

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

    // 啟動每 60 秒自動更新定位（初次載入不強制把地圖從日本拉回台灣，保留日本行程視野）
    startLocationTracking({ flyToUser: false });

    // 背景溫和預先載入各飯店至周邊超商／超市的真實地圖步行路徑與步行時間
    startGentleStoreRoutesPrefetch();
  }

  init();
})();
