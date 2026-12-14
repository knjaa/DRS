"""Background job queue (RQ). Producer side used by the Engine."""

from functools import lru_cache

from flask import current_app
from rq import Queue, Retry
from rq.job import Job

from ..extensions import redis_from_url
from .cache import EMAIL_FAILURE_TTL, EMAIL_QUEUE_TTL, EMAIL_RESULT_TTL

EMAIL_TASK = "app.tasks.email.send_email"


@lru_cache(maxsize=4)
def _queue(redis_url: str, max_connections: int) -> Queue:
    # RQ stores pickled payloads, so it needs a bytes (non-decoding) connection.
    return Queue("default", connection=redis_from_url(redis_url, max_connections))


def get_queue() -> Queue:
    return _queue(
        current_app.config["REDIS_URL"], current_app.config.get("REDIS_MAX_CONNECTIONS", 10)
    )


def enqueue_email(to: str, subject: str, body: str, *, retries: bool = True) -> Job:
    """Enqueue after commit. Use retries=False for a single controlled attempt."""
    return get_queue().enqueue(
        EMAIL_TASK,
        to,
        subject,
        body,
        description="Email notification",
        retry=Retry(max=3, interval=[10, 30, 60]) if retries else None,
        job_timeout=60,
        ttl=EMAIL_QUEUE_TTL,
        result_ttl=EMAIL_RESULT_TTL,
        failure_ttl=EMAIL_FAILURE_TTL,
    )
