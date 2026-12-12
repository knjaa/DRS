"""Login failure tracking and lockout (R6): 3 failures in 15 minutes lock the address for 15.

Every attempt ends with `record_failure` or `record_success`, each one atomic transaction over
the counter and the lock. Parallel attempts are therefore decided one after another: at most two
can fail before the lock, and whatever finishes after it is answered as locked, whether or not
its password was right. Parallel guessing reveals no more than guessing in sequence.

Functions return the remaining lock time in whole seconds, 0 when not locked. Redis errors
propagate so callers fail closed.
"""

from collections.abc import Callable

import redis
from redis.client import Pipeline

from .cache import LOGIN_FAIL_WINDOW, LOGIN_LOCK_TTL, LOGIN_MAX_FAILURES, keys


def lock_remaining(r: redis.Redis, email: str) -> int:
    milliseconds = r.pttl(keys.login_lock(email))
    if milliseconds == -2:  # no lock
        return 0
    if milliseconds == -1:  # a lock without expiry is never written; do not let it pass
        return LOGIN_LOCK_TTL
    return max(1, -(-milliseconds // 1000))  # round up: never invite a retry that is too early


def _decide(r: redis.Redis, email: str, update: Callable[[Pipeline], int]) -> int:
    """Run `update` unless the address is locked, retrying if another attempt interferes."""

    def transaction(pipe: Pipeline) -> int:
        remaining = lock_remaining(pipe, email)
        return remaining or update(pipe)

    return r.transaction(
        transaction,
        keys.login_lock(email),
        keys.login_failures(email),
        value_from_callable=True,
    )


def record_failure(r: redis.Redis, email: str) -> int:
    """Count a failed attempt; the third one locks the address."""
    failures = keys.login_failures(email)

    def update(pipe: Pipeline) -> int:
        count = int(pipe.get(failures) or 0) + 1
        pipe.multi()
        if count >= LOGIN_MAX_FAILURES:
            pipe.set(keys.login_lock(email), "1", ex=LOGIN_LOCK_TTL)
            pipe.delete(failures)
            return LOGIN_LOCK_TTL
        # The window starts at the first failure; later ones keep its expiry.
        pipe.set(failures, 0, ex=LOGIN_FAIL_WINDOW, nx=True)
        pipe.incr(failures)
        return 0

    return _decide(r, email, update)


def record_success(r: redis.Redis, email: str) -> int:
    """Forget earlier failures, unless the address was locked in the meantime."""

    def update(pipe: Pipeline) -> int:
        pipe.multi()
        pipe.delete(keys.login_failures(email))
        return 0

    return _decide(r, email, update)
