import os
import re

from flask import Blueprint, jsonify
from rq import Worker
from sqlalchemy import text

from ..extensions import db, get_redis
from ..services.jobs import get_queue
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
        # Reuse the queue's pooled connection: a new client per health probe would churn
        # connections against the hosted Redis connection cap.
        workers = Worker.count(connection=get_queue().connection)
        checks["workers"] = workers
    except Exception:
        checks["workers"] = 0

    healthy = all(checks[name] == "ok" for name in ("database", "migrations", "redis"))
    revision = os.getenv("RENDER_GIT_COMMIT", "")
    response = jsonify(
        status="ok" if healthy else "degraded",
        checks=checks,
        commit_sha=revision.lower() if re.fullmatch(r"[0-9a-fA-F]{40}", revision) else None,
    )
    response.cache_control.no_store = True
    return response, 200 if healthy else 503
