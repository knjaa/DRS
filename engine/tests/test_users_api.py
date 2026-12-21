"""R13: the caller edits their own profile and replaces their profile picture."""

from io import BytesIO

import pytest

from app.extensions import db
from app.models import Role, User
from app.services.cache import keys
from tests.test_auth_api import assert_error, bearer
from tests.test_locations import FORM, photo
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
