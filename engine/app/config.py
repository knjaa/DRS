"""Configuration loaded from environment variables (never hard-code secrets)."""

import os
from datetime import timedelta
from typing import ClassVar


def _env(name: str, default: str | None = None) -> str:
    value = os.getenv(name, default)
    if value is None:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


class Config:
    SECRET_KEY = _env("SECRET_KEY", "dev-only-change-me")
    JWT_SECRET_KEY = _env("JWT_SECRET_KEY", "dev-only-change-me-jwt")
    JWT_ACCESS_TOKEN_EXPIRES = timedelta(minutes=int(_env("JWT_ACCESS_MINUTES", "60")))

    SQLALCHEMY_DATABASE_URI = _env(
        "DATABASE_URL", "postgresql+psycopg://drs:drs@localhost:5432/drs"
    )
    SQLALCHEMY_ENGINE_OPTIONS: ClassVar[dict] = {"pool_pre_ping": True}

    REDIS_URL = _env("REDIS_URL", "redis://localhost:6379/0")

    # Comma-separated list; CORS is limited to the client URL(s) per spec.
    CORS_ORIGINS: ClassVar[list[str]] = [
        o.strip() for o in _env("CORS_ORIGINS", "http://localhost:5173").split(",")
    ]

    WEATHER_API_URL = _env("WEATHER_API_URL", "https://api.open-meteo.com/v1/forecast")
    WEATHER_TIMEOUT_SECONDS = float(_env("WEATHER_TIMEOUT_SECONDS", "5"))

    SMTP_HOST = _env("SMTP_HOST", "localhost")
    SMTP_PORT = int(_env("SMTP_PORT", "1025"))
    SMTP_USER = os.getenv("SMTP_USER", "")
    SMTP_PASSWORD = os.getenv("SMTP_PASSWORD", "")
    SMTP_USE_TLS = _env("SMTP_USE_TLS", "false").lower() == "true"
    MAIL_FROM = _env("MAIL_FROM", "no-reply@drs.local")

    UPLOAD_DIR = _env("UPLOAD_DIR", "/data/uploads")
    REPORT_DIR = _env("REPORT_DIR", "/data/reports")
