/**
 * FlightAware International Flight Provider (Standalone Module)
 * =============================================================
 * Priority Tier-1 (priority: 20) global flight status & gate/baggage adapter.
 * Reusable across any travel webpage without project-specific couplings.
 *
 * Supports optional AeroAPI v4 proxy (`window.FLIGHT_API_CONFIG.flightAwareProxyUrl`)
 * and provides universal FlightAware live flight verification URLs (`getTrackingUrl`).
 */
(function () {
  "use strict";

  const reg = window.AirportFidsRegistry;
  if (!reg || typeof reg.registerInternationalProvider !== "function") return;

  const { normalizeFlightCode, deriveIcaoCallsign, fetchWithTimeout } = reg.utils;

  function getTrackingUrl(flight) {
    const cs = deriveIcaoCallsign(
      flight && (flight.flightCode || flight.code),
      flight && flight.icaoCallsign
    );
    if (!cs) return "https://www.flightaware.com/";
    return `https://www.flightaware.com/live/flight/${encodeURIComponent(cs)}`;
  }

  async function fetchFlights(flights, contextOptions) {
    const cfg = (typeof window !== "undefined" && window.FLIGHT_API_CONFIG) || null;
    if (!cfg || !cfg.flightAwareProxyUrl || !Array.isArray(flights) || flights.length === 0) {
      return {};
    }

    const out = {};
    for (let i = 0; i < flights.length; i++) {
      const f = flights[i];
      if (!f) continue;
      const ident = deriveIcaoCallsign(f.flightCode, f.icaoCallsign);
      const code = normalizeFlightCode(f.flightCode);
      try {
        const sep = cfg.flightAwareProxyUrl.indexOf("?") === -1 ? "?" : "&";
        const url = `${cfg.flightAwareProxyUrl}${sep}ident=${encodeURIComponent(
          ident
        )}&date=${encodeURIComponent(f.flightDate || "")}`;
        const resp = await fetchWithTimeout(url, {}, 5500);
        if (!resp || !resp.ok) continue;
        const json = await resp.json();
        if (json && (json.depLeg || json.arrLeg || json.telemetry)) {
          out[f.id || code] = json;
        }
      } catch (_) {
        // skip cleanly when proxy unavailable
      }
    }
    return out;
  }

  reg.registerInternationalProvider("FLIGHTAWARE", {
    providerId: "FLIGHTAWARE",
    providerName: "FlightAware",
    priority: 20,
    getTrackingUrl,
    fetchFlights
  });
})();
