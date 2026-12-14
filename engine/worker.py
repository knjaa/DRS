"""Worker process entry point: consumes jobs from the Redis queue (RQ).

Run:  python worker.py          (scale with: docker compose up --scale worker=3)
"""

import logging

from dotenv import load_dotenv
from redis import Redis
from rq import Worker

from app import create_app
from app.services.jobs import EMAIL_TASK


def _redact_email_arguments(record: logging.LogRecord) -> bool:
    # RQ also attaches the arguments to failure records for structured loggers.
    if getattr(record, "func", None) == EMAIL_TASK:
        record.__dict__.pop("arguments", None)
        record.__dict__.pop("kwargs", None)
    return True


def build_worker(connection: Redis) -> Worker:
    worker = Worker(["default"], connection=connection, log_job_description=False)
    worker.log.addFilter(_redact_email_arguments)
    return worker


if __name__ == "__main__":
    load_dotenv()
    app = create_app()
    with app.app_context():
        # with_scheduler: jobs enqueued with Retry(interval=...) or enqueue_in() are moved back
        # to the queue when due; without it they would wait in the scheduled registry forever.
        build_worker(Redis.from_url(app.config["REDIS_URL"])).work(with_scheduler=True)
