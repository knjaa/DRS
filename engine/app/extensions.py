"""Shared extension singletons, initialised in create_app()."""

import redis
from flask_jwt_extended import JWTManager
from flask_migrate import Migrate
from flask_socketio import SocketIO
from flask_sqlalchemy import SQLAlchemy

db = SQLAlchemy()
migrate = Migrate()
jwt = JWTManager()
# async_mode="threading" works with gunicorn's gthread worker + simple-websocket (decision D4).
socketio = SocketIO(async_mode="threading")

_redis: redis.Redis | None = None


# Seconds a caller waits for a free pooled connection before getting a ConnectionError.
REDIS_POOL_TIMEOUT = 2


def redis_from_url(url: str, max_connections: int, **kwargs) -> redis.Redis:
    """Redis client whose pool holds at most `max_connections`; callers wait when it is full."""
    # Redis.from_url() always builds a plain ConnectionPool (which raises when full), so the
    # blocking pool is created explicitly.
    pool = redis.BlockingConnectionPool.from_url(
        url, max_connections=max_connections, timeout=REDIS_POOL_TIMEOUT, **kwargs
    )
    return redis.Redis(connection_pool=pool)


def init_redis(
    url: str, client: redis.Redis | None = None, max_connections: int = 10
) -> redis.Redis:
    """Create the shared Redis client. Tests pass `client` (e.g. fakeredis) instead of a URL."""
    global _redis
    _redis = client or redis_from_url(url, max_connections, decode_responses=True, socket_timeout=2)
    return _redis


def get_redis() -> redis.Redis:
    if _redis is None:
        raise RuntimeError("Redis not initialised; call create_app() first")
    return _redis
