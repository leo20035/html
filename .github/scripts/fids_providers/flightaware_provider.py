"""
FlightAware AeroAPI v4 International Flight Provider (Standalone Module)
========================================================================
Tier-1 global flight schedule, gate, terminal, baggage & live position adapter.
Can be copied directly into any Python travel/aviation project without project-specific couplings.

Uses Official FlightAware AeroAPI (`https://aeroapi.flightaware.com/aeroapi/flights/{ident}`)
when `FLIGHTAWARE_API_KEY` environment variable is configured. Cleanly skips in 0ms when unset.
"""

from datetime import datetime, timedelta, timezone
import json
import os
import re
import urllib.parse
import urllib.request

FLIGHTAWARE_AEROAPI_BASE = "https://aeroapi.flightaware.com/aeroapi/flights"

TZ_OFFSETS = {
    "Asia/Taipei": 8,
    "Asia/Tokyo": 9,
    "Asia/Seoul": 9,
    "Asia/Hong_Kong": 8,
    "Asia/Macau": 8,
    "Asia/Singapore": 8,
    "Asia/Kuala_Lumpur": 8,
    "Asia/Bangkok": 7,
    "Asia/Ho_Chi_Minh": 7,
    "Asia/Manila": 8,
    "Asia/Makassar": 8,
    "Asia/Dubai": 4,
    "Europe/Istanbul": 3,
    "Europe/London": 0,
    "Europe/Paris": 1,
    "Europe/Berlin": 1,
    "Europe/Amsterdam": 1,
    "Europe/Rome": 1,
    "Europe/Vienna": 1,
    "Europe/Prague": 1,
    "Europe/Zurich": 1,
}


def normalize_flight_code(raw_code: str) -> str:
    s = (raw_code or "").strip().upper().replace(" ", "")
    m = re.match(r"^([A-Z0-9]{2,3}?)0*(\d+[A-Z]?)$", s)
    return f"{m.group(1)}{m.group(2)}" if m else s


def _iso_to_local(iso_str: str, tz_name: str, default_offset: int = 8) -> tuple:
    if not iso_str:
        return "", ""
    try:
        dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        offset_h = TZ_OFFSETS.get(tz_name or "", default_offset)
        local_dt = dt.astimezone(timezone(timedelta(hours=offset_h)))
        return local_dt.strftime("%Y-%m-%d"), local_dt.strftime("%H:%M")
    except Exception:
        return "", ""


def parse_flightaware_flights_json(payload: dict, flight_spec: dict, synced_iso: str = None) -> dict:
    synced_ts = synced_iso or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = payload.get("flights") if isinstance(payload, dict) else None
    if not isinstance(rows, list) or not rows:
        return None

    target_date = (flight_spec.get("targetDate") or "").strip()
    code = normalize_flight_code(flight_spec.get("flightCode", ""))
    exp_dep = (flight_spec.get("depAirport") or "").strip().upper()
    exp_arr = (flight_spec.get("arrAirport") or "").strip().upper()

    chosen = None
    for row in rows:
        if not isinstance(row, dict):
            continue
        orig = row.get("origin") or {}
        dest = row.get("destination") or {}
        orig_iata = (orig.get("code_iata") or "").strip().upper()
        dest_iata = (dest.get("code_iata") or "").strip().upper()
        if exp_dep and orig_iata and orig_iata != exp_dep:
            continue
        if exp_arr and dest_iata and dest_iata != exp_arr:
            continue
        dep_d, _ = _iso_to_local(
            row.get("scheduled_out") or row.get("scheduled_off"),
            orig.get("timezone"),
            8,
        )
        if target_date and dep_d == target_date:
            chosen = row
            break
        if chosen is None:
            chosen = row

    if not chosen:
        return None

    orig = chosen.get("origin") or {}
    dest = chosen.get("destination") or {}
    dep_ap = (orig.get("code_iata") or exp_dep or "").upper()
    arr_ap = (dest.get("code_iata") or exp_arr or "").upper()

    dep_sd, dep_st = _iso_to_local(
        chosen.get("scheduled_out") or chosen.get("scheduled_off"), orig.get("timezone"), 8
    )
    dep_ed, dep_et = _iso_to_local(
        chosen.get("actual_out")
        or chosen.get("estimated_out")
        or chosen.get("actual_off")
        or chosen.get("estimated_off"),
        orig.get("timezone"),
        8,
    )
    arr_sd, arr_st = _iso_to_local(
        chosen.get("scheduled_in") or chosen.get("scheduled_on"), dest.get("timezone"), 9
    )
    arr_ed, arr_et = _iso_to_local(
        chosen.get("actual_in")
        or chosen.get("estimated_in")
        or chosen.get("actual_on")
        or chosen.get("estimated_on"),
        dest.get("timezone"),
        9,
    )

    status_raw = str(chosen.get("status") or "").strip()
    if chosen.get("cancelled"):
        status_raw = "取消 CANCELLED"
    aircraft = str(chosen.get("aircraft_type") or "").strip()
    term_orig = str(chosen.get("terminal_origin") or "").strip()
    term_dest = str(chosen.get("terminal_destination") or "").strip()
    gate_orig = str(chosen.get("gate_origin") or "").strip()
    gate_dest = str(chosen.get("gate_destination") or "").strip()
    baggage = str(chosen.get("baggage_claim") or "").strip()

    pos = chosen.get("last_position") or {}
    in_air = bool(chosen.get("actual_off") and not chosen.get("actual_on") and not chosen.get("cancelled"))

    return {
        "depLeg": {
            "airportCode": dep_ap,
            "airportName": str(orig.get("name") or dep_ap),
            "direction": "D",
            "code": code,
            "terminal": f"T{term_orig}" if term_orig and not term_orig.startswith("T") else term_orig,
            "terminalShort": f"T{term_orig}" if term_orig and not term_orig.startswith("T") else term_orig,
            "gate": gate_orig,
            "counter": "",
            "baggage": "",
            "lobby": "",
            "schedDateIso": dep_sd or target_date,
            "schedClock": dep_st,
            "estDateIso": dep_ed or dep_sd or target_date,
            "estClock": dep_et or dep_st,
            "statusRaw": status_raw,
            "aircraft": aircraft,
            "officialPublishedAt": synced_ts,
            "syncedAt": synced_ts,
            "sourceName": "FlightAware AeroAPI 國際航班資料",
        },
        "arrLeg": {
            "airportCode": arr_ap,
            "airportName": str(dest.get("name") or arr_ap),
            "direction": "A",
            "code": code,
            "terminal": f"T{term_dest}" if term_dest and not term_dest.startswith("T") else term_dest,
            "terminalShort": f"T{term_dest}" if term_dest and not term_dest.startswith("T") else term_dest,
            "gate": gate_dest,
            "counter": "",
            "baggage": baggage,
            "lobby": "",
            "schedDateIso": arr_sd or target_date,
            "schedClock": arr_st,
            "estDateIso": arr_ed or arr_sd or target_date,
            "estClock": arr_et or arr_st,
            "statusRaw": status_raw,
            "aircraft": aircraft,
            "officialPublishedAt": synced_ts,
            "syncedAt": synced_ts,
            "sourceName": "FlightAware AeroAPI 國際航班資料",
        },
        "telemetry": {
            "provider": "FlightAware",
            "inAir": in_air,
            "onGround": not in_air,
            "lat": pos.get("latitude"),
            "lng": pos.get("longitude"),
            "altitudeM": round(float(pos["altitude"]) * 30.48) if pos.get("altitude") is not None else None,
            "speedKmh": round(float(pos["groundspeed"]) * 1.852) if pos.get("groundspeed") is not None else None,
            "aircraft": aircraft,
            "registration": str(chosen.get("registration") or "").strip(),
            "progressPct": chosen.get("progress_percent"),
            "syncedAt": synced_ts,
        },
    }


def fetch_flightaware_flights(flights: list, timeout_sec: int = 15) -> dict:
    """
    Query FlightAware AeroAPI v4 for each flight when `FLIGHTAWARE_API_KEY` is configured.
    Cleanly returns `configured=False` with empty `flights` when key is absent.
    """
    synced_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    api_key = (os.environ.get("FLIGHTAWARE_API_KEY") or "").strip()
    if not api_key:
        return {
            "provider": "FLIGHTAWARE",
            "configured": False,
            "ok": False,
            "syncedAt": synced_iso,
            "source": "FlightAware AeroAPI v4 (未設定 API Key，自動略過)",
            "flights": {},
        }

    headers = {
        "x-apikey": api_key,
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (compatible; UniversalTravelFlightTracker/2.0)",
    }
    out = {}
    for f in flights:
        ident = (f.get("icaoCallsign") or f.get("flightCode") or "").strip().upper()
        code = normalize_flight_code(f.get("flightCode", ""))
        if not ident or not code:
            continue
        url = f"{FLIGHTAWARE_AEROAPI_BASE}/{urllib.parse.quote(ident)}"
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            payload = json.loads(resp.read().decode("utf-8"))
        parsed = parse_flightaware_flights_json(payload, f, synced_iso=synced_iso)
        if parsed:
            out[code] = parsed

    return {
        "provider": "FLIGHTAWARE",
        "configured": True,
        "ok": True,
        "syncedAt": synced_iso,
        "source": "FlightAware AeroAPI v4 國際即時航班資料",
        "flights": out,
    }
