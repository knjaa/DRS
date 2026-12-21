"""R16: ratings and favorites against PostgreSQL and fake Redis."""

import pytest

from app.models import Role
from app.services.cache import keys
from tests.test_auth_api import assert_error, bearer
from tests.test_locations import create
from tests.test_realtime_auth import add_user, token_for


@pytest.fixture
def http(app, tmp_path):
    app.config["UPLOAD_DIR"] = str(tmp_path)
    return app.test_client()


@pytest.fixture
def author(app):
    return bearer(token_for(app, add_user(app, Role.AUTHOR)))


@pytest.fixture
def reader(app):
    return bearer(token_for(app, add_user(app, Role.READER)))


def location(http, author):
    return create(http, author)["id"]


def test_rating_upsert_average_and_cache(app, http, author, reader, redis_client):
    item = location(http, author)
    url = f"/api/locations/{item}/rating"
    other_author = bearer(token_for(app, add_user(app, Role.AUTHOR)))
    redis_client.set(keys.TOP_AUTHORS, "old")
    redis_client.set(keys.POPULAR_LOCATIONS, "old")
    response = http.put(url, headers=reader, json={"value": 2})
    assert response.status_code == 200
    assert response.get_json() == {"value": 2}
    assert not redis_client.exists(keys.TOP_AUTHORS, keys.POPULAR_LOCATIONS)
    assert http.put(url, headers=reader, json={"value": 4}).get_json() == {"value": 4}
    assert http.put(url, headers=other_author, json={"value": 5}).status_code == 200
    assert http.get(f"/api/locations/{item}").get_json()["average_rating"] == 4.5


def test_rating_rules(app, http, author, reader):
    item = location(http, author)
    url = f"/api/locations/{item}/rating"
    assert_error(http.put(url, json={"value": 3}), 401, "unauthorized")
    assert_error(http.put(url, headers=author, json={"value": 3}), 403, "forbidden")
    admin = bearer(token_for(app, add_user(app, Role.ADMIN)))
    assert_error(http.put(url, headers=admin, json={"value": 3}), 403, "forbidden")
    for bad in (0, 6, 2.5, True, "3", None):
        assert_error(
            http.put(url, headers=reader, json={"value": bad}), 422, "validation_error", ["value"]
        )
    assert_error(
        http.put(url, headers=reader, json={"value": 3, "extra": 1}),
        422,
        "validation_error",
        ["extra"],
    )
    assert_error(
        http.put("/api/locations/999999/rating", headers=reader, json={"value": 3}),
        404,
        "not_found",
    )
    assert_error(
        http.put("/api/locations/x/rating", headers=reader, json={"value": 3}),
        422,
        "validation_error",
        ["location_id"],
    )


def test_favorites_are_idempotent_and_listed_newest_first(http, author, reader):
    kind, plural = "favorite", "favorites"
    first, second = location(http, author), location(http, author)
    for item in (first, second, first):  # adding twice changes nothing
        assert http.put(f"/api/locations/{item}/{kind}", headers=reader).status_code == 204
    page = http.get(f"/api/users/me/{plural}", headers=reader).get_json()
    assert page["total"] == 2
    assert [entry["id"] for entry in page["items"]] == [second, first]
    assert len(page["items"][0]) == 20
    assert page["items"][0]["favorite_count"] == 1
    for _ in range(2):  # removing twice is fine as well
        assert http.delete(f"/api/locations/{first}/{kind}", headers=reader).status_code == 204
    page = http.get(f"/api/users/me/{plural}?page_size=1", headers=reader).get_json()
    assert (page["total"], page["page_size"]) == (1, 1)
    assert_error(http.put(f"/api/locations/999999/{kind}", headers=reader), 404, "not_found")
    assert_error(http.get(f"/api/users/me/{plural}"), 401, "unauthorized")
    assert_error(
        http.get(f"/api/users/me/{plural}?page=0", headers=reader),
        422,
        "validation_error",
        ["page"],
    )


def test_favorite_invalidates_popular_cache_only_on_change(http, author, reader, redis_client):
    item = location(http, author)
    redis_client.set(keys.POPULAR_LOCATIONS, "old")
    http.put(f"/api/locations/{item}/favorite", headers=reader)
    assert not redis_client.exists(keys.POPULAR_LOCATIONS)
    redis_client.set(keys.POPULAR_LOCATIONS, "kept")
    http.put(f"/api/locations/{item}/favorite", headers=reader)
    assert redis_client.get(keys.POPULAR_LOCATIONS) == "kept"


def test_admin_cannot_favorite(app, http, author):
    item = location(http, author)
    admin = bearer(token_for(app, add_user(app, Role.ADMIN)))
    assert_error(http.put(f"/api/locations/{item}/favorite", headers=admin), 403, "forbidden")
