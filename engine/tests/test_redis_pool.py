"""Redis connection pools are bounded (hosted free tiers cap client connections)."""

import redis

from app.config import load_config
from app.extensions import REDIS_POOL_TIMEOUT, redis_from_url


def test_pool_is_blocking_and_bounded():
    client = redis_from_url("redis://cache.internal:6379/0", 3, decode_responses=True)
    pool = client.connection_pool
    assert isinstance(pool, redis.BlockingConnectionPool)
    assert pool.max_connections == 3
    assert pool.timeout == REDIS_POOL_TIMEOUT
    # Pool options must not leak into the connection constructor (that broke every connect).
    connection = pool.make_connection()
    assert connection.host == "cache.internal"
    assert client.get_encoder().decode_responses is True


def test_full_pool_waits_briefly_then_fails_as_a_redis_error(monkeypatch):
    monkeypatch.setattr("app.extensions.REDIS_POOL_TIMEOUT", 0.05)
    pool = redis_from_url("redis://cache.internal:6379/0", 2).connection_pool
    monkeypatch.setattr(redis.Connection, "connect", lambda self: None)
    held = [pool.get_connection(), pool.get_connection()]
    try:
        pool.get_connection()
    except redis.ConnectionError:
        pass
    else:  # pragma: no cover
        raise AssertionError("a third connection was opened")
    finally:
        for connection in held:
            pool.release(connection)


def test_max_connections_setting():
    assert load_config({"APP_ENV": "development"})["REDIS_MAX_CONNECTIONS"] == 10
    cfg = load_config({"APP_ENV": "development", "REDIS_MAX_CONNECTIONS": "4"})
    assert cfg["REDIS_MAX_CONNECTIONS"] == 4
