/**
 * Narita International Airport (NRT) Standalone FIDS Provider
 * ===========================================================
 * Reusable frontend module for Tokyo Narita Airport's official BFF flight search JSON
 * (`https://www.narita-airport.jp/api/bff/searchFlight/`).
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
    getJstTodayIso
  } = reg.utils;

  const NRT_SEARCH_BASE = "https://www.narita-airport.jp/api/bff/searchFlight/";

  const EMPTY_GATE_TOKENS = new Set(["", "-", "--", "---", "N/A", "NULL", "NONE", "UNDEFINED"]);

  function cleanGateToken(val) {
    if (val === null || val === undefined || typeof val === "boolean" || typeof val === "object") {
      return "";
    }
    if (typeof val !== "string" && (typeof val !== "number" || !Number.isFinite(val))) {
      return "";
    }
    const s = String(val).trim();
    if (!s || EMPTY_GATE_TOKENS.has(s.toUpperCase())) {
      return "";
    }
    return s;
  }

  function appendUniqueGate(target, token) {
    if (token && target.indexOf(token) === -1) {
      target.push(token);
    }
  }

  function collectGateTokens(rawNode) {
    const orig = [];
    const changed = [];
    if (rawNode === null || rawNode === undefined || typeof rawNode === "boolean") {
      return { orig, changed };
    }
    if (typeof rawNode === "string" || typeof rawNode === "number") {
      const tok = cleanGateToken(rawNode);
      if (tok) orig.push(tok);
      return { orig, changed };
    }
    if (Array.isArray(rawNode)) {
      rawNode.forEach((item) => {
        const sub = collectGateTokens(item);
        sub.orig.forEach((g) => appendUniqueGate(orig, g));
        sub.changed.forEach((g) => appendUniqueGate(changed, g));
      });
      return { orig, changed };
    }
    if (typeof rawNode === "object") {
      const origContainerKeys = ["nameOfGate", "gate", "original", "originalGate", "origGate"];
      origContainerKeys.forEach((k) => {
        if (rawNode[k] !== undefined && rawNode[k] !== null) {
          const sub = collectGateTokens(rawNode[k]);
          sub.orig.forEach((g) => appendUniqueGate(orig, g));
          sub.changed.forEach((g) => appendUniqueGate(changed, g));
        }
      });

      const origScalarKeys = ["gateNo", "origGateNo", "originalGateNo", "name", "number"];
      for (let i = 0; i < origScalarKeys.length; i++) {
        const tok = cleanGateToken(rawNode[origScalarKeys[i]]);
        if (tok) {
          appendUniqueGate(orig, tok);
          break;
        }
      }

      const chgContainerKeys = [
        "changeNameOfGate",
        "changeGate",
        "changedGate",
        "change",
        "changed",
        "newGate"
      ];
      chgContainerKeys.forEach((k) => {
        if (rawNode[k] !== undefined && rawNode[k] !== null) {
          const sub = collectGateTokens(rawNode[k]);
          sub.orig.forEach((g) => appendUniqueGate(changed, g));
          sub.changed.forEach((g) => appendUniqueGate(changed, g));
        }
      });

      const chgScalarKeys = ["changeGateNo", "changedGateNo", "newGateNo"];
      for (let i = 0; i < chgScalarKeys.length; i++) {
        const tok = cleanGateToken(rawNode[chgScalarKeys[i]]);
        if (tok) {
          appendUniqueGate(changed, tok);
          break;
        }
      }
    }
    return { orig, changed };
  }

  // 與後端 Python extract_nrt_gate_display() 保持 1:1 一致之成田登機門異動解析邏輯（BUG-017D）
  function extractNaritaGateDisplay(matchedRow) {
    if (!matchedRow || typeof matchedRow !== "object" || Array.isArray(matchedRow)) {
      return "";
    }
    const origGates = [];
    const changedGates = [];

    const fromGate = collectGateTokens(matchedRow.gate);
    fromGate.orig.forEach((g) => appendUniqueGate(origGates, g));
    fromGate.changed.forEach((g) => appendUniqueGate(changedGates, g));

    const topOrigKeys = ["gateNo", "origGateNo", "originalGateNo"];
    for (let i = 0; i < topOrigKeys.length; i++) {
      const tok = cleanGateToken(matchedRow[topOrigKeys[i]]);
      if (tok) {
        appendUniqueGate(origGates, tok);
        break;
      }
    }

    const topChgContainers = ["changeGate", "changedGate", "changeNameOfGate"];
    topChgContainers.forEach((k) => {
      if (matchedRow[k] !== undefined && matchedRow[k] !== null) {
        const sub = collectGateTokens(matchedRow[k]);
        sub.orig.forEach((g) => appendUniqueGate(changedGates, g));
        sub.changed.forEach((g) => appendUniqueGate(changedGates, g));
      }
    });

    const topChgScalars = ["changeGateNo", "changedGateNo", "newGateNo"];
    for (let i = 0; i < topChgScalars.length; i++) {
      const tok = cleanGateToken(matchedRow[topChgScalars[i]]);
      if (tok) {
        const existIdx = changedGates.indexOf(tok);
        if (existIdx !== -1) changedGates.splice(existIdx, 1);
        changedGates.push(tok);
        break;
      }
    }

    if (changedGates.length > 0) {
      const latest = changedGates[changedGates.length - 1];
      const orig = origGates.length > 0 ? origGates[0] : "";
      return orig && orig !== latest ? `${latest}（原 ${orig}）` : latest;
    }
    if (origGates.length >= 2) {
      const latest = origGates[origGates.length - 1];
      const first = origGates[0];
      return first !== latest ? `${latest}（原 ${first}）` : latest;
    }
    return origGates.length > 0 ? origGates[0] : "";
  }

  function inferCrossMidnightEstDate(schedDateIso, schedClock, estClock) {
    if (!schedDateIso || !schedClock || !estClock || schedClock === estClock) {
      return schedDateIso;
    }
    const sh = parseInt(schedClock.split(":")[0], 10);
    const eh = parseInt(estClock.split(":")[0], 10);
    if (!isNaN(sh) && !isNaN(eh) && sh >= 18 && eh <= 5) {
      const parts = schedDateIso.split("-").map(Number);
      if (parts.length === 3) {
        const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1));
        return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(
          dt.getUTCDate()
        ).padStart(2, "0")}`;
      }
    }
    return schedDateIso;
  }

  function parseSearchJson(payload, query, metaOptions) {
    if (!payload || typeof payload !== "object" || !payload.flights) return null;
    const rows = Array.isArray(payload.flights.data) ? payload.flights.data : [];
    if (rows.length === 0) return null;

    const opts = metaOptions || {};
    const validPubDate = parseValidOfficialTimestamp(opts.officialPublishedAt);
    const isViaProxy = Boolean(opts.isViaProxy);
    const targetCode = normalizeFlightCode(query.flightCode);
    const dir = String(query.direction || "D")
      .trim()
      .toUpperCase();

    let matchedRow = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== "object") continue;
      const rowCode = normalizeFlightCode(row.flightCode || row.displayFlightCode || "");
      if (rowCode === targetCode) {
        matchedRow = row;
        break;
      }
      const shares = Array.isArray(row.codeShare) ? row.codeShare : [];
      for (let j = 0; j < shares.length; j++) {
        const cs = shares[j];
        const csCode = normalizeFlightCode(
          cs && typeof cs === "object" ? cs.flightCode : String(cs || "")
        );
        if (csCode === targetCode) {
          matchedRow = row;
          break;
        }
      }
      if (matchedRow) break;
    }

    if (!matchedRow) return null;

    const schedDateIso = String(matchedRow.date || "").trim().replace(/\//g, "-");
    const schedClock = extractClockHHMM(matchedRow.scheduledTime, "");
    const changedClock = extractClockHHMM(matchedRow.changeScheduledTime, "");
    const estClock = changedClock || schedClock;
    const estDateIso = inferCrossMidnightEstDate(schedDateIso, schedClock, estClock);

    const terminalShort = String(
      matchedRow.displayTerminal || matchedRow.terminalKey || "T2"
    ).trim();
    const terminal =
      terminalShort === "T1"
        ? "成田 T1 第一航廈"
        : terminalShort === "T2"
        ? "成田 T2 第二航廈"
        : terminalShort === "T3"
        ? "成田 T3 第三航廈"
        : `成田 ${terminalShort}`;

    const gate = extractNaritaGateDisplay(matchedRow);

    let counterOrLobby = "";
    const cWrap = matchedRow.checkInCounterOrArrivalLobby;
    if (cWrap && typeof cWrap === "object") {
      const changedList = Array.isArray(cWrap.changeNameOfCheckInOrArrival)
        ? cWrap.changeNameOfCheckInOrArrival
        : [];
      const origList = Array.isArray(cWrap.nameOfCheckInOrArrival)
        ? cWrap.nameOfCheckInOrArrival
        : [];
      const activeList = changedList.length > 0 ? changedList : origList;
      const names = activeList
        .map((item) => (item && typeof item === "object" ? String(item.name || "").trim() : ""))
        .filter(Boolean);
      counterOrLobby = names.join("/");
    }

    const statusRaw =
      matchedRow.status && typeof matchedRow.status === "object"
        ? String(matchedRow.status.status || "").trim()
        : "";

    const targetDate = String(query.targetDate || "").trim();
    const isDemoSample = Boolean(targetDate && schedDateIso && schedDateIso !== targetDate);

    return {
      airportCode: "NRT",
      airportName: "東京成田國際機場",
      direction: dir,
      code: targetCode,
      terminal,
      terminalShort,
      gate,
      counter: dir === "D" ? counterOrLobby : "",
      baggage: "",
      lobby: dir === "A" ? counterOrLobby : "",
      schedDateIso,
      schedClock,
      estDateIso,
      estClock,
      statusRaw,
      aircraft: "",
      isDemoSample,
      officialPublishedAt: validPubDate,
      officialSyncedAt: null,
      officialUpdatedAt: validPubDate,
      sourceName: isViaProxy
        ? "東京成田機場官方航班資料 (NRT 代理擷取)"
        : "東京成田機場官方即時航班 (NRT 直連)"
    };
  }

  function buildSearchUrl(flightCode, direction, queryDateIso, locale) {
    const dir = String(direction || "D")
      .trim()
      .toUpperCase();
    const code = normalizeFlightCode(flightCode);
    const loc = locale || "zh-tw";
    return (
      `${NRT_SEARCH_BASE}?locale=${encodeURIComponent(loc)}` +
      `&domInter=I&flightDepArr=${encodeURIComponent(dir)}` +
      `&date=${encodeURIComponent(queryDateIso)}&page=0&keyword=${encodeURIComponent(code)}`
    );
  }

  async function fetchSingleQuery(query, isSimulated) {
    const todayJst = getJstTodayIso();
    const targetDate = String(query.targetDate || "").trim();

    let queryDate = targetDate || todayJst;
    if (isSimulated && targetDate) {
      // 若處於非實際航班週之 ?date= 預覽測試，查詢今日成田真實即時同班號供畫面預覽
      const tMs = new Date(`${targetDate}T00:00:00Z`).getTime();
      const nowJstMs = new Date(`${todayJst}T00:00:00Z`).getTime();
      if (!isNaN(tMs) && !isNaN(nowJstMs) && Math.abs(tMs - nowJstMs) > 86400000) {
        queryDate = todayJst;
      }
    }

    const rawUrl = buildSearchUrl(query.flightCode, query.direction, queryDate, "zh-tw");
    const endpoints = [
      `https://api.allorigins.win/raw?url=${encodeURIComponent(rawUrl)}`,
      `https://corsproxy.io/?${encodeURIComponent(rawUrl)}`,
      rawUrl
    ];

    for (let i = 0; i < endpoints.length; i++) {
      try {
        const resp = await fetchWithTimeout(endpoints[i], {}, 5500);
        if (!resp || !resp.ok) continue;
        const json = await resp.json();
        const isViaProxy = endpoints[i] !== rawUrl;
        const headerPublishedAt = !isViaProxy ? extractHttpLastModifiedDate(resp) : null;
        const leg = parseSearchJson(json, query, {
          officialPublishedAt: headerPublishedAt,
          isViaProxy
        });
        if (leg) {
          if (!isSimulated && targetDate && leg.schedDateIso !== targetDate) {
            return null;
          }
          return leg;
        }
      } catch (_) {
        // try next endpoint
      }
    }
    return null;
  }

  async function fetchLegs(queries, contextOptions) {
    if (!Array.isArray(queries) || queries.length === 0) return {};
    const isSimulated = Boolean(contextOptions && contextOptions.isSimulated);
    const out = {};

    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      const code = normalizeFlightCode(q.flightCode);
      const dir = String(q.direction || "D")
        .trim()
        .toUpperCase();
      const key = q.key || `NRT:${dir}:${code}`;
      const leg = await fetchSingleQuery({ ...q, flightCode: code, direction: dir }, isSimulated);
      if (leg) {
        out[key] = leg;
      }
    }
    return out;
  }

  function getBoardUrl(direction) {
    return String(direction || "D").toUpperCase() === "A"
      ? "https://www.narita-airport.jp/zh-tc/flight/arr-search/"
      : "https://www.narita-airport.jp/zh-tc/flight/dep-search/";
  }

  reg.registerProvider("NRT", {
    airportCode: "NRT",
    airportName: "東京成田國際機場",
    shortBoardLabel: "成田看板",
    getBoardUrl,
    buildSearchUrl,
    extractNaritaGateDisplay,
    parseSearchJson,
    fetchLegs
  });
})();
