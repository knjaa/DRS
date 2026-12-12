"""Engine application factory."""

import logging
from collections.abc import Mapping
from typing import Any

import redis
from flask import Flask
from flask_cors import CORS

from .config import load_config
from .extensions import db, get_redis, init_redis, jwt, migrate, socketio

log = logging.getLogger(__name__)


def create_app(
    config: Mapping[str, Any] | None = None, *, redis_client: redis.Redis | None = None
) -> Flask:
    """Build the Engine. `config` defaults to `load_config()` (environment variables).

    The schema is never created here: migrations run as a separate one-time step
    (`flask --app wsgi schema upgrade`, the `migrate` service in Docker Compose; decision D11).
    """
    settings = load_config() if config is None else dict(config)
    app = Flask(__name__)
    app.config.from_mapping(settings)

    from .services.schema import MIGRATIONS_DIR

    CORS(
        app,
        resources={r"/api/*": {"origins": app.config["CORS_ORIGINS"]}},
        expose_headers=["Retry-After"],  # otherwise hidden from the cross-origin client
    )
    db.init_app(app)
    migrate.init_app(app, db, directory=str(MIGRATIONS_DIR))
    jwt.init_app(app)
    init_redis(
        app.config["REDIS_URL"],
        client=redis_client,
        max_connections=app.config.get("REDIS_MAX_CONNECTIONS", 10),
    )
    socketio.init_app(
        app,
        message_queue=app.config["SOCKETIO_MESSAGE_QUEUE"],
        cors_allowed_origins=app.config["CORS_ORIGINS"],
    )

    @jwt.token_in_blocklist_loader
    def _token_revoked(_header, payload) -> bool:
        from .services.auth import is_token_revoked

        try:
            return is_token_revoked(get_redis(), payload["jti"])
        except redis.RedisError:
            log.warning("JWT blocklist unavailable; rejecting token (fail closed)")
            return True

    from . import (
        models,  # noqa: F401  (register tables)
        realtime,  # noqa: F401  (register socket handlers)
    )
    from .api import register_blueprints
    from .api.common import register_jwt_error_handlers
    from .cli import register_cli

    register_jwt_error_handlers(jwt)
    register_blueprints(app)
    register_cli(app)
    return app
