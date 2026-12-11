"""Background job queue (RQ). Producer side used by the Engine."""

from functools import lru_cache

from flask import current_app
from redis import Redis
from rq import Queue


@lru_cache(maxsize=4)
def _queue(redis_url: str) -> Queue:
    # RQ stores pickled payloads, so it needs a bytes (non-decoding) connection.
    return Queue("default", connection=Redis.from_url(redis_url))


def get_queue() -> Queue:
    return _queue(current_app.config["REDIS_URL"])
