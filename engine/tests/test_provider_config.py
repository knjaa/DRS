"""Image storage and e-mail provider configuration (STORAGE_BACKEND / EMAIL_BACKEND)."""

import secrets

import pytest

from app.config import ConfigError, load_config

CLOUD_SECRET = secrets.token_hex(16)
BREVO_KEY = "xkeysib-" + secrets.token_hex(24)


def production(**overrides):
    env = {
        "APP_ENV": "production",
        "SECRET_KEY": secrets.token_hex(32),
        "JWT_SECRET_KEY": secrets.token_hex(32),
        "DATABASE_URL": f"postgresql+psycopg://drs:{secrets.token_hex(8)}@db.internal/drs",
        "REDIS_URL": "redis://cache.internal:6379/0",
        "CORS_ORIGINS": "https://drs.example.app",
    }
    env.update(overrides)
    return {k: v for k, v in env.items() if v is not None}


CLOUDINARY = {
    "STORAGE_BACKEND": "cloudinary",
    "CLOUDINARY_CLOUD_NAME": "drs-demo",
    "CLOUDINARY_API_KEY": "123456789012345",
    "CLOUDINARY_API_SECRET": CLOUD_SECRET,
}
BREVO = {
    "EMAIL_BACKEND": "brevo",
    "BREVO_API_KEY": BREVO_KEY,
    "BREVO_SENDER_EMAIL": "noreply@drs-demo.test",
}


def config_error(env) -> str:
    with pytest.raises(ConfigError) as info:
        load_config(env)
    return str(info.value)


def test_existing_deployments_keep_local_backends():
    # The deployed Render service has none of the new variables: it must still start.
    cfg = load_config(production())
    assert cfg["STORAGE_BACKEND"] == "local"
    assert cfg["EMAIL_BACKEND"] == "smtp"
    assert cfg["MAX_IMAGE_BYTES"] == 5 * 1024 * 1024
    assert cfg["CLOUDINARY_API_SECRET"] == cfg["BREVO_API_KEY"] == ""


def test_providers_are_configured_when_selected():
    cfg = load_config(production(**{**CLOUDINARY, **BREVO, "STORAGE_BACKEND": "Cloudinary"}))
    assert cfg["STORAGE_BACKEND"] == "cloudinary"
    assert cfg["CLOUDINARY_CLOUD_NAME"] == "drs-demo"
    assert cfg["CLOUDINARY_API_SECRET"] == CLOUD_SECRET
    assert cfg["EMAIL_BACKEND"] == "brevo"
    assert cfg["BREVO_API_KEY"] == BREVO_KEY
    assert cfg["BREVO_SENDER_NAME"] == "DRS"


def test_provider_credentials_are_ignored_until_selected():
    cfg = load_config(production(CLOUDINARY_API_SECRET="x", BREVO_API_KEY="y"))
    assert cfg["CLOUDINARY_API_SECRET"] == cfg["BREVO_API_KEY"] == ""


@pytest.mark.parametrize(
    ("overrides", "reason"),
    [
        ({"STORAGE_BACKEND": "s3"}, "STORAGE_BACKEND must be one of: local, cloudinary"),
        ({"EMAIL_BACKEND": "sendgrid"}, "EMAIL_BACKEND must be one of: smtp, brevo"),
        ({**CLOUDINARY, "CLOUDINARY_API_SECRET": None}, "CLOUDINARY_API_SECRET is required"),
        ({**CLOUDINARY, "CLOUDINARY_API_KEY": ""}, "CLOUDINARY_API_KEY is required"),
        ({**CLOUDINARY, "CLOUDINARY_CLOUD_NAME": None}, "CLOUDINARY_CLOUD_NAME is required"),
        ({**CLOUDINARY, "CLOUDINARY_CLOUD_NAME": "../evil"}, "may contain only"),
        ({**CLOUDINARY, "CLOUDINARY_API_SECRET": "change-me"}, "placeholder"),
        ({**CLOUDINARY, "CLOUDINARY_API_KEY": "12 34"}, "malformed"),
        ({**BREVO, "BREVO_API_KEY": None}, "BREVO_API_KEY is required"),
        ({**BREVO, "BREVO_API_KEY": "xkeysib-placeholder"}, "placeholder"),
        ({**BREVO, "BREVO_SENDER_EMAIL": None}, "BREVO_SENDER_EMAIL is required"),
        ({**BREVO, "BREVO_SENDER_EMAIL": "not-an-address"}, "must be an e-mail address"),
        ({"MAX_IMAGE_BYTES": "big"}, "MAX_IMAGE_BYTES must be a int"),
        ({"MAX_IMAGE_BYTES": "0"}, "MAX_IMAGE_BYTES must be at least 1"),
    ],
)
def test_invalid_provider_configuration_fails_fast(overrides, reason):
    assert reason in config_error(production(**overrides))


@pytest.mark.parametrize("app_env", ["development", "testing"])
def test_selected_providers_are_validated_in_every_environment(app_env):
    message = config_error({"APP_ENV": app_env, "EMAIL_BACKEND": "brevo"})
    assert "BREVO_API_KEY is required" in message


def test_provider_errors_never_echo_values():
    message = config_error(
        production(
            **{
                **CLOUDINARY,
                **BREVO,
                "CLOUDINARY_CLOUD_NAME": "bad name!",
                "BREVO_SENDER_EMAIL": "leak-check-address",
                "MAX_IMAGE_BYTES": "-5",
            }
        )
    )
    for value in (CLOUD_SECRET, BREVO_KEY, "bad name!", "leak-check-address"):
        assert value not in message
