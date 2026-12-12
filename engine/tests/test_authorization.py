"""Role and ownership helpers (app/api/authorization.py) on routes that exist only here."""

import fakeredis
import pytest
from flask import Blueprint, g, jsonify
from flask_jwt_extended import decode_token
from sqlalchemy.exc import OperationalError

from app.api.authorization import auth_required, require_owner, roles_required
from app.api.common import not_found, register_error_handlers
from app.extensions import db, init_redis
from app.models import Difficulty, Location, Role, User
from app.services import auth
from tests.test_auth_api import assert_error, bearer
from tests.test_realtime_auth import add_user, token_for

READER, AUTHOR, ADMIN = Role.READER, Role.AUTHOR, Role.ADMIN
ROUTES = {
    "reader": {READER},
    "author": {AUTHOR},
    "admin": {ADMIN},
    "fishing": {READER, AUTHOR},
    "any": {READER, AUTHOR, ADMIN},
}


@pytest.fixture
def calls():
    """Names of the views that actually ran."""
    return []


@pytest.fixture
def app(make_app, calls):
    bp = Blueprint("sample", __name__)
    register_error_handlers(bp)

    def add_route(name, decorator):
        @bp.get(f"/{name}", endpoint=name)
        @decorator
        def view():
            calls.append(name)
            return jsonify(user_id=g.identity.user_id, role=g.identity.role.value)

    for name, roles in ROUTES.items():
        add_route(name, roles_required(*roles))
    add_route("signed-in", auth_required)

    @bp.patch("/locations/<int:location_id>")
    @roles_required(AUTHOR, ADMIN)  # admin is let in here to show that ownership still applies
    def update(location_id):
        location = db.session.get(Location, location_id)
        if location is None:
            raise not_found()
        require_owner(location.author_id)
        calls.append("update")
        return "", 204

    app = make_app()
    app.register_blueprint(bp, url_prefix="/api/_test")
    return app


@pytest.fixture
def http(app):
    return app.test_client()


def call(app, http, user_id, path, method="GET", **token_options):
    token = token_for(app, user_id, **token_options)
    return http.open(f"/api/_test/{path}", method=method, headers=bearer(token))


def add_location(app, author_id) -> int:
    with app.app_context():
        location = Location(
            author_id=author_id,
            name="Dunav",
            latitude=45.0,
            longitude=20.0,
            water_type="river",
            difficulty=Difficulty.BEGINNER,
        )
        db.session.add(location)
        db.session.commit()
        return location.id


# --- roles --------------------------------------------------------------------------------


@pytest.mark.parametrize("role", list(Role))
@pytest.mark.parametrize("route", ROUTES)
def test_role_matrix(app, http, calls, role, route):
    user_id = add_user(app, role)
    response = call(app, http, user_id, route)
    if role in ROUTES[route]:
        assert response.status_code == 200
        assert response.get_json() == {"user_id": user_id, "role": role.value}
    else:
        assert_error(response, 403, "forbidden")
        assert calls == []


def test_role_claims_are_ignored(app, http):
    reader = add_user(app, READER)
    forged = {"additional_claims": {"role": "admin", "roles": ["admin"], "is_admin": True}}
    assert_error(call(app, http, reader, "admin", **forged), 403, "forbidden")
    assert call(app, http, reader, "reader", **forged).get_json()["role"] == "reader"


def test_role_change_applies_to_the_next_request_with_the_same_token(app, http):
    user_id = add_user(app, READER)
    headers = bearer(token_for(app, user_id))

    def status(route):
        return http.get(f"/api/_test/{route}", headers=headers).status_code

    assert [status("reader"), status("author"), status("admin")] == [200, 403, 403]
    for role, expected in [(AUTHOR, [403, 200, 403]), (ADMIN, [403, 403, 200])]:
        with app.app_context():
            db.session.get(User, user_id).role = role
            db.session.commit()
        assert [status("reader"), status("author"), status("admin")] == expected


@pytest.mark.parametrize("misuse", [(), ("admin",), (lambda: None,), (READER, "author")])
def test_misconfigured_roles_fail_at_import(misuse):
    with pytest.raises(TypeError):
        roles_required(*misuse)


# --- 401 and 503 come before any role decision --------------------------------------------


@pytest.mark.parametrize("route", ["signed-in", "admin", "any"])
def test_unauthenticated_callers_get_401(app, http, calls, redis_client, route):
    path = f"/api/_test/{route}"
    assert_error(http.get(path), 401, "unauthorized")
    assert_error(http.get(path, headers=bearer("garbage")), 401, "unauthorized")

    user_id = add_user(app, ADMIN)
    revoked = token_for(app, user_id)
    with app.app_context():
        claims = decode_token(revoked)
    auth.revoke_token(redis_client, claims["jti"], claims["exp"])
    assert_error(http.get(path, headers=bearer(revoked)), 401, "unauthorized")

    orphaned = token_for(app, user_id)
    assert http.get(path, headers=bearer(orphaned)).status_code == 200
    with app.app_context():
        db.session.delete(db.session.get(User, user_id))
        db.session.commit()
    assert_error(http.get(path, headers=bearer(orphaned)), 401, "unauthorized")
    assert calls == [route]


def test_unverifiable_callers_get_503(app, http, calls, monkeypatch):
    headers = bearer(token_for(app, add_user(app, ADMIN)))

    def database_down(*_args, **_kwargs):
        raise OperationalError("SELECT", {}, Exception("down"))

    with monkeypatch.context() as patch:
        patch.setattr(db.session, "get", database_down)
        assert_error(http.get("/api/_test/admin", headers=headers), 503, "service_unavailable")

    server = fakeredis.FakeServer()
    server.connected = False
    init_redis("", client=fakeredis.FakeRedis(server=server, decode_responses=True))
    assert_error(http.get("/api/_test/admin", headers=headers), 503, "service_unavailable")
    assert calls == []


# --- ownership ----------------------------------------------------------------------------


def test_only_the_owner_may_change_a_resource(app, http, calls):
    owner, other, admin, reader = (add_user(app, r) for r in (AUTHOR, AUTHOR, ADMIN, READER))
    path = f"locations/{add_location(app, owner)}"
    assert call(app, http, owner, path, "PATCH").status_code == 204
    for user_id in (other, admin, reader):
        assert_error(call(app, http, user_id, path, "PATCH"), 403, "forbidden")
    assert calls == ["update"]
    assert_error(call(app, http, owner, "locations/999", "PATCH"), 404, "not_found")


def test_an_admin_owns_only_what_is_theirs(app, http):
    admin = add_user(app, ADMIN)
    path = f"locations/{add_location(app, admin)}"
    assert call(app, http, admin, path, "PATCH").status_code == 204


def test_a_former_author_loses_access_to_their_own_resource(app, http):
    owner = add_user(app, AUTHOR)
    path = f"locations/{add_location(app, owner)}"
    with app.app_context():
        db.session.get(User, owner).role = READER
        db.session.commit()
    assert_error(call(app, http, owner, path, "PATCH"), 403, "forbidden")


def test_a_resource_without_an_owner_belongs_to_nobody(app):
    from app.api.common import ApiError

    with app.test_request_context():
        g.identity = auth.Identity(user_id=1, role=ADMIN)
        require_owner(1)
        for owner_id in (None, 2, "1"):
            with pytest.raises(ApiError) as info:
                require_owner(owner_id)
            assert info.value.status == 403
