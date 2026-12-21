"""Location comments (R16). Contract: docs/api/openapi.yaml.

Anyone may read a location's comments (newest first). Readers and authors post with a title,
text and an optional image. After the comment commits, an e-mail job for the location's author
is queued for the RQ worker with the commenter's name, the location name and the comment. An
author commenting on their own location gets no e-mail. A failed queue never rolls the comment
back: it is logged, and the comment stays.
"""

import logging
from datetime import UTC
from typing import Any

import sqlalchemy as sa
from flask import Blueprint, g, jsonify

from ..extensions import db
from ..models import Comment, Location, Role, User
from ..services import location_images
from ..services.jobs import enqueue_email
from .authorization import roles_required
from .common import not_found, register_error_handlers, text, unauthorized
from .paging import (
    multiline,
    multipart,
    page_body,
    page_parameters,
    paginate,
    path_id,
    upload_image,
)

log = logging.getLogger(__name__)
bp = Blueprint("comments", __name__)
register_error_handlers(bp)


def _timestamp(value) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def comment_body(row: Any) -> dict[str, Any]:
    return {
        "id": row.id,
        "user_id": row.user_id,
        "location_id": row.location_id,
        "created_at": _timestamp(row.created_at),
        "image_url": row.image_url,
        "title": row.title,
        "text": row.text,
    }


def _location(location_id: int) -> Location:
    location = db.session.get(Location, location_id)
    if location is None:
        raise not_found()
    return location


@bp.get("/<location_id>/comments")
def list_comments(location_id: str):
    location_id = path_id(location_id, "location")
    page, size = page_parameters()
    _location(location_id)
    stmt = sa.select(Comment.__table__).where(Comment.location_id == location_id)
    total, rows = paginate(stmt, [("created_at", True), ("id", True)], page, size)
    return jsonify(page_body([comment_body(row) for row in rows], page, size, total))


def comment_email(commenter: User, location: Location, comment: Comment) -> tuple[str, str]:
    name = f"{commenter.first_name} {commenter.last_name}"
    return (
        f"New comment on {location.name}",
        f"{name} commented on your location \u201c{location.name}\u201d.\n\n"
        f"{comment.title}\n\n{comment.text}\n",
    )


@bp.post("/<location_id>/comments")
@roles_required(Role.READER, Role.AUTHOR)
def create_comment(location_id: str):
    location_id = path_id(location_id, "location")
    _location(location_id)
    db.session.rollback()  # no open transaction while the upload is received and stored
    values, image = multipart(
        {"title": text(200), "text": multiline}, required={"title", "text"}, allow_empty=True
    )
    url = upload_image(image)
    try:
        location = _location(location_id)
        commenter = db.session.get(User, g.identity.user_id)
        if commenter is None:
            raise unauthorized()
        comment = Comment(user_id=commenter.id, location_id=location_id, image_url=url, **values)
        db.session.add(comment)
        db.session.flush()
        body = comment_body(comment)
        author = db.session.get(User, location.author_id)
        mail = None
        if author is not None and author.id != commenter.id:
            mail = (author.email, *comment_email(commenter, location, comment))
        db.session.commit()
    except Exception:
        db.session.rollback()
        location_images.cleanup(url)
        raise
    if mail is not None:
        try:
            enqueue_email(*mail)
        except Exception as exc:
            log.error("Comment %d e-mail not queued: %s", body["id"], type(exc).__name__)
    return jsonify(body), 201
