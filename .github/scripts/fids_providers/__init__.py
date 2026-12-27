"""
Modular International & Airport Flight Providers Package
========================================================
Priority Hierarchy:
  Tier 1 (International Global Providers — universal across any itinerary worldwide):
    1. `fr24_provider`        (Flightradar24 Official REST API / Open Cloud Feed)
    2. `flightaware_provider` (FlightAware Official AeroAPI v4)
    3. `adsb_global_provider` (Open Global ADS-B: adsb.lol + adsbdb + OpenSky)
  Tier 2 (Airport Official FIDS Providers — per-airport gate/counter/carousel enrichment & fallback):
    - `tpe_taoyuan` (Taiwan Taoyuan International Airport TPE)
    - `nrt_narita`  (Tokyo Narita International Airport NRT)
"""

from .fr24_provider import fetch_fr24_flights
from .flightaware_provider import fetch_flightaware_flights
from .adsb_global_provider import fetch_adsb_global_flights
from .tpe_taoyuan import fetch_tpe_flight_legs
from .nrt_narita import fetch_nrt_flight_legs

INTERNATIONAL_PROVIDER_ORDER = [
    ("FR24", fetch_fr24_flights),
    ("FLIGHTAWARE", fetch_flightaware_flights),
    ("ADSB_GLOBAL", fetch_adsb_global_flights),
]

AIRPORT_PROVIDER_FETCHERS = {
    "TPE": fetch_tpe_flight_legs,
    "NRT": fetch_nrt_flight_legs,
}

# Backward-compatible alias
PROVIDER_FETCHERS = AIRPORT_PROVIDER_FETCHERS

__all__ = [
    "INTERNATIONAL_PROVIDER_ORDER",
    "AIRPORT_PROVIDER_FETCHERS",
    "PROVIDER_FETCHERS",
    "fetch_fr24_flights",
    "fetch_flightaware_flights",
    "fetch_adsb_global_flights",
    "fetch_tpe_flight_legs",
    "fetch_nrt_flight_legs",
]
