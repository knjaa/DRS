"""Socket.IO handlers, room naming and forced re-authorisation.

Rooms:
    admins            - users whose *current database role* is admin; receive
                        `role_request:new`, `report:ready`
    user:<id>         - private per-user notifications
    location:<id>     - followers of a location; receive `catch:new`

Authentication happens once, at connect time (see services/auth.authenticate_token). Anonymous
connections (no token) stay allowed for public events. A token that is present but invalid,
expired, revoked, of the wrong type, or whose user no longer exists is refused, and so is any
token that cannot be verified because Redis or the database is unavailable (fail closed).

Rooms are decided at connect time, so a socket keeps them until it reconnects. Whenever a
user's authorisation changes - logout (token revoked), account deleted, role changed - the code
making the change must, *after* committing it, call `disconnect_user_sockets(user_id)`. That
disconnects the user's sockets on every Engine replica (via the Redis message queue); the client
reconnects with its current token and is re-authorised from the current database state.
"""

import contextlib
import logging

import redis
from flask import request, session
from flask_socketio import ConnectionRefusedError, SocketIO, emit, join_room

from .extensions import db, get_redis, socketio
from .models import Follow
from .services.auth import AuthError, authenticate_token
from .services.cache import USER_SOCKETS_TTL, keys

log = logging.getLogger(__name__)

ADMINS_ROOM = "admins"
_SESSION_USER = "ws_user_id"


def user_room(user_id: int) -> str:
    return f"user:{user_id}"


def location_room(location_id: int) -> str:
    return f"location:{location_id}"


def _rooms_for(user_id: int, is_admin: bool) -> list[str]:
    rooms = [user_room(user_id)]
    if is_admin:
        rooms.append(ADMINS_ROOM)
    followed = db.session.query(Follow.location_id).filter_by(user_id=user_id)
    rooms.extend(location_room(location_id) for (location_id,) in followed)
    return rooms


@socketio.on("connect")
def on_connect(auth=None):
    token = auth.get("token") if isinstance(auth, dict) else None
    if token is None:
        emit("system:hello", {"sid": request.sid, "authenticated": False})
        return None

    try:
        r = get_redis()
        identity = authenticate_token(r, token)
        rooms = _rooms_for(identity.user_id, identity.is_admin)
        key = keys.user_sockets(identity.user_id)
        r.sadd(key, request.sid)
        r.expire(key, USER_SOCKETS_TTL)
    except AuthError as exc:
        log.info("Socket.IO connection refused: %s", exc)
        raise ConnectionRefusedError("unauthorized") from None
    except Exception as exc:  # Redis/database unavailable: authentication cannot be verified
        log.warning("Socket.IO authentication unavailable: %s", exc.__class__.__name__)
        raise ConnectionRefusedError("authentication unavailable") from None

    for room in rooms:
        join_room(room)
    session[_SESSION_USER] = identity.user_id
    emit("system:hello", {"sid": request.sid, "authenticated": True})
    return None


@socketio.on("disconnect")
def on_disconnect(reason=None):
    user_id = session.pop(_SESSION_USER, None)
    if user_id is None:
        return
    # On Redis errors the entry simply expires with USER_SOCKETS_TTL; a stale sid is harmless.
    with contextlib.suppress(redis.RedisError):
        get_redis().srem(keys.user_sockets(user_id), request.sid)


def disconnect_user_sockets(user_id: int, sio: SocketIO | None = None) -> int:
    """Disconnect every socket of `user_id` on all Engine replicas; returns how many were known.

    Call after committing a logout, deletion or role change. Works from the Engine (default
    `socketio`) and from the worker (pass `app.tasks.emitter()`): with a Redis message queue the
    disconnect is delivered to whichever replica holds each socket. Redis errors propagate so
    the caller knows re-authorisation was not triggered.
    """
    r = get_redis()
    key = keys.user_sockets(user_id)
    sids = r.smembers(key)
    server = (sio or socketio).server
    for sid in sids:
        server.disconnect(sid, namespace="/")
    if sids:
        # Only the sids handled here: a socket that connected meanwhile stays tracked.
        r.srem(key, *sids)
    return len(sids)
