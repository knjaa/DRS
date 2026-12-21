"""Ratings and favorites (R16). Contract: docs/api/openapi.yaml.

* A rating is one row per (user, location), updated in place on a repeated PUT. The location's
  author may not rate it. Popular locations and the author ranking are invalidated after commit.
* A favorite is a relation with a composite primary key, so a repeated PUT or DELETE changes
  nothing (idempotent) and duplicates cannot exist.
"""

import logging
from types import SimpleNamespace
from typing import Any

import redis
import sqlalchemy as sa
from flask import Blueprint, g, jsonify
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import aliased

from ..extensions import db, get_redis
from ..models import Favorite, Location, Rating, Role
from ..services import cache
from .authorization import roles_required
from .common import ApiError, json_fields, not_found, register_error_handlers
from .locations import _AVERAGE, _FAVORITES, _body
from .paging import page_body, page_parameters, paginate, path_id

log = logging.getLogger(__name__)
bp = Blueprint("subscriptions", __name__)
register_error_handlers(bp)

_MEMBERS = (Role.READER, Role.AUTHOR)


def _rating(value: Any) -> int:
    # bool is an int subclass in Python; JSON true must not count as 1.
    if not isinstance(value, int) or isinstance(value, bool) or not 1 <= value <= 5:
        raise ValueError("Must be an integer from 1 to 5.")
    return value


def _location(location_id: int) -> Location:
    location = db.session.get(Location, location_id)
    if location is None:
        raise not_found()
    return location


def _invalidate(action) -> None:
    try:
        action(get_redis())
    except redis.RedisError:
        log.warning("Committed, but cache invalidation failed")


@bp.put("/locations/<location_id>/rating")
@roles_required(*_MEMBERS)
def rate_location(location_id: str):
    location_id = path_id(location_id, "location")
    value = json_fields({"value": _rating})["value"]
    location = _location(location_id)
    if location.author_id == g.identity.user_id:
        raise ApiError(
            403, "forbidden", "Only readers and authors other than the location owner may rate."
        )
    db.session.execute(
        insert(Rating)
        .values(user_id=g.identity.user_id, location_id=location_id, value=value)
        .on_conflict_do_update(constraint="uq_rating_user_location", set_={"value": value})
    )
    db.session.commit()
    _invalidate(cache.invalidate_on_rating_change)
    return jsonify({"value": value})


def _relation(model, location_id: str, add: bool) -> int:
    """Create or remove the caller's relation; return how many rows changed (0 or 1)."""
    location_id = path_id(location_id, "location")
    _location(location_id)
    keys = {"user_id": g.identity.user_id, "location_id": location_id}
    if add:
        stmt = insert(model).values(**keys).on_conflict_do_nothing()
    else:
        stmt = sa.delete(model).filter_by(**keys)
    # RETURNING instead of rowcount: ORM-executed inserts do not report a reliable rowcount.
    changed = len(db.session.execute(stmt.returning(model.location_id)).all())
    db.session.commit()
    return changed


@bp.put("/locations/<location_id>/favorite")
@roles_required(*_MEMBERS)
def add_favorite(location_id: str):
    if _relation(Favorite, location_id, True):
        _invalidate(cache.invalidate_on_favorite_change)
    return "", 204


@bp.delete("/locations/<location_id>/favorite")
@roles_required(*_MEMBERS)
def remove_favorite(location_id: str):
    if _relation(Favorite, location_id, False):
        _invalidate(cache.invalidate_on_favorite_change)
    return "", 204


_COLUMNS = [column.name for column in Location.__table__.columns]


def _rows_body(rows: list[sa.Row]) -> list[dict[str, Any]]:
    """`Location` bodies from rows selecting the location columns plus average and favorites."""
    items = []
    for row in rows:
        data = row._mapping
        location = SimpleNamespace(**{name: data[name] for name in _COLUMNS})
        items.append(_body(location, data["average"], data["favorites"]))
    return items


def _location_select() -> sa.Select:
    return sa.select(
        *Location.__table__.columns,
        _AVERAGE.label("average"),
        _FAVORITES.label("favorites"),
    )


@bp.get("/users/me/favorites")
@roles_required(*_MEMBERS)
def list_favorites():
    page, size = page_parameters()
    # An alias keeps the favorite-count subquery from correlating with the membership join.
    model = aliased(Favorite)
    stmt = (
        _location_select()
        .add_columns(model.created_at.label("since"))
        .join(model, model.location_id == Location.id)
        .where(model.user_id == g.identity.user_id)
    )
    total, rows = paginate(stmt, [("since", True), ("id", False)], page, size)
    return jsonify(page_body(_rows_body(rows), page, size, total))
