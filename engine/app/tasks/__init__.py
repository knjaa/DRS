"""RQ jobs executed in the separate worker process (engine/worker.py).

Jobs run inside the Flask app context created by worker.py, so they may use `db` and
`current_app.config`. To push real-time events they use `emitter()`, which publishes to the
Redis message queue that every Engine replica listens on.
"""

from functools import lru_cache

from flask import current_app
from flask_socketio import SocketIO


@lru_cache(maxsize=1)
def _emitter(redis_url: str) -> SocketIO:
    return SocketIO(message_queue=redis_url)


def emitter() -> SocketIO:
    return _emitter(current_app.config["REDIS_URL"])
