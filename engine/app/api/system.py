"""Diagnostics showing the Engine -> Redis queue -> Worker -> Socket.IO round trip.

Template for every feature that offloads work to the worker (e-mail, PDF, scoring).
"""

import uuid

from flask import Blueprint, jsonify, request
from rq.exceptions import NoSuchJobError
from rq.job import Job

from ..services.jobs import get_queue

bp = Blueprint("system", __name__)


@bp.post("/ping")
def enqueue_ping():
    body = request.get_json(silent=True) or {}
    sid = body.get("sid")  # optional Socket.IO session id to notify
    nonce = uuid.uuid4().hex[:8]
    job = get_queue().enqueue("app.tasks.system.ping", nonce, sid, result_ttl=300)
    return jsonify({"job_id": job.id, "nonce": nonce}), 202


@bp.get("/jobs/<job_id>")
def job_status(job_id: str):
    queue = get_queue()
    try:
        job = Job.fetch(job_id, connection=queue.connection)
    except NoSuchJobError:
        return jsonify({"error": "job not found"}), 404
    return jsonify({"job_id": job.id, "status": job.get_status(), "result": job.return_value()})
