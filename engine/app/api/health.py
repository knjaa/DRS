from flask import Blueprint, current_app, jsonify
from redis import Redis
from rq import Worker
from sqlalchemy import text

from ..extensions import db, get_redis
from ..services.schema import schema_status

bp = Blueprint("health", __name__)


@bp.get("/health")
def health():
    checks = {}
    try:
        db.session.execute(text("SELECT 1"))
        checks["database"] = "ok"
    except Exception as exc:
        checks["database"] = f"error: {exc.__class__.__name__}"
    try:
        # "pending" means the Engine runs against a database that is not at the migration head.
        checks["migrations"] = schema_status()
    except Exception as exc:
        checks["migrations"] = f"error: {exc.__class__.__name__}"
    try:
        get_redis().ping()
        checks["redis"] = "ok"
    except Exception as exc:
        checks["redis"] = f"error: {exc.__class__.__name__}"
    try:
        workers = Worker.count(connection=Redis.from_url(current_app.config["REDIS_URL"]))
        checks["workers"] = workers
    except Exception:
        checks["workers"] = 0

    healthy = all(checks[name] == "ok" for name in ("database", "migrations", "redis"))
    body = {"status": "ok" if healthy else "degraded", "checks": checks}
    return jsonify(body), 200 if healthy else 503
