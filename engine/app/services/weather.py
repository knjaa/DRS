"""Open-Meteo client with timeout, Redis cache, circuit breaker and stale fallback.

Returned envelope (always; never raises because the weather API is down):
    {"available": bool, "stale": bool, "note": str | None, "days": [DayWeather as dict]}
"""

import json
from dataclasses import asdict
from statistics import mean

import redis
import requests

from .cache import WEATHER_FRESH_TTL, WEATHER_LAST_KNOWN_TTL, keys
from .circuit_breaker import CircuitBreaker, CircuitOpenError
from .scoring import DayWeather

FORECAST_DAYS = 5


def _request(api_url: str, lat: float, lon: float, timeout: float) -> dict:
    params = {
        "latitude": lat,
        "longitude": lon,
        "daily": "temperature_2m_max,temperature_2m_min,wind_speed_10m_max,"
        "wind_direction_10m_dominant,precipitation_sum",
        "hourly": "pressure_msl",
        "forecast_days": FORECAST_DAYS,
        "timezone": "auto",
    }
    resp = requests.get(api_url, params=params, timeout=timeout)
    resp.raise_for_status()
    return resp.json()


def to_days(raw: dict) -> list[DayWeather]:
    daily, hourly = raw["daily"], raw["hourly"]
    pressures: dict[str, list[float]] = {}
    for ts, p in zip(hourly["time"], hourly["pressure_msl"], strict=False):
        if p is not None:
            pressures.setdefault(ts[:10], []).append(p)
    days, prev = [], None
    for i, date in enumerate(daily["time"]):
        p_mean = mean(pressures.get(date, [1013.0]))
        days.append(
            DayWeather(
                date=date,
                temp_min=daily["temperature_2m_min"][i],
                temp_max=daily["temperature_2m_max"][i],
                wind_speed_max=daily["wind_speed_10m_max"][i],
                wind_direction=daily["wind_direction_10m_dominant"][i],
                pressure_mean=round(p_mean, 1),
                pressure_change=0.0 if prev is None else round(p_mean - prev, 1),
                precipitation=daily["precipitation_sum"][i] or 0.0,
            )
        )
        prev = p_mean
    return days


def get_forecast(r: redis.Redis, api_url: str, lat: float, lon: float, timeout: float = 5) -> dict:
    fresh_key, last_key = keys.weather_fresh(lat, lon), keys.weather_last_known(lat, lon)
    cached = r.get(fresh_key)
    if cached:
        return {"available": True, "stale": False, "note": None, "days": json.loads(cached)}

    breaker = CircuitBreaker(r, "weather")
    try:
        raw = breaker.call(_request, api_url, lat, lon, timeout)
        days = [asdict(d) for d in to_days(raw)]
        payload = json.dumps(days)
        r.set(fresh_key, payload, ex=WEATHER_FRESH_TTL)
        r.set(last_key, payload, ex=WEATHER_LAST_KNOWN_TTL)
        return {"available": True, "stale": False, "note": None, "days": days}
    except (CircuitOpenError, requests.RequestException, KeyError, ValueError):
        last = r.get(last_key)
        if last:
            return {
                "available": True,
                "stale": True,
                "note": (
                    "Weather service unavailable - showing last known data, it may be outdated."
                ),
                "days": json.loads(last),
            }
        return {
            "available": False,
            "stale": False,
            "note": "Forecast is currently unavailable.",
            "days": [],
        }
