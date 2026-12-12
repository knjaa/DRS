"""Background job queue (RQ). Producer side used by the Engine."""

from functools import lru_cache

from flask import current_app
from rq import Queue

from ..extensions import redis_from_url


@lru_cache(maxsize=4)
def _queue(redis_url: str, max_connections: int) -> Queue:
    # RQ stores pickled payloads, so it needs a bytes (non-decoding) connection.
    return Queue("default", connection=redis_from_url(redis_url, max_connections))


def get_queue() -> Queue:
    return _queue(
        current_app.config["REDIS_URL"], current_app.config.get("REDIS_MAX_CONNECTIONS", 10)
    )
