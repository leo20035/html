"""
Flightradar24 International Flight Provider (Standalone Module)
===============================================================
Tier-1 global flight status & live telemetry adapter.
Can be copied directly into any Python travel/aviation project without project-specific couplings.

Supported Modes (Sanctioned & Public Open Endpoints Only — No Anti-Bot Bypass):
1. Official Flightradar24 REST API (`https://fr24api.flightradar24.com/api/flight-summary/full`)
   when `FR24_API_TOKEN` environment variable is configured.
2. Open Flightradar24 Cloud Zone Feed (`https://data-cloud.flightradar24.com/zones/fcgi/feed.js`)
   keyless public JSON feed using dynamic route corridor bounds for any origin/destination pair worldwide.
"""

from datetime import datetime, timedelta, timezone
import json
import os
import re
import urllib.parse
import urllib.request

FR24_OFFICIAL_SUMMARY_URL = "https://fr24api.flightradar24.com/api/flight-summary/full"
FR24_PUBLIC_FEED_URL = "https://data-cloud.flightradar24.com/zones/fcgi/feed.js"

# Built-in coordinates & UTC offsets for major international airports (extensible via query dict)
AIRPORT_COORDS = {
    "TPE": (25.0777, 121.2328, 8, "桃園國際機場"),
    "TSA": (25.0694, 121.5525, 8, "台北松山機場"),
    "KHH": (22.5771, 120.3500, 8, "高雄小港機場"),
    "RMQ": (24.2647, 120.6206, 8, "台中國際機場"),
    "NRT": (35.7647, 140.3864, 9, "東京成田國際機場"),
    "HND": (35.5494, 139.7798, 9, "東京羽田國際機場"),
    "KIX": (34.4347, 135.2440, 9, "大阪關西國際機場"),
    "ITM": (34.7855, 135.4380, 9, "大阪伊丹機場"),
    "NGO": (34.8584, 136.8054, 9, "名古屋中部國際機場"),
    "FUK": (33.5859, 130.4510, 9, "福岡國際機場"),
    "CTS": (42.7752, 141.6923, 9, "札幌新千歲機場"),
    "OKA": (26.1958, 127.6458, 9, "沖繩那霸機場"),
    "SDJ": (38.1397, 140.9169, 9, "仙台國際機場"),
    "HKD": (41.7700, 140.8219, 9, "函館機場"),
    "KMJ": (32.8373, 130.8550, 9, "熊本機場"),
    "KOJ": (31.8034, 130.7194, 9, "鹿兒島機場"),
    "TAK": (34.2142, 134.0156, 9, "高松機場"),
    "OKJ": (34.7569, 133.8553, 9, "岡山機場"),
    "HIJ": (34.4361, 132.9194, 9, "廣島機場"),
    "KMQ": (36.3946, 136.4065, 9, "小松機場"),
    "ICN": (37.4602, 126.4407, 9, "首爾仁川國際機場"),
    "GMP": (37.5583, 126.7906, 9, "首爾金浦國際機場"),
    "PUS": (35.1796, 128.9382, 9, "釜山金海國際機場"),
    "CJU": (33.5113, 126.4930, 9, "濟州國際機場"),
    "HKG": (22.3080, 113.9185, 8, "香港國際機場"),
    "MFM": (22.1496, 113.5915, 8, "澳門國際機場"),
    "BKK": (13.6900, 100.7501, 7, "曼谷蘇凡納布機場"),
    "DMK": (13.9126, 100.6068, 7, "曼谷廊曼機場"),
    "CNX": (18.7668, 98.9626, 7, "清邁國際機場"),
    "SIN": (1.3644, 103.9915, 8, "新加坡樟宜機場"),
    "KUL": (2.7456, 101.7099, 8, "吉隆坡國際機場"),
    "SGN": (10.8188, 106.6519, 7, "胡志明市新山一機場"),
    "HAN": (21.2212, 105.8072, 7, "河內內排國際機場"),
    "DAD": (16.0439, 108.1994, 7, "峴港國際機場"),
    "MNL": (14.5086, 121.0194, 8, "馬尼拉國際機場"),
    "DPS": (-8.7482, 115.1672, 8, "峇里島伍拉賴機場"),
    "SYD": (-33.9399, 151.1753, 10, "雪梨國際機場"),
    "MEL": (-37.6690, 144.8410, 10, "墨爾本國際機場"),
    "LAX": (33.9416, -118.4085, -8, "洛杉磯國際機場"),
    "SFO": (37.6213, -122.3790, -8, "舊金山國際機場"),
    "SEA": (47.4502, -122.3088, -8, "西雅圖國際機場"),
    "JFK": (40.6413, -73.7781, -5, "紐約甘迺迪機場"),
    "YVR": (49.1967, -123.1815, -8, "溫哥華國際機場"),
    "LHR": (51.4700, -0.4543, 0, "倫敦希斯洛機場"),
    "CDG": (49.0097, 2.5479, 1, "巴黎戴高樂機場"),
    "FRA": (50.0379, 8.5622, 1, "法蘭克福國際機場"),
    "AMS": (52.3105, 4.7683, 1, "阿姆斯特丹史基浦機場"),
    "FCO": (41.8003, 12.2389, 1, "羅馬費烏米奇諾機場"),
    "VIE": (48.1103, 16.5697, 1, "維也納國際機場"),
    "PRG": (50.1008, 14.2600, 1, "布拉格瓦茨拉夫哈維爾機場"),
    "ZRH": (47.4647, 8.5492, 1, "蘇黎世國際機場"),
    "DXB": (25.2532, 55.3657, 4, "杜拜國際機場"),
    "IST": (41.2753, 28.7519, 3, "伊斯坦堡國際機場"),
}

DEFAULT_HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; UniversalTravelFlightTracker/2.0)",
    "Accept": "application/json",
}


def normalize_flight_code(raw_code: str) -> str:
    s = (raw_code or "").strip().upper().replace(" ", "")
    m = re.match(r"^([A-Z0-9]{2,3}?)0*(\d+[A-Z]?)$", s)
    return f"{m.group(1)}{m.group(2)}" if m else s


def _format_local_date_clock(iso_utc_str: str, utc_offset_hours: int) -> tuple:
    if not iso_utc_str:
        return "", ""
    try:
        dt = datetime.fromisoformat(iso_utc_str.replace("Z", "+00:00"))
        local_dt = dt.astimezone(timezone(timedelta(hours=utc_offset_hours)))
        return local_dt.strftime("%Y-%m-%d"), local_dt.strftime("%H:%M")
    except Exception:
        return "", ""


def _compute_corridor_bounds(flights: list) -> tuple:
    lats = []
    lngs = []
    for f in flights:
        dep_ap = (f.get("depAirport") or "").upper()
        arr_ap = (f.get("arrAirport") or "").upper()
        if f.get("depLat") is not None and f.get("depLng") is not None:
            lats.append(float(f["depLat"]))
            lngs.append(float(f["depLng"]))
        elif dep_ap in AIRPORT_COORDS:
            lats.append(AIRPORT_COORDS[dep_ap][0])
            lngs.append(AIRPORT_COORDS[dep_ap][1])

        if f.get("arrLat") is not None and f.get("arrLng") is not None:
            lats.append(float(f["arrLat"]))
            lngs.append(float(f["arrLng"]))
        elif arr_ap in AIRPORT_COORDS:
            lats.append(AIRPORT_COORDS[arr_ap][0])
            lngs.append(AIRPORT_COORDS[arr_ap][1])

    if not lats or not lngs:
        return (46.0, 10.0, 100.0, 150.0)

    north = min(85.0, round(max(lats) + 6.0, 2))
    south = max(-85.0, round(min(lats) - 6.0, 2))
    west = max(-179.9, round(min(lngs) - 6.0, 2))
    east = min(179.9, round(max(lngs) + 6.0, 2))
    return (north, south, west, east)


def _fetch_official_fr24_api(flights: list, api_token: str, timeout_sec: int = 15) -> dict:
    """Query Official Flightradar24 REST API when `FR24_API_TOKEN` is configured."""
    synced_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    out_flights = {}
    headers = {
        "Authorization": f"Bearer {api_token}",
        "Accept": "application/json",
        "Accept-Version": "v1",
        "User-Agent": DEFAULT_HEADERS["User-Agent"],
    }

    for f in flights:
        code = normalize_flight_code(f.get("flightCode", ""))
        target_date = (f.get("targetDate") or "").strip()
        if not code or not target_date:
            continue

        params = urllib.parse.urlencode(
            {
                "flights": code,
                "flight_datetime_from": f"{target_date}T00:00:00Z",
                "flight_datetime_to": f"{target_date}T23:59:59Z",
            }
        )
        req = urllib.request.Request(f"{FR24_OFFICIAL_SUMMARY_URL}?{params}", headers=headers)
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            payload = json.loads(resp.read().decode("utf-8"))

        rows = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(rows, list) or not rows:
            continue

        rec = rows[0]
        dep_ap = (rec.get("orig_iata") or f.get("depAirport") or "").upper()
        arr_ap = (rec.get("dest_iata") or f.get("arrAirport") or "").upper()
        dep_tz = AIRPORT_COORDS.get(dep_ap, (0, 0, 8, dep_ap))[2]
        arr_tz = AIRPORT_COORDS.get(arr_ap, (0, 0, 9, arr_ap))[2]
        dep_name = AIRPORT_COORDS.get(dep_ap, (0, 0, 8, dep_ap))[3]
        arr_name = AIRPORT_COORDS.get(arr_ap, (0, 0, 9, arr_ap))[3]

        dep_sched_d, dep_sched_t = _format_local_date_clock(
            rec.get("datetime_scheduled_takeoff") or rec.get("first_seen"), dep_tz
        )
        dep_act_d, dep_act_t = _format_local_date_clock(
            rec.get("datetime_takeoff") or rec.get("datetime_estimated_takeoff"), dep_tz
        )
        arr_sched_d, arr_sched_t = _format_local_date_clock(
            rec.get("datetime_scheduled_landed"), arr_tz
        )
        arr_act_d, arr_act_t = _format_local_date_clock(
            rec.get("datetime_landed") or rec.get("datetime_estimated_landed"), arr_tz
        )

        landed = bool(rec.get("datetime_landed") or rec.get("flight_ended"))
        departed = bool(rec.get("datetime_takeoff"))
        dep_status = "已起飛 DEPARTED" if departed else "準時 ON TIME"
        arr_status = "已抵達 ARRIVED" if landed else ("飛行中 IN FLIGHT" if departed else "")
        aircraft = str(rec.get("type") or "").strip()

        out_flights[code] = {
            "depLeg": {
                "airportCode": dep_ap,
                "airportName": dep_name,
                "direction": "D",
                "code": code,
                "terminal": "",
                "terminalShort": "",
                "gate": "",
                "counter": "",
                "baggage": "",
                "lobby": "",
                "schedDateIso": dep_sched_d or target_date,
                "schedClock": dep_sched_t,
                "estDateIso": dep_act_d or dep_sched_d or target_date,
                "estClock": dep_act_t or dep_sched_t,
                "statusRaw": dep_status,
                "aircraft": aircraft,
                "officialPublishedAt": synced_iso,
                "syncedAt": synced_iso,
                "sourceName": "Flightradar24 國際航空官方 API",
            },
            "arrLeg": {
                "airportCode": arr_ap,
                "airportName": arr_name,
                "direction": "A",
                "code": code,
                "terminal": "",
                "terminalShort": "",
                "gate": "",
                "counter": "",
                "baggage": "",
                "lobby": "",
                "schedDateIso": arr_sched_d or target_date,
                "schedClock": arr_sched_t,
                "estDateIso": arr_act_d or arr_sched_d or target_date,
                "estClock": arr_act_t or arr_sched_t,
                "statusRaw": arr_status,
                "aircraft": aircraft,
                "officialPublishedAt": synced_iso,
                "syncedAt": synced_iso,
                "sourceName": "Flightradar24 國際航空官方 API",
            },
            "telemetry": {
                "provider": "Flightradar24",
                "inAir": departed and not landed,
                "onGround": not departed or landed,
                "aircraft": aircraft,
                "registration": str(rec.get("reg") or "").strip(),
                "syncedAt": synced_iso,
            },
        }

    return {
        "provider": "FR24",
        "mode": "official_api",
        "ok": True,
        "syncedAt": synced_iso,
        "source": "Flightradar24 Official REST API",
        "flights": out_flights,
    }


def parse_fr24_public_feed_json(payload: dict, flights: list, synced_iso: str = None) -> dict:
    """
    Parse Flightradar24's open `data-cloud.flightradar24.com/zones/fcgi/feed.js` payload.
    Each live flight value is a 19-element array:
      [0]=hex, [1]=lat, [2]=lng, [3]=track, [4]=alt_ft, [5]=spd_kt, [8]=aircraft_type,
      [9]=reg, [10]=epoch_sec, [11]=orig_iata, [12]=dest_iata, [13]=iata_flight,
      [14]=on_ground(0/1), [16]=icao_callsign
    """
    synced_ts = synced_iso or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    matched = {}
    if not isinstance(payload, dict) or not flights:
        return matched

    by_iata = {}
    by_callsign = {}
    for f in flights:
        code = normalize_flight_code(f.get("flightCode", ""))
        cs = (f.get("icaoCallsign") or "").strip().upper()
        if code:
            by_iata[code] = f
        if cs:
            by_callsign[cs] = f

    for key, row in payload.items():
        if key in ("full_count", "version", "stats") or not isinstance(row, list) or len(row) < 15:
            continue
        row_iata = normalize_flight_code(str(row[13] or ""))
        row_cs = str(row[16] if len(row) > 16 else "").strip().upper()

        flight_spec = by_iata.get(row_iata) or by_callsign.get(row_cs)
        if not flight_spec:
            continue

        orig_iata = str(row[11] or "").strip().upper()
        dest_iata = str(row[12] or "").strip().upper()
        exp_dep = (flight_spec.get("depAirport") or "").strip().upper()
        exp_arr = (flight_spec.get("arrAirport") or "").strip().upper()
        if orig_iata and exp_dep and orig_iata != exp_dep:
            continue
        if dest_iata and exp_arr and dest_iata != exp_arr:
            continue

        lat = float(row[1]) if row[1] is not None else None
        lng = float(row[2]) if row[2] is not None else None
        alt_ft = float(row[4]) if row[4] is not None else 0.0
        spd_kt = float(row[5]) if row[5] is not None else 0.0
        on_ground = bool(int(row[14])) if row[14] is not None else False
        aircraft_type = str(row[8] or "").strip()
        reg = str(row[9] or "").strip()
        seen_epoch = int(row[10]) if row[10] else 0
        seen_iso = (
            datetime.fromtimestamp(seen_epoch, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            if seen_epoch > 0
            else synced_ts
        )

        f_code = normalize_flight_code(flight_spec.get("flightCode", ""))
        matched[f_code] = {
            "telemetry": {
                "provider": "Flightradar24",
                "fr24Id": str(key),
                "inAir": not on_ground,
                "onGround": on_ground,
                "lat": lat,
                "lng": lng,
                "altitudeM": round(alt_ft * 0.3048) if alt_ft > 0 else 0,
                "speedKmh": round(spd_kt * 1.852) if spd_kt > 0 else 0,
                "aircraft": aircraft_type,
                "registration": reg,
                "originIata": orig_iata or exp_dep,
                "destIata": dest_iata or exp_arr,
                "updatedAt": seen_iso,
                "syncedAt": synced_ts,
            }
        }

    return matched


def fetch_fr24_flights(flights: list, timeout_sec: int = 15) -> dict:
    """
    Fetch Flightradar24 international flight status & telemetry.
    Uses Official FR24 API if `FR24_API_TOKEN` is set; otherwise queries open FR24 cloud zone feed.
    """
    api_token = (os.environ.get("FR24_API_TOKEN") or "").strip()
    if api_token:
        return _fetch_official_fr24_api(flights, api_token, timeout_sec=timeout_sec)

    synced_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    north, south, west, east = _compute_corridor_bounds(flights)
    params = (
        f"bounds={north},{south},{west},{east}"
        "&faa=1&satellite=1&mlat=1&flarm=1&adsb=1&gnd=1&air=1"
        "&vehicles=0&estimated=1&maxage=14400&gliders=0&stats=0"
    )
    url = f"{FR24_PUBLIC_FEED_URL}?{params}"
    req = urllib.request.Request(url, headers=DEFAULT_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
        payload = json.loads(resp.read().decode("utf-8"))

    matched = parse_fr24_public_feed_json(payload, flights, synced_iso=synced_iso)
    return {
        "provider": "FR24",
        "mode": "public_feed",
        "ok": True,
        "syncedAt": synced_iso,
        "source": "Flightradar24 公開國際即時航跡 (data-cloud.flightradar24.com)",
        "flights": matched,
    }
