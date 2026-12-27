/**
 * Open Global ADS-B & Callsign Route Provider (Standalone Module)
 * ===============================================================
 * Priority Tier-1 (priority: 30) keyless international live aircraft & route adapter.
 * Combines:
 *   1. `https://api.adsb.lol/v2/callsign/{CALLSIGN}` (Global ADS-B v2 transponder feed)
 *   2. `https://api.adsbdb.com/v0/callsign/{CALLSIGN}` (Global origin/destination route DB)
 *   3. `https://opensky-network.org/api/states/all` (Dynamic corridor fallback)
 *
 * Works for any global flight without hardcoded latitude/longitude regions.
 */
(function () {
  "use strict";

  const reg = window.AirportFidsRegistry;
  if (!reg || typeof reg.registerInternationalProvider !== "function") return;

  const { deriveIcaoCallsign, computeCorridorBounds, fetchWithTimeout } = reg.utils;

  const ADSBLOL_URL = "https://api.adsb.lol/v2/callsign";
  const ADSBDB_URL = "https://api.adsbdb.com/v0/callsign";
  const OPENSKY_URL = "https://opensky-network.org/api/states/all";

  async function fetchFlights(flights, contextOptions) {
    const opts = contextOptions || {};
    const out = {};
    if (!Array.isArray(flights) || flights.length === 0) return out;

    const liveCandidates = flights.filter((f) => !opts.liveRadarIds || opts.liveRadarIds.has(f.id));
    if (liveCandidates.length === 0) return out;

    await Promise.allSettled(
      liveCandidates.map(async (f) => {
        const callsign = deriveIcaoCallsign(f.flightCode, f.icaoCallsign);
        if (!callsign) return;

        let telemetry = null;
        let routeMeta = null;

        try {
          const rResp = await fetchWithTimeout(
            `${ADSBDB_URL}/${encodeURIComponent(callsign)}`,
            {},
            4500
          );
          if (rResp && rResp.ok) {
            const rJson = await rResp.json();
            const fr = rJson && rJson.response && rJson.response.flightroute;
            if (fr && fr.origin && fr.destination) {
              routeMeta = {
                airlineName: (fr.airline && fr.airline.name) || "",
                originIata: fr.origin.iata_code || "",
                destIata: fr.destination.iata_code || ""
              };
            }
          }
        } catch (_) {
          // optional route lookup
        }

        try {
          const aResp = await fetchWithTimeout(
            `${ADSBLOL_URL}/${encodeURIComponent(callsign)}`,
            {},
            4500
          );
          if (aResp && aResp.ok) {
            const aJson = await aResp.json();
            const ac = aJson && Array.isArray(aJson.ac) && aJson.ac.length > 0 ? aJson.ac[0] : null;
            if (ac) {
              const onGround = ac.alt_baro === "ground" || Boolean(ac.ground);
              const altFt = typeof ac.alt_baro === "number" ? ac.alt_baro : 0;
              const gsKt = typeof ac.gs === "number" ? ac.gs : 0;
              telemetry = {
                provider: "ADSB.lol",
                inAir: !onGround,
                onGround,
                lat: typeof ac.lat === "number" ? ac.lat : null,
                lng: typeof ac.lon === "number" ? ac.lon : null,
                altitudeM: altFt > 0 ? Math.round(altFt * 0.3048) : 0,
                speedKmh: gsKt > 0 ? Math.round(gsKt * 1.852) : 0,
                aircraft: String(ac.t || "").trim(),
                registration: String(ac.r || "").trim()
              };
            }
          }
        } catch (_) {
          // fallback to OpenSky below
        }

        if (telemetry || routeMeta) {
          out[f.id] = { telemetry, routeMeta };
        }
      })
    );

    const stillMissing = liveCandidates.filter((f) => !out[f.id] || !out[f.id].telemetry);
    if (stillMissing.length > 0) {
      try {
        const b = computeCorridorBounds(stillMissing);
        const url = `${OPENSKY_URL}?lamin=${b.south}&lomin=${b.west}&lamax=${b.north}&lomax=${b.east}`;
        const resp = await fetchWithTimeout(url, {}, 5000);
        if (resp && resp.ok) {
          const json = await resp.json();
          const states = Array.isArray(json && json.states) ? json.states : [];
          stillMissing.forEach((f) => {
            const target = deriveIcaoCallsign(f.flightCode, f.icaoCallsign);
            const s = states.find(
              (row) => row && typeof row[1] === "string" && row[1].trim().toUpperCase() === target
            );
            if (s) {
              if (!out[f.id]) out[f.id] = { telemetry: null, routeMeta: null };
              out[f.id].telemetry = {
                provider: "OpenSky",
                inAir: !s[8],
                onGround: Boolean(s[8]),
                lng: s[5],
                lat: s[6],
                altitudeM: s[7] != null ? Math.round(s[7]) : null,
                speedKmh: s[9] != null ? Math.round(s[9] * 3.6) : null,
                aircraft: "",
                registration: ""
              };
            }
          });
        }
      } catch (_) {
        // ignore network error
      }
    }

    return out;
  }

  reg.registerInternationalProvider("ADSB_GLOBAL", {
    providerId: "ADSB_GLOBAL",
    providerName: "Global ADS-B Network",
    priority: 30,
    fetchFlights
  });
})();
