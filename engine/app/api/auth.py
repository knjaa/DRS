"""Registration, login and logout (R5-R8). Contract: docs/api/openapi.yaml."""

import logging
import re
from datetime import UTC, date, datetime
from typing import Any

import redis
from flask import Blueprint, Response, current_app, g, jsonify
from flask_jwt_extended import create_access_token
from psycopg.errors import UniqueViolation
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from ..extensions import db, get_redis
from ..models import Gender, Role, User
from ..realtime import disconnect_user_sockets
from ..services import auth_guard
from ..services.auth import revoke_token
from ..services.passwords import hash_password, verify_password
from .authorization import auth_required
from .common import (
    ApiError,
    email,
    json_fields,
    password,
    register_error_handlers,
    text,
)
from .users import user_private

log = logging.getLogger(__name__)

bp = Blueprint("auth", __name__)
register_error_handlers(bp)

_ISO_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _birth_date(value: Any) -> date:
    # date.fromisoformat() alone also accepts 20000101 and week dates.
    if not isinstance(value, str) or not _ISO_DATE.fullmatch(value):
        raise ValueError("Must be a date in the form YYYY-MM-DD.")
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        raise ValueError("Must be an existing calendar date.") from None
    if parsed >= datetime.now(UTC).date():
        raise ValueError("Must be before today.")
    return parsed


def _gender(value: Any) -> Gender:
    try:
        return Gender(value)
    except ValueError:
        raise ValueError(f"Must be one of: {', '.join(item.value for item in Gender)}.") from None


_REGISTRATION = {
    "first_name": text(80),
    "last_name": text(80),
    "email": email,
    "date_of_birth": _birth_date,
    "gender": _gender,
    "country": text(80),
    "street": text(120),
    "street_number": text(20),
    "password": password(8, 128),
}
_LOGIN = {"email": email, "password": password(1, 128)}


@bp.post("/register")
def register():
    fields = json_fields(_REGISTRATION)
    user = User(
        password_hash=hash_password(fields.pop("password")),
        role=Role.READER,
        **fields,
    )
    db.session.add(user)
    try:
        # The unique index decides, so concurrent registrations cannot both succeed.
        db.session.flush()
    except IntegrityError as exc:
        db.session.rollback()
        if not isinstance(exc.orig, UniqueViolation):
            raise
        raise ApiError(409, "conflict", "Email already registered.") from None
    body = user_private(user)  # before commit, which expires the loaded attributes
    db.session.commit()
    return jsonify(body), 201


def _locked(seconds: int) -> ApiError:
    return ApiError(
        429,
        "login_locked",
        "Three failed attempts or an active login lock.",
        headers={"Retry-After": str(seconds)},
    )


@bp.post("/login")
def login():
    fields = json_fields(_LOGIN)
    address = fields["email"]
    r = get_redis()
    if seconds := auth_guard.lock_remaining(r, address):
        raise _locked(seconds)

    user = db.session.scalar(select(User).where(User.email == address))
    user_id, password_hash = (user.id, user.password_hash) if user else (None, None)
    db.session.close()  # return the connection: hashing is slow and may wait for its turn
    # Unknown addresses cost the same hash computation and count as failures too.
    if not verify_password(password_hash, fields["password"]):
        if seconds := auth_guard.record_failure(r, address):
            raise _locked(seconds)
        raise ApiError(401, "unauthorized", "Incorrect email or password.")
    # A correct password does not count if parallel failures locked the address meanwhile.
    if seconds := auth_guard.record_success(r, address):
        raise _locked(seconds)

    lifetime = current_app.config["JWT_ACCESS_TOKEN_EXPIRES"]
    response = jsonify(
        access_token=create_access_token(identity=str(user_id)),
        token_type="Bearer",
        expires_in=int(lifetime.total_seconds()),
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@bp.post("/logout")
@auth_required
def logout():
    identity = g.identity
    revoke_token(get_redis(), identity.jti, identity.expires_at)
    try:
        disconnect_user_sockets(identity.user_id)
    except redis.RedisError as exc:
        # The token is already revoked, so the client cannot repeat this request: retry once
        # here. A second failure is reported as 503 (sockets may still be connected).
        log.warning("Socket disconnect after logout failed, retrying: %s", exc.__class__.__name__)
        disconnect_user_sockets(identity.user_id)
    return Response(status=204)
