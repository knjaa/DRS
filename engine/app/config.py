"""Configuration loaded from environment variables, per environment.

`APP_ENV` selects one of:

* ``development`` - local work and the Docker Compose stack; convenient fallbacks for every
  setting, diagnostics endpoints enabled.
* ``testing``     - pytest; fixed fake secrets, no Socket.IO message queue, and the database from
  ``TEST_DATABASE_URL`` only (a disposable PostgreSQL test database; ``DATABASE_URL`` is
  ignored, so tests can never fall back to a development or production database).
* ``production``  - every secret and connection URL must be set explicitly and pass validation;
  debug mode and diagnostics endpoints are off.

When `APP_ENV` is missing the Engine assumes ``production``: a deployment that forgets to set it
fails closed (start-up stops on missing secrets) instead of running with development fallbacks.

PostgreSQL is the only supported database in every environment; SQLite is rejected.

Validation errors name the offending variables but never echo their values, so secrets and
connection credentials cannot leak into logs.
"""

import os
import re
from collections.abc import Mapping
from datetime import timedelta
from typing import Any
from urllib.parse import urlsplit

from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError

ENVIRONMENTS = ("development", "testing", "production")
DEFAULT_ENVIRONMENT = "production"

# Fixed by the API contract (D7; `expires_in` is the constant 3600), so not configurable.
ACCESS_TOKEN_LIFETIME = timedelta(minutes=60)
MIN_SECRET_LENGTH = 32
# Substrings that mark a value as a template placeholder or a well-known weak secret.
_PLACEHOLDER_MARKERS = ("change-me", "changeme", "change_me", "dev-only", "placeholder", "example")
_TRUE = {"1", "true", "yes", "on"}
_FALSE = {"0", "false", "no", "off", ""}
_LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
STORAGE_BACKENDS = ("local", "cloudinary")
EMAIL_BACKENDS = ("smtp", "brevo")
_CLOUD_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}")
_EMAIL_ADDRESS = re.compile(r"[^@\s<>\"]+@[^@\s<>\"]+\.[A-Za-z]{2,}")

_DEV_DEFAULTS = {
    "SECRET_KEY": "dev-only-change-me",
    "JWT_SECRET_KEY": "dev-only-change-me-jwt",
    "DATABASE_URL": "postgresql+psycopg://drs:drs@localhost:5432/drs",
    "REDIS_URL": "redis://localhost:6379/0",
    "CORS_ORIGINS": "http://localhost:5173",
}
_TEST_DEFAULTS = {
    "SECRET_KEY": "testing-secret-key-not-for-real-use-000000",
    "JWT_SECRET_KEY": "testing-jwt-secret-key-not-for-real-use-00",
    "REDIS_URL": "redis://localhost:6379/15",
    "CORS_ORIGINS": "http://localhost:5173",
}


class ConfigError(RuntimeError):
    """Invalid configuration. The message lists variable names only, never their values."""


def load_config(environ: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Build and validate the Flask config mapping from `environ` (defaults to os.environ)."""
    env = os.environ if environ is None else environ
    app_env = env.get("APP_ENV", DEFAULT_ENVIRONMENT).strip().lower()
    if app_env not in ENVIRONMENTS:
        raise ConfigError(f"APP_ENV must be one of: {', '.join(ENVIRONMENTS)}")

    production = app_env == "production"
    testing = app_env == "testing"
    defaults = _TEST_DEFAULTS if testing else _DEV_DEFAULTS
    errors: list[str] = []

    def required(name: str) -> str:
        value = env.get(name, "").strip()
        if value:
            return value
        if production:
            errors.append(f"{name} is required in production")
            return ""
        return defaults[name]

    def optional(name: str, default: str) -> str:
        return env.get(name, default).strip()

    def number(name: str, default: str, cast: type, minimum: float) -> Any:
        raw = optional(name, default)
        try:
            value = cast(raw)
        except ValueError:
            errors.append(f"{name} must be a {cast.__name__}")
            return cast(default)
        if value < minimum:
            errors.append(f"{name} must be at least {minimum}")
        return value

    def flag(name: str, default: bool) -> bool:
        raw = env.get(name)
        if raw is None:
            return default
        raw = raw.strip().lower()
        if raw in _TRUE:
            return True
        if raw in _FALSE:
            return False
        errors.append(f"{name} must be true or false")
        return default

    secret_key = required("SECRET_KEY")
    jwt_secret_key = required("JWT_SECRET_KEY")
    if testing:
        database_var = "TEST_DATABASE_URL"
        database_url = env.get(database_var, "").strip()
        if not database_url:
            errors.append(
                "TEST_DATABASE_URL is required when APP_ENV=testing "
                "(a disposable PostgreSQL test database; DATABASE_URL is never used for tests)"
            )
    else:
        database_var = "DATABASE_URL"
        database_url = required(database_var)
    redis_url = required("REDIS_URL")
    cors_origins = [o.strip() for o in required("CORS_ORIGINS").split(",") if o.strip()]

    if production:
        _check_secret("SECRET_KEY", secret_key, errors)
        _check_secret("JWT_SECRET_KEY", jwt_secret_key, errors)
        if secret_key and secret_key == jwt_secret_key:
            errors.append("SECRET_KEY and JWT_SECRET_KEY must be different")
        if flag("FLASK_DEBUG", False):
            errors.append("FLASK_DEBUG must not be enabled in production")
    # Older .env files set this. Refuse another value instead of silently ignoring it.
    if optional("JWT_ACCESS_MINUTES", "60") != "60":
        errors.append("JWT_ACCESS_MINUTES is fixed at 60 by the API contract; remove the variable")
    _check_database_url(database_var, database_url, errors, production=production)
    _check_redis_url(redis_url, errors)
    _check_cors_origins(cors_origins, errors, production=production)

    settings: dict[str, Any] = {
        "APP_ENV": app_env,
        "DEBUG": app_env == "development",
        "TESTING": testing,
        "SECRET_KEY": secret_key,
        "JWT_SECRET_KEY": jwt_secret_key,
        "JWT_ACCESS_TOKEN_EXPIRES": ACCESS_TOKEN_LIFETIME,
        "SQLALCHEMY_DATABASE_URI": database_url,
        "SQLALCHEMY_ENGINE_OPTIONS": {} if testing else {"pool_pre_ping": True},
        "REDIS_URL": redis_url,
        # Upper bound per Redis connection pool (Engine cache/auth pool, RQ producer pool). Hosted
        # free tiers cap total client connections, so a full pool makes callers wait briefly
        # instead of opening more connections.
        "REDIS_MAX_CONNECTIONS": number("REDIS_MAX_CONNECTIONS", "10", int, 2),
        # Redis pub/sub lets the worker and other Engine replicas emit to our clients (D6).
        # Unit tests run a single in-process server, so they need no message queue.
        "SOCKETIO_MESSAGE_QUEUE": None if testing else redis_url,
        "CORS_ORIGINS": cors_origins,
        # /api/system/* diagnostics: on by default except in production (explicit opt-in only).
        "SYSTEM_DIAGNOSTICS_ENABLED": flag("SYSTEM_DIAGNOSTICS", not production),
        "WEATHER_API_URL": optional("WEATHER_API_URL", "https://api.open-meteo.com/v1/forecast"),
        "WEATHER_TIMEOUT_SECONDS": number("WEATHER_TIMEOUT_SECONDS", "5", float, 0.1),
        "SMTP_HOST": optional("SMTP_HOST", "localhost"),
        "SMTP_PORT": number("SMTP_PORT", "1025", int, 1),
        "SMTP_USER": optional("SMTP_USER", ""),
        "SMTP_PASSWORD": optional("SMTP_PASSWORD", ""),
        "SMTP_USE_TLS": flag("SMTP_USE_TLS", False),
        "MAIL_FROM": optional("MAIL_FROM", "no-reply@drs.local"),
        "UPLOAD_DIR": optional("UPLOAD_DIR", "/data/uploads"),
        "REPORT_DIR": optional("REPORT_DIR", "/data/reports"),
        "MAX_IMAGE_BYTES": number("MAX_IMAGE_BYTES", str(5 * 1024 * 1024), int, 1),
    }
    settings.update(_provider_settings(env, errors))

    if errors:
        details = "\n".join(f"  - {e}" for e in errors)
        raise ConfigError(f"Invalid configuration for APP_ENV={app_env}:\n{details}")
    return settings


def _provider_settings(env: Mapping[str, str], errors: list[str]) -> dict[str, Any]:
    """Image storage and e-mail providers (deployment-render.md). Both default to the local
    implementations, so a deployment keeps working until it opts in with STORAGE_BACKEND /
    EMAIL_BACKEND; a provider's credentials are required only once it is selected."""

    def get(name: str, default: str = "") -> str:
        return env.get(name, default).strip()

    def choice(name: str, default: str, allowed: tuple[str, ...]) -> str:
        value = get(name, default).lower() or default
        if value not in allowed:
            errors.append(f"{name} must be one of: {', '.join(allowed)}")
            return default
        return value

    def credential(name: str, backend: str) -> str:
        value = get(name)
        if not value:
            errors.append(f"{name} is required when {backend} is selected")
        elif any(c.isspace() for c in value) or any(
            marker in value.lower() for marker in _PLACEHOLDER_MARKERS
        ):
            errors.append(f"{name} looks like a placeholder or is malformed")
        return value

    storage = choice("STORAGE_BACKEND", "local", STORAGE_BACKENDS)
    settings: dict[str, Any] = {
        "STORAGE_BACKEND": storage,
        "CLOUDINARY_CLOUD_NAME": "",
        "CLOUDINARY_API_KEY": "",
        "CLOUDINARY_API_SECRET": "",
    }
    if storage == "cloudinary":
        backend = "STORAGE_BACKEND=cloudinary"
        cloud_name = credential("CLOUDINARY_CLOUD_NAME", backend)
        if cloud_name and not _CLOUD_NAME.fullmatch(cloud_name):
            errors.append("CLOUDINARY_CLOUD_NAME may contain only letters, digits, '_' and '-'")
        settings.update(
            CLOUDINARY_CLOUD_NAME=cloud_name,
            CLOUDINARY_API_KEY=credential("CLOUDINARY_API_KEY", backend),
            CLOUDINARY_API_SECRET=credential("CLOUDINARY_API_SECRET", backend),
        )

    email = choice("EMAIL_BACKEND", "smtp", EMAIL_BACKENDS)
    settings.update(
        EMAIL_BACKEND=email,
        BREVO_API_KEY="",
        BREVO_SENDER_EMAIL="",
        BREVO_SENDER_NAME=get("BREVO_SENDER_NAME", "DRS") or "DRS",
    )
    if email == "brevo":
        backend = "EMAIL_BACKEND=brevo"
        sender = get("BREVO_SENDER_EMAIL")
        if not sender:
            errors.append(f"BREVO_SENDER_EMAIL is required when {backend} is selected")
        elif not _EMAIL_ADDRESS.fullmatch(sender):
            errors.append("BREVO_SENDER_EMAIL must be an e-mail address")
        settings.update(
            BREVO_API_KEY=credential("BREVO_API_KEY", backend), BREVO_SENDER_EMAIL=sender
        )
    return settings


def _check_secret(name: str, value: str, errors: list[str]) -> None:
    if not value:
        return  # already reported as missing
    lowered = value.lower()
    if len(value) < MIN_SECRET_LENGTH:
        errors.append(f"{name} must be at least {MIN_SECRET_LENGTH} characters")
    elif any(marker in lowered for marker in _PLACEHOLDER_MARKERS):
        errors.append(f"{name} looks like a placeholder; generate a random value")
    elif len(set(value)) < 10:
        errors.append(f"{name} is too predictable; generate a random value")


def _check_database_url(name: str, value: str, errors: list[str], *, production: bool) -> None:
    if not value:
        return
    try:
        url = make_url(value)
    except ArgumentError:
        errors.append(f"{name} is not a valid database URL")
        return
    if url.get_backend_name() == "sqlite":
        # The project specification forbids SQLite, in tests as everywhere else.
        errors.append(f"{name} must point to PostgreSQL (SQLite is not allowed)")
        return
    if url.get_backend_name() != "postgresql":
        errors.append(f"{name} must use the postgresql+psycopg driver")
    if production:
        if not url.host or not url.database:
            errors.append(f"{name} must include a host and a database name")
        if url.password and any(m in url.password.lower() for m in _PLACEHOLDER_MARKERS):
            errors.append(f"{name} uses a placeholder password")


def _check_redis_url(value: str, errors: list[str]) -> None:
    if not value:
        return
    parts = urlsplit(value)
    if parts.scheme not in ("redis", "rediss") or not parts.hostname:
        errors.append("REDIS_URL must be a redis:// or rediss:// URL with a host")


def _check_cors_origins(origins: list[str], errors: list[str], *, production: bool) -> None:
    if production and not origins:
        return  # reported as missing
    for origin in origins:
        if origin == "*":
            errors.append("CORS_ORIGINS must list explicit origins, not '*'")
            continue
        parts = urlsplit(origin)
        if (
            parts.scheme not in ("http", "https")
            or not parts.hostname
            or parts.path
            or parts.query
            or parts.fragment
        ):
            errors.append(
                "CORS_ORIGINS entries must be bare origins like https://app.example.com "
                "(scheme and host, optional port, no path or trailing slash)"
            )
        elif production and parts.scheme != "https" and parts.hostname not in _LOCAL_HOSTS:
            errors.append("CORS_ORIGINS must use https in production (except localhost)")
