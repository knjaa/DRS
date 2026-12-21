"""Validate the multipart and query parameters shared by the location routes."""

import re
from decimal import Decimal

from flask import current_app, request
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

from ..models import Difficulty
from .common import ApiError, text

MAX_ID = 2_147_483_647


def _coordinate(limit):
    def parse(raw):
        if not re.fullmatch(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)", raw):
            raise ValueError("Expected a decimal coordinate.")
        value = Decimal(raw)
        if not -limit <= value <= limit:
            raise ValueError(f"Must be between {-limit} and {limit}.")
        return float(value)

    return parse


def _positive(raw, maximum=MAX_ID):
    if not re.fullmatch(r"[0-9]{1,10}", raw) or not 1 <= int(raw) <= maximum:
        raise ValueError(f"Expected an integer between 1 and {maximum}.")
    return int(raw)


def _description(raw):
    clean = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not clean or "\0" in clean:
        raise ValueError("Expected nonblank text.")
    return clean


def _difficulty(raw):
    try:
        return Difficulty(raw)
    except ValueError:
        raise ValueError("Expected beginner, intermediate or advanced.") from None


def _sort(raw):
    if raw not in {"newest", "popular", "rating"}:
        raise ValueError("Expected newest, popular or rating.")
    return raw


_FIELDS = {
    "name": text(200),
    "latitude": _coordinate(90),
    "longitude": _coordinate(180),
    "water_type": text(40),
    "target_fish": text(500_000),
    "season": text(120),
    "time_of_day": text(120),
    "trip_duration": text(80),
    "difficulty": _difficulty,
    "recommended_anglers": _positive,
    "equipment": _description,
    "technique_steps": _description,
    "tags": text(500_000),
}

_FILTERS = {
    "page": _positive,
    "page_size": lambda value: _positive(value, 100),
    "sort": _sort,
    "q": text(200),
    "water_type": text(40),
    "difficulty": _difficulty,
    "species": text(120),
}


def _parse(parts, parsers, errors):
    values = {}
    for name in parts:
        if name not in parsers:
            errors[name] = ["Unknown field."]
            continue
        items = parts.getlist(name)
        try:
            if name in {"target_fish", "tags"}:
                values[name] = [parsers[name](item) for item in items]
            elif len(items) != 1:
                errors[name] = ["Provide this field once."]
            else:
                values[name] = parsers[name](items[0])
        except ValueError as exc:
            errors[name] = [str(exc)]
    if errors:
        raise ApiError(422, "validation_error", "Invalid location parameters.", details=errors)
    return values


def filters():
    return {"page": 1, "page_size": 20, "sort": "newest", **_parse(request.args, _FILTERS, {})}


def location_form(*, creating):
    if request.mimetype != "multipart/form-data":
        raise ApiError(415, "unsupported_media_type", "Expected multipart/form-data.")
    if not request.mimetype_params.get("boundary"):
        raise ApiError(400, "bad_request", "Missing multipart boundary.")

    limit = current_app.config["MAX_IMAGE_BYTES"]
    request.max_content_length = limit + 1024 * 1024  # form fields and multipart framing
    try:
        form, files = request.form, request.files
    except RequestEntityTooLarge:
        raise ApiError(413, "image_too_large", "Upload too large.") from None
    except BadRequest:
        raise ApiError(400, "bad_request", "Malformed multipart body.") from None

    errors = {key: ["Unexpected file part."] for key in files.keys() - {"image"}}
    if creating:
        for name in _FIELDS.keys() - {"tags"} - form.keys():
            errors[name] = ["This field is required."]
        if "image" not in files:
            errors["image"] = ["A location image is required."]
    elif not form and not files:
        errors["body"] = ["Supply at least one change."]
    if len(files.getlist("image")) > 1:
        errors["image"] = ["Supply only one image."]

    if not creating and "clear_tags" in form:
        if form.getlist("clear_tags") != ["true"] or "tags" in form:
            errors["clear_tags"] = ["Send clear_tags=true without tags."]
        form = form.copy()
        del form["clear_tags"]
        values = _parse(form, _FIELDS, errors)
        values["tags"] = []
    else:
        values = _parse(form, _FIELDS, errors)
    if "image" not in files:
        return values, None
    image = files["image"]
    data = image.read(limit + 1)
    if len(data) > limit:
        raise ApiError(413, "image_too_large", "Image exceeds the upload limit.")
    return values, (data, image.mimetype)
