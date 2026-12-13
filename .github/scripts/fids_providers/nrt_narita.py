"""
Narita International Airport (NRT) Official FIDS Provider
=========================================================
Standalone, reusable adapter for Tokyo Narita Airport's official BFF flight search JSON
(`https://www.narita-airport.jp/api/bff/searchFlight/`).
Can be copied directly into other Python projects without any TravelTokyo2026 dependencies.

Normalized Leg Output Schema matches `tpe_taoyuan.py` 1-to-1 so any flight board can consume
either or both providers interchangeably.
"""

from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import json
import re
import time
import urllib.parse
import urllib.request

NRT_SEARCH_API_URL = "https://www.narita-airport.jp/api/bff/searchFlight/"
JST = timezone(timedelta(hours=9))

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Referer": "https://www.narita-airport.jp/zh-tc/flight/dep-search/",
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


_EMPTY_GATE_TOKENS = {"", "-", "--", "---", "N/A", "NULL", "NONE", "UNDEFINED"}


def _clean_gate_token(val) -> str:
    if val is None or isinstance(val, (bool, dict, list)):
        return ""
    if not isinstance(val, (str, int, float)):
        return ""
    s = str(val).strip()
    if not s or s.upper() in _EMPTY_GATE_TOKENS:
        return ""
    return s


def _append_unique_gate(target: list, token: str) -> None:
    if token and token not in target:
        target.append(token)


def _collect_gate_tokens(raw_node) -> tuple:
    """
    Recursively collect `(orig_gates, changed_gates)` from Narita's official `gate` field
    (`[{"gateNo": "65", "gatePOI": "...", "changeGateNo": "75", "changeGatePOI": "..."}]`)
    as well as nested `gate` dicts (`{gateNo, changeGateNo}`, `{nameOfGate, changeNameOfGate}`,
    `{gate, changeGate}`, `{original, changed}`) and multi-entry arrays.
    """
    orig = []
    changed = []
    if raw_node is None or isinstance(raw_node, bool):
        return orig, changed

    if isinstance(raw_node, (str, int, float)):
        tok = _clean_gate_token(raw_node)
        if tok:
            orig.append(tok)
        return orig, changed

    if isinstance(raw_node, list):
        for item in raw_node:
            sub_o, sub_c = _collect_gate_tokens(item)
            for g in sub_o:
                _append_unique_gate(orig, g)
            for g in sub_c:
                _append_unique_gate(changed, g)
        return orig, changed

    if isinstance(raw_node, dict):
        for k in ("nameOfGate", "gate", "original", "originalGate", "origGate"):
            if k in raw_node and raw_node.get(k) is not None:
                sub_o, sub_c = _collect_gate_tokens(raw_node.get(k))
                for g in sub_o:
                    _append_unique_gate(orig, g)
                for g in sub_c:
                    _append_unique_gate(changed, g)

        for k in ("gateNo", "origGateNo", "originalGateNo", "name", "number"):
            tok = _clean_gate_token(raw_node.get(k))
            if tok:
                _append_unique_gate(orig, tok)
                break

        for k in ("changeNameOfGate", "changeGate", "changedGate", "change", "changed", "newGate"):
            if k in raw_node and raw_node.get(k) is not None:
                sub_o, sub_c = _collect_gate_tokens(raw_node.get(k))
                for g in sub_o:
                    _append_unique_gate(changed, g)
                for g in sub_c:
                    _append_unique_gate(changed, g)

        for k in ("changeGateNo", "changedGateNo", "newGateNo"):
            tok = _clean_gate_token(raw_node.get(k))
            if tok:
                _append_unique_gate(changed, tok)
                break

    return orig, changed


def extract_nrt_gate_display(matched_row: dict) -> str:
    """
    Resolve Narita gate display while prioritizing reassigned/changed gate (`BUG-017D`).
    Verified against Narita's official BFF JSON (`gate[].gateNo` + `gate[].changeGateNo`),
    nested `gate` objects, top-level `changeGateNo` / `changeGate`, and multi-entry arrays.
    Logic is kept 1-to-1 identical with JS `extractNaritaGateDisplay()`.
    """
    if not isinstance(matched_row, dict):
        return ""

    orig_gates = []
    changed_gates = []

    g_orig, g_chg = _collect_gate_tokens(matched_row.get("gate"))
    for g in g_orig:
        _append_unique_gate(orig_gates, g)
    for g in g_chg:
        _append_unique_gate(changed_gates, g)

    for k in ("gateNo", "origGateNo", "originalGateNo"):
        tok = _clean_gate_token(matched_row.get(k))
        if tok:
            _append_unique_gate(orig_gates, tok)
            break

    for k in ("changeGate", "changedGate", "changeNameOfGate"):
        if k in matched_row and matched_row.get(k) is not None:
            c_orig, c_chg = _collect_gate_tokens(matched_row.get(k))
            for g in c_orig:
                _append_unique_gate(changed_gates, g)
            for g in c_chg:
                _append_unique_gate(changed_gates, g)

    for k in ("changeGateNo", "changedGateNo", "newGateNo"):
        tok = _clean_gate_token(matched_row.get(k))
        if tok:
            if tok in changed_gates:
                changed_gates.remove(tok)
            changed_gates.append(tok)
            break

    if changed_gates:
        latest = changed_gates[-1]
        orig = orig_gates[0] if orig_gates else ""
        return f"{latest}（原 {orig}）" if orig and orig != latest else latest

    if len(orig_gates) >= 2:
        latest = orig_gates[-1]
        first = orig_gates[0]
        return f"{latest}（原 {first}）" if first != latest else latest

    return orig_gates[0] if orig_gates else ""


def _infer_cross_midnight_est_date(sched_date_iso: str, sched_clock: str, est_clock: str) -> str:
    """
    Narita's JSON provides `date`, `scheduledTime`, and `changeScheduledTime` (HH:MM).
    If a late-evening flight (scheduled >= 18:00) is delayed into early morning (00:00~05:59),
    advance `estDateIso` by +1 day so cross-midnight indicators render accurately.
    """
    if not sched_date_iso or not sched_clock or not est_clock or sched_clock == est_clock:
        return sched_date_iso
    try:
        sh = int(sched_clock.split(":")[0])
        eh = int(est_clock.split(":")[0])
        if sh >= 18 and eh <= 5:
            dt = datetime.strptime(sched_date_iso, "%Y-%m-%d") + timedelta(days=1)
            return dt.strftime("%Y-%m-%d")
    except Exception:
        pass
    return sched_date_iso


def parse_nrt_search_json(
    payload: dict,
    flight_code: str,
    direction: str,
    official_published_iso: str = None,
    synced_iso: str = None,
) -> dict:
    """
    Parse Narita `/api/bff/searchFlight/` JSON response and return a single Normalized Leg dict
    matching `flight_code` (e.g. `JX801` matches `JX0801`), or `None` if not found.
    """
    if not isinstance(payload, dict):
        return None
    flights_wrap = payload.get("flights")
    rows = flights_wrap.get("data") if isinstance(flights_wrap, dict) else None
    if not isinstance(rows, list) or not rows:
        return None

    target_norm = normalize_flight_code(flight_code)
    dir_upper = (direction or "D").strip().upper()
    synced_ts = synced_iso or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    matched_row = None
    for row in rows:
        if not isinstance(row, dict):
            continue
        row_code = normalize_flight_code(
            row.get("flightCode") or row.get("displayFlightCode") or ""
        )
        if row_code == target_norm:
            matched_row = row
            break
        # Also check codeShare list if operating carrier differs
        for cs in row.get("codeShare") or []:
            cs_code = normalize_flight_code(
                (cs.get("flightCode") if isinstance(cs, dict) else str(cs)) or ""
            )
            if cs_code == target_norm:
                matched_row = row
                break
        if matched_row:
            break

    if not matched_row:
        return None

    sched_date = (matched_row.get("date") or "").strip().replace("/", "-")
    sched_clock = extract_clock_hhmm(matched_row.get("scheduledTime") or "")
    changed_clock = extract_clock_hhmm(matched_row.get("changeScheduledTime") or "")
    est_clock = changed_clock or sched_clock
    est_date = _infer_cross_midnight_est_date(sched_date, sched_clock, est_clock)

    term_short = (
        matched_row.get("displayTerminal")
        or matched_row.get("terminalKey")
        or "T2"
    ).strip()
    if term_short == "T1":
        term_full = "成田 T1 第一航廈"
    elif term_short == "T2":
        term_full = "成田 T2 第二航廈"
    elif term_short == "T3":
        term_full = "成田 T3 第三航廈"
    else:
        term_full = f"成田 {term_short}"

    gate_val = extract_nrt_gate_display(matched_row)

    counter_or_lobby_val = ""
    c_wrap = matched_row.get("checkInCounterOrArrivalLobby")
    if isinstance(c_wrap, dict):
        # Prefer changed counter/lobby when reassigned, otherwise original
        changed_list = c_wrap.get("changeNameOfCheckInOrArrival")
        orig_list = c_wrap.get("nameOfCheckInOrArrival")
        active_list = (
            changed_list
            if isinstance(changed_list, list) and len(changed_list) > 0
            else orig_list
        )
        if isinstance(active_list, list) and active_list:
            names = [
                str(item.get("name") or "").strip()
                for item in active_list
                if isinstance(item, dict) and str(item.get("name") or "").strip()
            ]
            counter_or_lobby_val = "/".join(names)

    status_raw = ""
    st_obj = matched_row.get("status")
    if isinstance(st_obj, dict):
        status_raw = str(st_obj.get("status") or "").strip()

    return {
        "airportCode": "NRT",
        "airportName": "東京成田國際機場",
        "direction": dir_upper,
        "code": target_norm,
        "terminal": term_full,
        "terminalShort": term_short,
        "gate": gate_val,
        "counter": counter_or_lobby_val if dir_upper == "D" else "",
        "baggage": "",
        "lobby": counter_or_lobby_val if dir_upper == "A" else "",
        "schedDateIso": sched_date,
        "schedClock": sched_clock,
        "estDateIso": est_date,
        "estClock": est_clock,
        "statusRaw": status_raw,
        "aircraft": "",
        "officialPublishedAt": official_published_iso,
        "syncedAt": synced_ts,
        "sourceName": "東京成田機場官方即時航班 (NRT)",
    }


def _fetch_single_nrt_query(
    flight_code: str,
    direction: str,
    query_date_iso: str,
    locale: str = "zh-tw",
    timeout_sec: int = 20,
    retries: int = 3,
):
    params = urllib.parse.urlencode(
        {
            "locale": locale,
            "domInter": "I",
            "flightDepArr": (direction or "D").strip().upper(),
            "date": query_date_iso,
            "page": "0",
            "keyword": normalize_flight_code(flight_code),
        }
    )
    url = f"{NRT_SEARCH_API_URL}?{params}"
    headers = dict(DEFAULT_HEADERS)
    if (direction or "D").strip().upper() == "A":
        headers["Referer"] = "https://www.narita-airport.jp/zh-tc/flight/arr-search/"

    raw_bytes = None
    official_published_iso = None
    last_err = None

    for attempt in range(max(1, retries)):
        try:
            req = urllib.request.Request(url, headers=headers)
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
        raise RuntimeError(f"NRT FIDS fetch failed for {flight_code} ({query_date_iso}): {last_err}")

    synced_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    payload = json.loads(raw_bytes.decode("utf-8"))
    leg = parse_nrt_search_json(
        payload=payload,
        flight_code=flight_code,
        direction=direction,
        official_published_iso=official_published_iso,
        synced_iso=synced_iso,
    )
    return leg, official_published_iso, synced_iso


def fetch_nrt_flight_legs(
    queries: list,
    locale: str = "zh-tw",
    timeout_sec: int = 20,
    retries: int = 3,
) -> dict:
    """
    Fetch multiple flight legs from Narita Airport.
    During the target flight's [-1, +1] day window (or whenever the target date already carries
    live operational status/gate/counter), fetches the exact `targetDate`.
    Outside the target flight window (e.g., pre-trip testing), fetches today's JST live flight
    (`schedDateIso = today_jst`) so `?date=` simulation previews live Narita telemetry without
    contaminating real flight-date checks.
    """
    today_jst_date = datetime.now(JST).date()
    today_jst_iso = today_jst_date.strftime("%Y-%m-%d")
    synced_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    latest_pub_iso = None
    legs = {}

    for idx, q in enumerate(queries):
        norm_code = normalize_flight_code(q.get("flightCode", ""))
        direction = (q.get("direction") or "D").strip().upper()
        leg_key = q.get("key") or f"NRT:{direction}:{norm_code}"
        target_iso = (q.get("targetDate") or "").strip()

        in_live_window = False
        if target_iso:
            try:
                t_date = datetime.strptime(target_iso, "%Y-%m-%d").date()
                in_live_window = abs((t_date - today_jst_date).days) <= 1
            except Exception:
                in_live_window = False

        chosen_leg = None
        pub_iso = None

        if target_iso and in_live_window:
            chosen_leg, pub_iso, synced_iso = _fetch_single_nrt_query(
                flight_code=norm_code,
                direction=direction,
                query_date_iso=target_iso,
                locale=locale,
                timeout_sec=timeout_sec,
                retries=retries,
            )
        else:
            # Outside flight window: check today's live flight for ?date= preview sample
            chosen_leg, pub_iso, synced_iso = _fetch_single_nrt_query(
                flight_code=norm_code,
                direction=direction,
                query_date_iso=today_jst_iso,
                locale=locale,
                timeout_sec=timeout_sec,
                retries=retries,
            )
            if not chosen_leg and target_iso and target_iso != today_jst_iso:
                chosen_leg, pub_iso, synced_iso = _fetch_single_nrt_query(
                    flight_code=norm_code,
                    direction=direction,
                    query_date_iso=target_iso,
                    locale=locale,
                    timeout_sec=timeout_sec,
                    retries=retries,
                )

        if pub_iso:
            latest_pub_iso = pub_iso
        if chosen_leg:
            legs[leg_key] = chosen_leg

        if idx + 1 < len(queries):
            time.sleep(0.4)

    return {
        "airportCode": "NRT",
        "officialPublishedAt": latest_pub_iso,
        "syncedAt": synced_iso,
        "source": "東京成田國際機場官方即時航班資料 (narita-airport.jp)",
        "legs": legs,
    }
