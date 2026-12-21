"""REST API blueprints. Add one module per resource (auth, users, locations, catches, ...)."""

from flask import Flask


def register_blueprints(app: Flask) -> None:
    from .auth import bp as auth_bp
    from .comments import bp as comments_bp
    from .health import bp as health_bp
    from .locations import bp as locations_bp
    from .role_requests import bp as role_requests_bp
    from .subscriptions import bp as subscriptions_bp
    from .system import bp as system_bp
    from .uploads import bp as uploads_bp
    from .users import bp as users_bp

    app.register_blueprint(health_bp, url_prefix="/api")
    app.register_blueprint(uploads_bp)
    app.register_blueprint(locations_bp, url_prefix="/api/locations")
    app.register_blueprint(comments_bp, url_prefix="/api/locations")
    app.register_blueprint(subscriptions_bp, url_prefix="/api")
    app.register_blueprint(auth_bp, url_prefix="/api/auth")
    app.register_blueprint(users_bp, url_prefix="/api/users")
    app.register_blueprint(role_requests_bp, url_prefix="/api/role-requests")
    # Diagnostics are not part of the product API: off by default in production (D15).
    if app.config["SYSTEM_DIAGNOSTICS_ENABLED"]:
        app.register_blueprint(system_bp, url_prefix="/api/system")
