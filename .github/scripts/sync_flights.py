"""
Universal Multi-Provider Flight Status Sync Orchestrator
========================================================
1. Auto-discovers trip flights directly from `data.js` (universal across future trips).
2. Enforces 5-stage tracking schedule across `[T_dep - 12h, T_arr_effective + 12h]` for all legs:
     - `[T_dep - 2h,  T_arr + 1h]`  -> `realtime`  (sync every 5 min)
     - `[T_dep - 5h,  T_dep - 2h)`  -> `intensive` (sync every 15 min)
     - `(T_arr + 1h,  T_arr + 3h]`  -> `intensive` (sync every 15 min)
     - `[T_dep - 12h, T_dep - 5h)`  -> `moderate`  (sync every 30 min)
     - `(T_arr + 3h,  T_arr + 12h]` -> `moderate`  (sync every 30 min)
     - Outside `[-12h, +12h]`       -> `idle`      (0 external requests on scheduled runs)
   Delayed arrivals automatically extend `T_arr_effective` so delay telemetry is never cut off.
3. Queries Tier-1 International Providers FIRST (`FR24` -> `FLIGHTAWARE` -> `ADSB_GLOBAL`),
   then Tier-2 Airport Official FIDS Providers (`TPE`, `NRT`, etc.) as fallback & local counter/baggage enrichment.
"""

from datetime import datetime, timedelta, timezone
import glob
import json
import os
import re
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from fids_providers import (  # noqa: E402
    AIRPORT_PROVIDER_FETCHERS,
    INTERNATIONAL_PROVIDER_ORDER,
)

AIRLINE_IATA_TO_ICAO = {
    "JX": "SJX",
    "CI": "CAL",
    "BR": "EVA",
    "IT": "TTW",
    "JL": "JAL",
    "NH": "ANA",
    "MM": "APJ",
    "GK": "JJP",
    "KE": "KAL",
    "OZ": "AAR",
    "CX": "CPA",
    "UO": "HKE",
    "SQ": "SIA",
    "TR": "TGW",
    "TG": "THA",
    "VN": "HVN",
}

DEFAULT_TRIP_FLIGHTS = [
    {
        "flightCode": "JX804",
        "icaoCallsign": "SJX804",
        "targetDate": "2026-12-19",
        "depIso": "2026-12-19T15:00:00+08:00",
        "arrIso": "2026-12-19T19:00:00+09:00",
        "depAirport": "TPE",
        "arrAirport": "NRT",
        "primaryTpeDirection": "D",
    },
    {
        "flightCode": "JX801",
        "icaoCallsign": "SJX801",
        "targetDate": "2026-12-26",
        "depIso": "2026-12-26T13:40:00+09:00",
        "arrIso": "2026-12-26T16:45:00+08:00",
        "depAirport": "NRT",
        "arrAirport": "TPE",
        "primaryTpeDirection": "A",
    },
]

TIER_MIN_INTERVAL_MINUTES = {
    "realtime": 4.0,    # 5-min schedule (with 1m cron jitter buffer)
    "intensive": 13.5,  # 15-min schedule
    "moderate": 27.5,   # 30-min schedule
}

TIER_PRIORITY_RANK = {
    "realtime": 1,
    "intensive": 2,
    "moderate": 3,
    "idle": 9,
}


def _derive_icao_callsign(flight_code: str, explicit_cs: str = "") -> str:
    if explicit_cs and explicit_cs.strip():
        return explicit_cs.strip().upper()
    s = (flight_code or "").strip().upper()
    m = re.match(r"^([A-Z0-9]{2})0*(\d+[A-Z]?)$", s)
    if not m:
        return s
    prefix = AIRLINE_IATA_TO_ICAO.get(m.group(1))
    return f"{prefix}{m.group(2)}" if prefix else s


def discover_projects_and_flights() -> list:
    """
    Auto-discover active trip folders containing `data.js` so new trips require zero Python edits.
    Returns list of `(output_json_path, flights_list)`.
    """
    candidates = sorted(glob.glob("*/data.js"))
    if os.path.isfile("data.js"):
        candidates.insert(0, "data.js")

    discovered = []
    block_re = re.compile(r"\{[^{}]*?flightCode\s*:\s*\"([^\"]+)\"[^{}]*?\}", re.DOTALL)

    def _pick(text: str, field: str) -> str:
        m = re.search(rf"{field}\s*:\s*\"([^\"]*)\"", text)
        return m.group(1).strip() if m else ""

    for data_js_path in candidates:
        try:
            with open(data_js_path, "r", encoding="utf-8") as fp:
                raw = fp.read()
        except Exception:
            continue

        flights_idx = raw.find("flights:")
        scan_slice = raw[flights_idx : flights_idx + 12000] if flights_idx != -1 else raw
        parsed_flights = []
        for m in block_re.finditer(scan_slice):
            blk = m.group(0)
            code = _pick(blk, "flightCode").upper()
            dep_ap = _pick(blk, "depAirportCode").upper()
            arr_ap = _pick(blk, "arrAirportCode").upper()
            dep_iso = _pick(blk, "depIso")
            arr_iso = _pick(blk, "arrIso")
            f_date = _pick(blk, "flightDate") or (dep_iso[:10] if len(dep_iso) >= 10 else "")
            cs = _derive_icao_callsign(code, _pick(blk, "icaoCallsign"))
            if code and dep_ap and arr_ap:
                parsed_flights.append(
                    {
                        "flightCode": code,
                        "icaoCallsign": cs,
                        "targetDate": f_date,
                        "depIso": dep_iso,
                        "arrIso": arr_iso,
                        "depAirport": dep_ap,
                        "arrAirport": arr_ap,
                        "primaryTpeDirection": "D" if dep_ap == "TPE" else "A",
                    }
                )

        if parsed_flights:
            folder = os.path.dirname(data_js_path)
            out_json = os.path.join(folder, "flight-status.json") if folder else "flight-status.json"
            discovered.append((out_json.replace("\\", "/"), parsed_flights))

    if not discovered:
        default_out = (
            "TravelTokyo2026/flight-status.json"
            if os.path.isdir("TravelTokyo2026")
            else "flight-status.json"
        )
        discovered.append((default_out, DEFAULT_TRIP_FLIGHTS))

    return discovered


def _parse_iso_utc(iso_str: str):
    if not iso_str:
        return None
    try:
        return datetime.fromisoformat(iso_str.replace("Z", "+00:00")).astimezone(timezone.utc)
    except Exception:
        return None


def _compute_effective_arrival_utc(flight: dict, prev_rec: dict):
    sched_arr = _parse_iso_utc(flight.get("arrIso", ""))
    if not sched_arr:
        return None
    eff_arr = sched_arr

    # Extend post-landing window automatically if live estimated arrival is later than scheduled
    arr_iso_raw = (flight.get("arrIso") or "").strip()
    tz_suffix = arr_iso_raw[-6:] if len(arr_iso_raw) >= 6 and arr_iso_raw[-6] in ("+", "-") else "+00:00"
    arr_leg = (prev_rec or {}).get("arrLeg") if isinstance(prev_rec, dict) else None
    if isinstance(arr_leg, dict):
        est_d = (arr_leg.get("estDateIso") or "").strip()
        est_t = (arr_leg.get("estClock") or "").strip()
        if est_d == flight.get("targetDate") or (
            arr_leg.get("schedDateIso") == flight.get("targetDate") and est_d
        ):
            if re.match(r"^\d{4}-\d{2}-\d{2}$", est_d) and re.match(r"^\d{2}:\d{2}$", est_t):
                est_dt = _parse_iso_utc(f"{est_d}T{est_t}:00{tz_suffix}")
                if est_dt and est_dt > eff_arr:
                    eff_arr = est_dt

    return eff_arr


def evaluate_flight_tracking_tier(flight: dict, now_utc: datetime, prev_rec: dict = None) -> dict:
    """
    Evaluate exact 5-stage tracking tier across `[dep - 12h, effective_arr + 12h]`:
      - `[dep - 2h,  arr + 1h]`  -> `realtime`  (every 5m backend / 1m frontend)
      - `[dep - 5h,  dep - 2h)`  -> `intensive` (every 15m backend / 5m frontend)
      - `(arr + 1h,  arr + 3h]`  -> `intensive` (every 15m backend / 5m frontend)
      - `[dep - 12h, dep - 5h)`  -> `moderate`  (every 30m backend / 20m frontend)
      - `(arr + 3h,  arr + 12h]` -> `moderate`  (every 30m backend / 20m frontend)
      - Outside `[-12h, +12h]`   -> `idle`
    """
    dep_dt = _parse_iso_utc(flight.get("depIso", ""))
    arr_dt = _compute_effective_arrival_utc(flight, prev_rec)
    if not dep_dt or not arr_dt:
        return {"tier": "idle", "phase": "unknown", "active": False}

    if now_utc < dep_dt - timedelta(hours=12):
        return {"tier": "idle", "phase": "pre-standby", "active": False}
    if now_utc > arr_dt + timedelta(hours=12):
        return {"tier": "idle", "phase": "completed", "active": False}

    if dep_dt - timedelta(hours=2) <= now_utc <= arr_dt + timedelta(hours=1):
        return {"tier": "realtime", "phase": "realtime", "active": True}
    if (dep_dt - timedelta(hours=5) <= now_utc < dep_dt - timedelta(hours=2)) or (
        arr_dt + timedelta(hours=1) < now_utc <= arr_dt + timedelta(hours=3)
    ):
        phase = "pre-intensive" if now_utc < dep_dt else "post-intensive"
        return {"tier": "intensive", "phase": phase, "active": True}

    phase = "pre-moderate" if now_utc < dep_dt else "post-moderate"
    return {"tier": "moderate", "phase": phase, "active": True}


def _merge_primary_and_supplement_leg(primary_leg: dict, supplement_leg: dict) -> dict:
    if not primary_leg:
        return supplement_leg
    if not supplement_leg:
        return primary_leg

    merged = dict(primary_leg)
    for field in (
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
        "officialPublishedAt",
    ):
        if not merged.get(field) and supplement_leg.get(field):
            merged[field] = supplement_leg[field]
    return merged


def _build_queries_by_airport(trip_flights: list) -> dict:
    by_airport = {}
    for f in trip_flights:
        code = f["flightCode"]
        t_date = f["targetDate"]
        dep_ap = f["depAirport"]
        arr_ap = f["arrAirport"]

        by_airport.setdefault(dep_ap, []).append(
            {
                "key": f"{code}:dep:{dep_ap}",
                "flightCode": code,
                "direction": "D",
                "targetDate": t_date,
            }
        )
        by_airport.setdefault(arr_ap, []).append(
            {
                "key": f"{code}:arr:{arr_ap}",
                "flightCode": code,
                "direction": "A",
                "targetDate": t_date,
            }
        )
    return by_airport


def _strip_volatile_timestamps(flights_obj: dict) -> dict:
    cleaned = {}
    for code, rec in (flights_obj or {}).items():
        if not isinstance(rec, dict):
            continue
        item = {k: v for k, v in rec.items() if k not in ("syncedAt", "trackingTier")}
        for leg_field in ("depLeg", "arrLeg", "telemetry"):
            if isinstance(item.get(leg_field), dict):
                item[leg_field] = {
                    lk: lv
                    for lk, lv in item[leg_field].items()
                    if lk not in ("syncedAt", "updatedAt")
                }
        cleaned[code] = item
    return cleaned


def sync_single_project(out_path: str, trip_flights: list, now_utc: datetime, is_forced: bool) -> None:
    prev_payload = {}
    if os.path.exists(out_path):
        try:
            with open(out_path, "r", encoding="utf-8") as fp:
                prev_payload = json.load(fp)
        except Exception:
            prev_payload = {}

    prev_flights = prev_payload.get("flights") or {}
    tier_by_code = {}
    highest_tier = "idle"

    for f in trip_flights:
        code = f["flightCode"]
        t_info = evaluate_flight_tracking_tier(f, now_utc, prev_flights.get(code))
        tier_by_code[code] = t_info
        if TIER_PRIORITY_RANK[t_info["tier"]] < TIER_PRIORITY_RANK[highest_tier]:
            highest_tier = t_info["tier"]

    if not is_forced and highest_tier == "idle":
        print(f"[{out_path}] Outside [-12h, +12h] window for all flights; skipping external calls.")
        return

    age_minutes = 9999.0
    prev_ts = prev_payload.get("updatedAt")
    if prev_ts:
        prev_dt = _parse_iso_utc(prev_ts)
        if prev_dt:
            age_minutes = (now_utc - prev_dt).total_seconds() / 60.0

    min_interval = TIER_MIN_INTERVAL_MINUTES.get(highest_tier, 27.5)
    if not is_forced and age_minutes < min_interval:
        print(
            f"[{out_path}] Active tier='{highest_tier}' (age={age_minutes:.1f}m < {min_interval}m); skipping."
        )
        return

    # Only query flights currently in [-12h, +12h] (or all flights when manually forced)
    flights_to_query = [
        f for f in trip_flights if is_forced or tier_by_code[f["flightCode"]]["active"]
    ]

    # ==================== Tier 1: International Flight Providers (Priority) ====================
    intl_meta = {}
    intl_by_code = {}
    for prov_id, fetcher in INTERNATIONAL_PROVIDER_ORDER:
        # Skip global live ADS-B query if FR24 or FlightAware already supplied live telemetry for all active flights
        if prov_id == "ADSB_GLOBAL" and all(
            (intl_by_code.get(f["flightCode"]) or {}).get("telemetry") for f in flights_to_query
        ):
            continue
        try:
            res = fetcher(flights_to_query)
            intl_meta[prov_id] = {
                "ok": bool(res.get("ok")),
                "configured": res.get("configured", True),
                "mode": res.get("mode", "default"),
                "syncedAt": res.get("syncedAt"),
                "source": res.get("source", ""),
            }
            for f_code, f_data in (res.get("flights") or {}).items():
                cur = intl_by_code.setdefault(f_code, {})
                if f_data.get("depLeg") and not cur.get("depLeg"):
                    cur["depLeg"] = f_data["depLeg"]
                if f_data.get("arrLeg") and not cur.get("arrLeg"):
                    cur["arrLeg"] = f_data["arrLeg"]
                if f_data.get("telemetry") and not cur.get("telemetry"):
                    cur["telemetry"] = f_data["telemetry"]
                if f_data.get("routeMeta") and not cur.get("routeMeta"):
                    cur["routeMeta"] = f_data["routeMeta"]
            print(f"[{prov_id}] International check completed ({len(res.get('flights', {}))} hit(s)).")
        except Exception as err:
            intl_meta[prov_id] = {"ok": False, "error": str(err)}
            print(f"[{prov_id}] Warning: international provider failed ({err})", file=sys.stderr)

    # ==================== Tier 2: Airport Official FIDS Providers (Fallback & Supplement) ====================
    queries_by_airport = _build_queries_by_airport(flights_to_query)
    provider_results = {}
    provider_errors = {}

    for airport_code, queries in queries_by_airport.items():
        fetcher = AIRPORT_PROVIDER_FETCHERS.get(airport_code)
        if not fetcher:
            continue
        try:
            provider_results[airport_code] = fetcher(queries)
            print(
                f"[{airport_code}] Synced {len(provider_results[airport_code].get('legs', {}))} airport leg(s)."
            )
        except Exception as err:
            provider_errors[airport_code] = str(err)
            print(f"[{airport_code}] Warning: airport provider failed ({err})", file=sys.stderr)

    if not provider_results and not intl_by_code:
        raise RuntimeError(
            f"All international & airport flight providers failed: airports={provider_errors}"
        )

    now_iso = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    flights_out = {}

    for f in trip_flights:
        code = f["flightCode"]
        dep_ap = f["depAirport"]
        arr_ap = f["arrAirport"]
        dep_key = f"{code}:dep:{dep_ap}"
        arr_key = f"{code}:arr:{arr_ap}"

        intl_rec = intl_by_code.get(code) or {}
        ap_dep_leg = (provider_results.get(dep_ap) or {}).get("legs", {}).get(dep_key)
        ap_arr_leg = (provider_results.get(arr_ap) or {}).get("legs", {}).get(arr_key)

        # Tier-1 International leg has priority; Tier-2 Airport FIDS fills local counters/gates/baggage or serves as full fallback
        dep_leg = _merge_primary_and_supplement_leg(intl_rec.get("depLeg"), ap_dep_leg)
        arr_leg = _merge_primary_and_supplement_leg(intl_rec.get("arrLeg"), ap_arr_leg)
        telemetry = intl_rec.get("telemetry")

        if telemetry and telemetry.get("aircraft"):
            if isinstance(dep_leg, dict) and not dep_leg.get("aircraft"):
                dep_leg["aircraft"] = telemetry["aircraft"]
            if isinstance(arr_leg, dict) and not arr_leg.get("aircraft"):
                arr_leg["aircraft"] = telemetry["aircraft"]

        prev_rec = prev_flights.get(code) if isinstance(prev_flights, dict) else None
        if dep_leg is None and (dep_ap in provider_errors or not tier_by_code[code]["active"]) and isinstance(prev_rec, dict):
            dep_leg = prev_rec.get("depLeg")
        if arr_leg is None and (arr_ap in provider_errors or not tier_by_code[code]["active"]) and isinstance(prev_rec, dict):
            arr_leg = prev_rec.get("arrLeg")

        if not dep_leg and not arr_leg and not telemetry:
            continue

        tpe_leg = dep_leg if dep_ap == "TPE" else arr_leg
        primary_leg = dep_leg or arr_leg or {}

        flights_out[code] = {
            "terminal": (tpe_leg or primary_leg).get("terminal", "T1 第一航廈"),
            "direction": f.get("primaryTpeDirection", "D"),
            "code": code,
            "gate": (dep_leg or primary_leg).get("gate", ""),
            "schedDateIso": (dep_leg or primary_leg).get("schedDateIso", f["targetDate"]),
            "schedClock": (dep_leg or primary_leg).get("schedClock", ""),
            "estDateIso": (dep_leg or primary_leg).get("estDateIso", f["targetDate"]),
            "estClock": (dep_leg or primary_leg).get("estClock", ""),
            "statusRaw": (
                (dep_leg.get("statusRaw") if dep_leg and dep_leg.get("statusRaw") else "")
                or (arr_leg.get("statusRaw") if arr_leg else "")
            ),
            "aircraft": (
                (telemetry or {}).get("aircraft")
                or (tpe_leg or primary_leg).get("aircraft", "")
            ),
            "baggage": (arr_leg.get("baggage", "") if arr_leg else ""),
            "counter": (dep_leg.get("counter", "") if dep_leg else ""),
            "lobby": (arr_leg.get("lobby", "") if arr_leg else ""),
            "depAirportCode": dep_ap,
            "arrAirportCode": arr_ap,
            "trackingTier": tier_by_code[code],
            "telemetry": telemetry,
            "routeMeta": intl_rec.get("routeMeta"),
            "depLeg": dep_leg,
            "arrLeg": arr_leg,
        }

    official_published_iso = None
    for ap_res in provider_results.values():
        if ap_res.get("officialPublishedAt"):
            official_published_iso = ap_res["officialPublishedAt"]
            break
    if not official_published_iso:
        official_published_iso = prev_payload.get("officialPublishedAt")

    airports_meta = {}
    all_ap_codes = sorted({f["depAirport"] for f in trip_flights} | {f["arrAirport"] for f in trip_flights})
    for ap_code in all_ap_codes:
        if ap_code in provider_results:
            res = provider_results[ap_code]
            airports_meta[ap_code] = {
                "ok": True,
                "syncedAt": res.get("syncedAt", now_iso),
                "officialPublishedAt": res.get("officialPublishedAt"),
                "source": res.get("source", ""),
            }
        elif ap_code in AIRPORT_PROVIDER_FETCHERS:
            prev_ap = (prev_payload.get("airports") or {}).get(ap_code) or {}
            airports_meta[ap_code] = {
                "ok": False,
                "error": provider_errors.get(ap_code, "skipped_or_unreachable"),
                "syncedAt": prev_ap.get("syncedAt"),
                "officialPublishedAt": prev_ap.get("officialPublishedAt"),
                "source": prev_ap.get("source", ""),
            }

    data_changed = (
        _strip_volatile_timestamps(prev_flights) != _strip_volatile_timestamps(flights_out)
        or not prev_payload.get("syncedFromOfficial")
        or "international" not in prev_payload
    )

    # During active [-12h, +12h] tracking, always update heartbeat at each tier interval so frontend knows sync is live
    should_write = is_forced or data_changed or (highest_tier != "idle" and age_minutes >= min_interval)
    if not should_write:
        print(f"[{out_path}] No telemetry change; skipping write.")
        return

    payload = {
        "updatedAt": now_iso,
        "officialPublishedAt": official_published_iso,
        "syncedFromOfficial": True,
        "activeTrackingTier": highest_tier,
        "source": "國際航空即時資料優先 (Flightradar24 / FlightAware / ADS-B) ＋ 起降機場官方資料備援同步",
        "international": intl_meta,
        "airports": airports_meta,
        "flights": flights_out,
    }
    with open(out_path, "w", encoding="utf-8") as fp:
        json.dump(payload, fp, ensure_ascii=False, indent=2)
    print(
        f"Updated {out_path} (tier={highest_tier}, flights={list(flights_out.keys())}, changed={data_changed})"
    )


def main() -> int:
    now_utc = datetime.now(timezone.utc)
    is_forced = os.environ.get("GITHUB_EVENT_NAME") in ("workflow_dispatch", "push")
    projects = discover_projects_and_flights()
    for out_path, trip_flights in projects:
        sync_single_project(out_path, trip_flights, now_utc, is_forced)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
