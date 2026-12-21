"""User accounts (R13). Contract: docs/api/openapi.yaml.

`GET/PATCH /users/me` and `PUT /users/me/avatar`: the caller's own profile. Personal fields
only; the role is never accepted here (administrators change it through role requests).
"""

import logging
from datetime import UTC
from typing import Any

import redis
from flask import Blueprint, g, jsonify
from psycopg.errors import UniqueViolation
from sqlalchemy.exc import IntegrityError

from ..extensions import db, get_redis
from ..models import Role, User
from ..services import cache, location_images
from .authorization import auth_required, roles_required
from .common import ApiError, email, json_fields, register_error_handlers, text, unauthorized
from .paging import multipart, upload_image

log = logging.getLogger(__name__)
bp = Blueprint("users", __name__)
register_error_handlers(bp)


def _timestamp(value) -> str:
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def user_private(user: User) -> dict[str, Any]:
    """The `UserPrivate` schema: for the account owner only. Never includes the password hash."""
    return {
        "id": user.id,
        "first_name": user.first_name,
        "last_name": user.last_name,
        "avatar_url": user.avatar_url,
        "email": user.email,
        "date_of_birth": user.date_of_birth.isoformat(),
        "gender": user.gender.value,
        "country": user.country,
        "street": user.street,
        "street_number": user.street_number,
        "role": user.role.value,
        "created_at": _timestamp(user.created_at),
    }


def _me() -> User:
    user = db.session.get(User, g.identity.user_id)
    if user is None:  # deleted since the token was checked
        raise unauthorized()
    return user


def _refresh_author_cache() -> None:
    """The contract asks to refresh cached author details (names and avatars) after a change."""
    try:
        get_redis().delete(cache.keys.TOP_AUTHORS)
    except redis.RedisError:
        log.warning("Profile committed, author ranking not invalidated")


@bp.get("/me")
@auth_required
def get_profile():
    return jsonify(user_private(_me()))


@bp.patch("/me")
@roles_required(Role.READER, Role.AUTHOR)
def update_profile():
    from .auth import _birth_date, _gender  # auth imports this module

    parsers = {
        "first_name": text(80),
        "last_name": text(80),
        "email": email,
        "date_of_birth": _birth_date,
        "gender": _gender,
        "country": text(80),
        "street": text(120),
        "street_number": text(20),
    }
    values = json_fields(parsers, optional=parsers.keys())
    if not values:
        raise ApiError(
            422,
            "validation_error",
            "Request fields or parameters violate the documented constraints.",
            details={"body": ["Supply at least one field."]},
        )
    user = _me()
    for name, value in values.items():
        setattr(user, name, value)
    try:
        db.session.flush()
        body = user_private(user)
        db.session.commit()
    except IntegrityError as exc:
        db.session.rollback()
        if isinstance(exc.orig, UniqueViolation):
            raise ApiError(409, "conflict", "Email belongs to another account.") from None
        raise
    _refresh_author_cache()
    return jsonify(body)


@bp.put("/me/avatar")
@roles_required(Role.READER, Role.AUTHOR)
def replace_avatar():
    _me()
    db.session.rollback()  # no open transaction while the upload is received and stored
    _, image = multipart({}, required=set(), image_required=True, allow_empty=True)
    url = upload_image(image)
    try:
        user = db.session.get(User, g.identity.user_id, with_for_update=True)
        if user is None:
            raise unauthorized()
        old_url, user.avatar_url = user.avatar_url, url
        body = user_private(user)
        db.session.commit()
    except Exception:
        db.session.rollback()
        location_images.cleanup(url)
        raise
    location_images.cleanup(old_url)
    _refresh_author_cache()
    return jsonify(body)
