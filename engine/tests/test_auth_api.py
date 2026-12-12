"""Registration, login, logout and GET /users/me against PostgreSQL and fake Redis."""

import logging
import re
import threading
import time
from datetime import UTC, datetime, timedelta

import fakeredis
import jwt as pyjwt
import pytest
from flask_jwt_extended import create_access_token, create_refresh_token, decode_token, jwt_required
from sqlalchemy.exc import OperationalError

from app.api import auth as auth_api
from app.extensions import db, init_redis, socketio
from app.models import Role, User
from app.services import auth_guard, passwords
from app.services.cache import LOGIN_FAIL_WINDOW, LOGIN_LOCK_TTL, keys

PASSWORD = "example-only-123"
PROFILE = {
    "first_name": "Ana",
    "last_name": "Ivić",
    "email": "ana@example.org",
    "date_of_birth": "1999-01-09",
    "gender": "female",
    "country": "Serbia",
    "street": "River Lane",
    "street_number": "3A",
}
REGISTRATION = {**PROFILE, "password": PASSWORD}
PRIVATE_FIELDS = set(PROFILE) | {"id", "avatar_url", "role", "created_at"}


@pytest.fixture
def http(app):
    return app.test_client()


@pytest.fixture
def registered(http) -> int:
    response = http.post("/api/auth/register", json=REGISTRATION)
    assert response.status_code == 201
    return response.get_json()["id"]


def login(http, email=PROFILE["email"], password=PASSWORD):
    return http.post("/api/auth/login", json={"email": email, "password": password})


def bearer(token) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def token(http, registered) -> str:
    return login(http).get_json()["access_token"]


def assert_error(response, status, code, fields=None):
    """The contract's Error schema: exactly error, code and, for fields, details."""
    assert response.status_code == status
    body = response.get_json()
    assert body["code"] == code
    assert body["error"]
    if fields is None:
        assert set(body) == {"error", "code"}
    else:
        assert set(body) == {"error", "code", "details"}
        assert set(body["details"]) == set(fields)
        assert all(m and all(isinstance(x, str) for x in m) for m in body["details"].values())


def user_count(app) -> int:
    with app.app_context():
        return db.session.query(User).count()


def redis_down():
    server = fakeredis.FakeServer()
    server.connected = False
    init_redis("", client=fakeredis.FakeRedis(server=server, decode_responses=True))


def database_down(monkeypatch):
    def fail(*_args, **_kwargs):
        raise OperationalError("SELECT secret-sql", {}, Exception("connection refused"))

    monkeypatch.setattr(db.session, "get", fail)
    monkeypatch.setattr(db.session, "scalar", fail)
    monkeypatch.setattr(db.session, "flush", fail)


def in_parallel(count, call) -> list:
    """Run call(index) in `count` threads released together; returns the results."""
    barrier = threading.Barrier(count)
    results = []

    def run(index):
        barrier.wait()
        results.append(call(index))

    threads = [threading.Thread(target=run, args=(i,)) for i in range(count)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert len(results) == count
    return results


# --- registration -------------------------------------------------------------------------


def test_register_returns_the_private_profile(app, http):
    response = http.post("/api/auth/register", json=REGISTRATION)
    assert response.status_code == 201
    body = response.get_json()
    assert set(body) == PRIVATE_FIELDS
    assert {name: body[name] for name in PROFILE} == PROFILE
    assert body["role"] == "reader"
    assert body["avatar_url"] is None
    assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", body["created_at"])
    age = datetime.now(UTC) - datetime.fromisoformat(body["created_at"])
    assert abs(age) < timedelta(minutes=1)
    with app.app_context():
        assert db.session.get(User, body["id"]).role is Role.READER


def test_password_is_hashed_and_never_exposed(app, http, caplog):
    caplog.set_level(logging.DEBUG)
    response = http.post("/api/auth/register", json=REGISTRATION)
    with app.app_context():
        stored = db.session.query(User).one().password_hash
    assert stored.startswith("scrypt:")
    assert PASSWORD not in stored
    token = login(http).get_json()["access_token"]
    login(http, password="another-wrong-one")
    profile = http.get("/api/users/me", headers=bearer(token))
    for secret in (PASSWORD, stored, "another-wrong-one", token):
        assert secret not in response.text + profile.text
        assert secret not in caplog.text


def test_email_is_normalized_everywhere(http):
    response = http.post("/api/auth/register", json={**REGISTRATION, "email": "ANA@Example.ORG"})
    assert response.get_json()["email"] == "ana@example.org"
    assert login(http, "ana@example.org").status_code == 200
    assert login(http, "Ana@EXAMPLE.org").status_code == 200
    again = http.post("/api/auth/register", json={**REGISTRATION, "email": "aNa@example.org"})
    assert_error(again, 409, "conflict")


def test_duplicate_email_keeps_the_first_account(app, http, registered):
    other = {**REGISTRATION, "first_name": "Eve", "password": "different-password"}
    assert_error(http.post("/api/auth/register", json=other), 409, "conflict")
    assert user_count(app) == 1
    assert login(http).status_code == 200


def test_concurrent_registration_creates_one_account(app):
    def register(_index):
        return app.test_client().post("/api/auth/register", json=REGISTRATION).status_code

    assert sorted(in_parallel(6, register)) == [201] + [409] * 5
    assert user_count(app) == 1


@pytest.mark.parametrize("field", list(REGISTRATION))
def test_every_registration_field_is_required(app, http, field):
    body = {k: v for k, v in REGISTRATION.items() if k != field}
    assert_error(http.post("/api/auth/register", json=body), 422, "validation_error", [field])
    assert user_count(app) == 0


@pytest.mark.parametrize(
    ("field", "value"),
    [
        *[(field, value) for field in REGISTRATION for value in (None, 7, "", ["x"], {})],
        *[(field, "   ") for field in PROFILE],
        *[(field, "a\x00b") for field in PROFILE],
        *[(field, "a\ud800bcdefgh") for field in REGISTRATION],
        ("first_name", "x" * 81),
        ("last_name", "x" * 81),
        ("country", "x" * 81),
        ("street", "x" * 121),
        ("street_number", "x" * 21),
        ("email", "ana"),
        ("email", "@example.org"),
        ("email", "ana@"),
        ("email", "a@b@example.org"),
        ("email", "ana @example.org"),
        ("email", "ana@example.org\n"),
        ("email", "x" * 250 + "@example.org"),
        ("password", "short77"),
        ("password", "x" * 129),
        ("gender", "FEMALE"),
        ("date_of_birth", "19990109"),
        ("date_of_birth", "1999-W01-1"),
        ("date_of_birth", "2001-02-29"),
        ("date_of_birth", "1999-01-09T00:00:00Z"),
        ("date_of_birth", datetime.now(UTC).date().isoformat()),
        ("date_of_birth", "9999-01-01"),
    ],
)
def test_invalid_registration_fields(app, http, field, value):
    response = http.post("/api/auth/register", json={**REGISTRATION, field: value})
    assert_error(response, 422, "validation_error", [field])
    assert user_count(app) == 0


def test_all_invalid_fields_are_reported_together(http):
    body = {**REGISTRATION, "email": "x", "password": "x", "gender": "x"}
    response = http.post("/api/auth/register", json=body)
    assert_error(response, 422, "validation_error", ["email", "password", "gender"])


@pytest.mark.parametrize("length", [8, 128])
def test_password_length_limits_are_inclusive_and_whitespace_is_kept(http, length):
    password = " " + "ž" * (length - 2) + " "
    body = {**REGISTRATION, "password": password}
    assert http.post("/api/auth/register", json=body).status_code == 201
    assert login(http, password=password.strip()).status_code == 401
    assert login(http, password=password).status_code == 200


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("role", "admin"),
        ("role", "reader"),
        ("id", 1),
        ("user_id", 1),
        ("password_hash", "x"),
        ("created_at", "2020-01-01T00:00:00Z"),
        ("avatar_url", "https://example.org/a.png"),
    ],
)
def test_server_controlled_fields_are_rejected(app, http, field, value):
    response = http.post("/api/auth/register", json={**REGISTRATION, field: value})
    assert_error(response, 422, "validation_error", [field])
    assert user_count(app) == 0


@pytest.mark.parametrize("path", ["/api/auth/register", "/api/auth/login"])
def test_unreadable_bodies(http, path):
    def post(data, content_type="application/json"):
        return http.post(path, data=data, content_type=content_type)

    assert_error(post("{"), 400, "bad_request")
    assert_error(post(""), 400, "bad_request")
    assert_error(post(b"\xff\xfe"), 400, "bad_request")
    assert_error(post("[" * 50_000), 400, "bad_request")
    assert_error(post('"' + "x" * 70_000 + '"'), 400, "bad_request")
    assert_error(post("[]"), 422, "validation_error", ["body"])
    assert_error(post("null"), 422, "validation_error", ["body"])
    assert_error(post("{}", "text/plain"), 415, "unsupported_media_type")
    assert_error(post("a=b", "application/x-www-form-urlencoded"), 415, "unsupported_media_type")


def test_registration_reports_database_failure_without_leaking(http, monkeypatch, caplog):
    database_down(monkeypatch)
    response = http.post("/api/auth/register", json=REGISTRATION)
    assert_error(response, 503, "service_unavailable")
    assert "secret-sql" not in response.text + caplog.text


# --- login and lockout --------------------------------------------------------------------


def test_login_returns_a_60_minute_access_token(app, http, registered):
    response = login(http)
    assert response.status_code == 200
    body = response.get_json()
    assert set(body) == {"access_token", "token_type", "expires_in"}
    assert body["token_type"] == "Bearer"
    assert body["expires_in"] == 3600
    with app.app_context():
        claims = decode_token(body["access_token"])
    assert claims["sub"] == str(registered)
    assert claims["type"] == "access"
    assert claims["jti"]
    assert claims["exp"] - claims["iat"] == 3600
    assert "role" not in claims


def test_unknown_email_and_wrong_password_are_indistinguishable(http, registered, monkeypatch):
    checked = []
    real = passwords.check_password_hash
    monkeypatch.setattr(
        passwords, "check_password_hash", lambda h, p: checked.append(h) or real(h, p)
    )
    emails = [PROFILE["email"], "nobody@example.org"]
    for status, code in [(401, "unauthorized"), (401, "unauthorized"), (429, "login_locked")]:
        known, unknown = (login(http, email, "wrong") for email in emails)
        assert_error(known, status, code)
        assert_error(unknown, status, code)
        assert known.data == unknown.data
        assert known.headers.get("Retry-After") == unknown.headers.get("Retry-After")
    # Same work for both: one scrypt computation with the same parameters per attempt.
    assert len(checked) == 6
    assert len({h.split("$")[0] for h in checked}) == 1


def test_third_failure_locks_even_the_right_password(http, registered, redis_client):
    assert_error(login(http, password="wrong"), 401, "unauthorized")
    assert_error(login(http, password="wrong"), 401, "unauthorized")
    third = login(http, password="wrong")
    assert_error(third, 429, "login_locked")
    assert third.headers["Retry-After"] == "900"
    assert 890 < redis_client.ttl(keys.login_lock(PROFILE["email"])) <= LOGIN_LOCK_TTL

    redis_client.pexpire(keys.login_lock(PROFILE["email"]), 41_500)
    locked = login(http, email="ANA@example.org")
    assert_error(locked, 429, "login_locked")
    assert locked.headers["Retry-After"] == "42"
    # Attempts during the lock do not extend it.
    assert redis_client.ttl(keys.login_lock(PROFILE["email"])) <= 42


def test_lock_expiry_gives_a_fresh_start(http, registered, redis_client):
    for _ in range(3):
        login(http, password="wrong")
    redis_client.pexpire(keys.login_lock(PROFILE["email"]), 30)
    time.sleep(0.06)
    assert_error(login(http, password="wrong"), 401, "unauthorized")
    assert login(http).status_code == 200


def test_successful_login_clears_failures(http, registered, redis_client):
    for _ in range(2):
        login(http, password="wrong")
    assert login(http).status_code == 200
    assert not redis_client.exists(keys.login_failures(PROFILE["email"]))
    assert [login(http, password="wrong").status_code for _ in range(3)] == [401, 401, 429]


def test_failures_are_forgotten_15_minutes_after_the_first(redis_client):
    key = keys.login_failures("a@b.c")
    auth_guard.record_failure(redis_client, "a@b.c")
    assert 890 < redis_client.ttl(key) <= LOGIN_FAIL_WINDOW
    redis_client.expire(key, 100)
    auth_guard.record_failure(redis_client, "a@b.c")
    assert redis_client.ttl(key) <= 100  # a later failure keeps the window
    redis_client.pexpire(key, 20)
    time.sleep(0.04)
    assert auth_guard.record_failure(redis_client, "a@b.c") == 0
    assert redis_client.get(key) == "1"


def test_one_account_does_not_lock_another(http, registered):
    for _ in range(3):
        login(http, "nobody@example.org", "wrong")
    assert login(http).status_code == 200


def test_lock_without_expiry_still_locks(redis_client):
    redis_client.set(keys.login_lock("a@b.c"), "1")
    assert auth_guard.lock_remaining(redis_client, "a@b.c") == LOGIN_LOCK_TTL


def test_concurrent_failures_count_exactly(app, registered, redis_client):
    def attempt(_index):
        return login(app.test_client(), password="wrong").status_code

    assert sorted(in_parallel(10, attempt)) == [401, 401] + [429] * 8
    assert redis_client.exists(keys.login_lock(PROFILE["email"]))


def test_parallel_right_and_wrong_passwords(app, registered, redis_client):
    """Successes clear the counter, failures build it up; the outcome must fit some order."""

    def attempt(index):
        password = PASSWORD if index % 3 == 0 else "wrong"
        return index % 3 == 0, login(app.test_client(), password=password).status_code

    results = in_parallel(12, attempt)
    statuses = [status for _, status in results]
    assert all(status in ({200, 429} if right else {401, 429}) for right, status in results)
    # Never more than two failures after each success, or before the first one.
    assert statuses.count(401) <= 2 * (statuses.count(200) + 1)
    locked = bool(redis_client.exists(keys.login_lock(PROFILE["email"])))
    assert locked == (429 in statuses)
    assert not (locked and redis_client.exists(keys.login_failures(PROFILE["email"])))
    assert login(app.test_client()).status_code == (429 if locked else 200)


def test_parallel_right_passwords_all_succeed(app, registered):
    statuses = in_parallel(8, lambda _index: login(app.test_client()).status_code)
    assert statuses == [200] * 8


def test_password_hashing_is_bounded(monkeypatch):
    running, peak, lock = 0, 0, threading.Lock()

    def slow_check(*_args):
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        time.sleep(0.02)
        with lock:
            running -= 1
        return True

    monkeypatch.setattr(passwords, "check_password_hash", slow_check)
    assert in_parallel(12, lambda _index: passwords.verify_password("x", "y")) == [True] * 12
    assert peak == 4


def test_login_holds_no_database_connection_while_hashing(app, http, registered, monkeypatch):
    in_use = []

    def verify(*_args):
        in_use.append(db.engine.pool.checkedout())
        return True

    monkeypatch.setattr(auth_api, "verify_password", verify)
    assert login(http).status_code == 200
    assert in_use == [0]


def test_right_guess_in_a_parallel_burst_is_not_revealed_after_the_lock(
    http, registered, redis_client, monkeypatch
):
    def verify_while_others_fail(*_args):
        for _ in range(3):
            auth_guard.record_failure(redis_client, PROFILE["email"])
        return True

    monkeypatch.setattr(auth_api, "verify_password", verify_while_others_fail)
    assert_error(login(http), 429, "login_locked")
    assert redis_client.exists(keys.login_lock(PROFILE["email"]))


@pytest.mark.parametrize(
    ("body", "fields"),
    [
        ({}, ["email", "password"]),
        ({"email": "ana@example.org"}, ["password"]),
        ({"email": "ana@example.org", "password": ""}, ["password"]),
        ({"email": "ana@example.org", "password": "x" * 129}, ["password"]),
        ({"email": "ana@example.org", "password": "\ud800"}, ["password"]),
        ({"email": "ana", "password": "x"}, ["email"]),
        ({"email": "ana@example.org", "password": "x", "role": "admin"}, ["role"]),
    ],
)
def test_invalid_login_input_is_not_a_failed_attempt(http, redis_client, body, fields):
    assert_error(http.post("/api/auth/login", json=body), 422, "validation_error", fields)
    assert redis_client.keys("auth:*") == []


def test_login_fails_closed_without_redis(http, registered):
    redis_down()
    assert_error(login(http), 503, "service_unavailable")


def test_login_fails_closed_when_redis_stops_during_the_attempt(http, registered, monkeypatch):
    server = fakeredis.FakeServer()
    init_redis("", client=fakeredis.FakeRedis(server=server, decode_responses=True))

    def verify_then_lose_redis(*_args):
        server.connected = False
        return True

    monkeypatch.setattr(auth_api, "verify_password", verify_then_lose_redis)
    assert_error(login(http), 503, "service_unavailable")


def test_login_database_failure_is_not_a_failed_attempt(
    http, registered, monkeypatch, redis_client
):
    database_down(monkeypatch)
    assert_error(login(http), 503, "service_unavailable")
    assert redis_client.keys("auth:*") == []


def test_retry_after_is_readable_by_the_allowed_origin_only(http):
    def attempt(origin):
        return http.post(
            "/api/auth/login",
            json={"email": "nobody@example.org", "password": "x"},
            headers={"Origin": origin},
        )

    for _ in range(2):
        attempt("http://localhost:5173")
    allowed = attempt("http://localhost:5173")
    assert allowed.status_code == 429
    assert allowed.headers["Access-Control-Allow-Origin"] == "http://localhost:5173"
    assert allowed.headers["Access-Control-Expose-Headers"] == "Retry-After"
    assert "Access-Control-Allow-Origin" not in attempt("https://evil.example").headers


# --- access tokens, GET /users/me ---------------------------------------------------------


@pytest.mark.parametrize("role", list(Role))
def test_profile_for_every_role(app, http, registered, token, role):
    with app.app_context():
        db.session.get(User, registered).role = role
        db.session.commit()
    response = http.get("/api/users/me", headers=bearer(token))
    assert response.status_code == 200
    body = response.get_json()
    assert set(body) == PRIVATE_FIELDS
    assert {name: body[name] for name in PROFILE} == PROFILE
    assert body["id"] == registered
    assert body["role"] == role.value  # current database role


def test_profile_shows_only_the_caller(http, token):
    other = {**REGISTRATION, "email": "eve@example.org", "first_name": "Eve"}
    http.post("/api/auth/register", json=other)
    eve = login(http, "eve@example.org").get_json()["access_token"]
    assert http.get("/api/users/me", headers=bearer(eve)).get_json()["first_name"] == "Eve"
    assert http.get("/api/users/me", headers=bearer(token)).get_json()["first_name"] == "Ana"


def test_created_at_is_utc_whatever_the_database_time_zone(app, http, registered, token):
    expected = http.get("/api/users/me", headers=bearer(token)).get_json()["created_at"]
    with app.app_context():
        name = db.engine.url.database
        with db.engine.begin() as connection:
            connection.exec_driver_sql(f"ALTER DATABASE {name} SET timezone TO 'Asia/Tokyo'")
        try:
            db.engine.dispose()
            body = http.get("/api/users/me", headers=bearer(token)).get_json()
        finally:
            with db.engine.begin() as connection:
                connection.exec_driver_sql(f"ALTER DATABASE {name} RESET timezone")
    assert body["created_at"] == expected


def _claims(**changes):
    def make(app, user_id):
        now = int(time.time())
        claims = {"sub": str(user_id), "jti": "j", "type": "access", "iat": now, "exp": now + 60}
        claims.update(changes)
        claims = {k: v for k, v in claims.items() if v is not None}
        return pyjwt.encode(claims, app.config["JWT_SECRET_KEY"], algorithm="HS256")

    return make


def _foreign_key(_app, user_id):
    now = int(time.time())
    claims = {"sub": str(user_id), "jti": "j", "type": "access", "iat": now, "exp": now + 60}
    return pyjwt.encode(claims, "another-secret-key-that-is-long-enough", algorithm="HS256")


def _unsigned(_app, user_id):
    now = int(time.time())
    claims = {"sub": str(user_id), "jti": "j", "type": "access", "iat": now, "exp": now + 60}
    return pyjwt.encode(claims, None, algorithm="none")


def _refresh(_app, user_id):
    return create_refresh_token(identity=str(user_id))


BAD_TOKENS = [
    pytest.param(lambda app, uid: "not-a-jwt", id="malformed"),
    pytest.param(lambda app, uid: "ž.ž.ž", id="non-ascii"),
    pytest.param(_foreign_key, id="foreign-signature"),
    pytest.param(_unsigned, id="unsigned"),
    pytest.param(_claims(exp=1), id="expired"),
    pytest.param(_claims(exp=None), id="no-expiry"),
    pytest.param(_claims(jti=None), id="no-jti"),
    pytest.param(_claims(sub=None), id="no-identity"),
    pytest.param(_claims(sub="abc"), id="bad-identity"),
    pytest.param(_claims(sub="424242"), id="unknown-user"),
    pytest.param(_refresh, id="refresh-token"),
]


@pytest.mark.parametrize(("method", "path"), [("GET", "/users/me"), ("POST", "/auth/logout")])
@pytest.mark.parametrize("make_token", BAD_TOKENS)
def test_bad_tokens_are_unauthorized(app, http, registered, redis_client, make_token, method, path):
    with app.app_context():
        bad = make_token(app, registered)
    response = http.open(f"/api{path}", method=method, headers=bearer(bad))
    assert_error(response, 401, "unauthorized")
    assert redis_client.keys("jwt:*") == []


def test_a_hand_made_token_with_valid_claims_is_accepted(app, http, registered):
    """Guards the list above: those tokens fail for the stated reason only."""
    good = _claims()(app, registered)
    assert http.get("/api/users/me", headers=bearer(good)).status_code == 200


@pytest.mark.parametrize("header", [None, "", "Bearer", "Bearer ", ",", "Basic YTpi", "Bearer a b"])
def test_missing_or_malformed_authorization_header(http, header):
    headers = {} if header is None else {"Authorization": header}
    assert_error(http.get("/api/users/me", headers=headers), 401, "unauthorized")
    assert_error(http.post("/api/auth/logout", headers=headers), 401, "unauthorized")


def test_deleted_user_is_unauthorized(app, http, registered, token):
    with app.app_context():
        db.session.delete(db.session.get(User, registered))
        db.session.commit()
    assert_error(http.get("/api/users/me", headers=bearer(token)), 401, "unauthorized")
    assert_error(login(http), 401, "unauthorized")


def test_protected_operations_fail_closed_without_redis(http, token):
    redis_down()
    assert_error(http.get("/api/users/me", headers=bearer(token)), 503, "service_unavailable")
    assert_error(http.post("/api/auth/logout", headers=bearer(token)), 503, "service_unavailable")


def test_protected_operations_fail_closed_without_database(http, token, monkeypatch, redis_client):
    database_down(monkeypatch)
    assert_error(http.get("/api/users/me", headers=bearer(token)), 503, "service_unavailable")
    assert_error(http.post("/api/auth/logout", headers=bearer(token)), 503, "service_unavailable")
    assert redis_client.keys("jwt:*") == []


@pytest.mark.parametrize("header", [None, "Bearer", "Bearer nonsense", "expired", "revoked"])
def test_plain_jwt_required_routes_use_the_contract_error(make_app, redis_client, header):
    app = make_app()

    @app.get("/api/_test/jwt")
    @jwt_required()
    def protected():
        return {}

    with app.app_context():
        if header == "expired":
            header = f"Bearer {create_access_token('1', expires_delta=timedelta(seconds=-5))}"
        elif header == "revoked":
            revoked = create_access_token("1")
            redis_client.set(keys.jwt_blocklist(decode_token(revoked)["jti"]), "1")
            header = f"Bearer {revoked}"
    headers = {} if header is None else {"Authorization": header}
    assert_error(app.test_client().get("/api/_test/jwt", headers=headers), 401, "unauthorized")


# --- logout -------------------------------------------------------------------------------


def test_logout_revokes_only_this_token_until_it_expires(app, http, token, redis_client):
    other = login(http).get_json()["access_token"]
    response = http.post("/api/auth/logout", headers=bearer(token))
    assert response.status_code == 204
    assert response.data == b""

    with app.app_context():
        claims = decode_token(token)
    remaining = claims["exp"] - time.time()
    ttl = redis_client.pttl(keys.jwt_blocklist(claims["jti"])) / 1000
    assert remaining - 1 < ttl < remaining + 2

    assert_error(http.get("/api/users/me", headers=bearer(token)), 401, "unauthorized")
    assert_error(http.post("/api/auth/logout", headers=bearer(token)), 401, "unauthorized")
    assert http.get("/api/users/me", headers=bearer(other)).status_code == 200


def test_logout_disconnects_sockets_and_they_must_reauthorize(app, http, token):
    other = login(http).get_json()["access_token"]

    def connect(value):
        return socketio.test_client(app, auth={"token": value})

    first, second = connect(token), connect(other)
    assert first.is_connected()
    assert second.is_connected()
    assert http.post("/api/auth/logout", headers=bearer(token)).status_code == 204
    assert not first.is_connected()
    assert not second.is_connected()
    assert not connect(token).is_connected()
    assert connect(other).is_connected()  # another session of the same user stays valid


def _failing_disconnect(monkeypatch, failures):
    calls = []

    def disconnect(user_id):
        calls.append(user_id)
        if len(calls) <= failures:
            raise auth_api.redis.ConnectionError("down")

    monkeypatch.setattr(auth_api, "disconnect_user_sockets", disconnect)
    return calls


def test_logout_retries_a_failed_socket_disconnect(http, registered, token, monkeypatch):
    calls = _failing_disconnect(monkeypatch, failures=1)
    assert http.post("/api/auth/logout", headers=bearer(token)).status_code == 204
    assert calls == [registered, registered]


def test_logout_reports_sockets_that_could_not_be_disconnected(http, token, monkeypatch):
    calls = _failing_disconnect(monkeypatch, failures=9)
    response = http.post("/api/auth/logout", headers=bearer(token))
    assert_error(response, 503, "service_unavailable")
    assert len(calls) == 2
    # The token itself is revoked all the same.
    assert_error(http.get("/api/users/me", headers=bearer(token)), 401, "unauthorized")


def test_revocation_covers_the_last_fraction_of_a_second(redis_client):
    from app.services.auth import revoke_token

    revoke_token(redis_client, "jti", expires_at=1_000, now=989.3)
    assert redis_client.ttl(keys.jwt_blocklist("jti")) == 11


def test_yesterday_is_a_valid_birth_date(http):
    yesterday = datetime.now(UTC).date() - timedelta(days=1)
    body = {**REGISTRATION, "date_of_birth": yesterday.isoformat()}
    assert http.post("/api/auth/register", json=body).status_code == 201
