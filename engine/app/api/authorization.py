"""Who may call an endpoint: authentication, roles and ownership (architecture §3.10).

    @bp.patch("/<int:location_id>")
    @roles_required(Role.AUTHOR)              # 401 / 403 / 503 before the view runs
    def update_location(location_id):
        location = db.session.get(Location, location_id)
        if location is None:
            raise not_found()
        require_owner(location.author_id)     # 403 unless the caller owns it, admins included

Put the decorator *below* the route decorator, and call `register_error_handlers(bp)` in the
blueprint. The role is read from PostgreSQL on every request; token claims are never used.
"""

import logging
from collections.abc import Callable
from functools import wraps

from flask import g, request

from ..extensions import get_redis
from ..models import Role
from ..services.auth import AuthError, authenticate_token
from .common import forbidden, unauthorized

log = logging.getLogger(__name__)


def auth_required[**P, R](view: Callable[P, R]) -> Callable[P, R]:
    """Require a valid access token; the verified caller is available as `g.identity`.

    Uses the same checks as Socket.IO (services/auth.authenticate_token): blocklist, existing
    account and current database role. 401 for a bad token, 503 if it cannot be verified.
    """

    @wraps(view)
    def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
        header = request.authorization
        token = header.token if header is not None and header.type == "bearer" else None
        if not token:
            raise unauthorized()
        try:
            g.identity = authenticate_token(get_redis(), token)
        except AuthError as exc:
            log.info("%s refused: %s", request.endpoint, exc)
            raise unauthorized() from None
        return view(*args, **kwargs)

    return wrapper


def roles_required[**P, R](*roles: Role) -> Callable[[Callable[P, R]], Callable[P, R]]:
    """`auth_required`, and the caller's current role must be one of `roles` (else 403).

    Roles are not ordered: an admin passes only where `Role.ADMIN` is listed. List exactly the
    operation's `x-roles` from docs/api/openapi.yaml.
    """
    if not roles or not all(isinstance(role, Role) for role in roles):
        raise TypeError("roles_required() needs Role members, e.g. roles_required(Role.AUTHOR)")

    def decorator(view: Callable[P, R]) -> Callable[P, R]:
        @wraps(view)
        def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
            if g.identity.role not in roles:
                raise forbidden()
            return view(*args, **kwargs)

        return auth_required(wrapper)

    return decorator


def require_owner(owner_id: int | None) -> None:
    """Raise 403 unless the authenticated caller is the user `owner_id`.

    Pass the owner column of a row loaded from the database (`author_id`, `user_id`), never a
    value from the request. There is deliberately no exception for admins.
    """
    if owner_id is None or g.identity.user_id != owner_id:
        raise forbidden()
