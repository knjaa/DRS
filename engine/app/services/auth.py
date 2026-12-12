"""JWT revocation and identity resolution shared by the REST and Socket.IO entry points.

`authenticate_token()` is the single place that turns a bearer token into an `Identity`:

1. signature, expiry and required claims (flask_jwt_extended.decode_token);
2. token type must be ``access`` (decode_token silently accepts refresh tokens);
3. explicit Redis blocklist check (decode_token never consults the blocklist);
4. strict parsing of the identity claim into a positive integer user id;
5. the user must still exist; the role comes from the database, never from token claims.

Any failure raises `AuthError`; infrastructure errors (Redis or database unavailable) propagate
so callers fail closed.
"""

import math
import re
import time
from dataclasses import dataclass, field

import redis
from flask import current_app
from flask_jwt_extended import decode_token

from ..extensions import db
from ..models import Role, User
from .cache import keys

_USER_ID = re.compile(r"[1-9][0-9]{0,17}")


class AuthError(Exception):
    """The token cannot be accepted. The message is a short reason, never the token."""


@dataclass(frozen=True)
class Identity:
    user_id: int
    role: Role
    # The verified token itself, needed to revoke it (logout); not part of who the user is.
    jti: str = field(default="", compare=False, repr=False)
    expires_at: float = field(default=0, compare=False, repr=False)

    @property
    def is_admin(self) -> bool:
        return self.role is Role.ADMIN


def is_token_revoked(r: redis.Redis, jti: str) -> bool:
    """True if the token id is on the blocklist. Redis errors propagate (fail closed)."""
    return r.exists(keys.jwt_blocklist(jti)) == 1


def revoke_token(r: redis.Redis, jti: str, expires_at: float, now: float | None = None) -> None:
    """Blocklist a token until it would expire anyway (used by logout)."""
    # Round up: a truncated TTL would let the token work again in its last second.
    ttl = math.ceil(expires_at - (time.time() if now is None else now))
    r.set(keys.jwt_blocklist(jti), "1", ex=max(ttl, 1))


def parse_user_id(value: object) -> int:
    """Identity claims are strings of decimal digits ("42"); anything else is rejected."""
    if not isinstance(value, str) or not _USER_ID.fullmatch(value):
        raise AuthError("malformed identity claim")
    return int(value)


def authenticate_token(r: redis.Redis, token: str) -> Identity:
    if not isinstance(token, str) or not token:
        raise AuthError("missing token")
    try:
        claims = decode_token(token)
    except Exception as exc:  # expired, bad signature, malformed, missing claims...
        raise AuthError(f"invalid token ({exc.__class__.__name__})") from None
    if claims.get("type") != "access":
        raise AuthError("not an access token")
    jti = claims.get("jti")
    if not isinstance(jti, str) or not jti:
        raise AuthError("token has no jti")
    if "exp" not in claims:
        raise AuthError("token has no expiry")
    if is_token_revoked(r, jti):
        raise AuthError("token revoked")
    user_id = parse_user_id(claims.get(current_app.config.get("JWT_IDENTITY_CLAIM", "sub")))
    user = db.session.get(User, user_id)
    if user is None:
        raise AuthError("user no longer exists")
    return Identity(user_id=user.id, role=user.role, jti=jti, expires_at=claims["exp"])
