"""R14 and R15 against PostgreSQL, isolated local storage and fake Redis."""

from io import BytesIO

import pytest
import sqlalchemy as sa
from PIL import Image

from app.extensions import db
from app.models import Comment, Favorite, Follow, Location, Rating, Role, User
from app.models.location import LocationImage
from app.services import location_images
from app.services.cache import keys
from app.services.storage import StorageError
from tests.test_auth_api import assert_error, bearer
from tests.test_realtime_auth import add_user, token_for

BASE = "/api/locations"
FORM = "multipart/form-data"
FIELDS = {
    "name": "Dunav kod Palanke",
    "latitude": "45.25",
    "longitude": "19.85",
    "water_type": "reka",
    "target_fish": ["šaran", "som"],
    "season": "leto",
    "time_of_day": "jutro",
    "trip_duration": "3h",
    "difficulty": "beginner",
    "recommended_anglers": "2",
    "equipment": "Štap i kukuruz",
    "technique_steps": "Prvi korak\r\nDrugi korak",
    "tags": ["besplatno", "noćni"],
}


def photo():
    data = BytesIO()
    Image.new("RGB", (4, 3)).save(data, format="PNG")
    data.seek(0)
    return data, "photo.png", "image/png"


@pytest.fixture
def http(app, tmp_path):
    app.config["UPLOAD_DIR"] = str(tmp_path)
    return app.test_client()


@pytest.fixture
def owner(app):
    return add_user(app, Role.AUTHOR)


@pytest.fixture
def headers(app, owner):
    return bearer(token_for(app, owner))


def create(http, headers, **overrides):
    response = http.post(BASE, headers=headers, data={**FIELDS, "image": photo(), **overrides})
    assert response.status_code == 201, response.get_json()
    return response.get_json()


def test_create_read_patch_replace_and_delete(http, headers, owner, redis_client, tmp_path):
    redis_client.set(keys.TOP_AUTHORS, "old")
    item = create(http, headers)
    url = f"{BASE}/{item['id']}"
    assert item["author_id"] == owner
    assert len(item) == 20
    assert item["target_fish"] == ["šaran", "som"]
    assert item["tags"] == FIELDS["tags"]
    assert item["technique_steps"] == "Prvi korak\nDrugi korak"
    assert item["recommended_anglers"] == 2
    assert item["average_rating"] is None
    assert item["favorite_count"] == 0
    assert item["updated_at"] is None
    assert http.get(url).get_json() == item
    assert http.get(item["image_url"]).data == photo()[0].read()
    assert not redis_client.exists(keys.TOP_AUTHORS)
    assert http.get(BASE + "?sort=popular").get_json()["items"] == [item]
    assert 0 < redis_client.ttl(keys.POPULAR_LOCATIONS) <= 600
    weather = [keys.weather_fresh(45.25, 19.85), keys.weather_last_known(45.25, 19.85)]
    for key in weather:
        redis_client.set(key, "old")
    response = http.patch(
        url, headers=headers, content_type=FORM, data={"longitude": "-180", "name": "Renamed"}
    )
    edited = response.get_json()
    assert response.status_code == 200
    assert edited["updated_at"]
    assert edited == {
        **item,
        "name": "Renamed",
        "longitude": -180,
        "updated_at": edited["updated_at"],
    }
    assert not redis_client.exists(keys.POPULAR_LOCATIONS, *weather)
    changed = http.patch(url, headers=headers, data={"image": photo()}).get_json()
    assert changed["image_url"] != item["image_url"]
    assert http.get(item["image_url"]).status_code == 404
    assert len(list(tmp_path.iterdir())) == 1
    assert http.get(changed["image_url"]).status_code == 200
    assert http.delete(url, headers=headers).status_code == 204
    assert_error(http.get(url), 404, "not_found")
    assert_error(http.delete(url, headers=headers), 404, "not_found")
    assert not list(tmp_path.iterdir())


def test_relative_upload_directory(app, http, headers, monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setitem(app.config, "UPLOAD_DIR", "uploads")
    item = create(http, headers)
    assert http.get(item["image_url"]).data == photo()[0].read()


def test_roles_and_ownership(app, http, headers):
    item = create(http, headers)
    url = f"{BASE}/{item['id']}"
    for role in Role:
        other = bearer(token_for(app, add_user(app, role)))
        if role != Role.AUTHOR:
            assert_error(http.post(BASE, headers=other), 403, "forbidden")
        assert_error(http.patch(url, headers=other, data={"image": photo()}), 403, "forbidden")
        assert_error(http.delete(url, headers=other), 403, "forbidden")
    assert_error(http.post(BASE), 401, "unauthorized")
    assert_error(http.patch(url), 401, "unauthorized")
    assert_error(http.delete(url), 401, "unauthorized")
    assert http.get(url).get_json() == item


def test_validation_before_upload(http, headers, tmp_path):
    invalid = {
        "latitude": "90.001",
        "longitude": "NaN",
        "target_fish": [" "],
        "tags": ["ok", ""],
        "author_id": "1",
        "name": ["first", "second"],
        "recommended_anglers": "0",
        "difficulty": "expert",
        "image_url": "https://example.org/fake.png",
    }
    result = http.post(BASE, data={**FIELDS, **invalid, "image": photo()}, headers=headers)
    assert_error(result, 422, "validation_error", invalid)
    assert_error(
        http.post(BASE, data=FIELDS, content_type=FORM, headers=headers),
        422,
        "validation_error",
        ["image"],
    )
    assert_error(http.post(BASE, json=FIELDS, headers=headers), 415, "unsupported_media_type")
    assert not list(tmp_path.iterdir())


def test_reject_bad_patch_and_unavailable_storage(app, http, headers, monkeypatch):
    item = create(http, headers)
    url = f"{BASE}/{item['id']}"
    assert_error(
        http.patch(url, content_type=FORM, headers=headers), 422, "validation_error", ["body"]
    )
    result = http.patch(url, data={"image": (BytesIO(b"bad"), "a.jpg")}, headers=headers)
    assert_error(result, 415, "unsupported_media_type")
    with monkeypatch.context() as patch:
        patch.setitem(app.config, "MAX_IMAGE_BYTES", 20)
        result = http.patch(url, data={"image": photo()}, headers=headers)
        assert_error(result, 413, "image_too_large")

    def unavailable(*_args):
        raise StorageError("unavailable")

    monkeypatch.setattr(location_images, "upload", unavailable)
    result = http.patch(url, data={"image": photo(), "name": "changed"}, headers=headers)
    assert_error(result, 503, "service_unavailable")
    assert http.get(url).get_json() == item
    assert http.get(item["image_url"]).status_code == 200


def test_rollback_after_upload_preserves_previous_image(
    app, http, owner, headers, monkeypatch, tmp_path
):
    item = create(http, headers)
    original = location_images.upload

    def demote_during_upload(*args):
        url = original(*args)
        with app.app_context():
            db.session.get(User, owner).role = Role.READER
            db.session.commit()
        return url

    monkeypatch.setattr(location_images, "upload", demote_during_upload)
    url = f"{BASE}/{item['id']}"
    result = http.patch(url, data={"image": photo()}, headers=headers)
    assert_error(result, 403, "forbidden")
    assert http.get(url).get_json() == item
    assert len(list(tmp_path.iterdir())) == 1


def test_search_sort_page_and_cascade(app, http, headers):
    first = create(http, headers, name="Danube 10%", latitude="90", longitude="-180")
    second = create(http, headers, name="Danube", target_fish=["štuka"])
    reader = add_user(app)
    ref = {"user_id": reader, "location_id": first["id"]}
    with app.app_context():
        db.session.add_all(
            [
                Rating(**ref, value=4),
                Favorite(**ref),
                Follow(**ref),
                Comment(**ref, title="Title", text="Comment"),
            ]
        )
        db.session.commit()
    query = {"species": "som", "difficulty": "beginner", "q": "DANUBE", "water_type": "reka"}
    page = http.get(BASE, query_string=query).get_json()
    assert page["items"] == [{**first, "average_rating": 4, "favorite_count": 1}]
    assert http.get(BASE + "?q=%25").get_json()["total"] == 1
    assert http.get(BASE + "?species=so").get_json()["total"] == 0
    assert http.get(BASE).get_json()["items"][0] == second
    for sort in ("rating", "popular"):
        ordered = http.get(BASE, query_string={"sort": sort}).get_json()["items"]
        assert [loc["id"] for loc in ordered] == [first["id"], second["id"]]
    assert http.get(BASE + "?page=3&page_size=1").get_json() == {
        "items": [],
        "total": 2,
        "page": 3,
        "page_size": 1,
    }
    assert http.get(BASE + "?sort=bad&page=0&page_size=101").status_code == 422
    assert http.get(BASE + "?q=a&q=b").status_code == 422
    assert http.get(BASE + "/2147483648").status_code == 422
    assert http.delete(f"{BASE}/{first['id']}", headers=headers).status_code == 204
    assert http.get(BASE + "?sort=popular").get_json()["items"] == [second]
    with app.app_context():
        for model in (Rating, Favorite, Comment, Follow):
            assert db.session.scalar(sa.select(sa.func.count()).select_from(model)) == 0
        assert db.session.get(Location, first["id"]) is None
        assert db.session.get(LocationImage, first["image_url"]) is None


def test_tags_can_be_replaced_and_cleared(http, headers):
    item = create(http, headers, tags=[])
    url = f"{BASE}/{item['id']}"
    assert item["tags"] == []
    updated = http.patch(url, content_type=FORM, headers=headers, data={"tags": "lake"})
    assert updated.get_json()["tags"] == ["lake"]
    for data in ({"clear_tags": "false"}, {"clear_tags": "true", "tags": "night"}):
        response = http.patch(url, headers=headers, content_type=FORM, data=data)
        assert_error(response, 422, "validation_error", ["clear_tags"])
    cleared = http.patch(url, headers=headers, content_type=FORM, data={"clear_tags": "true"})
    assert cleared.get_json()["tags"] == []


def test_concurrent_replacement_wins_over_slow_upload(http, headers, monkeypatch, tmp_path):
    item = create(http, headers)
    url = f"{BASE}/{item['id']}"
    upload = location_images.upload

    def slow_upload(*args):
        new_url = upload(*args)
        monkeypatch.setattr(location_images, "upload", upload)
        result = http.patch(url, headers=headers, data={"image": photo()})
        assert result.status_code == 200
        return new_url

    monkeypatch.setattr(location_images, "upload", slow_upload)
    result = http.patch(url, headers=headers, data={"image": photo()})
    assert_error(result, 409, "conflict")
    assert len(list(tmp_path.iterdir())) == 1
    assert http.get(http.get(url).get_json()["image_url"]).status_code == 200


def test_legacy_url_is_not_proof_of_ownership(app, http, headers, tmp_path):
    item = create(http, headers)
    with app.app_context():
        db.session.delete(db.session.get(LocationImage, item["image_url"]))
        db.session.commit()
    assert http.delete(f"{BASE}/{item['id']}", headers=headers).status_code == 204
    assert len(list(tmp_path.iterdir())) == 1
    assert http.get(item["image_url"]).status_code == 404
