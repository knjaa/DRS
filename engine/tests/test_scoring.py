from app.services.scoring import DayWeather, category, score_day


def day(**overrides):
    base = {
        "date": "2026-12-03",
        "temp_min": 14,
        "temp_max": 20,
        "wind_speed_max": 10,
        "wind_direction": 180,
        "pressure_mean": 1015,
        "pressure_change": 0.5,
        "precipitation": 0,
    }
    base.update(overrides)
    return DayWeather(**base)


def test_ideal_day_scores_100():
    result = score_day(day())
    assert result["score"] == 100
    assert result["category"] == "favourable"


def test_stormy_day_is_unfavourable():
    result = score_day(
        day(wind_speed_max=45, pressure_change=-10, precipitation=25, temp_max=3, temp_min=-1)
    )
    assert result["score"] < 40
    assert result["category"] == "unfavourable"


def test_category_boundaries():
    assert category(39) == "unfavourable"
    assert category(40) == "moderate"
    assert category(69) == "moderate"
    assert category(70) == "favourable"
