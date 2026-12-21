"""Serve local images only while a location, avatar, catch or comment references them."""

from pathlib import Path

from flask import Blueprint, abort, current_app, send_from_directory

from ..services.location_images import referenced
from ..services.storage import is_local_asset

bp = Blueprint("uploads", __name__)


@bp.get("/uploads/<asset_id>")
def local_image(asset_id):
    if current_app.config["STORAGE_BACKEND"] != "local" or not is_local_asset(asset_id):
        abort(404)
    if not referenced(f"/uploads/{asset_id}"):
        abort(404)
    response = send_from_directory(Path(current_app.config["UPLOAD_DIR"]).resolve(), asset_id)
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response
