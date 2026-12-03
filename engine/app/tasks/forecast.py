from ..services.scoring import DayWeather, score_day


def score_forecast(days: list[dict]) -> list[dict]:
    """Compute the favourability score for each forecast day (runs in the worker process)."""
    return [score_day(DayWeather(**d)) for d in days]
