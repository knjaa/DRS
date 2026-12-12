import secrets
from datetime import timedelta

import pytest

from app.config import ConfigError, load_config

SECRET = secrets.token_hex(32)
JWT_SECRET = secrets.token_hex(32)
DB_PASSWORD = secrets.token_hex(16)


def production(**overrides):
    env = {
        "APP_ENV": "production",
        "SECRET_KEY": SECRET,
        "JWT_SECRET_KEY": JWT_SECRET,
        "DATABASE_URL": f"postgresql+psycopg://drs:{DB_PASSWORD}@db.internal:5432/drs",
        "REDIS_URL": "rediss://cache.internal:6380/0",
        "CORS_ORIGINS": "https://drs.example.app",
    }
    env.update(overrides)
    return {k: v for k, v in env.items() if v is not None}


def config_error(env) -> str:
    with pytest.raises(ConfigError) as info:
        load_config(env)
    return str(info.value)


def test_valid_production_config_is_locked_down():
    cfg = load_config(production())
    assert cfg["APP_ENV"] == "production"
    assert cfg["DEBUG"] is False
    assert cfg["TESTING"] is False
    assert cfg["SYSTEM_DIAGNOSTICS_ENABLED"] is False
    assert cfg["CORS_ORIGINS"] == ["https://drs.example.app"]
    assert cfg["SOCKETIO_MESSAGE_QUEUE"] == cfg["REDIS_URL"]
    assert cfg["JWT_ACCESS_TOKEN_EXPIRES"] == timedelta(minutes=60)


def test_missing_app_env_means_production_and_fails_closed():
    message = config_error({})
    assert "APP_ENV=production" in message
    for name in ("SECRET_KEY", "JWT_SECRET_KEY", "DATABASE_URL", "REDIS_URL", "CORS_ORIGINS"):
        assert f"{name} is required" in message


def test_unknown_app_env_is_rejected():
    assert "APP_ENV must be one of" in config_error({"APP_ENV": "staging"})


@pytest.mark.parametrize(
    ("value", "reason"),
    [
        ("change-me", "at least 32 characters"),
        ("dev-only-change-me-but-now-it-is-long-enough", "placeholder"),
        ("a" * 40, "too predictable"),
    ],
)
def test_production_rejects_weak_secrets(value, reason):
    message = config_error(production(SECRET_KEY=value))
    assert "SECRET_KEY" in message
    assert reason in message


def test_production_requires_distinct_secrets():
    assert "must be different" in config_error(production(JWT_SECRET_KEY=SECRET))


def test_errors_never_echo_secret_values():
    leaked = "change-me-" + secrets.token_hex(8)
    message = config_error(
        production(
            SECRET_KEY=leaked,
            DATABASE_URL="postgresql+psycopg://drs:change-me@db/drs",
            CORS_ORIGINS="*",
        )
    )
    assert leaked not in message
    assert "change-me@" not in message
    assert DB_PASSWORD not in message


@pytest.mark.parametrize(
    ("url", "reason"),
    [
        ("sqlite:///drs.db", "SQLite is not allowed"),
        ("mysql://drs:pw@db/drs", "postgresql+psycopg driver"),
        ("not a url", "not a valid database URL"),
        ("postgresql+psycopg://drs:change-me@db/drs", "placeholder password"),
        ("postgresql+psycopg:///drs", "host and a database name"),
    ],
)
def test_production_validates_database_url(url, reason):
    assert reason in config_error(production(DATABASE_URL=url))


def test_production_validates_redis_url():
    assert "REDIS_URL must be" in config_error(production(REDIS_URL="http://cache:6379"))


@pytest.mark.parametrize(
    ("origins", "reason"),
    [
        ("*", "not '*'"),
        ("http://drs.example.app", "must use https"),
        ("https://drs.example.app/", "bare origins"),
        ("https://drs.example.app/app", "bare origins"),
        ("drs.example.app", "bare origins"),
    ],
)
def test_production_validates_cors_origins(origins, reason):
    assert reason in config_error(production(CORS_ORIGINS=origins))


def test_production_allows_plain_http_for_localhost_only():
    cfg = load_config(production(CORS_ORIGINS="http://localhost:8080, https://drs.example.app"))
    assert cfg["CORS_ORIGINS"] == ["http://localhost:8080", "https://drs.example.app"]


def test_production_rejects_flask_debug():
    assert "FLASK_DEBUG" in config_error(production(FLASK_DEBUG="1"))


def test_diagnostics_can_be_enabled_explicitly_in_production():
    assert load_config(production(SYSTEM_DIAGNOSTICS="true"))["SYSTEM_DIAGNOSTICS_ENABLED"]


@pytest.mark.parametrize(
    ("name", "value", "reason"),
    [
        ("JWT_ACCESS_MINUTES", "sixty", "fixed at 60"),
        ("JWT_ACCESS_MINUTES", "30", "fixed at 60"),
        ("SMTP_PORT", "smtp", "must be a int"),
        ("SMTP_USE_TLS", "maybe", "true or false"),
        ("REDIS_MAX_CONNECTIONS", "many", "must be a int"),
        ("REDIS_MAX_CONNECTIONS", "1", "at least 2"),
    ],
)
def test_numbers_and_flags_are_validated_in_every_environment(name, value, reason):
    assert reason in config_error({"APP_ENV": "development", name: value})


def test_old_env_files_with_the_contract_lifetime_still_work():
    cfg = load_config({"APP_ENV": "development", "JWT_ACCESS_MINUTES": "60"})
    assert cfg["JWT_ACCESS_TOKEN_EXPIRES"] == timedelta(minutes=60)


def test_development_keeps_local_fallbacks():
    cfg = load_config({"APP_ENV": "development"})
    assert cfg["DEBUG"] is True
    assert cfg["SYSTEM_DIAGNOSTICS_ENABLED"] is True
    assert cfg["SQLALCHEMY_DATABASE_URI"].startswith("postgresql+psycopg://")
    assert cfg["CORS_ORIGINS"] == ["http://localhost:5173"]


def test_development_accepts_the_env_example_values():
    cfg = load_config(
        {
            "APP_ENV": "development",
            "SECRET_KEY": "change-me",
            "JWT_SECRET_KEY": "change-me",
            "CORS_ORIGINS": "http://localhost:8080,http://localhost:5173",
        }
    )
    assert cfg["CORS_ORIGINS"] == ["http://localhost:8080", "http://localhost:5173"]


def test_cors_format_is_checked_outside_production_too():
    assert "not '*'" in config_error({"APP_ENV": "development", "CORS_ORIGINS": "*"})


def test_testing_has_no_message_queue_and_no_debug():
    cfg = load_config(
        {"APP_ENV": "testing", "TEST_DATABASE_URL": "postgresql+psycopg://t@localhost/drs_test"}
    )
    assert cfg["TESTING"] is True
    assert cfg["DEBUG"] is False
    assert cfg["SOCKETIO_MESSAGE_QUEUE"] is None
