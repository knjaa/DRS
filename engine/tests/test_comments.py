"""R16: location comments and the e-mail job the contract requires for the location author."""

import pytest

from app.api import comments
from app.extensions import db
from app.models import Role, User
from tests.test_auth_api import assert_error, bearer
from tests.test_locations import FORM, create, photo
from tests.test_realtime_auth import add_user, token_for


@pytest.fixture
def http(app, tmp_path):
    app.config["UPLOAD_DIR"] = str(tmp_path)
    return app.test_client()


@pytest.fixture
def mails(monkeypatch):
    sent = []
    monkeypatch.setattr(comments, "enqueue_email", lambda *args: sent.append(args))
    return sent


def email_of(app, user_id):
    with app.app_context():
        return db.session.get(User, user_id).email


def test_comment_is_listed_and_mails_the_author(app, http, mails, tmp_path):
    author = add_user(app, Role.AUTHOR)
    reader = add_user(app, Role.READER)
    item = create(http, bearer(token_for(app, author)))
    url = f"/api/locations/{item['id']}/comments"
    response = http.post(
        url,
        headers=bearer(token_for(app, reader)),
        data={"title": "  Odlično  ", "text": "Prvi red\r\nDrugi red", "image": photo()},
    )
    assert response.status_code == 201, response.get_json()
    body = response.get_json()
    assert set(body) == {"id", "user_id", "location_id", "created_at", "image_url", "title", "text"}
    assert (body["title"], body["text"]) == ("Odlično", "Prvi red\nDrugi red")
    assert (body["user_id"], body["location_id"]) == (reader, item["id"])
    assert http.get(body["image_url"]).status_code == 200
    assert len(mails) == 1
    to, subject, text = mails[0]
    assert to == email_of(app, author)
    assert item["name"] in subject
    for part in ("Ana Test", "Odlično", "Drugi red"):
        assert part in text
    second = http.post(
        url,
        headers=bearer(token_for(app, reader)),
        content_type=FORM,
        data={"title": "Opet", "text": "Još"},
    ).get_json()
    assert second["image_url"] is None
    page = http.get(url).get_json()  # public
    assert page["total"] == 2
    assert [entry["id"] for entry in page["items"]] == [second["id"], body["id"]]
    assert http.get(url + "?page_size=1&page=2").get_json()["items"][0]["id"] == body["id"]
    # Deleting the location removes the comment image as well.
    assert (
        http.delete(
            f"/api/locations/{item['id']}", headers=bearer(token_for(app, author))
        ).status_code
        == 204
    )
    assert http.get(body["image_url"]).status_code == 404
    assert not list(tmp_path.iterdir())


def test_own_location_sends_no_mail_and_queue_failure_keeps_comment(app, http, mails, monkeypatch):
    author = bearer(token_for(app, add_user(app, Role.AUTHOR)))
    item = create(http, author)
    url = f"/api/locations/{item['id']}/comments"
    assert (
        http.post(
            url, headers=author, content_type=FORM, data={"title": "Moja", "text": "x"}
        ).status_code
        == 201
    )
    assert mails == []

    def broken(*args):
        raise ConnectionError("redis down")

    monkeypatch.setattr(comments, "enqueue_email", broken)
    reader = bearer(token_for(app, add_user(app, Role.READER)))
    assert (
        http.post(
            url, headers=reader, content_type=FORM, data={"title": "T", "text": "x"}
        ).status_code
        == 201
    )
    assert http.get(url).get_json()["total"] == 2


def test_comment_validation_and_access(app, http, mails):
    item = create(http, bearer(token_for(app, add_user(app, Role.AUTHOR))))
    url = f"/api/locations/{item['id']}/comments"
    reader = bearer(token_for(app, add_user(app, Role.READER)))
    admin = bearer(token_for(app, add_user(app, Role.ADMIN)))
    assert_error(
        http.post(url, content_type=FORM, data={"title": "T", "text": "x"}), 401, "unauthorized"
    )
    assert_error(
        http.post(url, headers=admin, content_type=FORM, data={"title": "T", "text": "x"}),
        403,
        "forbidden",
    )
    assert_error(http.post(url, headers=reader, json={"title": "T"}), 415, "unsupported_media_type")
    assert_error(
        http.post(url, headers=reader, content_type=FORM, data={"title": "T"}),
        422,
        "validation_error",
        ["text"],
    )
    assert_error(
        http.post(url, headers=reader, content_type=FORM, data={"title": "x" * 201, "text": "x"}),
        422,
        "validation_error",
        ["title"],
    )
    assert_error(
        http.post(
            url, headers=reader, content_type=FORM, data={"title": "T", "text": "x", "extra": "1"}
        ),
        422,
        "validation_error",
        ["extra"],
    )
    assert_error(
        http.post(
            "/api/locations/999999/comments", headers=reader, content_type=FORM, data={"title": "T"}
        ),
        404,
        "not_found",
    )
    assert_error(http.get("/api/locations/999999/comments"), 404, "not_found")
    assert mails == []
