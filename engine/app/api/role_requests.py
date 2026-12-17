"""Author role requests (R9-R11). Contract: docs/api/openapi.yaml and docs/api/websocket.md.

Locking order. Every transaction that creates or decides a user's request, or changes that
user's role, first locks the user's row (`lock_user_role`) and only then touches
`role_requests`. Two such transactions for the same user therefore run one after the other,
and each sees the other's committed result:

* two submissions: the second waits, then violates the partial unique index
  `uq_role_requests_user_pending` and gets 409;
* a submission and an approval: whichever locks first wins. A submission that waited reads
  the new role (author) under the lock and gets 403, so an author never holds a pending
  request.

Real-time notifications are sent only after the commit, never on a rollback or a conflict.

Lists are read with one SQL statement that returns the filtered total together with the
requested page, so `total` and `items` always come from the same snapshot even while requests
are being created or decided. Ownership and status filters are part of that statement.

Decisions: two decisions on one request run one after the other: the second finds the request
decided and gets 409, so only the first one changes the role and starts the side effects.

Side effects run only after the commit: the decision e-mail is queued for the RQ worker and,
when the role changed, the applicant's sockets are disconnected so that the client reconnects
and reloads its profile. The decision is durable by then, so a failed side effect is logged
and the response still reports the committed decision (repeating the request would give 409).
"""

import logging
import re
import unicodedata
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from typing import Any

import sqlalchemy as sa
from flask import Blueprint, g, jsonify, request
from psycopg.errors import UniqueViolation
from sqlalchemy.exc import IntegrityError

from ..extensions import db, socketio
from ..models import Role, RoleRequest, RoleRequestStatus, User
from ..realtime import ADMINS_ROOM, disconnect_user_sockets
from ..services.jobs import enqueue_email
from .authorization import roles_required
from .common import (
    ApiError,
    forbidden,
    json_fields,
    not_found,
    register_error_handlers,
    unauthorized,
)

log = logging.getLogger(__name__)

bp = Blueprint("role_requests", __name__)
register_error_handlers(bp)

PENDING_INDEX = "uq_role_requests_user_pending"
NEW_REQUEST_EVENT = "role_request:new"
DEFAULT_PAGE_SIZE = 20
MAX_PAGE_SIZE = 100
MAX_PAGE = 2147483647
_DIGITS = re.compile(r"[1-9][0-9]{0,9}")
MAX_ID = 2147483647  # the contract's Id; larger path values cannot exist in the table
_DECISIONS = (RoleRequestStatus.APPROVED, RoleRequestStatus.REJECTED)


def _timestamp(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.astimezone(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def role_request_body(row: RoleRequest) -> dict[str, Any]:
    """The `RoleRequest` schema: exactly these six fields, timestamps in UTC."""
    return {
        "id": row.id,
        "user_id": row.user_id,
        "status": row.status.value,
        "rejection_reason": row.rejection_reason,
        "created_at": _timestamp(row.created_at),
        "decided_at": _timestamp(row.decided_at),
    }


def lock_user_role(user_id: int) -> Role | None:
    """Lock the user's row until the transaction ends; return the current role, None if deleted.

    Selecting the column (not the entity) bypasses the session's identity map, so the value is
    the one committed when the lock was granted, not the one read during authentication.
    """
    return db.session.execute(
        sa.select(User.role).where(User.id == user_id).with_for_update()
    ).scalar_one_or_none()


def _notify_admins(request_id: int) -> None:
    """Emit `role_request:new` to current administrators. Call only after the commit.

    The request is durable at this point, so a failed emit is logged and not raised: the
    administrators' client refreshes the pending list over REST after reconnecting.
    """
    try:
        socketio.emit(NEW_REQUEST_EVENT, {"id": request_id}, to=ADMINS_ROOM)
    except Exception as exc:
        log.warning(
            "%s for request %d not emitted: %s",
            NEW_REQUEST_EVENT,
            request_id,
            exc.__class__.__name__,
        )


@bp.post("")
@roles_required(Role.READER)
def request_author():
    """requestAuthor: a pending request for the caller; the request has no body."""
    user_id = g.identity.user_id
    try:
        role = lock_user_role(user_id)
        if role is None:  # deleted after the token was checked
            raise unauthorized()
        if role is not Role.READER:  # promoted after the token was checked
            raise forbidden()
        row = RoleRequest(user_id=user_id, status=RoleRequestStatus.PENDING)
        db.session.add(row)
        db.session.flush()
        body = role_request_body(row)
        db.session.commit()
    except IntegrityError as exc:
        db.session.rollback()
        if not (
            isinstance(exc.orig, UniqueViolation) and exc.orig.diag.constraint_name == PENDING_INDEX
        ):
            raise
        raise ApiError(409, "conflict", "A pending request already exists.") from None
    except BaseException:
        db.session.rollback()  # release the row lock at once
        raise
    _notify_admins(body["id"])
    return jsonify(body), 201


# --- query parameters ---------------------------------------------------------------------


def _integer(default: int, maximum: int) -> Callable[[str | None], int]:
    """A decimal integer from 1 to `maximum` without sign, spaces or leading zeros."""

    def parse(value: str | None) -> int:
        if value is None:
            return default
        if not _DIGITS.fullmatch(value) or int(value) > maximum:
            raise ValueError(f"Must be an integer from 1 to {maximum}.")
        return int(value)

    return parse


def _status(value: str | None) -> RoleRequestStatus | None:
    if value is None:
        return None
    try:
        return RoleRequestStatus(value)
    except ValueError:
        choices = ", ".join(item.value for item in RoleRequestStatus)
        raise ValueError(f"Must be one of: {choices}.") from None


_PAGING = {"page": _integer(1, MAX_PAGE), "page_size": _integer(DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)}


def query_parameters(parsers: Mapping[str, Callable[[str | None], Any]]) -> dict[str, Any]:
    """Parse exactly the documented query parameters, each at most once (else 422)."""
    details: dict[str, list[str]] = {}
    values: dict[str, Any] = {}
    for name in request.args.keys() - parsers.keys():
        details[name] = ["This parameter is not allowed."]
    for name, parse in parsers.items():
        given = request.args.getlist(name)
        if len(given) > 1:
            details[name] = ["Give this parameter at most once."]
            continue
        try:
            values[name] = parse(given[0] if given else None)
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


# --- listing ------------------------------------------------------------------------------


def _page(condition: sa.ColumnElement[bool], page: int, size: int) -> dict[str, Any]:
    """`RoleRequestPage` for the rows matching `condition`, newest first, ties by id.

    total LEFT JOIN page ON true: always one row with the total, plus the page's rows if any.
    """
    total = (
        sa.select(sa.func.count().label("total"))
        .select_from(RoleRequest)
        .where(condition)
        .subquery("total")
    )
    rows = (
        sa.select(RoleRequest.__table__)
        .where(condition)
        .order_by(RoleRequest.created_at.desc(), RoleRequest.id.desc())
        .limit(size)
        .offset((page - 1) * size)
        .subquery("page")
    )
    result = db.session.execute(
        sa.select(total.c.total, rows)
        .select_from(total.outerjoin(rows, sa.true()))
        .order_by(rows.c.created_at.desc(), rows.c.id.desc())
    ).all()
    return {
        "items": [role_request_body(row) for row in result if row.id is not None],
        "page": page,
        "page_size": size,
        "total": result[0].total,
    }


@bp.get("")
@roles_required(Role.ADMIN)
def list_role_requests():
    """listRoleRequests: every request, optionally only those in one status."""
    params = query_parameters({**_PAGING, "status": _status})
    status = params["status"]
    condition = sa.true() if status is None else RoleRequest.status == status
    return jsonify(_page(condition, params["page"], params["page_size"]))


@bp.get("/me")
@roles_required(Role.READER, Role.AUTHOR)
def my_role_requests():
    """myRoleRequests: the caller's own requests only (the owner filter is in the SQL)."""
    params = query_parameters(_PAGING)
    condition = RoleRequest.user_id == g.identity.user_id
    return jsonify(_page(condition, params["page"], params["page_size"]))


# --- request body (Decision) --------------------------------------------------------------


def _decision(value: Any) -> RoleRequestStatus:
    if not isinstance(value, str) or value not in {status.value for status in _DECISIONS}:
        raise ValueError("Must be one of: approved, rejected.")
    return RoleRequestStatus(value)


def _reason(value: Any) -> str:
    """Nonblank text, stored without surrounding whitespace. Line breaks and tabs are kept."""
    if not isinstance(value, str):
        raise ValueError("Must be a string.")
    for char in value:
        category = unicodedata.category(char)
        # Lone surrogates cannot be encoded; PostgreSQL text cannot hold NUL.
        if category == "Cs" or (category == "Cc" and char not in "\t\n\r"):
            raise ValueError("Contains characters that are not allowed.")
    clean = value.strip()
    if not clean:
        raise ValueError("Must not be blank.")
    return clean


def _parse_decision() -> tuple[RoleRequestStatus, str | None]:
    values = json_fields(
        {"status": _decision, "rejection_reason": _reason}, optional={"rejection_reason"}
    )
    status, reason = values["status"], values.get("rejection_reason")
    problem = None
    if status is RoleRequestStatus.REJECTED and reason is None:
        problem = "Required when rejecting."
    elif status is RoleRequestStatus.APPROVED and "rejection_reason" in values:
        problem = "Not allowed when approving."
    if problem:
        raise ApiError(
            422,
            "validation_error",
            "Request fields or parameters violate the documented constraints.",
            details={"rejection_reason": [problem]},
        )
    return status, reason


# --- e-mail -------------------------------------------------------------------------------


def decision_email(first_name: str, row: RoleRequest) -> tuple[str, str]:
    """Subject and plain-text body of the decision e-mail."""
    if row.status is RoleRequestStatus.APPROVED:
        return (
            "Your author request was approved",
            f"Hello {first_name},\n\n"
            f"Your request #{row.id} for author status was approved. You can now publish "
            "fishing locations. If the application is open, it updates your role "
            "automatically.\n",
        )
    return (
        "Your author request was rejected",
        f"Hello {first_name},\n\n"
        f"Your request #{row.id} for author status was rejected.\n\n"
        f"Reason: {row.rejection_reason}\n\n"
        "You may submit a new request.\n",
    )


def _after_commit(
    request_id: int, user_id: int, role_changed: bool, mail: tuple[str, str, str]
) -> None:
    """Queue the e-mail and re-authorise the applicant's sockets, each attempted on its own.

    A failure here only means the job was not queued or the sockets were not disconnected;
    delivery itself is the worker's job (RQ retries, then the failed job registry). Logs carry
    the request id and the exception class, never the address or the message.
    """
    try:
        enqueue_email(*mail)
    except Exception as exc:
        log.error("Decision e-mail for request %d not queued: %s", request_id, type(exc).__name__)
    if role_changed:
        try:
            disconnect_user_sockets(user_id)
        except Exception as exc:
            log.warning(
                "Sockets not disconnected after decision on request %d: %s",
                request_id,
                type(exc).__name__,
            )


@bp.patch("/<int:request_id>")
@roles_required(Role.ADMIN)
def decide_role_request(request_id: int):
    """decideRoleRequest: approve or reject a pending request (a reason only for rejection)."""
    status, reason = _parse_decision()
    if not 1 <= request_id <= MAX_ID:
        raise not_found()
    try:
        user_id = db.session.scalar(
            sa.select(RoleRequest.user_id).where(RoleRequest.id == request_id)
        )
        if user_id is None:
            raise not_found()
        role = lock_user_role(user_id)
        row = db.session.execute(
            sa.select(RoleRequest)
            .where(RoleRequest.id == request_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        ).scalar_one_or_none()
        if role is None or row is None:  # account deleted meanwhile (the request cascades)
            raise not_found()
        if row.status is not RoleRequestStatus.PENDING:
            raise ApiError(409, "conflict", "The request was already decided.")
        row.status = status
        row.rejection_reason = reason
        # Never before created_at, even if Engine clocks differ.
        row.decided_at = max(datetime.now(UTC), row.created_at)
        # Approval promotes a reader. Another role (an admin) is never lowered to author.
        role_changed = status is RoleRequestStatus.APPROVED and role is Role.READER
        if role_changed:
            db.session.execute(sa.update(User).where(User.id == user_id).values(role=Role.AUTHOR))
        email, first_name = db.session.execute(
            sa.select(User.email, User.first_name).where(User.id == user_id)
        ).one()
        body = role_request_body(row)
        mail = (email, *decision_email(first_name, row))
        db.session.commit()
    except BaseException:
        db.session.rollback()  # release the row locks at once
        raise
    _after_commit(request_id, user_id, role_changed, mail)
    return jsonify(body)
