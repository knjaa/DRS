import fakeredis
import pytest

from app import create_app
from app.config import load_config
from app.extensions import db


@pytest.fixture
def redis_client():
    return fakeredis.FakeRedis(decode_responses=True)


@pytest.fixture
def make_app(redis_client):
    """Factory for an Engine in APP_ENV=testing; tables come from the models (SQLite stand-in)."""

    def _make(**overrides):
        settings = load_config({"APP_ENV": "testing"})
        settings.update(overrides)
        app = create_app(settings, redis_client=redis_client)
        with app.app_context():
            db.create_all()
        return app

    return _make


@pytest.fixture
def app(make_app):
    app = make_app()
    yield app
    with app.app_context():
        db.session.remove()
        db.drop_all()
