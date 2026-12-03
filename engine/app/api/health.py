from flask import Blueprint, current_app, jsonify
from redis import Redis
from rq import Worker
from sqlalchemy import text

from ..extensions import db, get_redis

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
        get_redis().ping()
        checks["redis"] = "ok"
    except Exception as exc:
        checks["redis"] = f"error: {exc.__class__.__name__}"
    try:
        workers = Worker.count(connection=Redis.from_url(current_app.config["REDIS_URL"]))
        checks["workers"] = workers
    except Exception:
        checks["workers"] = 0

    healthy = checks["database"] == "ok" and checks["redis"] == "ok"
    body = {"status": "ok" if healthy else "degraded", "checks": checks}
    return jsonify(body), 200 if healthy else 503
