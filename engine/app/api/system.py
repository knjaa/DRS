"""Diagnostics showing the Engine -> Redis queue -> Worker -> Socket.IO round trip.

Template for every feature that offloads work to the worker (e-mail, PDF, scoring).

Exposure rules (decision D15): registered only when SYSTEM_DIAGNOSTICS_ENABLED (off by default
in production); ping submissions are validated and rate-limited across all replicas; the job
status endpoint only reveals ping jobs, so results of other jobs (e-mail, reports) can never
be read through it.
"""

import re
import uuid

import redis
from flask import Blueprint, jsonify, request
from rq.exceptions import NoSuchJobError
from rq.job import Job

from ..extensions import get_redis
from ..services.cache import SYSTEM_PING_LIMIT, SYSTEM_PING_WINDOW, hit_rate_limit
from ..services.jobs import get_queue

bp = Blueprint("system", __name__)

PING_JOB = "app.tasks.system.ping"
_SID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_JOB_ID = re.compile(r"[A-Za-z0-9-]{1,64}")


@bp.post("/ping")
def enqueue_ping():
    body = request.get_json(silent=True)
    if body is None:
        body = {}
    if not isinstance(body, dict):
        return jsonify({"error": "body must be a JSON object"}), 400
    sid = body.get("sid")  # optional Socket.IO session id to notify
    if sid is not None and (not isinstance(sid, str) or not _SID.fullmatch(sid)):
        return jsonify({"error": "invalid sid"}), 400

    try:
        allowed = hit_rate_limit(get_redis(), "system:ping", SYSTEM_PING_LIMIT, SYSTEM_PING_WINDOW)
    except redis.RedisError:
        return jsonify({"error": "queue unavailable"}), 503
    if not allowed:
        return jsonify({"error": "too many ping requests"}), 429

    nonce = uuid.uuid4().hex[:8]
    # ttl: drop the job if no worker picks it up within a minute instead of piling up.
    job = get_queue().enqueue(PING_JOB, nonce, sid, ttl=60, result_ttl=300, failure_ttl=300)
    return jsonify({"job_id": job.id, "nonce": nonce}), 202


@bp.get("/jobs/<job_id>")
def job_status(job_id: str):
    not_found = jsonify({"error": "job not found"}), 404
    if not _JOB_ID.fullmatch(job_id):
        return not_found
    queue = get_queue()
    try:
        job = Job.fetch(job_id, connection=queue.connection)
    except NoSuchJobError:
        return not_found
    if job.func_name != PING_JOB:
        return not_found  # same answer as a missing job: do not reveal other jobs exist
    return jsonify({"job_id": job.id, "status": job.get_status(), "result": job.return_value()})
