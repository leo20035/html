"""
Modular Airport FIDS Providers Package
======================================
Each airport provider is decoupled in its own module and outputs a unified
Normalized Airport Leg Schema dict so providers can be reused across projects
or extended with new airports (e.g., HND, KIX, FUK, OKA, CTS).
"""

from .tpe_taoyuan import fetch_tpe_flight_legs
from .nrt_narita import fetch_nrt_flight_legs

PROVIDER_FETCHERS = {
    "TPE": fetch_tpe_flight_legs,
    "NRT": fetch_nrt_flight_legs,
}

__all__ = [
    "PROVIDER_FETCHERS",
    "fetch_tpe_flight_legs",
    "fetch_nrt_flight_legs",
]
