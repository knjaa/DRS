import fakeredis
import pytest

from app.services.circuit_breaker import CircuitBreaker, CircuitOpenError, State


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


def boom():
    raise TimeoutError("api down")


@pytest.fixture
def breaker():
    clock = Clock()
    cb = CircuitBreaker(fakeredis.FakeRedis(decode_responses=True), "test", 3, 60, clock)
    return cb, clock


def test_opens_after_threshold_and_rejects(breaker):
    cb, _ = breaker
    for _ in range(3):
        with pytest.raises(TimeoutError):
            cb.call(boom)
    assert cb.state is State.OPEN
    with pytest.raises(CircuitOpenError):
        cb.call(lambda: "never called")


def test_half_open_allows_single_trial_then_closes(breaker):
    cb, clock = breaker
    for _ in range(3):
        with pytest.raises(TimeoutError):
            cb.call(boom)
    clock.now += 61
    assert cb.state is State.HALF_OPEN
    assert cb.allow_request() is True
    assert cb.allow_request() is False  # only one trial at a time
    cb.record_success()
    assert cb.state is State.CLOSED


def test_failed_trial_reopens(breaker):
    cb, clock = breaker
    for _ in range(3):
        with pytest.raises(TimeoutError):
            cb.call(boom)
    clock.now += 61
    with pytest.raises(TimeoutError):
        cb.call(boom)
    assert cb.state is State.OPEN
