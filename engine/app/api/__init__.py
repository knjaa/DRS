"""REST API blueprints. Add one module per resource (auth, users, locations, catches, ...)."""

from flask import Flask


def register_blueprints(app: Flask) -> None:
    from .health import bp as health_bp
    from .system import bp as system_bp

    app.register_blueprint(health_bp, url_prefix="/api")
    app.register_blueprint(system_bp, url_prefix="/api/system")
