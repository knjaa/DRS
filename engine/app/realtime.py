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

A background thread per authenticated socket (`_supervise`) covers what that call cannot:

* Socket.IO ignores a disconnect for a socket whose connect handler has not finished yet, so a
  logout, deletion or role change at that moment would be lost. The thread repeats the
  authorisation once the socket is connected and disconnects it if the answer changed. A
  connection that stays pending too long, or until its token expires, loses its rooms at once
  and is disconnected when it completes.
* Tokens expire while a socket is open. The thread disconnects the socket at that time.

It runs in the replica that holds the socket and needs no state shared between replicas.
"""

import contextlib
import logging
import threading
import time

import redis
from flask import Flask, current_app, request, session
from flask_socketio import ConnectionRefusedError, SocketIO, emit, join_room

from .extensions import db, get_redis, socketio
from .models import Follow
from .services.auth import AuthError, Identity, authenticate_token
from .services.cache import USER_SOCKETS_TTL, keys

log = logging.getLogger(__name__)

ADMINS_ROOM = "admins"
_SESSION_USER = "ws_user_id"
_SESSION_CLOSED = "ws_closed"  # threading.Event that ends the supervising thread
# Seconds a connection may stay pending before it loses its rooms.
_CONNECT_TIMEOUT = 10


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


def _authorize(token: str) -> tuple[Identity, set[str]]:
    identity = authenticate_token(get_redis(), token)
    return identity, set(_rooms_for(identity.user_id, identity.is_admin))


def _supervise(
    app: Flask, sid: str, token: str, granted: tuple[Identity, set[str]], closed: threading.Event
) -> None:
    """Confirm `granted` after the connection is established, then enforce token expiry."""
    identity, rooms = granted
    server = app.extensions["socketio"].server
    deadline = time.monotonic() + min(_CONNECT_TIMEOUT, identity.expires_at - time.time())
    overdue = False
    while not server.manager.is_connected(sid, "/"):
        if closed.wait(1 if overdue else 0.01):
            return
        if not overdue and time.monotonic() >= deadline:
            # A pending connection cannot be disconnected yet, but it already receives room
            # events. Take the rooms away now and disconnect it once it is established.
            overdue = True
            for room in rooms:
                server.leave_room(sid, room, namespace="/")
    if overdue:
        server.disconnect(sid, namespace="/")
        return
    try:
        with app.app_context():
            confirmed = _authorize(token) == granted
    except Exception as exc:  # no longer valid, or cannot be verified: fail closed
        log.info("Socket.IO authorisation not confirmed: %s", exc.__class__.__name__)
        confirmed = False
    if confirmed and closed.wait(max(0, identity.expires_at - time.time())):
        return  # the client left before the token expired
    server.disconnect(sid, namespace="/")


@socketio.on("connect")
def on_connect(auth=None):
    token = auth.get("token") if isinstance(auth, dict) else None
    if token is None:
        emit("system:hello", {"sid": request.sid, "authenticated": False})
        return None

    closed = threading.Event()
    try:
        r = get_redis()
        granted = identity, rooms = _authorize(token)
        key = keys.user_sockets(identity.user_id)
        r.sadd(key, request.sid)
        r.expire(key, USER_SOCKETS_TTL)
        session[_SESSION_USER] = identity.user_id
        session[_SESSION_CLOSED] = closed
        for room in rooms:
            join_room(room)
        # Last, so that no room is joined after the supervisor has taken the rooms away.
        app = current_app._get_current_object()
        app.extensions["socketio"].start_background_task(
            _supervise, app, request.sid, token, granted, closed
        )
        emit("system:hello", {"sid": request.sid, "authenticated": True})
    except AuthError as exc:
        log.info("Socket.IO connection refused: %s", exc)
        raise ConnectionRefusedError("unauthorized") from None
    except Exception as exc:  # Redis/database unavailable: authentication cannot be verified
        closed.set()  # a refused connection gets no disconnect event
        log.warning("Socket.IO authentication unavailable: %s", exc.__class__.__name__)
        raise ConnectionRefusedError("authentication unavailable") from None
    return None


@socketio.on("disconnect")
def on_disconnect(reason=None):
    user_id = session.pop(_SESSION_USER, None)
    if user_id is None:
        return
    session.pop(_SESSION_CLOSED).set()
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
