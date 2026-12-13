"""
Taoyuan International Airport (TPE) Official FIDS Provider
==========================================================
Standalone, reusable adapter for Taoyuan Airport Open Data (`a_flight_v4.txt`, Big5 CSV).
Can be copied directly into other Python projects without any TravelTokyo2026 dependencies.

Normalized Leg Output Schema:
{
    "airportCode": "TPE",
    "airportName": "桃園國際機場",
    "direction": "D" | "A",          # D = Departure, A = Arrival
    "code": "JX804",                 # Normalized IATA flight code
    "terminal": "T1 第一航廈",
    "terminalShort": "T1",
    "gate": "A6",
    "counter": "6",                  # Check-in counter (Departure)
    "baggage": "01",                 # Baggage carousel (Arrival)
    "lobby": "",
    "schedDateIso": "2026-12-19",
    "schedClock": "15:00",
    "estDateIso": "2026-12-19",
    "estClock": "15:00",
    "statusRaw": "準時ON TIME",
    "aircraft": "A330-900",
    "officialPublishedAt": "2026-12-19T04:50:00Z" | None,
    "syncedAt": "2026-12-19T04:55:00Z",
    "sourceName": "桃園國際機場官方即時航班 (TPE)"
}
"""

from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import re
import time
import urllib.request

TPE_FIDS_TXT_URL = "https://www.taoyuan-airport.com/uploads/flightx/a_flight_v4.txt"
TPE_TZ = timezone(timedelta(hours=8))
DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "text/plain,*/*;q=0.9",
}


def normalize_flight_code(raw_code: str) -> str:
    s = (raw_code or "").strip().upper().replace(" ", "")
    m = re.match(r"^([A-Z0-9]{2,3}?)0*(\d+[A-Z]?)$", s)
    if not m:
        return s
    return f"{m.group(1)}{m.group(2)}"


def extract_clock_hhmm(val: str) -> str:
    m = re.search(r"(\d{1,2}:\d{2})", (val or "").strip())
    return m.group(1).zfill(5) if m else ""


def parse_tpe_fids_csv(
    text: str,
    queries: list,
    official_published_iso: str = None,
    synced_iso: str = None,
) -> dict:
    """
    Parse raw decoded a_flight_v4.txt content for a list of flight leg queries.
    Each item in `queries` is:
      {"key": "<unique_leg_key>", "flightCode": "JX804", "direction": "D", "targetDate": "2026-12-19"}
    Returns dict keyed by `query["key"]` -> Normalized Leg dict.
    """
    synced_ts = synced_iso or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    today_tpe_iso = datetime.now(TPE_TZ).strftime("%Y-%m-%d")
    wanted = {}
    for q in queries:
        norm_code = normalize_flight_code(q.get("flightCode", ""))
        direction = (q.get("direction") or "D").strip().upper()
        key = q.get("key") or f"TPE:{direction}:{norm_code}"
        wanted[(norm_code, direction)] = {
            "key": key,
            "flightCode": norm_code,
            "direction": direction,
            "targetDate": (q.get("targetDate") or "").strip(),
        }

    results = {}
    if not text or not wanted:
        return results

    for line in text.splitlines():
        cols = [c.strip() for c in line.split(",")]
        if len(cols) < 14:
            continue

        terminal_raw = cols[0]
        direction = cols[1].upper()
        carrier = cols[2].upper()
        fnum = cols[4].lstrip("0") or "0"
        if not carrier:
            continue

        code = normalize_flight_code(f"{carrier}{fnum}")
        spec = wanted.get((code, direction))
        if not spec:
            continue

        sched_date = cols[6].replace("/", "-")
        est_date = cols[8].replace("/", "-") or sched_date
        sched_clock = extract_clock_hhmm(cols[7])
        est_clock = extract_clock_hhmm(cols[9]) or sched_clock

        target_date = spec["targetDate"]
        leg_key = spec["key"]
        prev = results.get(leg_key)
        if prev:
            prev_date = prev.get("schedDateIso")
            # 1. Exact target flight date always has highest priority
            if target_date and prev_date == target_date and sched_date != target_date:
                continue
            # 2. Outside flight week (demo preview), prefer today's active flight over tomorrow's empty shell
            if (
                (not target_date or sched_date != target_date)
                and prev_date == today_tpe_iso
                and sched_date != today_tpe_iso
            ):
                continue

        term_short = f"T{terminal_raw}" if terminal_raw else "T1"
        if terminal_raw == "1":
            term_full = "T1 第一航廈"
        elif terminal_raw == "2":
            term_full = "T2 第二航廈"
        elif terminal_raw:
            term_full = f"T{terminal_raw} 航廈"
        else:
            term_full = "T1 第一航廈"

        aircraft = cols[14] if len(cols) > 14 else ""
        if aircraft == "-":
            aircraft = ""

        results[leg_key] = {
            "airportCode": "TPE",
            "airportName": "桃園國際機場",
            "direction": direction,
            "code": code,
            "terminal": term_full,
            "terminalShort": term_short,
            "gate": cols[5],
            "counter": (cols[19] if len(cols) > 19 else "") if direction == "D" else "",
            "baggage": (cols[18] if len(cols) > 18 else "") if direction == "A" else "",
            "lobby": "",
            "schedDateIso": sched_date,
            "schedClock": sched_clock,
            "estDateIso": est_date,
            "estClock": est_clock,
            "statusRaw": cols[13],
            "aircraft": aircraft,
            "officialPublishedAt": official_published_iso,
            "syncedAt": synced_ts,
            "sourceName": "桃園國際機場官方即時航班 (TPE)",
        }

    return results


def fetch_tpe_flight_legs(queries: list, timeout_sec: int = 25, retries: int = 3) -> dict:
    """
    Fetch `a_flight_v4.txt` from Taoyuan Airport and return `{legs, officialPublishedAt, syncedAt}`.
    """
    raw_bytes = None
    official_published_iso = None
    last_err = None

    for attempt in range(max(1, retries)):
        try:
            req = urllib.request.Request(TPE_FIDS_TXT_URL, headers=DEFAULT_HEADERS)
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                raw_bytes = resp.read()
                lm_hdr = resp.headers.get("Last-Modified")
                if lm_hdr:
                    try:
                        lm_dt = parsedate_to_datetime(lm_hdr)
                        if lm_dt is not None:
                            if lm_dt.tzinfo is None:
                                lm_dt = lm_dt.replace(tzinfo=timezone.utc)
                            official_published_iso = lm_dt.astimezone(timezone.utc).strftime(
                                "%Y-%m-%dT%H:%M:%SZ"
                            )
                    except Exception:
                        official_published_iso = None
            break
        except Exception as err:
            last_err = err
            if attempt + 1 < retries:
                time.sleep(2 * (attempt + 1))

    if raw_bytes is None:
        raise RuntimeError(f"TPE FIDS fetch failed after {retries} attempts: {last_err}")

    synced_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    text = raw_bytes.decode("big5", errors="ignore")
    legs = parse_tpe_fids_csv(
        text=text,
        queries=queries,
        official_published_iso=official_published_iso,
        synced_iso=synced_iso,
    )
    return {
        "airportCode": "TPE",
        "officialPublishedAt": official_published_iso,
        "syncedAt": synced_iso,
        "source": "桃園國際機場官方即時航班資料 (a_flight_v4.txt)",
        "legs": legs,
    }
