/**
 * AirportFidsRegistry — Universal International & Airport Flight Providers Registry
 * =================================================================================
 * Two-Tier Pluggable Architecture for Any Global Itinerary:
 *   Tier 1 (International Priority):
 *     - Flightradar24 (`fr24-provider.js`)
 *     - FlightAware (`flightaware-provider.js`)
 *     - Open Global ADS-B & Route (`adsb-global-provider.js`)
 *   Tier 2 (Airport Official FIDS Fallback & Local Gate/Counter/Carousel Supplement):
 *     - TPE Taoyuan (`tpe-provider.js`)
 *     - NRT Narita (`nrt-provider.js`)
 *     - Extensible to any airport (HND, KIX, FUK, CTS, OKA, ICN, BKK, SIN, etc.)
 *
 * Each provider lives in its own standalone `.js` file so any future travel project
 * can cherry-pick or reuse providers without editing core application code.
 */
(function () {
  "use strict";

  const providers = new Map();
  const internationalProviders = new Map();

  // Common IATA -> ICAO airline callsign prefixes for universal flight detection
  const AIRLINE_IATA_TO_ICAO = {
    JX: "SJX",
    CI: "CAL",
    BR: "EVA",
    IT: "TTW",
    AE: "MDA",
    B7: "UIA",
    JL: "JAL",
    NH: "ANA",
    MM: "APJ",
    GK: "JJP",
    BC: "SKY",
    "7G": "SFJ",
    ZG: "TZP",
    NQ: "AJX",
    KE: "KAL",
    OZ: "AAR",
    "7C": "JJA",
    LJ: "JNA",
    TW: "TWB",
    BX: "ABL",
    ZE: "ESR",
    CX: "CPA",
    HX: "CRK",
    UO: "HKE",
    NX: "AMU",
    SQ: "SIA",
    TR: "TGW",
    TG: "THA",
    FD: "AIQ",
    VZ: "TVJ",
    VN: "HVN",
    VJ: "VJC",
    MH: "MAS",
    AK: "AXM",
    PR: "PAL",
    "5J": "CEB",
    GA: "GIA",
    QF: "QFA",
    JQ: "JST",
    NZ: "ANZ",
    UA: "UAL",
    AA: "AAL",
    DL: "DAL",
    AC: "ACA",
    BA: "BAW",
    AF: "AFR",
    KL: "KLM",
    LH: "DLH",
    LX: "SWR",
    OS: "AUA",
    AZ: "ITY",
    AY: "FIN",
    TK: "THY",
    EK: "UAE",
    QR: "QTR",
    EY: "ETD"
  };

  // Global major airports metadata (lat, lng, cityName, airportName, timeZone)
  const GLOBAL_AIRPORT_META = {
    TPE: { lat: 25.0777, lng: 121.2328, city: "台北桃園", name: "桃園國際機場", tz: "Asia/Taipei" },
    TSA: { lat: 25.0694, lng: 121.5525, city: "台北松山", name: "台北松山機場", tz: "Asia/Taipei" },
    KHH: { lat: 22.5771, lng: 120.35, city: "高雄小港", name: "高雄國際機場", tz: "Asia/Taipei" },
    RMQ: { lat: 24.2647, lng: 120.6206, city: "台中清泉崗", name: "台中國際機場", tz: "Asia/Taipei" },
    NRT: { lat: 35.7647, lng: 140.3864, city: "東京成田", name: "東京成田國際機場", tz: "Asia/Tokyo" },
    HND: { lat: 35.5494, lng: 139.7798, city: "東京羽田", name: "東京羽田國際機場", tz: "Asia/Tokyo" },
    KIX: { lat: 34.4347, lng: 135.244, city: "大阪關西", name: "大阪關西國際機場", tz: "Asia/Tokyo" },
    ITM: { lat: 34.7855, lng: 135.438, city: "大阪伊丹", name: "大阪伊丹機場", tz: "Asia/Tokyo" },
    NGO: { lat: 34.8584, lng: 136.8054, city: "名古屋中部", name: "中部國際機場", tz: "Asia/Tokyo" },
    FUK: { lat: 33.5859, lng: 130.451, city: "福岡", name: "福岡國際機場", tz: "Asia/Tokyo" },
    CTS: { lat: 42.7752, lng: 141.6923, city: "札幌新千歲", name: "新千歲機場", tz: "Asia/Tokyo" },
    OKA: { lat: 26.1958, lng: 127.6458, city: "沖繩那霸", name: "那霸國際機場", tz: "Asia/Tokyo" },
    SDJ: { lat: 38.1397, lng: 140.9169, city: "仙台", name: "仙台國際機場", tz: "Asia/Tokyo" },
    HKD: { lat: 41.77, lng: 140.8219, city: "函館", name: "函館機場", tz: "Asia/Tokyo" },
    KMJ: { lat: 32.8373, lng: 130.855, city: "熊本", name: "阿蘇熊本機場", tz: "Asia/Tokyo" },
    KOJ: { lat: 31.8034, lng: 130.7194, city: "鹿兒島", name: "鹿兒島機場", tz: "Asia/Tokyo" },
    TAK: { lat: 34.2142, lng: 134.0156, city: "高松", name: "高松機場", tz: "Asia/Tokyo" },
    OKJ: { lat: 34.7569, lng: 133.8553, city: "岡山", name: "岡山桃太郎機場", tz: "Asia/Tokyo" },
    HIJ: { lat: 34.4361, lng: 132.9194, city: "廣島", name: "廣島機場", tz: "Asia/Tokyo" },
    KMQ: { lat: 36.3946, lng: 136.4065, city: "小松", name: "小松機場", tz: "Asia/Tokyo" },
    ICN: { lat: 37.4602, lng: 126.4407, city: "首爾仁川", name: "仁川國際機場", tz: "Asia/Seoul" },
    GMP: { lat: 37.5583, lng: 126.7906, city: "首爾金浦", name: "金浦國際機場", tz: "Asia/Seoul" },
    PUS: { lat: 35.1796, lng: 128.9382, city: "釜山金海", name: "金海國際機場", tz: "Asia/Seoul" },
    CJU: { lat: 33.5113, lng: 126.493, city: "濟州", name: "濟州國際機場", tz: "Asia/Seoul" },
    HKG: { lat: 22.308, lng: 113.9185, city: "香港", name: "香港國際機場", tz: "Asia/Hong_Kong" },
    MFM: { lat: 22.1496, lng: 113.5915, city: "澳門", name: "澳門國際機場", tz: "Asia/Macau" },
    BKK: { lat: 13.69, lng: 100.7501, city: "曼谷蘇凡納布", name: "蘇凡納布國際機場", tz: "Asia/Bangkok" },
    DMK: { lat: 13.9126, lng: 100.6068, city: "曼谷廊曼", name: "廊曼國際機場", tz: "Asia/Bangkok" },
    CNX: { lat: 18.7668, lng: 98.9626, city: "清邁", name: "清邁國際機場", tz: "Asia/Bangkok" },
    SIN: { lat: 1.3644, lng: 103.9915, city: "新加坡", name: "新加坡樟宜機場", tz: "Asia/Singapore" },
    KUL: { lat: 2.7456, lng: 101.7099, city: "吉隆坡", name: "吉隆坡國際機場", tz: "Asia/Kuala_Lumpur" },
    SGN: { lat: 10.8188, lng: 106.6519, city: "胡志明市", name: "新山一國際機場", tz: "Asia/Ho_Chi_Minh" },
    HAN: { lat: 21.2212, lng: 105.8072, city: "河內", name: "內排國際機場", tz: "Asia/Ho_Chi_Minh" },
    DAD: { lat: 16.0439, lng: 108.1994, city: "峴港", name: "峴港國際機場", tz: "Asia/Ho_Chi_Minh" },
    MNL: { lat: 14.5086, lng: 121.0194, city: "馬尼拉", name: "尼諾伊艾奎諾國際機場", tz: "Asia/Manila" },
    DPS: { lat: -8.7482, lng: 115.1672, city: "峇里島", name: "伍拉賴國際機場", tz: "Asia/Makassar" },
    SYD: { lat: -33.9399, lng: 151.1753, city: "雪梨", name: "雪梨金斯福德史密斯機場", tz: "Australia/Sydney" },
    MEL: { lat: -37.669, lng: 144.841, city: "墨爾本", name: "墨爾本國際機場", tz: "Australia/Melbourne" },
    LAX: { lat: 33.9416, lng: -118.4085, city: "洛杉磯", name: "洛杉磯國際機場", tz: "America/Los_Angeles" },
    SFO: { lat: 37.6213, lng: -122.379, city: "舊金山", name: "舊金山國際機場", tz: "America/Los_Angeles" },
    SEA: { lat: 47.4502, lng: -122.3088, city: "西雅圖", name: "西雅圖塔科馬國際機場", tz: "America/Los_Angeles" },
    JFK: { lat: 40.6413, lng: -73.7781, city: "紐約", name: "甘迺迪國際機場", tz: "America/New_York" },
    YVR: { lat: 49.1967, lng: -123.1815, city: "溫哥華", name: "溫哥華國際機場", tz: "America/Vancouver" },
    LHR: { lat: 51.47, lng: -0.4543, city: "倫敦", name: "倫敦希斯洛機場", tz: "Europe/London" },
    CDG: { lat: 49.0097, lng: 2.5479, city: "巴黎", name: "巴黎戴高樂機場", tz: "Europe/Paris" },
    FRA: { lat: 50.0379, lng: 8.5622, city: "法蘭克福", name: "法蘭克福機場", tz: "Europe/Berlin" },
    AMS: { lat: 52.3105, lng: 4.7683, city: "阿姆斯特丹", name: "史基浦機場", tz: "Europe/Amsterdam" },
    FCO: { lat: 41.8003, lng: 12.2389, city: "羅馬", name: "費烏米奇諾機場", tz: "Europe/Rome" },
    VIE: { lat: 48.1103, lng: 16.5697, city: "維也納", name: "維也納國際機場", tz: "Europe/Vienna" },
    PRG: { lat: 50.1008, lng: 14.26, city: "布拉格", name: "布拉格國際機場", tz: "Europe/Prague" },
    ZRH: { lat: 47.4647, lng: 8.5492, city: "蘇黎世", name: "蘇黎世機場", tz: "Europe/Zurich" },
    DXB: { lat: 25.2532, lng: 55.3657, city: "杜拜", name: "杜拜國際機場", tz: "Asia/Dubai" },
    IST: { lat: 41.2753, lng: 28.7519, city: "伊斯坦堡", name: "伊斯坦堡機場", tz: "Europe/Istanbul" }
  };

  function normalizeFlightCode(rawCode) {
    const s = String(rawCode || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "");
    const m = s.match(/^([A-Z0-9]{2,3}?)0*(\d+[A-Z]?)$/);
    return m ? `${m[1]}${m[2]}` : s;
  }

  function deriveIcaoCallsign(flightCode, explicitCallsign) {
    if (explicitCallsign && String(explicitCallsign).trim()) {
      return String(explicitCallsign).trim().toUpperCase();
    }
    const norm = normalizeFlightCode(flightCode);
    const m = norm.match(/^([A-Z0-9]{2})(\d+[A-Z]?)$/);
    if (!m) return norm;
    const icaoPrefix = AIRLINE_IATA_TO_ICAO[m[1]];
    return icaoPrefix ? `${icaoPrefix}${m[2]}` : norm;
  }

  function getAirportMeta(iataCode) {
    const code = String(iataCode || "")
      .trim()
      .toUpperCase();
    return GLOBAL_AIRPORT_META[code] || null;
  }

  function computeCorridorBounds(flights) {
    const lats = [];
    const lngs = [];
    (flights || []).forEach((f) => {
      if (!f) return;
      const depMeta = getAirportMeta(f.depAirportCode);
      const arrMeta = getAirportMeta(f.arrAirportCode);
      if (typeof f.depLat === "number" && typeof f.depLng === "number") {
        lats.push(f.depLat);
        lngs.push(f.depLng);
      } else if (depMeta) {
        lats.push(depMeta.lat);
        lngs.push(depMeta.lng);
      }
      if (typeof f.arrLat === "number" && typeof f.arrLng === "number") {
        lats.push(f.arrLat);
        lngs.push(f.arrLng);
      } else if (arrMeta) {
        lats.push(arrMeta.lat);
        lngs.push(arrMeta.lng);
      }
    });
    if (lats.length === 0 || lngs.length === 0) {
      return { north: 46, south: 10, west: 100, east: 150 };
    }
    return {
      north: Math.min(85, Math.round((Math.max.apply(null, lats) + 6) * 100) / 100),
      south: Math.max(-85, Math.round((Math.min.apply(null, lats) - 6) * 100) / 100),
      west: Math.max(-179.9, Math.round((Math.min.apply(null, lngs) - 6) * 100) / 100),
      east: Math.min(179.9, Math.round((Math.max.apply(null, lngs) + 6) * 100) / 100)
    };
  }

  function extractClockHHMM(timeStr, fallbackStr) {
    if (!timeStr) return fallbackStr || "";
    const trimmed = String(timeStr).trim();
    const m = trimmed.match(/(\d{1,2}:\d{2})/);
    return m ? m[1].padStart(5, "0") : fallbackStr || "";
  }

  function parseValidOfficialTimestamp(rawVal, maxAgeMs) {
    const limitMs = typeof maxAgeMs === "number" ? maxAgeMs : 7 * 24 * 3600 * 1000;
    if (!rawVal) return null;
    const d = rawVal instanceof Date ? rawVal : new Date(rawVal);
    const ms = d.getTime();
    if (isNaN(ms)) return null;
    const ageMs = Date.now() - ms;
    if (ageMs < -5 * 60000 || ageMs > limitMs) return null;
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

  async function fetchWithTimeout(url, options, timeoutMs) {
    const opts = options || {};
    const limit = typeof timeoutMs === "number" ? timeoutMs : 5500;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), limit) : null;
    try {
      const resp = await fetch(url, controller ? { ...opts, signal: controller.signal } : opts);
      if (timer) clearTimeout(timer);
      return resp;
    } catch (err) {
      if (timer) clearTimeout(timer);
      throw err;
    }
  }

  function getTodayIsoInTz(timeZone) {
    try {
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      });
      const parts = {};
      fmt.formatToParts(new Date()).forEach((p) => {
        if (p.type !== "literal") parts[p.type] = p.value;
      });
      if (parts.year && parts.month && parts.day) {
        return `${parts.year}-${parts.month}-${parts.day}`;
      }
    } catch (_) {
      // fallback below
    }
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
      d.getDate()
    ).padStart(2, "0")}`;
  }

  function getTpeTodayIso() {
    return getTodayIsoInTz("Asia/Taipei");
  }

  function getJstTodayIso() {
    return getTodayIsoInTz("Asia/Tokyo");
  }

  // ==================== Tier-1: International Flight Providers ====================
  function registerInternationalProvider(providerId, providerDef) {
    const id = String(providerId || "")
      .trim()
      .toUpperCase();
    if (!id || !providerDef || typeof providerDef.fetchFlights !== "function") return;
    internationalProviders.set(id, {
      priority: typeof providerDef.priority === "number" ? providerDef.priority : 50,
      ...providerDef,
      providerId: id
    });
  }

  function getInternationalProvider(providerId) {
    return (
      internationalProviders.get(
        String(providerId || "")
          .trim()
          .toUpperCase()
      ) || null
    );
  }

  function listInternationalProviders() {
    return Array.from(internationalProviders.values())
      .sort((a, b) => a.priority - b.priority)
      .map((p) => p.providerId);
  }

  /**
   * Query Tier-1 International Providers (Flightradar24 -> FlightAware -> Global ADS-B)
   * in priority order. Higher-priority data wins while allowing lower-priority providers
   * to fill in missing telemetry or route metadata.
   */
  async function fetchInternationalFlights(flights, contextOptions) {
    const ordered = Array.from(internationalProviders.values()).sort(
      (a, b) => a.priority - b.priority
    );
    const mergedByFlightId = {};
    if (!Array.isArray(flights) || flights.length === 0 || ordered.length === 0) {
      return mergedByFlightId;
    }

    for (let i = 0; i < ordered.length; i++) {
      const prov = ordered[i];
      try {
        const res = await prov.fetchFlights(flights, contextOptions || {});
        if (!res || typeof res !== "object") continue;
        flights.forEach((f) => {
          const item = res[f.id] || res[normalizeFlightCode(f.flightCode)];
          if (!item || typeof item !== "object") return;
          const prev = mergedByFlightId[f.id] || {
            depLeg: null,
            arrLeg: null,
            telemetry: null,
            routeMeta: null,
            providerId: prov.providerId
          };
          mergedByFlightId[f.id] = {
            depLeg: prev.depLeg || item.depLeg || null,
            arrLeg: prev.arrLeg || item.arrLeg || null,
            telemetry: prev.telemetry || item.telemetry || null,
            routeMeta: prev.routeMeta || item.routeMeta || null,
            providerId: prev.depLeg || prev.telemetry ? prev.providerId : prov.providerId
          };
        });
      } catch (_) {
        // isolated failure per international provider; proceed to next provider
      }
    }

    return mergedByFlightId;
  }

  // ==================== Tier-2: Airport Official FIDS Providers ====================
  function registerProvider(airportCode, providerDef) {
    const code = String(airportCode || "")
      .trim()
      .toUpperCase();
    if (!code || !providerDef || typeof providerDef.fetchLegs !== "function") return;
    providers.set(code, { ...providerDef, airportCode: code });
  }

  function getProvider(airportCode) {
    return (
      providers.get(
        String(airportCode || "")
          .trim()
          .toUpperCase()
      ) || null
    );
  }

  function listProviders() {
    return Array.from(providers.keys());
  }

  async function fetchLegsByAirport(legQueries, contextOptions) {
    const byAirport = new Map();
    (legQueries || []).forEach((q) => {
      if (!q || !q.airportCode) return;
      const ap = String(q.airportCode).trim().toUpperCase();
      if (!byAirport.has(ap)) byAirport.set(ap, []);
      byAirport.get(ap).push({ ...q, airportCode: ap });
    });

    const mergedLegs = {};
    const tasks = [];
    byAirport.forEach((queries, apCode) => {
      const provider = providers.get(apCode);
      if (!provider) return;
      tasks.push(
        provider
          .fetchLegs(queries, contextOptions || {})
          .then((res) => {
            if (res && typeof res === "object") {
              Object.assign(mergedLegs, res);
            }
          })
          .catch(() => {
            // isolated failure per airport provider
          })
      );
    });

    await Promise.allSettled(tasks);
    return mergedLegs;
  }

  window.AirportFidsRegistry = {
    registerInternationalProvider,
    getInternationalProvider,
    listInternationalProviders,
    fetchInternationalFlights,
    registerProvider,
    getProvider,
    listProviders,
    fetchLegsByAirport,
    utils: {
      normalizeFlightCode,
      deriveIcaoCallsign,
      getAirportMeta,
      computeCorridorBounds,
      extractClockHHMM,
      parseValidOfficialTimestamp,
      extractHttpLastModifiedDate,
      fetchWithTimeout,
      getTodayIsoInTz,
      getTpeTodayIso,
      getJstTodayIso
    }
  };
})();
