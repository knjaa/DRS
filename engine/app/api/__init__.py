"""REST API blueprints. Add one module per resource (auth, users, locations, catches, ...)."""

from flask import Flask


def register_blueprints(app: Flask) -> None:
    from .health import bp as health_bp
    from .system import bp as system_bp

    app.register_blueprint(health_bp, url_prefix="/api")
    # Diagnostics are not part of the product API: off by default in production (D15).
    if app.config["SYSTEM_DIAGNOSTICS_ENABLED"]:
        app.register_blueprint(system_bp, url_prefix="/api/system")
