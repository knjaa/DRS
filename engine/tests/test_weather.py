import fakeredis
import requests

from app.services import weather


def raw_response():
    return {
        "daily": {
            "time": ["2026-12-03", "2026-12-04"],
            "temperature_2m_max": [10, 12],
            "temperature_2m_min": [2, 4],
            "wind_speed_10m_max": [12, 20],
            "wind_direction_10m_dominant": [180, 200],
            "precipitation_sum": [0, 3.5],
        },
        "hourly": {
            "time": ["2026-12-03T00:00", "2026-12-03T12:00", "2026-12-04T00:00"],
            "pressure_msl": [1012, 1014, 1018],
        },
    }


def test_fetch_caches_and_falls_back_to_stale(monkeypatch):
    r = fakeredis.FakeRedis(decode_responses=True)
    monkeypatch.setattr(weather, "_request", lambda *a: raw_response())
    ok = weather.get_forecast(r, "http://x", 45.0, 20.0)
    assert ok["available"]
    assert not ok["stale"]
    assert ok["days"][1]["pressure_change"] == 5.0

    # Fresh entry expires, API goes down -> last known data is served as stale.
    r.delete(weather.keys.weather_fresh(45.0, 20.0))

    def down(*a):
        raise requests.Timeout()

    monkeypatch.setattr(weather, "_request", down)
    stale = weather.get_forecast(r, "http://x", 45.0, 20.0)
    assert stale["available"]
    assert stale["stale"]
    assert stale["note"]


def test_unavailable_without_cache(monkeypatch):
    r = fakeredis.FakeRedis(decode_responses=True)

    def down(*a):
        raise requests.ConnectionError()

    monkeypatch.setattr(weather, "_request", down)
    result = weather.get_forecast(r, "http://x", 1.0, 1.0)
    assert result == {
        "available": False,
        "stale": False,
        "note": "Forecast is currently unavailable.",
        "days": [],
    }
