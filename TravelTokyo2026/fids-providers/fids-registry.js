/**
 * AirportFidsRegistry — Cross-Project Modular Airport FIDS Registry & Utilities
 * =============================================================================
 * Decouples individual airport FIDS adapters (e.g. TPE Taoyuan, NRT Narita,
 * HND Haneda, KIX Kansai) from any single travel app UI.
 *
 * Each provider registers via:
 *   window.AirportFidsRegistry.registerProvider("TPE", { airportCode: "TPE", fetchLegs, ... })
 * and outputs Normalized Airport Leg objects sharing an identical schema.
 */
(function () {
  "use strict";

  const providers = new Map();

  function normalizeFlightCode(rawCode) {
    const s = String(rawCode || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "");
    const m = s.match(/^([A-Z0-9]{2,3}?)0*(\d+[A-Z]?)$/);
    return m ? `${m[1]}${m[2]}` : s;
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

  function getTpeTodayIso() {
    try {
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Taipei",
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

  function getJstTodayIso() {
    try {
      const fmt = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Tokyo",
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

  /**
   * Dispatch leg queries grouped by airportCode in parallel; isolated so one
   * airport failing never prevents another airport's data from returning.
   */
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
    registerProvider,
    getProvider,
    listProviders,
    fetchLegsByAirport,
    utils: {
      normalizeFlightCode,
      extractClockHHMM,
      parseValidOfficialTimestamp,
      extractHttpLastModifiedDate,
      fetchWithTimeout,
      getTpeTodayIso,
      getJstTodayIso
    }
  };
})();
