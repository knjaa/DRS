"""Shared input helpers for the product API: page parameters, path IDs and multipart forms.

Pages follow the contract: one-based `page` (1..2147483647, default 1) and `page_size`
(1..100, default 20), each given at most once and no other query parameters (422 otherwise).
A page is read with one SQL statement, `total LEFT JOIN page ON true`, so the total and the
items come from the same snapshot.
"""

import re
from collections.abc import Callable, Mapping
from typing import Any

import sqlalchemy as sa
from flask import current_app, request
from werkzeug.datastructures import MultiDict
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

from ..extensions import db
from ..services import location_images
from ..services.storage import ImageValidationError, StorageError
from .common import ApiError
from .role_requests import query_parameters

MAX_ID = 2_147_483_647
_DIGITS = re.compile(r"[1-9][0-9]{0,9}")


def _integer(default: int, maximum: int) -> Callable[[str | None], int]:
    def parse(value: str | None) -> int:
        if value is None:
            return default
        if not _DIGITS.fullmatch(value) or int(value) > maximum:
            raise ValueError(f"Must be an integer from 1 to {maximum}.")
        return int(value)

    return parse


PAGING = {"page": _integer(1, MAX_ID), "page_size": _integer(20, 100)}


def page_parameters() -> tuple[int, int]:
    params = query_parameters(PAGING)
    return params["page"], params["page_size"]


def path_id(raw: str, what: str = "resource") -> int:
    """A positive 32-bit ID from the URL path (422 for anything else)."""
    if not _DIGITS.fullmatch(raw) or int(raw) > MAX_ID:
        raise ApiError(
            422,
            "validation_error",
            f"Invalid {what} ID.",
            details={f"{what}_id": [f"Must be an integer from 1 to {MAX_ID}."]},
        )
    return int(raw)


def paginate(
    stmt: sa.Select, order: list[tuple[str, bool]], page: int, size: int
) -> tuple[int, list[sa.Row]]:
    """Run `stmt` as one page. `order` lists (column label, descending) pairs of `stmt`.

    `stmt` must select a non-null column labelled `id`; it tells page rows from the empty row.
    """

    def ordering(columns: Any) -> list[Any]:
        return [columns[name].desc() if desc else columns[name].asc() for name, desc in order]

    inner = stmt.subquery("filtered")
    total = sa.select(sa.func.count().label("total")).select_from(inner).subquery("total")
    rows = (
        sa.select(inner)
        .order_by(*ordering(inner.c))
        .limit(size)
        .offset((page - 1) * size)
        .subquery("page")
    )
    result = sa.select(total.c.total, rows).select_from(total.outerjoin(rows, sa.true()))
    found = db.session.execute(result.order_by(*ordering(rows.c))).all()
    # The outer join yields one row without page columns when the page is empty.
    return found[0].total, [row for row in found if row._mapping["id"] is not None]


def page_body(items: list[dict[str, Any]], page: int, size: int, total: int) -> dict[str, Any]:
    return {"items": items, "page": page, "page_size": size, "total": total}


# --- multipart forms ------------------------------------------------------------------------


def multipart(
    parsers: Mapping[str, Callable[[str], Any]],
    *,
    required: set[str],
    image_required: bool = False,
    allow_empty: bool = False,
) -> tuple[dict[str, Any], tuple[bytes, str] | None]:
    """Parse a multipart form: each text field at most once, plus an optional `image` part.

    Returns the parsed values and (bytes, declared type) of the image, if any. The image is only
    read up to MAX_IMAGE_BYTES + 1, so oversized uploads stop early with 413.
    """
    if request.mimetype != "multipart/form-data":
        raise ApiError(415, "unsupported_media_type", "Expected multipart/form-data.")
    if not request.mimetype_params.get("boundary"):
        raise ApiError(400, "bad_request", "Missing multipart boundary.")
    limit = current_app.config["MAX_IMAGE_BYTES"]
    request.max_content_length = limit + 1024 * 1024  # text fields and multipart framing
    try:
        form: MultiDict = request.form
        files = request.files
    except RequestEntityTooLarge:
        raise ApiError(413, "image_too_large", "Upload too large.") from None
    except BadRequest:
        raise ApiError(400, "bad_request", "Malformed multipart body.") from None

    errors: dict[str, list[str]] = {}
    for name in files.keys() - {"image"}:
        errors[name] = ["Unexpected file part."]
    for name in form.keys() - parsers.keys():
        errors[name] = ["This field is not allowed."]
    for name in required - form.keys():
        errors[name] = ["This field is required."]
    if image_required and "image" not in files:
        errors["image"] = ["An image is required."]
    if len(files.getlist("image")) > 1:
        errors["image"] = ["Supply only one image."]
    if not allow_empty and not form and not files:
        errors["body"] = ["Supply at least one change."]

    values: dict[str, Any] = {}
    for name in form.keys() & parsers.keys():
        items = form.getlist(name)
        if len(items) != 1:
            errors[name] = ["Provide this field once."]
            continue
        try:
            values[name] = parsers[name](items[0])
        except ValueError as exc:
            errors[name] = [str(exc)]
    if errors:
        raise ApiError(
            422,
            "validation_error",
            "Request fields or parameters violate the documented constraints.",
            details=errors,
        )
    if "image" not in files:
        return values, None
    image = files["image"]
    data = image.read(limit + 1)
    if len(data) > limit:
        raise ApiError(413, "image_too_large", "Image exceeds the upload limit.")
    return values, (data, image.mimetype)


def multiline(raw: str) -> str:
    """Nonblank text that may span lines; CRLF and CR become LF."""
    clean = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not clean or "\0" in clean:
        raise ValueError("Must not be blank.")
    return clean


def upload_image(image: tuple[bytes, str] | None) -> str | None:
    """Store validated image bytes before the database write; return the new URL or None."""
    if image is None:
        return None
    try:
        return location_images.upload(*image)
    except ImageValidationError:
        raise ApiError(415, "unsupported_media_type", "Invalid image format or data.") from None
    except (StorageError, OSError):
        raise ApiError(503, "service_unavailable", "Image storage unavailable.") from None
