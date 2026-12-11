(function () {
  "use strict";

  const DATA = window.TRAVEL_DATA;
  const LOCATION_UPDATE_INTERVAL_MS = 10000; // 每 10 秒自動更新一次定位

  // ==================== Application State ====================
  const state = {
    selectedDay: "all",       // "all" | 1..8
    selectedCategory: "all",  // "all" | "hotel" | "spot" | "store" | "airport"
    selectedPlaceId: null,
    syncMapFilter: true,
    menuHidden: false,        // true = 純顯示地圖（隱藏選單）
    todayIso: null,           // YYYY-MM-DD (進網頁當下日期)
    todayTripDay: null,       // 若處於旅遊期間 12/19~12/26 則為 1..8，否則為 null

    // Geolocation State
    trackingEnabled: false,
    followUser: false,
    RequestInFlight: false,
    userLocation: null,       // { lat, lng, accuracy, updatedAt }
    pollTimerId: null,
    countdownTimerId: null,
    nextUpdateSec: 10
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
      const hotelDist = hotel
        ? calcDistanceMeters(place.lat, place.lng, hotel.lat, hotel.lng)
        : null;
      const userDist = state.userLocation
        ? calcDistanceMeters(place.lat, place.lng, state.userLocation.lat, state.userLocation.lng)
        : null;

      const userDistText = state.userLocation
        ? `${formatDistance(userDist)}<br/><span style="font-size:10.5px;color:#64748b;">(${formatWalkEstimate(userDist)}｜${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新)</span>`
        : `<span style="color:#d97706;">尚未取得定位（點擊上方「定位我的位置」）</span>`;

      return `
        <div>
          <span class="badge ${meta.badgeClass}">${meta.icon} ${escapeHtml(place.brand || meta.label)}</span>
          <span class="badge badge-day">Day ${place.primaryDay} 周邊</span>
          <div class="popup-title">${escapeHtml(place.name)}</div>
          <div style="font-size:11.5px;color:#15803d;font-weight:600;">🕒 ${escapeHtml(place.hours || "")}｜${escapeHtml(place.walkBadge || "")}</div>
          <div class="popup-section">
            <div class="popup-dist-item">
              <span>🏨 距離當日飯店<br/><small style="color:#64748b;">${escapeHtml(hotel ? hotel.zhName || hotel.name : "")}</small></span>
              <strong style="text-align:right;">${escapeHtml(formatDistance(hotelDist))}</strong>
            </div>
            <hr style="border:none;border-top:1px dashed #cbd5e1;margin:5px 0;"/>
            <div class="popup-dist-item">
              <span>📍 距離目前位置</span>
              <strong id="popup-live-user-dist" style="text-align:right;">${userDistText}</strong>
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

  // Draw distance line for selected store
  function drawStoreDistanceLines(place) {
    distanceLineLayer.clearLayers();
    if (!place || (place.category !== "cvs" && place.category !== "supermarket")) {
      return;
    }

    const hotel = getPairedHotel(place);
    if (hotel) {
      L.polyline(
        [
          [place.lat, place.lng],
          [hotel.lat, hotel.lng]
        ],
        {
          color: "#1d4ed8",
          weight: 3,
          opacity: 0.75,
          dashArray: "5, 6"
        }
      ).addTo(distanceLineLayer);

      // Ensure paired hotel marker is also visible for visual reference
      const hotelMarker = markerByPlaceId.get(hotel.id);
      if (hotelMarker && !markersLayer.hasLayer(hotelMarker)) {
        markersLayer.addLayer(hotelMarker);
      }
    }

    // If user is within 30 km, draw a line from user position to store as well
    if (state.userLocation) {
      const distToUser = calcDistanceMeters(
        place.lat,
        place.lng,
        state.userLocation.lat,
        state.userLocation.lng
      );
      if (distToUser < 30000) {
        L.polyline(
          [
            [place.lat, place.lng],
            [state.userLocation.lat, state.userLocation.lng]
          ],
          {
            color: "#0284c7",
            weight: 3,
            opacity: 0.75,
            dashArray: "4, 6"
          }
        ).addTo(distanceLineLayer);
      }
    }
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
        renderDayTabs();
        renderDaySummary();
        renderQuickJumpOptions();
        renderCategoryCounts();
        renderPlacesList();
        refreshMapMarkers();
        fitVisibleJapanBounds();
      });
    });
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
    banner.innerHTML = `
      <div class="day-summary-title">📅 Day ${d.day}｜${escapeHtml(d.date)}：${escapeHtml(d.shortTitle)}</div>
      <div class="day-summary-meals">
        🍱 <strong>早：</strong>${escapeHtml(d.meals.breakfast)} ｜
        <strong>午：</strong>${escapeHtml(d.meals.lunch)}<br/>
        🍽️ <strong>晚：</strong>${escapeHtml(d.meals.dinner)}
      </div>
    `;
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

        // Distance mini tags for convenience stores / supermarkets
        let distTagsHtml = "";
        if (place.category === "cvs" || place.category === "supermarket") {
          const hotel = getPairedHotel(place);
          const hDist = hotel ? calcDistanceMeters(place.lat, place.lng, hotel.lat, hotel.lng) : null;
          const uDist = state.userLocation
            ? calcDistanceMeters(place.lat, place.lng, state.userLocation.lat, state.userLocation.lng)
            : null;

          distTagsHtml = `
            <div class="place-card-dist-row">
              <span class="mini-dist-tag">🏨 距飯店 ${escapeHtml(formatDistance(hDist))}</span>
              <span class="mini-dist-tag gps" data-live-store-id="${place.id}">
                📍 距目前 ${state.userLocation ? escapeHtml(formatDistance(uDist)) : "待定位"}
              </span>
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

      // Find paired nearby stores
      const nearbyStores = DATA.places
        .filter((p) => (p.category === "cvs" || p.category === "supermarket") && p.hotelId === place.id)
        .map((store) => ({
          store,
          dist: calcDistanceMeters(place.lat, place.lng, store.lat, store.lng)
        }))
        .sort((a, b) => a.dist - b.dist);

      const storesHtml =
        nearbyStores.length > 0
          ? `
          <div class="nearby-stores-box">
            <div class="nearby-stores-title">🏪 點選查看飯店周邊超商・超市距離：</div>
            <div class="nearby-store-btns">
              ${nearbyStores
                .map(
                  ({ store, dist }) => `
                  <button type="button" class="nearby-store-btn ${store.category === "supermarket" ? "market" : ""}" data-jump-store="${store.id}">
                    <span>${store.category === "supermarket" ? "🛒" : "🏪"} ${escapeHtml(store.name)}</span>
                    <span>${escapeHtml(formatDistance(dist))} ➔</span>
                  </button>
                `
                )
                .join("")}
            </div>
          </div>
        `
          : "";

      bodyHtml = `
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

    // 3. 超商＆超市（顯示距離飯店 ＆ 距離目前定位位置）
    else if (place.category === "cvs" || place.category === "supermarket") {
      const hotel = getPairedHotel(place);
      const hotelDist = hotel
        ? calcDistanceMeters(place.lat, place.lng, hotel.lat, hotel.lng)
        : null;
      const userDist = state.userLocation
        ? calcDistanceMeters(place.lat, place.lng, state.userLocation.lat, state.userLocation.lng)
        : null;

      const userDistValueHtml = state.userLocation
        ? escapeHtml(formatDistance(userDist))
        : "尚未取得定位";

      const userDistSubHtml = state.userLocation
        ? `${escapeHtml(formatWalkEstimate(userDist))}<br/>⏱️ ${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新（每10秒自動更新）`
        : `請點擊下方或頂端「📍 定位我的位置」開啟定位計算距離`;

      bodyHtml = `
        <div class="distance-grid">
          <div class="distance-box hotel-dist">
            <div class="distance-label">🏨 距離當日飯店</div>
            <div class="distance-value">${escapeHtml(formatDistance(hotelDist))}</div>
            <div class="distance-sub">
              <strong>${escapeHtml(hotel ? hotel.zhName || hotel.name : "")}</strong><br/>
              🚶 ${escapeHtml(place.walkBadge || formatWalkEstimate(hotelDist))}
            </div>
          </div>

          <div class="distance-box user-dist" id="detail-live-user-box">
            <div class="distance-label">📍 距離目前定位位置</div>
            <div class="distance-value" id="detail-live-user-val">${userDistValueHtml}</div>
            <div class="distance-sub" id="detail-live-user-sub">${userDistSubHtml}</div>
          </div>
        </div>

        <div class="detail-meta-list">
          <div>🕒 <strong>營業時間：</strong>${escapeHtml(place.hours || "請依現場公告為準")}</div>
          <div>📍 <strong>門市地址：</strong>${escapeHtml(place.address || "")}</div>
        </div>

        <div class="shopping-tip-box" style="background:#f0fdf4;border-color:#bbf7d0;color:#14532d;">
          💡 <strong>採買提醒：</strong>${escapeHtml(place.note || "")}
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

      const liveAirportBtnsHtml = activeFlightsForAirport
        .map(
          (f) => `
          <a class="action-link-btn" style="background:#1a73e8;" href="${getGoogleFlightStatusUrl(f)}" target="_blank" rel="noopener noreferrer">
            🔍 Google 即時狀態 (${escapeHtml(f.flightCode)})
          </a>
        `
        )
        .join("");

      bodyHtml = `
        <div class="detail-meta-list">
          <div>✈️ <strong>航班與集合資訊：</strong>${escapeHtml(place.flightNote || "")}</div>
          <div>📍 <strong>所在地區：</strong>${escapeHtml(place.region || "")}</div>
        </div>
        <div class="detail-intro-box" style="border-left-color:#6366f1;">
          <div style="font-weight:700;color:#4338ca;margin-bottom:4px;">✈️ 機場說明</div>
          <div>${escapeHtml(place.intro || "")}</div>
        </div>
        <div class="detail-actions" style="flex-wrap:wrap;">
          ${liveAirportBtnsHtml}
          <a class="action-link-btn ${liveAirportBtnsHtml ? "secondary" : ""}" href="${getGoogleMapsUrl(place)}" target="_blank" rel="noopener">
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

    // Highlight card in list smoothly
    const activeCard = document.querySelector(`.place-card[data-place-id="${placeId}"]`);
    if (activeCard && fromMarker) {
      activeCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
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

  // ==================== Geolocation (Updates Every 10 Seconds) ====================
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
      toggleBtn.textContent = "🔄 10秒自動更新：開";
    } else {
      toggleBtn.classList.remove("active-toggle");
      toggleBtn.textContent = "⏸️ 10秒自動更新：關";
    }
  }

  function refreshLiveDistancesInDOM() {
    if (!state.userLocation) return;

    // 1. Update all visible convenience store / supermarket mini tags in list
    document.querySelectorAll("[data-live-store-id]").forEach((el) => {
      const pid = el.getAttribute("data-live-store-id");
      const p = placeById.get(pid);
      if (p) {
        const d = calcDistanceMeters(p.lat, p.lng, state.userLocation.lat, state.userLocation.lng);
        el.textContent = `📍 距目前 ${formatDistance(d)}`;
      }
    });

    // 2. Update currently open detail card if it's a store
    if (state.selectedPlaceId) {
      const sel = placeById.get(state.selectedPlaceId);
      if (sel && (sel.category === "cvs" || sel.category === "supermarket")) {
        const uDist = calcDistanceMeters(
          sel.lat,
          sel.lng,
          state.userLocation.lat,
          state.userLocation.lng
        );

        const valEl = document.getElementById("detail-live-user-val");
        const subEl = document.getElementById("detail-live-user-sub");
        if (valEl && subEl) {
          valEl.textContent = formatDistance(uDist);
          subEl.innerHTML = `${escapeHtml(formatWalkEstimate(uDist))}<br/>⏱️ ${formatTimeHHMMSS(
            state.userLocation.updatedAt
          )} 更新（每10秒自動更新）`;
        }

        const popupLiveEl = document.getElementById("popup-live-user-dist");
        if (popupLiveEl) {
          popupLiveEl.innerHTML = `${escapeHtml(
            formatDistance(uDist)
          )}<br/><span style="font-size:10.5px;color:#64748b;">(${escapeHtml(
            formatWalkEstimate(uDist)
          )}｜${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新)</span>`;
        }

        drawStoreDistanceLines(sel);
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
          更新時間：${formatTimeHHMMSS(updatedAt)}（每 10 秒自動更新）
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

  function pollUserLocation(flyOnFix = false) {
    if (!("geolocation" in navigator)) {
      updateGpsStatusUI("error", "此瀏覽器不支援 GPS 定位");
      return;
    }
    if (state.RequestInFlight) return;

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
        state.nextUpdateSec = 10;

        renderUserMarkerOnMap();
        refreshLiveDistancesInDOM();

        updateGpsStatusUI(
          "active",
          `定位中（${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新｜${state.nextUpdateSec}s 後刷新）`
        );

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
          updateGpsStatusUI("error", "定位權限未允許（請允許瀏覽器位置權限）");
        } else {
          state.nextUpdateSec = 10;
          updateGpsStatusUI("error", "定位訊號取得中，10 秒後自動重試...");
        }
      },
      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 8500
      }
    );
  }

  function startLocationTracking(options = {}) {
    const { flyToUser = false } = options;
    if (!("geolocation" in navigator)) {
      updateGpsStatusUI("error", "此裝置不支援定位功能");
      return;
    }

    state.trackingEnabled = true;
    state.nextUpdateSec = 10;
    updateGpsStatusUI("active", "正在取得目前 GPS 位置...");

    if (state.pollTimerId) clearInterval(state.pollTimerId);
    if (state.countdownTimerId) clearInterval(state.countdownTimerId);

    // 立即定位一次
    pollUserLocation(flyToUser);

    // 每 10 秒更新一次定位位置
    state.pollTimerId = setInterval(() => {
      if (state.trackingEnabled) {
        pollUserLocation(false);
      }
    }, LOCATION_UPDATE_INTERVAL_MS);

    // 每秒更新倒數顯示，讓使用者清楚看到 10 秒更新週期
    state.countdownTimerId = setInterval(() => {
      if (!state.trackingEnabled) return;
      state.nextUpdateSec = Math.max(1, state.nextUpdateSec - 1);
      if (state.userLocation) {
        updateGpsStatusUI(
          "active",
          `定位中（${formatTimeHHMMSS(state.userLocation.updatedAt)} 更新｜${state.nextUpdateSec}s 後刷新）`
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
    updateGpsStatusUI("idle", "自動定位已暫停");
  }

  // ==================== Live ADS-B Signal Auxiliary Check ====================
  async function checkOpenSkyLiveFlight(flight, statusContainerId) {
    const el = document.getElementById(statusContainerId);
    if (!el || !flight.icaoCallsign) return;

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 6000) : null;

    try {
      // 查詢台日間空域公開 ADS-B 即時航機訊號（輔助顯示；主要狀態以 Google 即時航班狀態為最優先）
      const url = "https://opensky-network.org/api/states/all?lamin=22&lomin=119&lamax=38&lomax=143";
      const resp = await fetch(url, controller ? { signal: controller.signal } : undefined);
      if (timer) clearTimeout(timer);
      if (!resp.ok) throw new Error("API unavailable");

      const json = await resp.json();
      const states = Array.isArray(json.states) ? json.states : [];
      const target = flight.icaoCallsign.toUpperCase();
      const matched = states.find(
        (s) => s && typeof s[1] === "string" && s[1].trim().toUpperCase() === target
      );

      if (matched) {
        const lon = matched[5];
        const lat = matched[6];
        const baroAlt = matched[7] != null ? Math.round(matched[7]) : null;
        const onGround = Boolean(matched[8]);
        const velocityKmh = matched[9] != null ? Math.round(matched[9] * 3.6) : null;

        if (onGround) {
          el.innerHTML = `📡 <strong>即時航機訊號 (${escapeHtml(target)})：</strong>地面滑行／停靠中｜請點選下方 <strong>Google 即時航班狀態</strong> 查看最新準點與登機門資訊。`;
        } else {
          el.innerHTML = `📡 <strong>即時航機訊號 (${escapeHtml(target)})：</strong>✈️ 空中飛行中${
            baroAlt != null ? `｜高度約 ${baroAlt.toLocaleString()} 公尺` : ""
          }${velocityKmh != null ? `｜時速約 ${velocityKmh} km/h` : ""}${
            lat != null && lon != null ? `（座標 ${lat.toFixed(2)}, ${lon.toFixed(2)}）` : ""
          }`;
        }
      } else {
        el.innerHTML = `🔍 <strong>即時狀態來源：</strong>以 <strong>Google 航班狀態</strong> 為優先來源（點擊下方藍色按鈕可即時查看最新準點／延誤、航廈與登機門動態）。`;
      }
    } catch (_) {
      if (timer) clearTimeout(timer);
      if (el) {
        el.innerHTML = `🔍 <strong>即時狀態來源：</strong>以 <strong>Google 航班狀態</strong> 為優先來源（點擊下方藍色按鈕可即時查看最新準點／延誤、航廈與登機門動態）。`;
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

    const flightsHtml = info.flights
      .map((f, idx) => {
        const win = getFlightWindowStatus(f, dateCtx.isoDate);
        const googleUrl = getGoogleFlightStatusUrl(f);
        const starluxUrl = "https://www.starlux-airlines.com/zh-TW/check-in-fly/flight-status";
        const flightAwareUrl = `https://www.flightaware.com/live/flight/${encodeURIComponent(
          f.icaoCallsign || f.flightCode
        )}`;
        const adsbBoxId = `flight-adsb-box-${idx}`;

        let liveStatusSection = "";
        if (win.active) {
          const phaseDesc = describeFlightSchedulePhase(f, dateCtx.now);
          liveStatusSection = `
            <div class="flight-live-box">
              <div class="flight-live-header">
                <span class="flight-live-pill">🟢 即時航班狀態開放中（${escapeHtml(win.label)}）</span>
                <span style="font-size:11px;color:#15803d;font-weight:700;">優先來源：Google</span>
              </div>
              <div class="flight-phase-text">${escapeHtml(phaseDesc)}</div>
              <div class="flight-adsb-status" id="${adsbBoxId}">
                🔄 正在準備即時航班資訊（以 Google 航班狀態為最優先來源）...
              </div>
              <a
                class="google-flight-btn"
                href="${googleUrl}"
                data-google-flight="${escapeHtml(f.flightCode)}"
                target="_blank"
                rel="noopener noreferrer"
              >
                🔍 即時觀看 Google 航班狀態（${escapeHtml(f.flightCode)}・優先）
              </a>
              <div class="flight-backup-links">
                <span style="color:#64748b;">其他輔助查詢：</span>
                <button
                  type="button"
                  class="flight-sub-link"
                  data-popup-google="${escapeHtml(f.flightCode)}"
                >
                  🪟 浮動小視窗看 Google 狀態
                </button>
                <a class="flight-sub-link" href="${starluxUrl}" target="_blank" rel="noopener noreferrer">
                  ✈️ 星宇航空官網
                </a>
                <a class="flight-sub-link" href="${flightAwareUrl}" target="_blank" rel="noopener noreferrer">
                  🛰️ FlightAware 航跡
                </a>
              </div>
            </div>
          `;
        } else {
          const winRange = Array.isArray(f.statusWindow)
            ? `${f.statusWindow[0]} ～ ${f.statusWindow[f.statusWindow.length - 1]}`
            : f.flightDate;
          liveStatusSection = `
            <div class="flight-inactive-note">
              ⏳ 即時航班狀態將於<strong>航班前一天、當天、後一天（${escapeHtml(
                winRange
              )}）</strong>自動開放觀看（以 Google 來源狀態為優先）。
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
          🔗 開啟官方行程資訊（26JTD19JXS 即時連結）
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

    // 綁定 Google 航班狀態連結（點擊時確保帶上最新查詢，並支援浮動小視窗檢視）
    body.querySelectorAll("[data-popup-google]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const code = btn.getAttribute("data-popup-google");
        const url = `https://www.google.com/search?q=${encodeURIComponent(
          code + " 航班狀態"
        )}&hl=zh-TW`;
        window.open(
          url,
          `googleFlight_${code}`,
          "width=520,height=760,menubar=no,toolbar=no,location=yes,resizable=yes,scrollbars=yes"
        );
      });
    });

    // 若處於航班前一天、當天、後一天，啟動即時航機 ADS-B 輔助查詢
    info.flights.forEach((f, idx) => {
      if (getFlightWindowStatus(f, dateCtx.isoDate).active) {
        checkOpenSkyLiveFlight(f, `flight-adsb-box-${idx}`);
      }
    });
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

    // Locate me now & fly to user position
    const handleLocateMeClick = () => {
      if (state.userLocation && state.trackingEnabled) {
        map.flyTo([state.userLocation.lat, state.userLocation.lng], 16, { duration: 0.85 });
        if (userMarker) {
          map.once("moveend", () => userMarker.openPopup());
        }
        // Also trigger an immediate fresh update
        pollUserLocation(false);
      } else {
        startLocationTracking({ flyToUser: true });
      }
    };

    document.getElementById("locateMeHeaderBtn").addEventListener("click", handleLocateMeClick);
    document.getElementById("locateMeMapBtn").addEventListener("click", handleLocateMeClick);

    // Toggle 10s auto-polling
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

    // 若預設切到旅遊當天，將上方天數標籤列捲動至當天按鈕可見位置
    if (state.todayTripDay != null) {
      const activeTab = document.querySelector(`.day-tab[data-day="${state.todayTripDay}"]`);
      if (activeTab) {
        activeTab.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
      }
    }

    // 啟動每 10 秒自動更新定位（初次載入不強制把地圖從日本拉回台灣，保留日本行程視野）
    startLocationTracking({ flyToUser: false });
  }

  init();
})();
