"""Minimal circuit breaker whose state lives in Redis, so all Engine replicas share it.

CLOSED    -> calls pass through; consecutive failures are counted.
OPEN      -> after `failure_threshold` failures; calls are rejected for `reset_timeout` seconds.
HALF_OPEN -> after the timeout exactly one trial call is allowed; success closes the breaker,
             failure re-opens it.
"""

import time
from collections.abc import Callable
from enum import Enum
from typing import Any

import redis


class State(str, Enum):
    CLOSED = "closed"
    OPEN = "open"
    HALF_OPEN = "half_open"


class CircuitOpenError(RuntimeError):
    pass


class CircuitBreaker:
    def __init__(
        self,
        r: redis.Redis,
        name: str,
        failure_threshold: int = 3,
        reset_timeout: int = 60,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.r = r
        self.failure_threshold = failure_threshold
        self.reset_timeout = reset_timeout
        self.clock = clock
        self._failures = f"cb:{name}:failures"
        self._opened_at = f"cb:{name}:opened_at"
        self._trial = f"cb:{name}:trial"

    @property
    def state(self) -> State:
        opened_at = self.r.get(self._opened_at)
        if opened_at is None:
            return State.CLOSED
        if self.clock() - float(opened_at) >= self.reset_timeout:
            return State.HALF_OPEN
        return State.OPEN

    def allow_request(self) -> bool:
        state = self.state
        if state is State.CLOSED:
            return True
        if state is State.OPEN:
            return False
        # HALF_OPEN: only the first caller gets the trial slot.
        return bool(self.r.set(self._trial, "1", nx=True, ex=self.reset_timeout))

    def record_success(self) -> None:
        self.r.delete(self._failures, self._opened_at, self._trial)

    def record_failure(self) -> None:
        was_half_open = self.state is State.HALF_OPEN
        failures = self.r.incr(self._failures)
        if was_half_open or failures >= self.failure_threshold:
            self.r.set(self._opened_at, self.clock())
            self.r.delete(self._trial)

    def call(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        if not self.allow_request():
            raise CircuitOpenError("circuit is open")
        try:
            result = fn(*args, **kwargs)
        except Exception:
            self.record_failure()
            raise
        self.record_success()
        return result
