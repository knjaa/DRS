"""Socket.IO handlers and room naming.

Rooms:
    admins            - admin users; receive `role_request:new`, `report:ready`
    user:<id>         - private per-user notifications
    location:<id>     - followers of a location; receive `catch:new`
"""

from flask import request
from flask_jwt_extended import decode_token
from flask_socketio import emit, join_room

from .extensions import db, socketio
from .models import Follow

ADMINS_ROOM = "admins"


def user_room(user_id: int) -> str:
    return f"user:{user_id}"


def location_room(location_id: int) -> str:
    return f"location:{location_id}"


@socketio.on("connect")
def on_connect(auth=None):
    token = (auth or {}).get("token")
    if token:
        try:
            claims = decode_token(token)
        except Exception:
            return False  # reject connection with an invalid/revoked token
        user_id = int(claims["sub"])
        join_room(user_room(user_id))
        if claims.get("role") == "admin":
            join_room(ADMINS_ROOM)
        followed = db.session.query(Follow.location_id).filter_by(user_id=user_id)
        for (location_id,) in followed:
            join_room(location_room(location_id))
    emit("system:hello", {"sid": request.sid, "authenticated": bool(token)})
