"""R12 and R13: profile edits, avatar, and administrator user list and deletion."""

from datetime import date
from io import BytesIO

import pytest
import sqlalchemy as sa

from app.api import users
from app.extensions import db
from app.models import Catch, Comment, Location, Role, User
from app.services import location_images
from app.services.cache import keys
from tests.test_auth_api import assert_error, bearer
from tests.test_locations import FORM, create, photo
from tests.test_realtime_auth import add_user, token_for

PRIVATE = {
    "id",
    "first_name",
    "last_name",
    "avatar_url",
    "email",
    "date_of_birth",
    "gender",
    "country",
    "street",
    "street_number",
    "role",
    "created_at",
}


@pytest.fixture
def http(app, tmp_path):
    app.config["UPLOAD_DIR"] = str(tmp_path)
    return app.test_client()


def test_profile_patch(app, http, redis_client):
    user = add_user(app, Role.AUTHOR)
    headers = bearer(token_for(app, user))
    redis_client.set(keys.TOP_AUTHORS, "old")
    response = http.patch(
        "/api/users/me",
        headers=headers,
        json={"first_name": " Đorđe ", "email": "NEW@Example.test", "gender": "male"},
    )
    assert response.status_code == 200, response.get_json()
    body = response.get_json()
    assert set(body) == PRIVATE
    assert (body["first_name"], body["email"], body["gender"]) == (
        "Đorđe",
        "new@example.test",
        "male",
    )
    assert body["role"] == "author"
    assert http.get("/api/users/me", headers=headers).get_json() == body
    assert not redis_client.exists(keys.TOP_AUTHORS)


def test_profile_patch_rules(app, http):
    user = add_user(app, Role.READER)
    headers = bearer(token_for(app, user))
    with app.app_context():
        taken = db.session.get(User, add_user(app)).email
    assert_error(
        http.patch("/api/users/me", headers=headers, json={"email": taken}), 409, "conflict"
    )
    assert_error(
        http.patch("/api/users/me", headers=headers, json={}), 422, "validation_error", ["body"]
    )
    for field, value in [
        ("role", "admin"),
        ("password", "new-password"),
        ("date_of_birth", "2999-01-01"),
        ("gender", "x"),
        ("first_name", " "),
        ("email", "no-at-sign"),
    ]:
        assert_error(
            http.patch("/api/users/me", headers=headers, json={field: value}),
            422,
            "validation_error",
            [field],
        )
    admin = bearer(token_for(app, add_user(app, Role.ADMIN)))
    assert_error(
        http.patch("/api/users/me", headers=admin, json={"country": "RS"}), 403, "forbidden"
    )
    assert_error(http.patch("/api/users/me", json={"country": "RS"}), 401, "unauthorized")


def test_avatar_replacement_cleans_the_old_file(app, http, tmp_path):
    headers = bearer(token_for(app, add_user(app, Role.READER)))
    first = http.put("/api/users/me/avatar", headers=headers, data={"image": photo()})
    assert first.status_code == 200, first.get_json()
    old = first.get_json()["avatar_url"]
    assert old.startswith("/uploads/")
    assert http.get(old).status_code == 200
    second = http.put("/api/users/me/avatar", headers=headers, data={"image": photo()}).get_json()
    assert set(second) == PRIVATE
    assert second["avatar_url"] != old
    assert http.get(old).status_code == 404
    assert len(list(tmp_path.iterdir())) == 1
    assert_error(
        http.put("/api/users/me/avatar", headers=headers, content_type=FORM, data={}),
        422,
        "validation_error",
        ["image"],
    )
    bad = (BytesIO(b"not an image"), "x.png", "image/png")
    assert_error(
        http.put("/api/users/me/avatar", headers=headers, data={"image": bad}),
        415,
        "unsupported_media_type",
    )


def test_admin_lists_users_in_id_order(app, http):
    admin = add_user(app, Role.ADMIN)
    ids = [admin, add_user(app), add_user(app, Role.AUTHOR)]
    page = http.get("/api/users?page_size=2", headers=bearer(token_for(app, admin))).get_json()
    assert page["total"] == 3
    assert [item["id"] for item in page["items"]] == ids[:2]
    assert set(page["items"][0]) == {
        "id",
        "first_name",
        "last_name",
        "avatar_url",
        "email",
        "role",
        "created_at",
    }
    reader = bearer(token_for(app, ids[1]))
    assert_error(http.get("/api/users", headers=reader), 403, "forbidden")


def test_delete_cascades_disconnects_and_cleans_images(
    app, http, monkeypatch, redis_client, tmp_path
):
    admin = bearer(token_for(app, add_user(app, Role.ADMIN)))
    author = add_user(app, Role.AUTHOR)
    angler = add_user(app, Role.READER)
    author_headers, angler_headers = bearer(token_for(app, author)), bearer(token_for(app, angler))
    place = create(http, author_headers)["id"]
    http.put("/api/users/me/avatar", headers=author_headers, data={"image": photo()})
    with app.app_context():  # no catch endpoint yet: a catch with an image, stored directly
        data, _, mimetype = photo()
        image = location_images.upload(data.getvalue(), mimetype)
        db.session.add(
            Catch(
                user_id=angler,
                location_id=place,
                species="som",
                weight_kg=3,
                length_cm=50,
                caught_on=date(2026, 9, 1),
                image_url=image,
            )
        )
        db.session.commit()
    http.post(
        f"/api/locations/{place}/comments",
        headers=angler_headers,
        data={"title": "T", "text": "x", "image": photo()},
    )
    assert len(list(tmp_path.iterdir())) == 4
    disconnected = []
    monkeypatch.setattr(users, "disconnect_user_sockets", disconnected.append)
    redis_client.set(keys.TOP_AUTHORS, "old")
    assert http.delete(f"/api/users/{author}", headers=admin).status_code == 204
    assert disconnected == [author]
    assert not redis_client.exists(keys.TOP_AUTHORS)
    with app.app_context():
        assert db.session.get(User, author) is None
        for model in (Location, Catch, Comment):
            assert db.session.scalar(sa.select(sa.func.count()).select_from(model)) == 0
    assert not list(tmp_path.iterdir())  # avatar, location, catch and comment images removed
    assert_error(http.delete(f"/api/users/{author}", headers=admin), 404, "not_found")


def test_admins_cannot_be_deleted(app, http):
    admin_id = add_user(app, Role.ADMIN)
    admin = bearer(token_for(app, admin_id))
    other_admin = add_user(app, Role.ADMIN)
    assert_error(http.delete(f"/api/users/{admin_id}", headers=admin), 403, "forbidden")
    assert_error(http.delete(f"/api/users/{other_admin}", headers=admin), 403, "forbidden")
    assert_error(http.delete("/api/users/abc", headers=admin), 422, "validation_error", ["user_id"])
