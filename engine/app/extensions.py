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


def init_redis(url: str, client: redis.Redis | None = None) -> redis.Redis:
    """Create the shared Redis client. Tests pass `client` (e.g. fakeredis) instead of a URL."""
    global _redis
    _redis = client or redis.Redis.from_url(url, decode_responses=True, socket_timeout=2)
    return _redis


def get_redis() -> redis.Redis:
    if _redis is None:
        raise RuntimeError("Redis not initialised; call create_app() first")
    return _redis
