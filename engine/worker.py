"""Worker process entry point: consumes jobs from the Redis queue (RQ).

Run:  python worker.py          (scale with: docker compose up --scale worker=3)
"""

from dotenv import load_dotenv

load_dotenv()

from redis import Redis  # noqa: E402
from rq import Worker  # noqa: E402

from app import create_app  # noqa: E402

app = create_app(create_schema=False)

if __name__ == "__main__":
    with app.app_context():
        Worker(["default"], connection=Redis.from_url(app.config["REDIS_URL"])).work()
