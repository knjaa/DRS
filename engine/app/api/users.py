"""User accounts (R12, R13). Contract: docs/api/openapi.yaml.

* `GET/PATCH /users/me` and `PUT /users/me/avatar`: the caller's own profile. Personal fields
  only; the role is never accepted here (administrators change it through role requests).
* `GET /users` and `DELETE /users/{id}`: administration. Deleting an account cascades to its
  locations, ratings, favorites, follows, comments, catches and role requests. Administrator
  accounts cannot be deleted through the API (the team has not agreed on a policy for that).
  After the commit the user's sockets are disconnected, the rankings are invalidated and the
  orphaned images are removed.
"""

import logging
from datetime import UTC
from typing import Any

import redis
import sqlalchemy as sa
from flask import Blueprint, g, jsonify
from psycopg.errors import UniqueViolation
from sqlalchemy.exc import IntegrityError

from ..extensions import db, get_redis
from ..models import Catch, Comment, Location, Role, User
from ..realtime import disconnect_user_sockets
from ..services import cache, location_images
from .authorization import auth_required, roles_required
from .common import (
    ApiError,
    email,
    forbidden,
    json_fields,
    not_found,
    register_error_handlers,
    text,
    unauthorized,
)
from .paging import multipart, page_body, page_parameters, paginate, path_id, upload_image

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


def user_admin(row: Any) -> dict[str, Any]:
    """The `UserAdmin` schema: no birth date, gender or address."""
    return {
        "id": row.id,
        "first_name": row.first_name,
        "last_name": row.last_name,
        "avatar_url": row.avatar_url,
        "email": row.email,
        "role": row.role.value,
        "created_at": _timestamp(row.created_at),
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


@bp.get("")
@roles_required(Role.ADMIN)
def list_users():
    page, size = page_parameters()
    stmt = sa.select(User.__table__)
    total, rows = paginate(stmt, [("id", False)], page, size)
    return jsonify(page_body([user_admin(row) for row in rows], page, size, total))


def _images_of(user_id: int) -> list[str]:
    """Image URLs that disappear with the account, including other people's catches and
    comments at its locations (they cascade with the locations)."""
    own_locations = sa.select(Location.id).where(Location.author_id == user_id)
    queries = [
        sa.select(User.avatar_url).where(User.id == user_id),
        sa.select(Location.image_url).where(Location.author_id == user_id),
        sa.select(Catch.image_url).where(
            sa.or_(Catch.user_id == user_id, Catch.location_id.in_(own_locations))
        ),
        sa.select(Comment.image_url).where(
            sa.or_(Comment.user_id == user_id, Comment.location_id.in_(own_locations))
        ),
    ]
    urls: list[str] = []
    for query in queries:
        urls.extend(url for url in db.session.scalars(query) if url)
    return urls


@bp.delete("/<user_id>")
@roles_required(Role.ADMIN)
def delete_user(user_id: str):
    user_id = path_id(user_id, "user")
    user = db.session.get(User, user_id, with_for_update=True)
    if user is None:
        raise not_found()
    if user.role is Role.ADMIN:
        raise forbidden()
    images = _images_of(user_id)
    db.session.delete(user)
    db.session.commit()
    try:
        disconnect_user_sockets(user_id)
    except Exception as exc:
        log.warning("User deleted, sockets not disconnected: %s", type(exc).__name__)
    try:
        cache.invalidate_on_location_change(get_redis())
    except redis.RedisError:
        log.warning("User deleted, rankings not invalidated")
    location_images.cleanup_all(images)
    return "", 204
