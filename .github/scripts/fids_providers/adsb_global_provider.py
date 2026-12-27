"""
Open Global ADS-B & Callsign Route Provider (Standalone Module)
===============================================================
Keyless international live aircraft & route verification adapter combining:
1. `https://api.adsb.lol/v2/callsign/{CALLSIGN}` (Global ADS-B v2 live transponder telemetry)
2. `https://api.adsbdb.com/v0/callsign/{CALLSIGN}` (Global airline & origin/destination route verification)
3. `https://opensky-network.org/api/states/all` (Fallback global corridor state vectors)

Works for any flight worldwide without API keys or anti-bot gates.
"""

from datetime import datetime, timezone
import json
import re
import urllib.parse
import urllib.request

from .fr24_provider import _compute_corridor_bounds

ADSBLOL_CALLSIGN_URL = "https://api.adsb.lol/v2/callsign"
ADSBDB_CALLSIGN_URL = "https://api.adsbdb.com/v0/callsign"
OPENSKY_STATES_URL = "https://opensky-network.org/api/states/all"

DEFAULT_HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; UniversalTravelFlightTracker/2.0)",
    "Accept": "application/json",
}


def normalize_flight_code(raw_code: str) -> str:
    s = (raw_code or "").strip().upper().replace(" ", "")
    m = re.match(r"^([A-Z0-9]{2,3}?)0*(\d+[A-Z]?)$", s)
    return f"{m.group(1)}{m.group(2)}" if m else s


def fetch_adsb_global_flights(flights: list, timeout_sec: int = 12) -> dict:
    synced_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    out = {}

    for f in flights:
        code = normalize_flight_code(f.get("flightCode", ""))
        callsign = (f.get("icaoCallsign") or code).strip().upper()
        if not code or not callsign:
            continue

        route_info = None
        telemetry = None

        # 1. Verify global origin/destination route metadata via adsbdb.com
        try:
            r_url = f"{ADSBDB_CALLSIGN_URL}/{urllib.parse.quote(callsign)}"
            req = urllib.request.Request(r_url, headers=DEFAULT_HEADERS)
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                r_json = json.loads(resp.read().decode("utf-8"))
            fr = ((r_json.get("response") or {}).get("flightroute")) or {}
            if isinstance(fr, dict) and fr.get("origin") and fr.get("destination"):
                route_info = {
                    "airlineName": (fr.get("airline") or {}).get("name") or "",
                    "originIata": (fr.get("origin") or {}).get("iata_code") or "",
                    "originName": (fr.get("origin") or {}).get("name") or "",
                    "destIata": (fr.get("destination") or {}).get("iata_code") or "",
                    "destName": (fr.get("destination") or {}).get("name") or "",
                }
        except Exception:
            route_info = None

        # 2. Query live aircraft position via adsb.lol v2 callsign endpoint
        try:
            a_url = f"{ADSBLOL_CALLSIGN_URL}/{urllib.parse.quote(callsign)}"
            req = urllib.request.Request(a_url, headers=DEFAULT_HEADERS)
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                a_json = json.loads(resp.read().decode("utf-8"))
            ac_list = a_json.get("ac") if isinstance(a_json, dict) else None
            if isinstance(ac_list, list) and len(ac_list) > 0:
                ac = ac_list[0]
                alt_raw = ac.get("alt_baro")
                on_ground = alt_raw == "ground" or bool(ac.get("ground"))
                alt_ft = float(alt_raw) if isinstance(alt_raw, (int, float)) else 0.0
                gs_kt = float(ac.get("gs") or 0.0)
                telemetry = {
                    "provider": "ADSB.lol",
                    "inAir": not on_ground,
                    "onGround": on_ground,
                    "lat": ac.get("lat"),
                    "lng": ac.get("lon"),
                    "altitudeM": round(alt_ft * 0.3048) if alt_ft > 0 else 0,
                    "speedKmh": round(gs_kt * 1.852) if gs_kt > 0 else 0,
                    "aircraft": str(ac.get("t") or "").strip(),
                    "registration": str(ac.get("r") or "").strip(),
                    "syncedAt": synced_iso,
                }
        except Exception:
            telemetry = None

        if telemetry or route_info:
            out[code] = {
                "telemetry": telemetry,
                "routeMeta": route_info,
            }

    # 3. Fallback to OpenSky corridor scan if any flight still lacks live transponder telemetry
    missing = [f for f in flights if normalize_flight_code(f.get("flightCode", "")) not in out or not out[normalize_flight_code(f.get("flightCode", ""))].get("telemetry")]
    if missing:
        try:
            north, south, west, east = _compute_corridor_bounds(missing)
            os_url = f"{OPENSKY_STATES_URL}?lamin={south}&lomin={west}&lamax={north}&lomax={east}"
            req = urllib.request.Request(os_url, headers=DEFAULT_HEADERS)
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                os_json = json.loads(resp.read().decode("utf-8"))
            states = os_json.get("states") if isinstance(os_json, dict) else []
            if isinstance(states, list):
                for f in missing:
                    code = normalize_flight_code(f.get("flightCode", ""))
                    cs = (f.get("icaoCallsign") or "").strip().upper()
                    if not cs:
                        continue
                    for row in states:
                        if isinstance(row, list) and len(row) > 9 and str(row[1] or "").strip().upper() == cs:
                            on_ground = bool(row[8])
                            entry = out.setdefault(code, {})
                            entry["telemetry"] = {
                                "provider": "OpenSky",
                                "inAir": not on_ground,
                                "onGround": on_ground,
                                "lng": row[5],
                                "lat": row[6],
                                "altitudeM": round(float(row[7])) if row[7] is not None else 0,
                                "speedKmh": round(float(row[9]) * 3.6) if row[9] is not None else 0,
                                "aircraft": "",
                                "registration": "",
                                "syncedAt": synced_iso,
                            }
                            break
        except Exception:
            pass

    return {
        "provider": "ADSB_GLOBAL",
        "ok": True,
        "syncedAt": synced_iso,
        "source": "公開國際航空 ADS-B 即時網路 (adsb.lol / adsbdb / OpenSky)",
        "flights": out,
    }
