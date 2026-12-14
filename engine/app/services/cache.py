"""Central registry of Redis key names, TTLs and invalidation rules.

Every Redis key the Engine uses is defined here so TTLs and invalidation are explained in one
place (see docs/architecture.md section 2 and 3.7).
"""

import contextlib
import json
from collections.abc import Callable
from typing import Any

import redis

# TTLs in seconds
LOGIN_FAIL_WINDOW = 15 * 60
LOGIN_LOCK_TTL = 15 * 60
LOGIN_MAX_FAILURES = 3
WEATHER_FRESH_TTL = 30 * 60
WEATHER_LAST_KNOWN_TTL = 7 * 24 * 60 * 60
POPULAR_LOCATIONS_TTL = 10 * 60
TOP_AUTHORS_TTL = 10 * 60
# Socket.IO sessions per user; refreshed on every connect, so entries of crashed replicas expire.
USER_SOCKETS_TTL = 24 * 60 * 60
# Diagnostics: at most this many ping jobs per window, across all clients and replicas.
SYSTEM_PING_LIMIT = 30
SYSTEM_PING_WINDOW = 60
# E-mail jobs contain private text. Restrict queue time and terminal inspection windows.
EMAIL_QUEUE_TTL = 15 * 60
EMAIL_RESULT_TTL = 5 * 60
EMAIL_FAILURE_TTL = 15 * 60


class keys:  # noqa: N801  (namespace, used as keys.xxx())
    @staticmethod
    def login_failures(email: str) -> str:
        return f"auth:fail:{email.strip().lower()}"

    @staticmethod
    def login_lock(email: str) -> str:
        return f"auth:lock:{email.strip().lower()}"

    @staticmethod
    def jwt_blocklist(jti: str) -> str:
        return f"jwt:blocklist:{jti}"

    @staticmethod
    def weather_fresh(lat: float, lon: float) -> str:
        return f"wx:{lat:.2f}:{lon:.2f}"

    @staticmethod
    def weather_last_known(lat: float, lon: float) -> str:
        return f"wx:last:{lat:.2f}:{lon:.2f}"

    @staticmethod
    def user_sockets(user_id: int) -> str:
        """Socket.IO sids of one user on any Engine replica (for forced re-authorisation)."""
        return f"ws:user:{user_id}:sids"

    @staticmethod
    def rate_limit(name: str) -> str:
        return f"ratelimit:{name}"

    POPULAR_LOCATIONS = "cache:locations:popular"
    TOP_AUTHORS = "cache:authors:top"


def get_or_set_json(r: redis.Redis, key: str, ttl: int, producer: Callable[[], Any]) -> Any:
    """Read-through cache. Redis errors degrade to calling the producer (cache miss)."""
    try:
        cached = r.get(key)
        if cached is not None:
            return json.loads(cached)
    except redis.RedisError:
        return producer()
    value = producer()
    with contextlib.suppress(redis.RedisError):
        r.set(key, json.dumps(value, default=str), ex=ttl)
    return value


def hit_rate_limit(r: redis.Redis, name: str, limit: int, window: int) -> bool:
    """Fixed-window counter shared by all replicas. Returns True while the call is allowed.

    Redis errors propagate so callers can fail closed.
    """
    key = keys.rate_limit(name)
    count = r.incr(key)
    if count == 1:
        r.expire(key, window)
    return count <= limit


# Invalidation strategy: TTL on every key + explicit delete on writes that affect the result.
def invalidate_on_location_change(r: redis.Redis) -> None:
    r.delete(keys.POPULAR_LOCATIONS, keys.TOP_AUTHORS)


def invalidate_on_rating_change(r: redis.Redis) -> None:
    r.delete(keys.POPULAR_LOCATIONS, keys.TOP_AUTHORS)


def invalidate_on_favorite_change(r: redis.Redis) -> None:
    r.delete(keys.POPULAR_LOCATIONS)
