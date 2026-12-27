/**
 * Taoyuan International Airport (TPE) Standalone FIDS Provider
 * ============================================================
 * Reusable frontend module for Taoyuan Airport Open Data (`a_flight_v4.txt`, Big5 CSV).
 * Depends only on `window.AirportFidsRegistry` (`fids-registry.js`).
 */
(function () {
  "use strict";

  const reg = window.AirportFidsRegistry;
  if (!reg) return;

  const {
    normalizeFlightCode,
    extractClockHHMM,
    parseValidOfficialTimestamp,
    extractHttpLastModifiedDate,
    fetchWithTimeout,
    getTpeTodayIso
  } = reg.utils;

  const TPE_RAW_URL = "https://www.taoyuan-airport.com/uploads/flightx/a_flight_v4.txt";

  function parseCsv(rawText, queries, metaOptions) {
    const opts = metaOptions || {};
    const validPubDate = parseValidOfficialTimestamp(opts.officialPublishedAt);
    const isViaProxy = Boolean(opts.isViaProxy);
    const isSimulated = Boolean(opts.isSimulated);
    const results = {};

    if (!rawText || typeof rawText !== "string" || !Array.isArray(queries) || queries.length === 0) {
      return results;
    }

    const wantedMap = new Map();
    queries.forEach((q) => {
      const code = normalizeFlightCode(q.flightCode);
      const dir = String(q.direction || "D")
        .trim()
        .toUpperCase();
      const mapKey = `${code}__${dir}`;
      if (!wantedMap.has(mapKey)) wantedMap.set(mapKey, []);
      wantedMap.get(mapKey).push({
        key: q.key || `TPE:${dir}:${code}`,
        flightCode: code,
        direction: dir,
        targetDate: String(q.targetDate || "").trim()
      });
    });

    const rowsByCodeDir = new Map();
    const lines = rawText.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const cols = line.split(",");
      if (cols.length < 14) continue;

      const terminalRaw = (cols[0] || "").trim();
      const direction = (cols[1] || "").trim().toUpperCase();
      const carrier = (cols[2] || "").trim().toUpperCase();
      const flightNum = (cols[4] || "").trim().replace(/^0+/, "");
      if (!carrier) continue;

      const code = normalizeFlightCode(`${carrier}${flightNum}`);
      const mapKey = `${code}__${direction}`;
      if (!wantedMap.has(mapKey)) continue;

      const schedDateIso = (cols[6] || "").trim().replace(/\//g, "-");
      const schedClock = extractClockHHMM(cols[7], "");
      const estDateIso = (cols[8] || "").trim().replace(/\//g, "-") || schedDateIso;
      const estClock = extractClockHHMM(cols[9], schedClock);
      const gate = (cols[5] || "").trim();
      const statusRaw = (cols[13] || "").trim();
      const rawAircraft = (cols[14] || "").trim();
      const aircraft = rawAircraft === "-" ? "" : rawAircraft;
      const baggage = cols.length > 18 ? (cols[18] || "").trim() : "";
      const counter = cols.length > 19 ? (cols[19] || "").trim() : "";

      const terminalShort = terminalRaw ? `T${terminalRaw}` : "T1";
      const terminal = terminalRaw
        ? `T${terminalRaw} 第${terminalRaw === "1" ? "一" : "二"}航廈`
        : "T1 第一航廈";

      if (!rowsByCodeDir.has(mapKey)) rowsByCodeDir.set(mapKey, []);
      rowsByCodeDir.get(mapKey).push({
        airportCode: "TPE",
        airportName: "桃園國際機場",
        direction,
        code,
        terminal,
        terminalShort,
        gate,
        counter: direction === "D" ? counter : "",
        baggage: direction === "A" ? baggage : "",
        lobby: "",
        schedDateIso,
        schedClock,
        estDateIso,
        estClock,
        statusRaw,
        aircraft
      });
    }

    wantedMap.forEach((specs, mapKey) => {
      const candidates = rowsByCodeDir.get(mapKey) || [];
      if (candidates.length === 0) return;

      specs.forEach((spec) => {
        let matched = spec.targetDate
          ? candidates.find((r) => r.schedDateIso === spec.targetDate)
          : candidates[candidates.length - 1];
        let isDemoSample = false;

        if (!matched && isSimulated) {
          const todayTpeIso = typeof getTpeTodayIso === "function" ? getTpeTodayIso() : "";
          matched =
            (todayTpeIso && candidates.find((r) => r.schedDateIso === todayTpeIso)) ||
            candidates[candidates.length - 1];
          isDemoSample = true;
        }

        if (matched) {
          results[spec.key] = {
            ...matched,
            isDemoSample,
            officialPublishedAt: validPubDate,
            officialSyncedAt: null,
            officialUpdatedAt: validPubDate,
            sourceName: isViaProxy
              ? "桃園國際機場官方航班檔 (TPE 代理擷取)"
              : "桃園國際機場官方即時航班 (TPE 直連)"
          };
        }
      });
    });

    return results;
  }

  async function fetchLegs(queries, contextOptions) {
    if (!Array.isArray(queries) || queries.length === 0) return {};
    const isSimulated = Boolean(contextOptions && contextOptions.isSimulated);
    const tpeUrl = `${TPE_RAW_URL}?t=${Date.now()}`;
    const endpoints = [
      tpeUrl,
      `https://api.allorigins.win/raw?url=${encodeURIComponent(tpeUrl)}`,
      `https://corsproxy.io/?${encodeURIComponent(TPE_RAW_URL)}`
    ];

    for (let i = 0; i < endpoints.length; i++) {
      try {
        const resp = await fetchWithTimeout(endpoints[i], {}, 5500);
        if (!resp || !resp.ok) continue;
        const buf = await resp.arrayBuffer();
        let decoded = "";
        try {
          decoded = new TextDecoder("big5").decode(buf);
        } catch (_) {
          decoded = new TextDecoder("utf-8").decode(buf);
        }
        if (decoded && decoded.length > 40) {
          const isViaProxy = i > 0;
          const headerPublishedAt = !isViaProxy ? extractHttpLastModifiedDate(resp) : null;
          return parseCsv(decoded, queries, {
            officialPublishedAt: headerPublishedAt,
            isViaProxy,
            isSimulated
          });
        }
      } catch (_) {
        // try next endpoint
      }
    }
    return {};
  }

  function getBoardUrl(direction) {
    return String(direction || "D").toUpperCase() === "A"
      ? "https://www.taoyuan-airport.com/flight_arrival"
      : "https://www.taoyuan-airport.com/flight_depart";
  }

  reg.registerProvider("TPE", {
    airportCode: "TPE",
    airportName: "桃園國際機場",
    shortBoardLabel: "桃機看板",
    getBoardUrl,
    parseCsv,
    fetchLegs
  });
})();
