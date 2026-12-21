"""Offline contract checks. Only the last tests exercise Flask routes."""

import re
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import Mock

import fakeredis
import pytest
import yaml
from flask import Flask
from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate
from rq import Queue


class UniqueLoader(yaml.SafeLoader):
    def construct_mapping(self, node, deep=False):
        result = super().construct_mapping(node, deep)
        if len(result) != len(node.value):
            raise ValueError(f"Duplicate mapping key near {node.start_mark}")
        return result


SPEC = yaml.load(Path(__file__).with_name("openapi.yaml").read_text("utf-8"), Loader=UniqueLoader)
SCHEMAS = SPEC["components"]["schemas"]
OPS = [(path, verb, op) for path, item in SPEC["paths"].items() for verb, op in item.items()]
LIVE = {"getHealth", "enqueuePing", "getPing"}
AUTH = {"register", "login", "logout", "getProfile"}
ROLE_REQUESTS = {"requestAuthor", "myRoleRequests", "listRoleRequests", "decideRoleRequest"}
LOCATIONS = {"listLocations", "getLocation", "createLocation", "updateLocation", "deleteLocation"}
USERS = {"updateProfile", "replaceAvatar", "listUsers", "deleteUser"}
RATINGS = {"rateLocation", "listFavorites", "addFavorite", "removeFavorite"}
COMMENTS = {"listComments", "createComment"}
IMPLEMENTED = LIVE | AUTH | ROLE_REQUESTS | LOCATIONS | USERS | RATINGS | COMMENTS
PUBLIC = LIVE | {
    "register",
    "login",
    "getLocation",
    "listLocations",
    "listComments",
    "listCatches",
    "getRecord",
    "getForecast",
    "getAuthor",
    "rankAuthors",
}


@pytest.fixture(autouse=True)
def engine_imports(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "engine"))


def resolve(value):
    if "$ref" not in value:
        return value
    prefix, group, name = value["$ref"].rsplit("/", 2)
    assert prefix == "#/components"
    return SPEC["components"][group][name]


def walk(value):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from walk(child)
    elif isinstance(value, list):
        for child in value:
            yield from walk(child)


def exact(value):
    # Avoid binary floating point rounding when testing multipleOf on decimal measurements.
    if isinstance(value, dict):
        return {k: exact(v) for k, v in value.items()}
    if isinstance(value, list):
        return [exact(v) for v in value]
    return Decimal(str(value)) if isinstance(value, float) else value


def validator(schema):
    return Draft202012Validator(
        {**exact(schema), "components": {"schemas": exact(SCHEMAS)}},
        format_checker=FormatChecker(),
    )


def test_document():
    assert SPEC["openapi"] == "3.1.0"
    assert SPEC["servers"] == [{"url": "/api"}]
    for node in walk(SPEC):
        resolve(node)
    validate(SPEC)
    assert len({op["operationId"] for _, _, op in OPS}) == len(OPS)
    for schema in SCHEMAS.values():
        Draft202012Validator.check_schema(schema)


@pytest.mark.parametrize(("path", "verb", "op"), OPS, ids=[o["operationId"] for _, _, o in OPS])
def test_operation(path, verb, op):
    name = op["operationId"]
    assert not path.startswith("/api/")
    assert op["summary"]
    assert op["description"]
    assert op["tags"]
    assert op["x-implementation-status"] == ("implemented" if name in IMPLEMENTED else "proposed")
    assert op.get("x-development-only", False) == path.startswith("/system/")
    assert op["security"] == ([] if name in PUBLIC else [{"bearerAuth": []}])
    roles = set(op["x-roles"])
    assert roles <= {"reader", "author", "admin"}
    assert bool(roles) == (name not in PUBLIC)
    if name in {
        "listUsers",
        "deleteUser",
        "listRoleRequests",
        "decideRoleRequest",
        "getStatistics",
        "createReport",
        "getReport",
    }:
        assert roles == {"admin"}
    elif name in {"createLocation", "updateLocation", "deleteLocation"}:
        assert roles == {"author"}
    elif name in {"getProfile", "logout"}:
        assert roles == {"reader", "author", "admin"}
    elif name == "requestAuthor":
        assert roles == {"reader"}
    elif name not in PUBLIC:
        assert roles == {"reader", "author"}
    if roles:
        assert "401" in op["responses"]
    if roles and len(roles) < 3:
        assert "403" in op["responses"]
    params = [resolve(p) for p in op.get("parameters", [])]
    keys = {p["name"] for p in params if p["in"] == "path" and p["required"]}
    assert keys == set(re.findall(r"\{(\w+)\}", path))
    for p in params:
        validator(p["schema"]).validate(exact(p["example"]))
    if verb in {"get", "delete"}:
        assert "requestBody" not in op
    bodies = []
    if "requestBody" in op:
        bodies.append(op["requestBody"])
    for code, raw in op["responses"].items():
        response = resolve(raw)
        assert response["description"]
        for header in response.get("headers", {}).values():
            validator(header["schema"]).validate(header["example"])
        if code == "204":
            assert "content" not in response
            continue
        bodies.append(response)
    for body in bodies:
        for media in body["content"].values():
            examples = (
                [media["example"]]
                if "example" in media
                else [e["value"] for e in media["examples"].values()]
            )
            assert examples
            check = validator(media["schema"])
            for example in examples:
                check.validate(exact(example))


def test_privacy():
    forbidden = {
        "password",
        "password_hash",
        "jwt_secret_key",
        "secret_key",
        "database_url",
        "redis_url",
        "redis_key",
        "api_key",
        "api_secret",
    }
    for _, _, op in OPS:
        pending = [op["responses"]]
        visited = set()
        while pending:
            for node in walk(pending.pop()):
                if "$ref" in node and node["$ref"] not in visited:
                    visited.add(node["$ref"])
                    pending.append(resolve(node))
                assert not forbidden.intersection(k.lower() for k in node)
                if "properties" in node and "worker_host" in node["properties"]:
                    assert op["operationId"] == "getPing"
    for name in ("UserPublic", "Author", "AuthorProfile"):
        assert not {"email", "country", "street", "street_number", "date_of_birth"}.intersection(
            SCHEMAS[name]["properties"]
        )
    for name in ("Registration", "ProfilePatch"):
        schema = SCHEMAS[name]
        assert not schema["additionalProperties"]
        assert not {"role", "id", "author_id"}.intersection(schema["properties"])


def test_enums_and_login():
    from app.models.location import Difficulty
    from app.models.user import Gender, Role, RoleRequestStatus
    from app.services.cache import LOGIN_LOCK_TTL, LOGIN_MAX_FAILURES

    for enum, schema in [
        (Role, SCHEMAS["Role"]),
        (Gender, SCHEMAS["Registration"]["properties"]["gender"]),
        (Difficulty, SCHEMAS["LocationCreate"]["properties"]["difficulty"]),
        (RoleRequestStatus, SCHEMAS["RoleRequest"]["properties"]["status"]),
    ]:
        assert resolve(schema)["enum"] == [item.value for item in enum]
    assert LOGIN_MAX_FAILURES == 3
    assert LOGIN_LOCK_TTL == 900
    assert "password" in SCHEMAS["Registration"]["required"]
    assert SCHEMAS["Token"]["properties"]["expires_in"]["const"] == 3600
    locked = SPEC["paths"]["/auth/login"]["post"]["responses"]["429"]
    assert locked["headers"]["Retry-After"]["required"]


def test_decision():
    check = validator(SCHEMAS["Decision"])
    check.validate({"status": "approved"})
    check.validate({"status": "rejected", "rejection_reason": "Missing information"})
    for invalid in [
        {"status": "rejected"},
        {"status": "pending"},
        {"status": "approved", "rejection_reason": "No"},
        *[{"status": "rejected", "rejection_reason": v} for v in ("", " ", None)],
    ]:
        assert not check.is_valid(invalid)


@pytest.mark.parametrize(
    ("model", "field", "valid", "invalid"),
    [
        ("LocationCreate", "latitude", [-90, 0, 90], [-90.01, 90.01]),
        ("LocationCreate", "longitude", [-180, 180], [-181, 181]),
        ("LocationCreate", "target_fish", [["carp"]], [[], [""], None]),
        ("Rating", "value", [1, 5], [0, 6, 1.5]),
        ("CatchCreate", "weight_kg", [0.001, 2.123, 999.999], [-1, 0, 0.0001, 1000]),
        ("CatchCreate", "length_cm", [0.1, 45.6, 99999.9], [0, -1, 1.01, 100000]),
        ("CatchCreate", "caught_on", ["2024-02-29"], ["2026-02-29"]),
        ("Registration", "password", ["example-only"], ["", "short"]),
    ],
)
def test_limits(model, field, valid, invalid):
    for name in {model, model.replace("Create", "Patch")}:
        check = validator(SCHEMAS[name]["properties"][field])
        for value in valid:
            check.validate(exact(value))
        for value in invalid:
            assert not check.is_valid(exact(value))


def test_forecast():
    operation = SPEC["paths"]["/locations/{location_id}/forecast"]["get"]
    media = operation["responses"]["200"]["content"]["application/json"]
    from app.services.scoring import DayWeather, score_day

    for day in media["examples"]["fresh"]["value"]["days"]:
        weather = DayWeather(**{k: day[k] for k in DayWeather.__annotations__})
        assert score_day(weather).items() <= day.items()
    assert not validator(SCHEMAS["Forecast"]).is_valid(
        {"available": False, "stale": True, "note": "No data", "days": []}
    )


@pytest.fixture
def engine(monkeypatch):
    from app.api import health, register_blueprints, system

    app = Flask(__name__)
    app.config.update(TESTING=True, SYSTEM_DIAGNOSTICS_ENABLED=True)
    register_blueprints(app)
    queue = Queue(connection=fakeredis.FakeRedis())
    for module in (health, system):
        monkeypatch.setattr(module, "get_queue", lambda: queue)
        monkeypatch.setattr(module, "get_redis", lambda: queue.connection)
    monkeypatch.setattr(health, "db", Mock())
    monkeypatch.setattr(health, "schema_status", lambda: "ok")
    return app


def test_registered_routes(engine):
    actual = {
        (re.sub(r"<(?:\w+:)?(\w+)>", r"{\1}", rule.rule), verb.lower())
        for rule in engine.url_map.iter_rules()
        if rule.rule.startswith("/api/")
        for verb in rule.methods - {"OPTIONS", "HEAD"}
    }
    assert actual == {
        ("/api" + p, v) for p, v, o in OPS if o["x-implementation-status"] == "implemented"
    }


def check_response(result, name, status):
    assert result.status_code == status
    op = next(o for _, _, o in OPS if o["operationId"] == name)
    media = resolve(op["responses"][str(status)])["content"]["application/json"]
    validator(media["schema"]).validate(result.get_json())


@pytest.mark.parametrize("value", [None, "a" * 40, "abc", "z" * 40, "a" * 40 + "\n"])
def test_health_revision(engine, monkeypatch, value):
    if value is None:
        monkeypatch.delenv("RENDER_GIT_COMMIT", raising=False)
    else:
        monkeypatch.setenv("RENDER_GIT_COMMIT", value)
    response = engine.test_client().get("/api/health")
    check_response(response, "getHealth", 200)
    assert response.get_json()["commit_sha"] == (value if value == "a" * 40 else None)
    assert response.cache_control.no_store


def test_actual_responses(engine, monkeypatch):
    from app.api import health

    client = engine.test_client()
    check_response(client.get("/api/health"), "getHealth", 200)
    monkeypatch.setattr(health, "schema_status", lambda: "pending")
    check_response(client.get("/api/health"), "getHealth", 503)
    result = client.post("/api/system/ping", json={})
    check_response(result, "enqueuePing", 202)
    check_response(client.post("/api/system/ping", json={"sid": "!"}), "enqueuePing", 400)
    check_response(client.get("/api/system/jobs/" + result.json["job_id"]), "getPing", 200)
    check_response(client.get("/api/system/jobs/missing"), "getPing", 404)


def test_diagnostic_failures(engine, monkeypatch):
    from redis.exceptions import RedisError

    from app.api import system

    client = engine.test_client()
    ping = "/api/system/ping"
    check_response(client.post(ping, json=[]), "enqueuePing", 400)
    monkeypatch.setattr(system, "hit_rate_limit", Mock(return_value=False))
    check_response(client.post(ping), "enqueuePing", 429)
    monkeypatch.setattr(system, "hit_rate_limit", Mock(side_effect=RedisError))
    check_response(client.post(ping), "enqueuePing", 503)


@pytest.fixture
def auth_engine(engine, monkeypatch):
    """The real auth routes on fake Redis and a stand-in for the users table."""
    from flask_jwt_extended import JWTManager

    from app.api import auth, authorization, users
    from app.services import auth as identity

    engine.config.update(
        JWT_SECRET_KEY="fixture-only" * 4, JWT_ACCESS_TOKEN_EXPIRES=timedelta(minutes=60)
    )
    JWTManager(engine)
    store = fakeredis.FakeRedis(decode_responses=True)
    for module in (auth, authorization):
        monkeypatch.setattr(module, "get_redis", lambda: store)
    monkeypatch.setattr(auth, "disconnect_user_sockets", lambda user_id: 0)
    db = Mock()
    rows = []

    def insert():
        user = db.session.add.call_args.args[0]
        user.id, user.created_at = 1, datetime.now(UTC)
        rows.append(user)

    db.session.flush.side_effect = insert
    db.session.scalar.side_effect = lambda _query: rows[0]
    db.session.get.side_effect = lambda _model, _id: rows[0]
    for module in (auth, users, identity):
        monkeypatch.setattr(module, "db", db)
    return engine, db, store


def request_example(name):
    return operation(name)["requestBody"]["content"]["application/json"]["example"]


def test_auth_responses(auth_engine):
    app, _, _ = auth_engine
    client = app.test_client()
    registration = request_example("register")
    check_response(client.post("/api/auth/register", json=registration), "register", 201)
    result = client.post("/api/auth/login", json=request_example("login"))
    check_response(result, "login", 200)
    headers = {"Authorization": "Bearer " + result.json["access_token"]}
    check_response(client.get("/api/users/me", headers=headers), "getProfile", 200)
    result = client.post("/api/auth/logout", headers=headers)
    assert result.status_code == 204
    assert not result.data
    check_response(client.get("/api/users/me", headers=headers), "getProfile", 401)
    check_response(client.post("/api/auth/logout", headers=headers), "logout", 401)


def test_login_lock_response(auth_engine):
    client = auth_engine[0].test_client()
    client.post("/api/auth/register", json=request_example("register"))
    attempt = {"email": "ana@example.org", "password": "wrong"}
    for status in (401, 401, 429, 429):
        result = client.post("/api/auth/login", json=attempt)
        check_response(result, "login", status)
    header = operation("login")["responses"]["429"]["headers"]["Retry-After"]
    validator(header["schema"]).validate(int(result.headers["Retry-After"]))


@pytest.mark.parametrize("name", ["register", "login"])
def test_auth_input_errors(auth_engine, name):
    client = auth_engine[0].test_client()
    path = f"/api/auth/{name}"
    check_response(client.post(path, data="{", content_type="application/json"), name, 400)
    check_response(client.post(path, data="x"), name, 415)
    check_response(client.post(path, json=[]), name, 422)
    body = {**request_example(name), "role": "admin"}
    result = client.post(path, json=body)
    check_response(result, name, 422)
    assert list(result.json["details"]) == ["role"]


def test_auth_failures(auth_engine):
    from psycopg.errors import UniqueViolation
    from redis.exceptions import RedisError
    from sqlalchemy.exc import IntegrityError, OperationalError

    app, db, store = auth_engine
    client = app.test_client()
    registration = request_example("register")
    client.post("/api/auth/register", json=registration)
    token = client.post("/api/auth/login", json=request_example("login")).json["access_token"]
    for error, status in [
        (IntegrityError("", {}, UniqueViolation()), 409),
        (OperationalError("", {}, Exception()), 503),
    ]:
        db.session.flush.side_effect = error
        result = client.post("/api/auth/register", json=registration)
        check_response(result, "register", status)
    store.pttl = store.exists = Mock(side_effect=RedisError)
    check_response(client.post("/api/auth/login", json=request_example("login")), "login", 503)
    headers = {"Authorization": f"Bearer {token}"}
    check_response(client.get("/api/users/me", headers=headers), "getProfile", 503)
    check_response(client.post("/api/auth/logout", headers=headers), "logout", 503)


def test_access_rules(auth_engine, monkeypatch):
    """Every implemented protected operation enforces its documented security and x-roles."""
    from app.api import authorization
    from app.models import Role
    from app.services.auth import Identity

    client = auth_engine[0].test_client()
    for path, verb, op in OPS:
        if op["x-implementation-status"] != "implemented" or not op["security"]:
            continue
        url = "/api" + re.sub(r"\{\w+\}", "1", path)
        check_response(client.open(url, method=verb), op["operationId"], 401)
        for role in set(Role) - {Role(name) for name in op["x-roles"]}:
            caller = Identity(user_id=1, role=role)
            with monkeypatch.context() as patch:
                patch.setattr(authorization, "authenticate_token", lambda *_, c=caller: c)
                result = client.open(url, method=verb, headers={"Authorization": "Bearer x"})
            check_response(result, op["operationId"], 403)


def test_diagnostics_disabled():
    from app.api import register_blueprints

    app = Flask(__name__)
    app.config["SYSTEM_DIAGNOSTICS_ENABLED"] = False
    register_blueprints(app)
    assert not any(rule.rule.startswith("/api/system/") for rule in app.url_map.iter_rules())


def test_requirement_index():
    guide = Path(__file__).with_name("README.md").read_text("utf-8")
    table = guide.split("## Requirement coverage")[1].split("## Open decisions")[0]
    assert re.findall(r"^\| R(\d+) ", table, re.MULTILINE) == [str(i) for i in range(1, 33)]
    for _, _, op in OPS:
        assert re.search(rf"\b{op['operationId']}\b", table)


def test_role_injection():
    media = SPEC["paths"]["/auth/register"]["post"]["requestBody"]["content"]["application/json"]
    for role in ("author", "admin"):
        for name, data in [("Registration", media["example"]), ("ProfilePatch", {"country": "RS"})]:
            assert not validator(SCHEMAS[name]).is_valid({**data, "role": role})


def test_report_states():
    states = SPEC["paths"]["/reports/{job_id}"]["get"]["responses"]
    assert "application/pdf" in states["200"]["content"]
    assert states["200"]["headers"]["Content-Disposition"]["required"]
    assert states["202"]["headers"]["Retry-After"]["required"]
    assert {"403", "404", "410", "500", "503"} <= states.keys()


def operation(name):
    return next(op for _, _, op in OPS if op["operationId"] == name)


def json_response(name, status):
    return operation(name)["responses"][status]["content"]["application/json"]


@pytest.mark.parametrize(
    ("name", "status", "field", "invalid"),
    [
        ("register", "201", "role", "admin"),
        ("register", "201", "role", "author"),
        ("replaceAvatar", "200", "avatar_url", None),
        ("createLocation", "201", "image_url", None),
        ("enqueuePing", "400", "error", "queue unavailable"),
        ("enqueuePing", "429", "error", "invalid sid"),
        ("enqueuePing", "503", "error", "job not found"),
        ("getPing", "404", "error", "invalid sid"),
    ],
)
def test_operation_specific_response(name, status, field, invalid):
    media = json_response(name, status)
    assert not validator(media["schema"]).is_valid(exact({**media["example"], field: invalid}))


def test_role_request_lifecycle():
    created = json_response("requestAuthor", "201")
    decided = json_response("decideRoleRequest", "200")
    approved = {**decided["example"], "status": "approved", "rejection_reason": None}
    assert not validator(created["schema"]).is_valid(approved)
    assert not validator(decided["schema"]).is_valid(created["example"])
    validator(decided["schema"]).validate(approved)
    assert not validator(SCHEMAS["Decision"]).is_valid(
        {"status": "approved", "rejection_reason": None}
    )


@pytest.mark.parametrize("name", ["updateProfile", "updateLocation", "updateCatch"])
def test_patch_examples(name):
    body = next(iter(operation(name)["requestBody"]["content"].values()))
    assert not validator(body["schema"]).is_valid({})
    updated = json_response(name, "200")["example"]
    for key, value in body["example"].items():
        assert updated[key] == value


@pytest.mark.parametrize(
    ("name", "invalid"),
    [
        ("Email", "@example.org"),
        ("Email", "example@"),
        ("Email", "bad mail@example.org"),
        ("Timestamp", "2026-01-01T10:00:00+02:00"),
        ("Timestamp", "2026-02-29T00:00:00Z"),
        ("ImageUrl", "//external.example/image"),
        ("ImageUrl", "not a url"),
        ("ImageUrl", "javascript:void(0)"),
    ],
)
def test_wire_formats(name, invalid):
    assert not validator(SCHEMAS[name]).is_valid(invalid)


def test_image_and_multipart_examples():
    for url in ("/uploads/shore.jpg", "https://example.org/images/shore.jpg", None):
        validator(SCHEMAS["ImageUrl"]).validate(url)
    for name in ("createLocation", "updateLocation"):
        media = operation(name)["requestBody"]["content"]["multipart/form-data"]
        for field in ("tags", "target_fish"):
            assert media["encoding"][field] == {"style": "form", "explode": True}


def test_public_response_privacy():
    private = {"email", "date_of_birth", "country", "gender", "street", "street_number", "role"}
    for name in PUBLIC - LIVE - {"login", "register"}:
        pending = [operation(name)["responses"]["200"]]
        seen = set()
        while pending:
            for node in walk(pending.pop()):
                if "$ref" in node and node["$ref"] not in seen:
                    seen.add(node["$ref"])
                    pending.append(resolve(node))
                assert private.isdisjoint(node)


def test_diagnostic_identifiers():
    assert not validator(SCHEMAS["Ping"]).is_valid({"sid": "abc\n"})
    assert not validator(SCHEMAS["PingAccepted"]).is_valid({"job_id": "abc", "nonce": "12345678\n"})
    assert resolve(SPEC["components"]["parameters"]["job_id"]["schema"]) == SCHEMAS["JobId"]
    assert not validator(SCHEMAS["JobId"]).is_valid("abc\n")
