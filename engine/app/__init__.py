"""Engine application factory."""

from flask import Flask
from flask_cors import CORS

from .config import Config
from .extensions import db, get_redis, init_redis, jwt, socketio


def create_app(config_object: type = Config, *, create_schema: bool = True) -> Flask:
    app = Flask(__name__)
    app.config.from_object(config_object)

    CORS(app, resources={r"/api/*": {"origins": app.config["CORS_ORIGINS"]}})
    db.init_app(app)
    jwt.init_app(app)
    init_redis(app.config["REDIS_URL"])
    # Redis message queue lets the worker and other Engine replicas emit to our clients (D6).
    socketio.init_app(
        app,
        message_queue=app.config["REDIS_URL"],
        cors_allowed_origins=app.config["CORS_ORIGINS"],
    )

    @jwt.token_in_blocklist_loader
    def _token_revoked(_header, payload) -> bool:
        from .services.cache import keys

        return get_redis().exists(keys.jwt_blocklist(payload["jti"])) == 1

    from . import (
        models,  # noqa: F401  (register tables)
        realtime,  # noqa: F401  (register socket handlers)
    )
    from .api import register_blueprints

    register_blueprints(app)

    if create_schema:
        with app.app_context():
            # D11: create tables on startup until Flask-Migrate is introduced.
            try:
                db.create_all()
            except Exception as exc:  # DB not reachable yet: /api/health will report it
                app.logger.warning("create_all skipped: %s", exc)

    return app
