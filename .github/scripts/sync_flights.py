"""
Multi-Airport Flight Status Sync Orchestrator
=============================================
Decouples airport-specific FIDS providers (`TPE` Taoyuan & `NRT` Narita) from
project itinerary definitions. Each airport provider runs independently with
isolated error handling so a single upstream outage never blocks the other airport.
"""

from datetime import datetime, timezone
import json
import os
import sys

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from fids_providers import PROVIDER_FETCHERS  # noqa: E402

# Project Flight Definitions (To reuse for another trip, edit only this list!)
TRIP_FLIGHTS = [
    {
        "flightCode": "JX804",
        "targetDate": "2026-12-19",
        "depAirport": "TPE",
        "arrAirport": "NRT",
        "primaryTpeDirection": "D",
    },
    {
        "flightCode": "JX801",
        "targetDate": "2026-12-26",
        "depAirport": "NRT",
        "arrAirport": "TPE",
        "primaryTpeDirection": "A",
    },
]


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
    """Strip per-run `syncedAt` timestamps when comparing whether actual flight telemetry changed."""
    cleaned = {}
    for code, rec in (flights_obj or {}).items():
        if not isinstance(rec, dict):
            continue
        item = {k: v for k, v in rec.items() if k not in ("syncedAt",)}
        for leg_field in ("depLeg", "arrLeg"):
            if isinstance(item.get(leg_field), dict):
                item[leg_field] = {
                    lk: lv for lk, lv in item[leg_field].items() if lk not in ("syncedAt",)
                }
        cleaned[code] = item
    return cleaned


def main() -> int:
    out_path = (
        "TravelTokyo2026/flight-status.json"
        if os.path.isdir("TravelTokyo2026")
        else "flight-status.json"
    )

    prev_payload = {}
    if os.path.exists(out_path):
        try:
            with open(out_path, "r", encoding="utf-8") as fp:
                prev_payload = json.load(fp)
        except Exception:
            prev_payload = {}

    queries_by_airport = _build_queries_by_airport(TRIP_FLIGHTS)
    provider_results = {}
    provider_errors = {}

    for airport_code, queries in queries_by_airport.items():
        fetcher = PROVIDER_FETCHERS.get(airport_code)
        if not fetcher:
            continue
        try:
            provider_results[airport_code] = fetcher(queries)
            print(
                f"[{airport_code}] Synced {len(provider_results[airport_code].get('legs', {}))} leg(s) cleanly."
            )
        except Exception as err:
            provider_errors[airport_code] = str(err)
            print(f"[{airport_code}] Warning: provider fetch failed ({err})", file=sys.stderr)

    if not provider_results:
        raise RuntimeError(f"All airport FIDS providers failed: {provider_errors}")

    now_utc = datetime.now(timezone.utc)
    now_iso = now_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    prev_flights = prev_payload.get("flights") or {}

    flights_out = {}
    for f in TRIP_FLIGHTS:
        code = f["flightCode"]
        dep_ap = f["depAirport"]
        arr_ap = f["arrAirport"]
        dep_key = f"{code}:dep:{dep_ap}"
        arr_key = f"{code}:arr:{arr_ap}"

        dep_leg = (provider_results.get(dep_ap) or {}).get("legs", {}).get(dep_key)
        arr_leg = (provider_results.get(arr_ap) or {}).get("legs", {}).get(arr_key)

        # If one airport temporarily errored, preserve previous leg snapshot if same schedDateIso
        prev_rec = prev_flights.get(code) if isinstance(prev_flights, dict) else None
        if dep_leg is None and dep_ap in provider_errors and isinstance(prev_rec, dict):
            dep_leg = prev_rec.get("depLeg")
        if arr_leg is None and arr_ap in provider_errors and isinstance(prev_rec, dict):
            arr_leg = prev_rec.get("arrLeg")

        if not dep_leg and not arr_leg:
            continue

        # Backward-compatible top-level summary fields + rich dual-airport `depLeg` / `arrLeg`
        tpe_leg = dep_leg if dep_ap == "TPE" else arr_leg
        primary_leg = dep_leg or arr_leg

        flights_out[code] = {
            "terminal": (tpe_leg or primary_leg).get("terminal", "T1 第一航廈"),
            "direction": f["primaryTpeDirection"],
            "code": code,
            "gate": (dep_leg or primary_leg).get("gate", ""),
            "schedDateIso": (dep_leg or primary_leg).get("schedDateIso", ""),
            "schedClock": (dep_leg or primary_leg).get("schedClock", ""),
            "estDateIso": (dep_leg or primary_leg).get("estDateIso", ""),
            "estClock": (dep_leg or primary_leg).get("estClock", ""),
            "statusRaw": (
                (dep_leg.get("statusRaw") if dep_leg and dep_leg.get("statusRaw") else "")
                or (arr_leg.get("statusRaw") if arr_leg else "")
            ),
            "aircraft": (tpe_leg or primary_leg).get("aircraft", ""),
            "baggage": (arr_leg.get("baggage", "") if arr_leg else ""),
            "counter": (dep_leg.get("counter", "") if dep_leg else ""),
            "lobby": (arr_leg.get("lobby", "") if arr_leg else ""),
            "depAirportCode": dep_ap,
            "arrAirportCode": arr_ap,
            "depLeg": dep_leg,
            "arrLeg": arr_leg,
        }

    tpe_pub = (provider_results.get("TPE") or {}).get("officialPublishedAt")
    nrt_pub = (provider_results.get("NRT") or {}).get("officialPublishedAt")
    official_published_iso = tpe_pub or nrt_pub or prev_payload.get("officialPublishedAt")

    airports_meta = {}
    for ap_code in ("TPE", "NRT"):
        if ap_code in provider_results:
            res = provider_results[ap_code]
            airports_meta[ap_code] = {
                "ok": True,
                "syncedAt": res.get("syncedAt", now_iso),
                "officialPublishedAt": res.get("officialPublishedAt"),
                "source": res.get("source", ""),
            }
        else:
            prev_ap = (prev_payload.get("airports") or {}).get(ap_code) or {}
            airports_meta[ap_code] = {
                "ok": False,
                "error": provider_errors.get(ap_code, "unreachable"),
                "syncedAt": prev_ap.get("syncedAt"),
                "officialPublishedAt": prev_ap.get("officialPublishedAt"),
                "source": prev_ap.get("source", ""),
            }

    is_forced = os.environ.get("GITHUB_EVENT_NAME") in ("workflow_dispatch", "push")
    data_changed = (
        _strip_volatile_timestamps(prev_flights) != _strip_volatile_timestamps(flights_out)
        or not prev_payload.get("syncedFromOfficial")
        or "airports" not in prev_payload
    )

    has_target_flight = any(
        (
            f["flightCode"] in flights_out
            and (
                (flights_out[f["flightCode"]].get("depLeg") or {}).get("schedDateIso")
                == f["targetDate"]
                or (flights_out[f["flightCode"]].get("arrLeg") or {}).get("schedDateIso")
                == f["targetDate"]
            )
        )
        for f in TRIP_FLIGHTS
    )

    age_minutes = 9999.0
    prev_ts = prev_payload.get("updatedAt")
    if prev_ts:
        try:
            prev_dt = datetime.fromisoformat(prev_ts.replace("Z", "+00:00"))
            age_minutes = (now_utc - prev_dt).total_seconds() / 60.0
        except Exception:
            age_minutes = 9999.0

    should_write = is_forced or data_changed or (has_target_flight and age_minutes >= 60.0)
    if not should_write:
        print("No flight telemetry change and heartbeat still fresh; skipping write.")
        return 0

    payload = {
        "updatedAt": now_iso,
        "officialPublishedAt": official_published_iso,
        "syncedFromOfficial": True,
        "source": "桃園國際機場 (TPE) ＋ 東京成田國際機場 (NRT) 官方即時航班雙源同步",
        "airports": airports_meta,
        "flights": flights_out,
    }
    with open(out_path, "w", encoding="utf-8") as fp:
        json.dump(payload, fp, ensure_ascii=False, indent=2)
    print(f"Updated {out_path} with flights: {list(flights_out.keys())} (changed={data_changed})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
