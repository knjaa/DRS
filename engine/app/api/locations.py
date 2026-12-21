"""Public location browsing (R14) and author-only management (R14-R15)."""

import logging
from datetime import UTC

import redis
import sqlalchemy as sa
from flask import Blueprint, g, jsonify
from sqlalchemy.dialects.postgresql import JSONB

from ..extensions import db, get_redis
from ..models import Catch, Comment, Favorite, Location, Rating, Role, User
from ..services import cache, location_images
from ..services.storage import ImageValidationError, StorageError
from .authorization import require_owner, roles_required
from .common import ApiError, forbidden, not_found, register_error_handlers, unauthorized
from .location_input import MAX_ID, filters, location_form

log = logging.getLogger(__name__)
bp = Blueprint("locations", __name__)
register_error_handlers(bp)


def _timestamp(value):
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z") if value else None


def _body(location, average, favorites):
    return {
        "id": location.id,
        "author_id": location.author_id,
        "name": location.name,
        "latitude": location.latitude,
        "longitude": location.longitude,
        "water_type": location.water_type,
        "target_fish": location.target_fish,
        "season": location.season,
        "time_of_day": location.time_of_day,
        "trip_duration": location.trip_duration,
        "difficulty": location.difficulty.value,
        "recommended_anglers": location.recommended_anglers,
        "equipment": location.equipment,
        "technique_steps": location.technique_steps,
        "tags": location.tags,
        "image_url": location.image_url,
        "created_at": _timestamp(location.created_at),
        "updated_at": _timestamp(location.updated_at),
        "average_rating": float(average) if average is not None else None,
        "favorite_count": favorites,
    }


# Separate correlated aggregates avoid multiplying ratings by the number of favorites.
_AVERAGE = (
    sa.select(sa.func.avg(Rating.value)).where(Rating.location_id == Location.id).scalar_subquery()
)
_FAVORITES = sa.select(sa.func.count()).where(Favorite.location_id == Location.id).scalar_subquery()


def _detail(location_id):
    row = db.session.execute(
        sa.select(Location, _AVERAGE, _FAVORITES).where(Location.id == location_id)
    ).one_or_none()
    if row is None:
        raise not_found()
    return _body(*row)


def _page(page, page_size, sort, **params):
    conditions = []
    if "q" in params:
        conditions.append(Location.name.icontains(params["q"], autoescape=True))
    if "species" in params:
        conditions.append(sa.cast(Location.target_fish, JSONB).contains([params["species"]]))
    if "water_type" in params:
        conditions.append(Location.water_type == params["water_type"])
    if "difficulty" in params:
        conditions.append(Location.difficulty == params["difficulty"])

    rank = {"popular": _FAVORITES, "rating": _AVERAGE, "newest": Location.created_at}[sort]
    order = (rank.desc().nulls_last(), Location.id)
    # Keep total and page in one PostgreSQL snapshot, including pages past the end.
    total = sa.select(sa.func.count().label("total")).select_from(Location).where(*conditions)
    count = total.subquery()
    rows = (
        sa.select(Location, _AVERAGE.label("average"), _FAVORITES.label("favorites"))
        .where(*conditions)
        .order_by(*order)
        .limit(page_size)
        .offset((page - 1) * page_size)
        .subquery()
    )
    location = sa.orm.aliased(Location, rows)
    key = {"popular": rows.c.favorites, "rating": rows.c.average, "newest": rows.c.created_at}[sort]
    result = db.session.execute(
        sa.select(count.c.total, location, rows.c.average, rows.c.favorites)
        .select_from(count.outerjoin(rows, sa.true()))
        .order_by(key.desc().nulls_last(), rows.c.id)
    ).all()
    return {
        "page": page,
        "page_size": page_size,
        "total": result[0].total,
        "items": [_body(loc, avg, fav) for _, loc, avg, fav in result if loc is not None],
    }


@bp.get("")
def list_locations():
    params = filters()
    if params == {"page": 1, "page_size": 20, "sort": "popular"}:
        return jsonify(
            cache.get_or_set_json(
                get_redis(),
                cache.keys.POPULAR_LOCATIONS,
                cache.POPULAR_LOCATIONS_TTL,
                lambda: _page(**params),
            )
        )
    return jsonify(_page(**params))


def _id(raw):
    if not raw.isascii() or not raw.isdecimal() or len(raw) > 10 or not 1 <= int(raw) <= MAX_ID:
        raise ApiError(422, "validation_error", "Invalid location ID.")
    return int(raw)


@bp.get("/<location_id>")
def get_location(location_id):
    return jsonify(_detail(_id(location_id)))


def _lock_author():
    role = db.session.scalar(
        sa.select(User.role).where(User.id == g.identity.user_id).with_for_update(read=True)
    )
    if role is None:
        raise unauthorized()
    if role != Role.AUTHOR:
        raise forbidden()


def _owned(location_id, *, lock=False):
    location = db.session.get(Location, location_id, with_for_update=lock)
    if location is None:
        raise not_found()
    require_owner(location.author_id)
    return location


def _invalidate(coordinates=None):
    try:
        store = get_redis()
        cache.invalidate_on_location_change(store)
        if coordinates:
            store.delete(
                cache.keys.weather_fresh(*coordinates), cache.keys.weather_last_known(*coordinates)
            )
    except redis.RedisError:
        log.warning("Location committed but cache invalidation failed")


def _save(location_id=None):
    creating = location_id is None
    previous_url = None if creating else _owned(location_id).image_url
    db.session.rollback()  # Don't hold a database connection while receiving/uploading files.
    values, image = location_form(creating=creating)
    new_url = old_url = old_coordinates = None
    if image:
        try:
            new_url = location_images.upload(*image)
        except ImageValidationError:
            raise ApiError(415, "unsupported_media_type", "Invalid image format or data.") from None
        except (StorageError, OSError):
            raise ApiError(503, "service_unavailable", "Image storage unavailable.") from None

    try:
        _lock_author()
        if creating:
            location = Location(author_id=g.identity.user_id)
            db.session.add(location)
        else:
            location = _owned(location_id, lock=True)
            if new_url and previous_url != location.image_url:
                raise ApiError(409, "conflict", "Location image changed during upload.")
            old_coordinates = (location.latitude, location.longitude)
        for field, value in values.items():
            setattr(location, field, value)
        if new_url:
            old_url, location.image_url = location.image_url, new_url
        db.session.flush()
        body = _detail(location.id)
        db.session.commit()
    except Exception:
        db.session.rollback()
        # Re-check committed references even if the commit outcome was uncertain.
        location_images.cleanup(new_url)
        raise

    if old_coordinates == (body["latitude"], body["longitude"]):
        old_coordinates = None
    _invalidate(old_coordinates)
    location_images.cleanup(old_url)
    return jsonify(body), 201 if creating else 200


@bp.post("")
@roles_required(Role.AUTHOR)
def create_location():
    return _save()


@bp.patch("/<location_id>")
@roles_required(Role.AUTHOR)
def update_location(location_id):
    return _save(_id(location_id))


def _dependent_images(location_id):
    """Catch and comment images that cascade away with the location."""
    urls = []
    for column in (Catch.image_url, Comment.image_url):
        urls.extend(
            db.session.scalars(sa.select(column).where(column.table.c.location_id == location_id))
        )
    return urls


@bp.delete("/<location_id>")
@roles_required(Role.AUTHOR)
def delete_location(location_id):
    _lock_author()
    location = _owned(_id(location_id), lock=True)
    images = [location.image_url, *_dependent_images(location.id)]
    coordinates = (location.latitude, location.longitude)
    db.session.delete(location)  # Foreign keys cascade to dependent records.
    db.session.commit()
    _invalidate(coordinates)
    location_images.cleanup_all(url for url in images if url)
    return "", 204
