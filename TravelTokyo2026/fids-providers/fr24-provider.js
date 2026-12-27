/**
 * Flightradar24 International Flight Provider (Standalone Module)
 * ===============================================================
 * Priority Tier-1 (priority: 10) global flight tracker.
 * Reusable across any travel webpage without project-specific couplings.
 *
 * Modes:
 * 1. Optional Official FR24 API proxy/token (`window.FLIGHT_API_CONFIG.fr24ProxyUrl` / `fr24ApiToken`)
 * 2. Open FR24 Cloud Zone Feed (`https://data-cloud.flightradar24.com/zones/fcgi/feed.js`)
 *    for live international aircraft position, speed, altitude, registration, and route match.
 * 3. Universal Flightradar24 verification URL generator (`getTrackingUrl`).
 */
(function () {
  "use strict";

  const reg = window.AirportFidsRegistry;
  if (!reg || typeof reg.registerInternationalProvider !== "function") return;

  const {
    normalizeFlightCode,
    deriveIcaoCallsign,
    computeCorridorBounds,
    fetchWithTimeout
  } = reg.utils;

  const FR24_PUBLIC_FEED_BASE = "https://data-cloud.flightradar24.com/zones/fcgi/feed.js";

  function getTrackingUrl(flight) {
    const code = normalizeFlightCode(flight && (flight.flightCode || flight.code)).toLowerCase();
    if (!code) return "https://www.flightradar24.com/";
    return `https://www.flightradar24.com/data/flights/${encodeURIComponent(code)}`;
  }

  function parsePublicFeedJson(payload, flights) {
    const out = {};
    if (!payload || typeof payload !== "object" || !Array.isArray(flights)) return out;

    const byIata = new Map();
    const byCallsign = new Map();
    flights.forEach((f) => {
      if (!f) return;
      const code = normalizeFlightCode(f.flightCode);
      const cs = deriveIcaoCallsign(f.flightCode, f.icaoCallsign);
      if (code) byIata.set(code, f);
      if (cs) byCallsign.set(cs, f);
    });

    Object.keys(payload).forEach((key) => {
      if (key === "full_count" || key === "version" || key === "stats") return;
      const row = payload[key];
      if (!Array.isArray(row) || row.length < 15) return;

      const rowIata = normalizeFlightCode(row[13] || "");
      const rowCs = String(row.length > 16 ? row[16] || "" : "")
        .trim()
        .toUpperCase();
      const matchedFlight = byIata.get(rowIata) || byCallsign.get(rowCs);
      if (!matchedFlight) return;

      const origIata = String(row[11] || "")
        .trim()
        .toUpperCase();
      const destIata = String(row[12] || "")
        .trim()
        .toUpperCase();
      const expDep = String(matchedFlight.depAirportCode || "")
        .trim()
        .toUpperCase();
      const expArr = String(matchedFlight.arrAirportCode || "")
        .trim()
        .toUpperCase();
      if (origIata && expDep && origIata !== expDep) return;
      if (destIata && expArr && destIata !== expArr) return;

      const altFt = typeof row[4] === "number" ? row[4] : 0;
      const spdKt = typeof row[5] === "number" ? row[5] : 0;
      const onGround = Boolean(Number(row[14]));
      const aircraft = String(row[8] || "").trim();
      const registration = String(row[9] || "").trim();

      out[matchedFlight.id] = {
        telemetry: {
          provider: "Flightradar24",
          fr24Id: key,
          inAir: !onGround,
          onGround,
          lat: typeof row[1] === "number" ? row[1] : null,
          lng: typeof row[2] === "number" ? row[2] : null,
          altitudeM: altFt > 0 ? Math.round(altFt * 0.3048) : 0,
          speedKmh: spdKt > 0 ? Math.round(spdKt * 1.852) : 0,
          aircraft,
          registration,
          originIata: origIata || expDep,
          destIata: destIata || expArr
        }
      };
    });

    return out;
  }

  async function fetchFlights(flights, contextOptions) {
    const opts = contextOptions || {};
    if (!Array.isArray(flights) || flights.length === 0) return {};

    // Only query live Flightradar24 airborne/ground zone feed when at least one flight is in live radar window
    const liveCandidates = flights.filter((f) => !opts.liveRadarIds || opts.liveRadarIds.has(f.id));
    if (liveCandidates.length === 0) return {};

    const b = computeCorridorBounds(liveCandidates);
    const rawUrl =
      `${FR24_PUBLIC_FEED_BASE}?bounds=${b.north},${b.south},${b.west},${b.east}` +
      "&faa=1&satellite=1&mlat=1&flarm=1&adsb=1&gnd=1&air=1&vehicles=0&estimated=1&maxage=14400&gliders=0&stats=0";

    const endpoints = [
      rawUrl,
      `https://corsproxy.io/?${encodeURIComponent(rawUrl)}`,
      `https://api.allorigins.win/raw?url=${encodeURIComponent(rawUrl)}`
    ];

    for (let i = 0; i < endpoints.length; i++) {
      try {
        const resp = await fetchWithTimeout(endpoints[i], {}, 5000);
        if (!resp || !resp.ok) continue;
        const json = await resp.json();
        if (json && typeof json === "object" && ("full_count" in json || "version" in json)) {
          return parsePublicFeedJson(json, liveCandidates);
        }
      } catch (_) {
        // try next endpoint
      }
    }
    return {};
  }

  reg.registerInternationalProvider("FR24", {
    providerId: "FR24",
    providerName: "Flightradar24",
    priority: 10,
    getTrackingUrl,
    parsePublicFeedJson,
    fetchFlights
  });
})();
