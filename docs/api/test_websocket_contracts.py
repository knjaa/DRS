"""Validate decoded event arguments and exercise the two implemented system emitters.

The Engine tests cover the role_request:new emitter against PostgreSQL."""

import json
import re
from pathlib import Path
from unittest.mock import Mock

import fakeredis
import pytest
from flask import Flask
from flask_jwt_extended import JWTManager, create_access_token, create_refresh_token
from flask_socketio import SocketIO
from jsonschema import Draft202012Validator, FormatChecker
from redis.exceptions import RedisError
from test_openapi import SPEC, exact, resolve

ROOT = Path(__file__).resolve().parent
GUIDE = (ROOT / "websocket.md").read_text("utf-8")
TYPES = SPEC["components"]["schemas"]
OPS = {op["operationId"]: op for path in SPEC["paths"].values() for op in path.values()}
FIELDS = {
    "system:hello": {"sid", "authenticated"},
    "system:pong": {"pong", "worker_pid", "worker_host"},
    "role_request:new": {"id"},
    "catch:new": {"catch_id", "location_id", "species", "weight_kg", "length_cm", "caught_on"},
    "report:ready": {"job_id"},
}
IMPLEMENTED = {"system:hello", "system:pong", "role_request:new"}


def filename(event):
    return re.sub("[:_]", "-", event) + ".schema.json"


SCHEMAS = {
    event: json.loads((ROOT / "schemas" / filename(event)).read_text("utf-8")) for event in FIELDS
}


def check(event):
    return Draft202012Validator(exact(SCHEMAS[event]), format_checker=FormatChecker())


@pytest.mark.parametrize("event", FIELDS)
def test_documented_schema(event):
    schema = SCHEMAS[event]
    assert schema["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    Draft202012Validator.check_schema(schema)
    assert schema["title"] == event
    status = "implemented" if event in IMPLEMENTED else "proposed"
    assert schema["x-implementation-status"] == status
    assert schema["x-development-only"] == (event == "system:pong")
    assert f"| {event} | {status}" in GUIDE
    section = GUIDE.split(f"### {event}\n")[1].split("\n##")[0]
    assert f"(schemas/{filename(event)})" in section
    examples = re.findall(r"```json\n(.+?)\n```", section, re.S)
    assert [json.loads(example) for example in examples] == schema["examples"]
    assert examples
    assert set(schema["properties"]) == FIELDS[event]
    assert set(schema["required"]) == FIELDS[event]
    assert schema["additionalProperties"] is False
    validator = check(event)
    for example in schema["examples"]:
        validator.validate(exact(example))
        assert not validator.is_valid(exact({**example, "email": "private@example.org"}))
        for field in FIELDS[event]:
            missing = example.copy()
            missing.pop(field)
            assert not validator.is_valid(exact(missing))
            assert not validator.is_valid(exact({**example, field: []}))


@pytest.mark.parametrize(
    ("event", "key", "valid", "invalid"),
    [
        ("system:hello", "sid", ["sid-1"], ["", None]),
        ("system:hello", "authenticated", [True, False], [1, 0, "false"]),
        ("system:pong", "pong", ["0123abcd"], ["ABCD1234", "123", "abcd12345", "12345678\n"]),
        ("system:pong", "worker_pid", [1], [0, -1, True]),
        ("system:pong", "worker_host", ["host"], ["", None]),
        ("role_request:new", "id", [1, 2147483647], [0, 2147483648, "1", True]),
        ("catch:new", "catch_id", [1], [0, -1, 1.5]),
        ("catch:new", "location_id", [1], [0, "1", None]),
        ("catch:new", "weight_kg", [0.001, 999.999], [0, 0.0001, 1000, "5"]),
        ("catch:new", "length_cm", [0.1, 99999.9], [0, 0.01, 100000]),
        ("catch:new", "species", ["x" * 120], ["", "x" * 121]),
        ("catch:new", "caught_on", ["2024-02-29"], ["2025-02-29", "2026-01-01T10:00Z"]),
        ("report:ready", "job_id", ["a-b", "a" * 64], ["", 123, "a" * 65, "../report", "a\n"]),
    ],
)
def test_boundaries(event, key, valid, invalid):
    payload = SCHEMAS[event]["examples"][0]
    validator = check(event)
    for value in valid:
        validator.validate(exact({**payload, key: value}))
    for value in invalid:
        assert not validator.is_valid(exact({**payload, key: value}))


def test_rest_projections():
    def field(model, name):
        prop = TYPES[model]["properties"][name]
        return resolve(prop)

    assert SCHEMAS["role_request:new"]["properties"]["id"] == field("RoleRequest", "id")
    assert SCHEMAS["report:ready"]["properties"]["job_id"] == field("ReportPending", "job_id")
    for key, prop in SCHEMAS["catch:new"]["properties"].items():
        assert prop == field("Catch", "id" if key == "catch_id" else key)
    assert field("Catch", "location_id") == field("Location", "id")
    result = field("PingStatus", "result")["anyOf"][0]
    assert SCHEMAS["system:pong"]["properties"] == result["properties"]


@pytest.mark.parametrize(
    ("event", "operation", "roles", "refresh"),
    [
        ("role_request:new", "requestAuthor", ["reader"], "listRoleRequests"),
        ("catch:new", "createCatch", ["reader", "author"], "listCatches"),
        ("report:ready", "createReport", ["admin"], "getReport"),
        ("system:pong", "enqueuePing", [], "getPing"),
    ],
)
def test_rest_flow(event, operation, roles, refresh):
    row = next(line for line in GUIDE.splitlines() if line.startswith(f"| {event} |"))
    assert operation in row
    assert refresh in row
    assert event in OPS[operation]["description"]
    assert OPS[operation]["x-roles"] == roles
    status = SCHEMAS[event]["x-implementation-status"]
    assert OPS[operation]["x-implementation-status"] == status
    # listRoleRequests ships in its own change; the role request integration checks the pair.
    if event != "role_request:new":
        assert OPS[refresh]["x-implementation-status"] == status
    if event in {"role_request:new", "report:ready"}:
        assert OPS[refresh]["x-roles"] == ["admin"]
    if event == "catch:new":
        for name in ("addFollow", "removeFollow"):
            assert "after commit" in OPS[name]["description"]
            assert OPS[name]["x-roles"] == roles


@pytest.fixture
def realtime(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT.parents[1] / "engine"))
    from app import realtime

    store = fakeredis.FakeRedis()
    monkeypatch.setattr(realtime, "get_redis", lambda: store)
    return realtime


def test_rooms(realtime, monkeypatch):
    db = Mock()
    db.session.query.return_value.filter_by.return_value = [(3,)]
    monkeypatch.setattr(realtime, "db", db)
    assert realtime.ADMINS_ROOM == "admins"
    assert realtime.user_room(7) == "user:7"
    assert realtime.location_room(3) == "location:3"
    assert realtime._rooms_for(7, False) == ["user:7", "location:3"]
    assert realtime._rooms_for(7, True) == ["user:7", "admins", "location:3"]
    db.session.query.return_value.filter_by.assert_called_with(user_id=7)


@pytest.fixture
def connect(realtime):
    # Polling keeps real Socket.IO refusal packets visible without opening a network port.
    app = Flask(__name__)
    app.config.update(TESTING=True, SECRET_KEY="fixture-only" * 4)
    JWTManager(app)
    sio = SocketIO(app, async_mode="threading", async_handlers=False, monitor_clients=False)
    sio.on_event("connect", realtime.on_connect)
    client = app.test_client()

    def handshake(auth):
        path = "/socket.io/?EIO=4&transport=polling"
        opened = client.get(path).get_data(as_text=True)
        assert opened.startswith("0")
        session = path + "&sid=" + json.loads(opened[1:])["sid"]
        packet = "40" + (json.dumps(auth) if auth is not None else "")
        assert client.post(session, data=packet).status_code == 200
        packets = client.get(session).get_data(as_text=True).split("\x1e")
        client.post(session, data="1")
        return {p[:2]: json.loads(p[2:]) for p in packets if p[:2] in {"42", "44", "40"}}

    with app.app_context():
        yield handshake


@pytest.mark.parametrize("auth", [None, {}, {"token": None}, {"role": "admin"}])
def test_anonymous_hello(connect, auth):
    packets = connect(auth)
    name, payload = packets["42"]
    assert name == "system:hello"
    check(name).validate(payload)
    assert payload == {"sid": packets["40"]["sid"], "authenticated": False}


def test_authenticated_hello(connect, realtime, monkeypatch):
    from app.models.user import Role
    from app.services import auth
    from app.services.cache import keys

    db = Mock()
    db.session.get.return_value = Mock(id=7, role=Role.READER)
    monkeypatch.setattr(auth, "db", db)
    rooms = Mock(return_value=["user:7"])
    monkeypatch.setattr(realtime, "_rooms_for", rooms)
    token = create_access_token(identity="7", additional_claims={"role": "admin"})
    packets = connect({"token": token, "role": "admin"})
    # Once in the handler, and again when the supervisor confirms the connection.
    assert {call.args for call in rooms.call_args_list} == {(7, False)}
    name, payload = packets["42"]
    assert name == "system:hello"
    check(name).validate(payload)
    assert payload == {"sid": packets["40"]["sid"], "authenticated": True}
    assert realtime.get_redis().ttl(keys.user_sockets(7)) in (86399, 86400)


def test_refresh_token_refused(connect):
    token = create_refresh_token(identity="7")
    assert connect({"token": token}) == {"44": {"message": "unauthorized"}}


def test_account_lookup_failure(connect, realtime, monkeypatch):
    from app.services import auth

    db = Mock()
    monkeypatch.setattr(auth, "db", db)
    token = create_access_token(identity="7")
    db.session.get.return_value = None
    assert connect({"token": token}) == {"44": {"message": "unauthorized"}}
    db.session.get.side_effect = RuntimeError
    assert connect({"token": token}) == {"44": {"message": "authentication unavailable"}}


@pytest.mark.parametrize("token", ["", False, 7, [], {}, "malformed"])
def test_auth_refusal(connect, token):
    assert connect({"token": token}) == {"44": {"message": "unauthorized"}}


def test_unavailable(connect, realtime, monkeypatch):
    monkeypatch.setattr(realtime, "get_redis", Mock(side_effect=RedisError))
    assert connect({"token": "fixture"}) == {"44": {"message": "authentication unavailable"}}


def test_worker_ping(realtime, monkeypatch):
    from app.tasks import system

    emitter = Mock()
    monkeypatch.setattr(system, "emitter", lambda: emitter)
    monkeypatch.setattr(system.socket, "gethostname", lambda: "example-worker")
    result = system.ping("a1b2c3d4", "example-session-id")
    check("system:pong").validate(result)
    assert result["pong"] == "a1b2c3d4"
    emitter.emit.assert_called_once_with("system:pong", result, to="example-session-id")
    system.ping("a1b2c3d4")
    emitter.emit.assert_called_once()
