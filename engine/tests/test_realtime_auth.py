import threading
import time
import uuid
from datetime import date, timedelta

import fakeredis
import jwt as pyjwt
import pytest
import redis
import sqlalchemy as sa
from flask_jwt_extended import create_access_token, create_refresh_token, decode_token, jwt_required
from sqlalchemy.exc import OperationalError

from app import realtime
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


# --- changes while a socket connects, and token expiry ------------------------------------


def wait_until(condition, timeout=5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.01)
    return condition()


@pytest.fixture
def confirmations(monkeypatch):
    """Outcomes of every authorisation: the connect handler first, then the supervisor."""
    outcomes = []
    real = realtime._authorize

    def authorize(token):
        try:
            result = real(token)
        except Exception as exc:
            outcomes.append(exc.__class__.__name__)
            raise
        outcomes.append("ok")
        return result

    monkeypatch.setattr(realtime, "_authorize", authorize)
    return outcomes


def _log_out(app, redis_client, user_id, token):
    claims = decode_token(token)
    auth.revoke_token(redis_client, claims["jti"], claims["exp"])


def _delete_user(app, redis_client, user_id, token):
    db.session.delete(db.session.get(User, user_id))
    db.session.commit()


def _change_role(app, redis_client, user_id, token):
    db.session.get(User, user_id).role = Role.READER
    db.session.commit()


def _unfollow(app, redis_client, user_id, token):
    db.session.query(Follow).filter_by(user_id=user_id).delete()
    db.session.commit()


@pytest.mark.parametrize("change", [_log_out, _delete_user, _change_role, _unfollow])
@pytest.mark.parametrize("moment", ["before-tracking", "after-tracking"])
def test_change_during_connect_is_not_lost(
    app, redis_client, monkeypatch, confirmations, change, moment
):
    """The change and its disconnect request arrive while the connect handler still runs."""
    user_id = add_user(app, Role.ADMIN)
    with app.app_context():
        location = Location(
            author_id=add_user(app),
            name="Dunav",
            latitude=45.0,
            longitude=20.0,
            water_type="river",
            difficulty=Difficulty.BEGINNER,
        )
        db.session.add(location)
        db.session.flush()
        db.session.add(Follow(user_id=user_id, location_id=location.id))
        db.session.commit()
    token = token_for(app, user_id)
    known = []

    def interfere():
        if known:
            return

        def run():
            with app.app_context():
                change(app, redis_client, user_id, token)
                known.append(disconnect_user_sockets(user_id))

        thread = threading.Thread(target=run)
        thread.start()
        thread.join()

    if moment == "before-tracking":
        real_authorize = realtime._authorize

        def authorize_then_change(value):
            result = real_authorize(value)
            interfere()
            return result

        monkeypatch.setattr(realtime, "_authorize", authorize_then_change)
    else:
        real_join = realtime.join_room

        def change_then_join(room):
            interfere()
            real_join(room)

        monkeypatch.setattr(realtime, "join_room", change_then_join)

    client = connect(app, token)
    assert wait_until(lambda: not client.is_connected())
    assert known == [0 if moment == "before-tracking" else 1]
    assert len(confirmations) == 2
    assert wait_until(lambda: redis_client.keys("ws:user:*") == [])


def test_unchanged_authorisation_is_confirmed_once(app, confirmations):
    client = connect(app, token_for(app, add_user(app)))
    assert wait_until(lambda: len(confirmations) == 2)
    time.sleep(0.1)
    assert confirmations == ["ok", "ok"]
    assert client.is_connected()


def test_socket_is_closed_if_it_cannot_be_confirmed(app, monkeypatch):
    real = realtime._authorize
    results = iter([real])

    def fail_second_time(token):
        check = next(results, None)
        if check is None:
            raise redis.ConnectionError("down")
        return check(token)

    monkeypatch.setattr(realtime, "_authorize", fail_second_time)
    client = connect(app, token_for(app, add_user(app)))
    assert wait_until(lambda: not client.is_connected())


def test_socket_is_disconnected_when_its_token_expires(app, redis_client):
    user_id = add_user(app)
    anonymous = connect(app)
    lasting = connect(app, token_for(app, user_id))
    token = token_for(app, user_id, expires_delta=timedelta(seconds=2))
    with app.app_context():
        expires_at = decode_token(token)["exp"]
    expiring = connect(app, token)
    assert expiring.is_connected()

    assert wait_until(lambda: not expiring.is_connected())
    assert expires_at <= time.time() < expires_at + 1
    assert not connect(app, token).is_connected()
    assert lasting.is_connected()
    assert anonymous.is_connected()
    assert redis_client.scard(keys.user_sockets(user_id)) == 1


def test_supervisor_ends_with_the_connection(app, monkeypatch):
    finished = threading.Event()
    real = realtime._supervise

    def supervise(*args):
        real(*args)
        finished.set()

    monkeypatch.setattr(realtime, "_supervise", supervise)
    client = connect(app, token_for(app, add_user(app)))
    assert not finished.wait(0.2)
    client.disconnect()
    assert finished.wait(5)


def test_teardown_joins_supervisors_before_database_disposal(app, monkeypatch):
    tasks = []
    start = socketio.start_background_task

    def record_task(target, *args):
        task = start(target, *args)
        tasks.append(task)
        return task

    monkeypatch.setattr(socketio, "start_background_task", record_task)
    client = connect(app, token_for(app, add_user(app)))
    assert client.is_connected()
    (supervisor,) = tasks

    def check_stopped(_engine):
        assert not supervisor.is_alive()

    # Leave the socket open so fixture cleanup must stop its supervisor.
    with app.app_context():
        sa.event.listen(db.engine, "engine_disposed", check_stopped)


# --- connections that stay pending (the connect handler is slow to finish) ----------------


@pytest.fixture
def pending(app, monkeypatch):
    """Start a connection whose handler blocks after joining its rooms.

    Returns (sid, finish); finish() lets the handler complete and returns the client."""
    entered, release = threading.Event(), threading.Event()
    threads = []

    def blocking_emit(*_args, **_kwargs):
        entered.set()
        assert release.wait(10)

    def start(token):
        sids, clients = [], []
        real_start = socketio.start_background_task

        def remember_sid(target, *args):
            sids.append(args[1])
            return real_start(target, *args)

        monkeypatch.setattr(socketio, "start_background_task", remember_sid)
        monkeypatch.setattr(realtime, "emit", blocking_emit)
        thread = threading.Thread(target=lambda: clients.append(connect(app, token)))
        threads.append(thread)
        thread.start()
        assert entered.wait(5)

        def finish():
            release.set()
            thread.join(5)
            return clients[0]

        return sids[0], finish

    yield start
    release.set()
    for thread in threads:
        thread.join(5)


def members(room) -> set[str]:
    return {sid for sid, _ in socketio.server.manager.get_participants("/", room)}


@pytest.mark.parametrize("change", [None, _log_out, _delete_user, _change_role])
def test_connection_pending_past_the_timeout_loses_its_rooms(
    app, redis_client, monkeypatch, pending, change
):
    monkeypatch.setattr(realtime, "_CONNECT_TIMEOUT", 0.3)
    user_id = add_user(app, Role.ADMIN)
    token = token_for(app, user_id)
    sid, finish = pending(token)
    assert sid in members(ADMINS_ROOM)
    if change is not None:
        with app.app_context():
            change(app, redis_client, user_id, token)
            assert disconnect_user_sockets(user_id) == 1  # ignored by a pending connection

    # Access ends although the connection is still pending...
    assert wait_until(lambda: sid not in members(ADMINS_ROOM) | members(user_room(user_id)))
    assert not socketio.server.manager.is_connected(sid, "/")
    # ...and it is disconnected as soon as it completes, however late that is.
    time.sleep(0.2)
    client = finish()
    assert wait_until(lambda: not client.is_connected())
    assert sid not in members(ADMINS_ROOM) | members(user_room(user_id))


def test_token_expiry_ends_access_of_a_pending_connection(app, pending):
    user_id = add_user(app, Role.ADMIN)
    token = token_for(app, user_id, expires_delta=timedelta(seconds=2))
    with app.app_context():
        expires_at = decode_token(token)["exp"]
    sid, finish = pending(token)
    assert sid in members(ADMINS_ROOM)
    assert wait_until(lambda: sid not in members(ADMINS_ROOM) | members(user_room(user_id)))
    assert expires_at <= time.time() < expires_at + 1
    client = finish()
    assert wait_until(lambda: not client.is_connected())


@pytest.mark.parametrize("change", [None, _log_out, _change_role])
def test_connection_completing_within_the_timeout(app, redis_client, pending, change):
    user_id = add_user(app, Role.ADMIN)
    token = token_for(app, user_id)
    sid, finish = pending(token)
    if change is not None:
        with app.app_context():
            change(app, redis_client, user_id, token)
            disconnect_user_sockets(user_id)
    time.sleep(0.2)
    client = finish()
    if change is None:
        time.sleep(0.2)
        assert client.is_connected()
        assert sid in members(ADMINS_ROOM) & members(user_room(user_id))
    else:
        assert wait_until(lambda: not client.is_connected())
        assert sid not in members(ADMINS_ROOM) | members(user_room(user_id))


def test_failing_handler_refuses_the_connection_and_ends_supervision(app, monkeypatch):
    finished = threading.Event()
    real = realtime._supervise

    def supervise(*args):
        real(*args)
        finished.set()

    def fail(*_args, **_kwargs):
        raise RuntimeError("emit failed")

    monkeypatch.setattr(realtime, "_supervise", supervise)
    monkeypatch.setattr(realtime, "emit", fail)
    admin_id = add_user(app, Role.ADMIN)
    assert not connect(app, token_for(app, admin_id)).is_connected()
    assert finished.wait(5)
    assert members(ADMINS_ROOM) | members(user_room(admin_id)) == set()
