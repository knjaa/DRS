import time
import uuid
from datetime import date, timedelta

import fakeredis
import jwt as pyjwt
import pytest
from flask_jwt_extended import create_access_token, create_refresh_token, decode_token, jwt_required
from sqlalchemy.exc import OperationalError

from app.extensions import db, socketio
from app.models import Difficulty, Follow, Gender, Location, Role, User
from app.realtime import ADMINS_ROOM, disconnect_user_sockets, location_room, user_room
from app.services import auth
from app.services.cache import keys


def add_user(app, role=Role.READER) -> int:
    with app.app_context():
        user = User(
            first_name="Ana",
            last_name="Test",
            email=f"{uuid.uuid4().hex}@example.test",
            password_hash="not-a-real-hash",
            date_of_birth=date(2000, 1, 1),
            gender=Gender.FEMALE,
            country="RS",
            street="Main",
            street_number="1",
            role=role,
        )
        db.session.add(user)
        db.session.commit()
        return user.id


def token_for(app, user_id, **kwargs) -> str:
    with app.app_context():
        return create_access_token(identity=str(user_id), **kwargs)


def connect(app, token=None, **kwargs):
    auth_payload = {} if token is None else {"token": token}
    return socketio.test_client(app, auth=auth_payload, **kwargs)


def events(client, name):
    return [e["args"][0] for e in client.get_received() if e["name"] == name]


def rooms_reached(app, client, *rooms) -> set[str]:
    """Emit a probe to each room and report which ones this client received."""
    client.get_received()
    with app.app_context():
        for room in rooms:
            socketio.emit("probe", {"room": room}, to=room)
    return {payload["room"] for payload in events(client, "probe")}


# --- connection outcomes -----------------------------------------------------------------


def test_anonymous_connection_is_allowed(app, redis_client):
    client = connect(app)
    assert client.is_connected()
    hello = events(client, "system:hello")
    assert hello[0]["authenticated"] is False
    assert hello[0]["sid"]
    assert rooms_reached(app, client, ADMINS_ROOM) == set()
    assert redis_client.keys("ws:user:*") == []


def test_valid_token_joins_private_room_and_is_tracked(app, redis_client):
    user_id = add_user(app)
    client = connect(app, token_for(app, user_id))

    assert client.is_connected()
    hello = events(client, "system:hello")[0]
    assert hello["authenticated"] is True
    assert redis_client.smembers(keys.user_sockets(user_id)) == {hello["sid"]}
    assert rooms_reached(app, client, user_room(user_id), ADMINS_ROOM) == {user_room(user_id)}


def test_admin_room_comes_from_database_role(app):
    admin_id = add_user(app, Role.ADMIN)
    client = connect(app, token_for(app, admin_id))
    assert rooms_reached(app, client, ADMINS_ROOM) == {ADMINS_ROOM}


def test_admin_role_claim_in_token_grants_nothing(app):
    reader_id = add_user(app, Role.READER)
    forged = token_for(app, reader_id, additional_claims={"role": "admin"})
    client = connect(app, forged)
    assert client.is_connected()
    assert rooms_reached(app, client, ADMINS_ROOM) == set()


def test_followers_join_location_rooms(app):
    user_id = add_user(app)
    with app.app_context():
        location = Location(
            author_id=user_id,
            name="Dunav",
            latitude=45.0,
            longitude=20.0,
            water_type="river",
            target_fish=["som"],
            difficulty=Difficulty.BEGINNER,
            tags=[],
        )
        db.session.add(location)
        db.session.flush()
        db.session.add(Follow(user_id=user_id, location_id=location.id))
        db.session.commit()
        room = location_room(location.id)
    client = connect(app, token_for(app, user_id))
    assert rooms_reached(app, client, room, location_room(999)) == {room}


def _expired(app, user_id):
    return token_for(app, user_id, expires_delta=timedelta(seconds=-5))


def _refresh(app, user_id):
    with app.app_context():
        return create_refresh_token(identity=str(user_id))


def _wrong_key(app, user_id):
    now = int(time.time())
    claims = {"sub": str(user_id), "jti": "x", "type": "access", "iat": now, "exp": now + 60}
    return pyjwt.encode(claims, "another-secret-key-that-is-long-enough", algorithm="HS256")


def _identity(value):
    def make(app, _user_id):
        with app.app_context():
            return create_access_token(identity=value)

    return make


@pytest.mark.parametrize(
    "make_token",
    [
        pytest.param(lambda app, uid: "not-a-jwt", id="garbage"),
        pytest.param(lambda app, uid: 12345, id="not-a-string"),
        pytest.param(lambda app, uid: "", id="empty"),
        pytest.param(_wrong_key, id="foreign-signature"),
        pytest.param(_expired, id="expired"),
        pytest.param(_refresh, id="refresh-token"),
        pytest.param(_identity("abc"), id="non-numeric-identity"),
        pytest.param(_identity("0"), id="zero-identity"),
        pytest.param(_identity("007"), id="padded-identity"),
        pytest.param(_identity("424242"), id="user-does-not-exist"),
    ],
)
def test_bad_tokens_are_refused(app, redis_client, make_token):
    user_id = add_user(app)
    client = connect(app, make_token(app, user_id))
    assert not client.is_connected()
    assert redis_client.keys("ws:user:*") == []


@pytest.mark.parametrize(
    ("make_token", "reason"),
    [
        (lambda app, uid: "not-a-jwt", "invalid token"),
        (_expired, "invalid token"),
        (_refresh, "not an access token"),
        (_identity("abc"), "malformed identity"),
        (_identity("424242"), "no longer exists"),
    ],
)
def test_authenticate_token_explains_each_rejection(app, redis_client, make_token, reason):
    user_id = add_user(app)
    token = make_token(app, user_id)
    with app.app_context(), pytest.raises(auth.AuthError, match=reason):
        auth.authenticate_token(redis_client, token)


def test_authenticate_token_uses_the_database_role(app, redis_client):
    admin_id = add_user(app, Role.ADMIN)
    with app.app_context():
        identity = auth.authenticate_token(redis_client, token_for(app, admin_id))
    assert identity == auth.Identity(user_id=admin_id, role=Role.ADMIN)
    assert identity.is_admin


def test_revoked_token_is_refused(app, redis_client):
    user_id = add_user(app)
    token = token_for(app, user_id)
    with app.app_context():
        claims = decode_token(token)
    auth.revoke_token(redis_client, claims["jti"], claims["exp"])
    assert not connect(app, token).is_connected()


def test_refuses_when_blocklist_cannot_be_checked(make_app):
    server = fakeredis.FakeServer()
    app = make_app()
    user_id = add_user(app)
    token = token_for(app, user_id)
    server.connected = False
    from app.extensions import init_redis

    init_redis("", client=fakeredis.FakeRedis(server=server, decode_responses=True))
    assert not connect(app, token).is_connected()
    # Anonymous connections need no verification and keep working.
    assert connect(app).is_connected()


def test_refuses_when_user_cannot_be_loaded(app, monkeypatch):
    user_id = add_user(app)
    token = token_for(app, user_id)

    def database_down(*_args, **_kwargs):
        raise OperationalError("SELECT", {}, Exception("connection refused"))

    monkeypatch.setattr(auth.db.session, "get", database_down)
    assert not connect(app, token).is_connected()


# --- forced re-authorisation (logout, deletion, role change) ------------------------------


def test_disconnect_untracks_socket(app, redis_client):
    user_id = add_user(app)
    client = connect(app, token_for(app, user_id))
    client.disconnect()
    assert redis_client.smembers(keys.user_sockets(user_id)) == set()


def test_disconnect_user_sockets_only_hits_that_user(app, redis_client):
    user_id, other_id = add_user(app), add_user(app)
    first = connect(app, token_for(app, user_id))
    second = connect(app, token_for(app, user_id))
    bystander = connect(app, token_for(app, other_id))

    with app.app_context():
        assert disconnect_user_sockets(user_id) == 2

    assert not first.is_connected()
    assert not second.is_connected()
    assert bystander.is_connected()
    assert redis_client.smembers(keys.user_sockets(user_id)) == set()


def test_role_change_takes_effect_after_forced_reconnect(app):
    user_id = add_user(app, Role.READER)
    token = token_for(app, user_id)
    client = connect(app, token)
    assert rooms_reached(app, client, ADMINS_ROOM) == set()

    with app.app_context():
        db.session.get(User, user_id).role = Role.ADMIN
        db.session.commit()
        disconnect_user_sockets(user_id)
    assert not client.is_connected()

    reconnected = connect(app, token)  # same token: authorisation comes from the database
    assert rooms_reached(app, reconnected, ADMINS_ROOM) == {ADMINS_ROOM}


def test_deleted_user_cannot_reconnect(app):
    user_id = add_user(app)
    token = token_for(app, user_id)
    client = connect(app, token)
    with app.app_context():
        db.session.delete(db.session.get(User, user_id))
        db.session.commit()
        disconnect_user_sockets(user_id)
    assert not client.is_connected()
    assert not connect(app, token).is_connected()


def test_logout_revokes_token_and_its_sockets(app, redis_client):
    user_id = add_user(app)
    token = token_for(app, user_id)
    client = connect(app, token)
    with app.app_context():
        claims = decode_token(token)
        auth.revoke_token(redis_client, claims["jti"], claims["exp"])
        disconnect_user_sockets(user_id)
    assert not client.is_connected()
    assert not connect(app, token).is_connected()


# --- shared auth helpers and the REST blocklist hook ------------------------------------


def test_revoked_token_ttl_matches_remaining_lifetime(redis_client):
    auth.revoke_token(redis_client, "jti-1", expires_at=1_000 + 600, now=1_000)
    assert redis_client.ttl(keys.jwt_blocklist("jti-1")) == 600
    assert auth.is_token_revoked(redis_client, "jti-1")
    auth.revoke_token(redis_client, "jti-2", expires_at=1_000, now=2_000)  # already expired
    assert redis_client.ttl(keys.jwt_blocklist("jti-2")) == 1


@pytest.mark.parametrize("value", ["1", "42", "999999999999999999"])
def test_parse_user_id_accepts_positive_decimal_strings(value):
    assert auth.parse_user_id(value) == int(value)


@pytest.mark.parametrize("value", [None, 1, "", "0", "-1", "1.5", " 1", "٣", "1" * 19, True])
def test_parse_user_id_rejects_everything_else(value):
    with pytest.raises(auth.AuthError):
        auth.parse_user_id(value)


def test_rest_blocklist_hook_rejects_revoked_and_fails_closed(make_app, redis_client):
    app = make_app()

    @app.get("/api/_test/protected")
    @jwt_required()
    def protected():
        return {"ok": True}

    user_id = add_user(app)
    token = token_for(app, user_id)
    headers = {"Authorization": f"Bearer {token}"}
    http = app.test_client()

    assert http.get("/api/_test/protected", headers=headers).status_code == 200

    with app.app_context():
        claims = decode_token(token)
    auth.revoke_token(redis_client, claims["jti"], claims["exp"])
    assert http.get("/api/_test/protected", headers=headers).status_code == 401

    redis_client.delete(keys.jwt_blocklist(claims["jti"]))
    server = fakeredis.FakeServer()
    server.connected = False
    from app.extensions import init_redis

    init_redis("", client=fakeredis.FakeRedis(server=server, decode_responses=True))
    assert http.get("/api/_test/protected", headers=headers).status_code == 401
