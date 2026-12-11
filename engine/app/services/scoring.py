"""Fishing favourability score (0-100) for one forecast day.

Initial formula (the team should tune and defend it):

    score = 35 * pressure_factor + 25 * wind_factor + 25 * temperature_factor + 15 * rain_factor

* pressure_factor    1.0 when pressure is stable (|day-to-day change| <= 1 hPa), falling linearly
                     to 0 at >= 8 hPa change. Mean pressure 1010-1020 hPa adds no penalty;
                     outside that band the factor is multiplied by 0.8.
* wind_factor        1.0 for max wind 5-15 km/h (light ripple), 0.7 for calmer, linear down to 0
                     at >= 40 km/h.
* temperature_factor 1.0 when mean air temperature is 12-24 C, linear down to 0 at 0 C / 35 C.
* rain_factor        1.0 for <= 2 mm, linear down to 0 at >= 20 mm.

Categories: 0-39 unfavourable, 40-69 moderate, 70-100 favourable.
"""

from dataclasses import dataclass

WEIGHTS = {"pressure": 35, "wind": 25, "temperature": 25, "rain": 15}


@dataclass(frozen=True)
class DayWeather:
    date: str
    temp_min: float
    temp_max: float
    wind_speed_max: float  # km/h
    wind_direction: float  # degrees
    pressure_mean: float  # hPa
    pressure_change: float  # hPa vs previous day (0 for the first day)
    precipitation: float  # mm


def _linear(value: float, good: float, bad: float) -> float:
    """1.0 at `good`, 0.0 at `bad`, linear in between (works in either direction)."""
    if good == bad:
        return 1.0
    t = (value - good) / (bad - good)
    return max(0.0, min(1.0, 1.0 - t))


def pressure_factor(day: DayWeather) -> float:
    change = abs(day.pressure_change)
    factor = 1.0 if change <= 1 else _linear(change, 1, 8)
    if not 1010 <= day.pressure_mean <= 1020:
        factor *= 0.8
    return factor


def wind_factor(day: DayWeather) -> float:
    w = day.wind_speed_max
    if w < 5:
        return 0.7
    if w <= 15:
        return 1.0
    return _linear(w, 15, 40)


def temperature_factor(day: DayWeather) -> float:
    t = (day.temp_min + day.temp_max) / 2
    if 12 <= t <= 24:
        return 1.0
    if t < 12:
        return _linear(t, 12, 0)
    return _linear(t, 24, 35)


def rain_factor(day: DayWeather) -> float:
    return 1.0 if day.precipitation <= 2 else _linear(day.precipitation, 2, 20)


def category(score: int) -> str:
    if score >= 70:
        return "favourable"
    if score >= 40:
        return "moderate"
    return "unfavourable"


_RECOMMENDATIONS = {
    "favourable": "Great day for fishing - stable conditions, go early or at dusk.",
    "moderate": "Fishable, but expect slower bites; pick sheltered spots.",
    "unfavourable": "Poor conditions - consider another day.",
}


def score_day(day: DayWeather) -> dict:
    raw = (
        WEIGHTS["pressure"] * pressure_factor(day)
        + WEIGHTS["wind"] * wind_factor(day)
        + WEIGHTS["temperature"] * temperature_factor(day)
        + WEIGHTS["rain"] * rain_factor(day)
    )
    score = round(raw)
    cat = category(score)
    return {
        "date": day.date,
        "score": score,
        "category": cat,
        "recommendation": _RECOMMENDATIONS[cat],
    }
