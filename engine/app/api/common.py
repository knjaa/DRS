"""Helpers shared by the product API blueprints: contract errors and JSON input.

Error bodies follow the `Error` schema in docs/api/openapi.yaml: a readable `error`, a stable
`code` and optional per-field `details`. Health and diagnostics keep their own formats.
Authentication, roles and ownership are in authorization.py.
"""

import logging
import re
import unicodedata
from collections.abc import Callable, Collection, Mapping
from typing import Any

import redis
from flask import Blueprint, Response, jsonify, request
from flask_jwt_extended import JWTManager
from sqlalchemy.exc import SQLAlchemyError
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

log = logging.getLogger(__name__)

# Far above any valid JSON request; keeps anonymous callers from posting huge documents.
MAX_JSON_BYTES = 64 * 1024
_EMAIL = re.compile(r"[^@\s]+@[^@\s]+")


class ApiError(Exception):
    """An expected failure with a response defined by the API contract."""

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        details: Mapping[str, list[str]] | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details
        self.headers = headers or {}

    def response(self) -> Response:
        body: dict[str, Any] = {"error": self.message, "code": self.code}
        if self.details:
            body["details"] = self.details
        response = jsonify(body)
        response.status_code = self.status
        response.headers.update(self.headers)
        return response


def unauthorized() -> ApiError:
    # One answer for every cause, so callers learn nothing about tokens or accounts.
    return ApiError(
        401,
        "unauthorized",
        "Missing, invalid, expired or revoked access token, or deleted account.",
    )


def forbidden() -> ApiError:
    return ApiError(
        403, "forbidden", "Current database role or ownership does not allow this operation."
    )


def not_found() -> ApiError:
    return ApiError(404, "not_found", "The addressed resource does not exist.")


def register_error_handlers(bp: Blueprint) -> None:
    """Answer ApiError and infrastructure failures in `bp` with contract error bodies."""

    @bp.errorhandler(ApiError)
    def _api_error(exc: ApiError) -> Response:
        return exc.response()

    @bp.errorhandler(redis.RedisError)
    @bp.errorhandler(SQLAlchemyError)
    def _unavailable(exc: Exception) -> Response:
        # Class name only: SQLAlchemy messages include parameters (e-mail, password hash).
        log.error("%s failed: %s", request.endpoint, exc.__class__.__name__)
        return ApiError(
            503,
            "service_unavailable",
            "A required database, authentication store or queue is unavailable.",
        ).response()


def register_jwt_error_handlers(jwt: JWTManager) -> None:
    """Give plain `jwt_required()` routes the same 401 body (the library default is `msg`)."""

    def _reject(*_args: Any) -> Response:
        return unauthorized().response()

    jwt.unauthorized_loader(_reject)
    jwt.invalid_token_loader(_reject)
    jwt.expired_token_loader(_reject)
    jwt.revoked_token_loader(_reject)


# --- JSON input ---------------------------------------------------------------------------

# A field parser returns the clean value or raises ValueError with a message for the client.
Parser = Callable[[Any], Any]


def json_fields(parsers: Mapping[str, Parser], optional: Collection[str] = ()) -> dict[str, Any]:
    """Parse the request body as an object with exactly the fields in `parsers`.

    Every field is required except those in `optional`; an omitted optional field is absent from
    the result (an explicit null is passed to its parser like any other value).
    """
    if request.mimetype != "application/json":
        raise ApiError(
            415, "unsupported_media_type", "Unsupported request media type or image format."
        )
    request.max_content_length = MAX_JSON_BYTES
    try:
        body = request.get_json()
    except (BadRequest, RequestEntityTooLarge, RecursionError):
        raise ApiError(400, "bad_request", "Malformed request body.") from None

    details: dict[str, list[str]] = {}
    values: dict[str, Any] = {}
    if not isinstance(body, dict):
        details["body"] = ["Must be a JSON object."]
    else:
        for name in body.keys() - parsers.keys():
            details[name] = ["This field is not allowed."]
        for name, parse in parsers.items():
            if name not in body:
                if name not in optional:
                    details[name] = ["This field is required."]
                continue
            try:
                values[name] = parse(body[name])
            except ValueError as exc:
                details[name] = [str(exc)]
    if details:
        raise ApiError(
            422,
            "validation_error",
            "Request fields or parameters violate the documented constraints.",
            details=details,
        )
    return values


def _string(value: Any, minimum: int, maximum: int, forbidden: set[str]) -> str:
    if not isinstance(value, str):
        raise ValueError("Must be a string.")
    if not minimum <= len(value) <= maximum:
        raise ValueError(f"Must be {minimum} to {maximum} characters long.")
    # Lone surrogates cannot be encoded as UTF-8; PostgreSQL text cannot hold NUL.
    if any(unicodedata.category(char) in forbidden for char in value):
        raise ValueError("Contains characters that are not allowed.")
    return value


def text(maximum: int) -> Parser:
    """A nonblank single-line string; surrounding whitespace is removed."""

    def parse(value: Any) -> str:
        clean = _string(value, 1, maximum, {"Cc", "Cs"}).strip()
        if not clean:
            raise ValueError("Must not be blank.")
        return clean

    return parse


def password(minimum: int, maximum: int) -> Parser:
    """A password, taken exactly as typed."""
    return lambda value: _string(value, minimum, maximum, {"Cs"})


def email(value: Any) -> str:
    """An e-mail address in its stored form (lowercase), so lookups and uniqueness agree."""
    raw = _string(value, 1, 255, {"Cc", "Cs"})
    normalized = raw.lower()  # may change the length of some non-ASCII strings
    if not _EMAIL.fullmatch(normalized) or len(normalized) > 255:
        raise ValueError("Must be a valid e-mail address.")
    return normalized
