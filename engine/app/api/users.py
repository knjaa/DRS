"""User accounts. Contract: docs/api/openapi.yaml."""

from datetime import UTC
from typing import Any

from flask import Blueprint, g, jsonify

from ..extensions import db
from ..models import User
from .authorization import auth_required
from .common import register_error_handlers, unauthorized

bp = Blueprint("users", __name__)
register_error_handlers(bp)


def user_private(user: User) -> dict[str, Any]:
    """The `UserPrivate` schema: for the account owner only. Never includes the password hash."""
    created_at = user.created_at.astimezone(UTC).isoformat(timespec="seconds")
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
        "created_at": created_at.replace("+00:00", "Z"),
    }


@bp.get("/me")
@auth_required
def get_profile():
    user = db.session.get(User, g.identity.user_id)
    if user is None:  # deleted since the token was checked
        raise unauthorized()
    return jsonify(user_private(user))
