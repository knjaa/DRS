"""Uploaded images (locations, avatars, catches, comments). Never infer permission to destroy a
file from a public URL: only images recorded here at upload time are ever deleted."""

import logging
from pathlib import Path

import sqlalchemy as sa
from flask import current_app

from ..extensions import db
from ..models import Catch, Comment, Location, User
from ..models.location import LocationImage
from .storage import UncertainStorageError, get_storage

log = logging.getLogger(__name__)


def _provider():
    config = current_app.config
    if config["STORAGE_BACKEND"] == "cloudinary":
        return "cloudinary", config["CLOUDINARY_CLOUD_NAME"]
    return "local", str(Path(config["UPLOAD_DIR"]).resolve())


def upload(data, content_type):
    backend, account = _provider()
    try:
        stored = get_storage().upload(data, content_type)
    except UncertainStorageError as exc:
        log.error("Reconcile uncertain %s upload %s", backend, exc.asset_id)
        raise

    # Commit separately so a failed location write leaves a durable cleanup candidate.
    try:
        db.session.add(
            LocationImage(
                url=stored.url, asset_id=stored.asset_id, backend=backend, account=account
            )
        )
        db.session.commit()
    except sa.exc.SQLAlchemyError:
        log.error("Reconcile unrecorded %s upload %s", backend, stored.asset_id)
        raise
    return stored.url


def referenced(url):
    """True while any location, avatar, catch or comment still points at `url`."""
    columns = (Location.image_url, User.avatar_url, Catch.image_url, Comment.image_url)
    return db.session.scalar(sa.select(sa.or_(*(sa.exists().where(c == url) for c in columns))))


def cleanup_all(urls):
    """`cleanup` for each URL, e.g. the images of rows removed by a cascading delete."""
    for url in dict.fromkeys(urls):
        cleanup(url)


def cleanup(url):
    """Only after commit/rollback. Uncertain or failed cleanup leaves evidence for review."""
    if not url:
        return
    try:
        image = db.session.get(LocationImage, url)
        if not image or (image.backend, image.account) != _provider() or referenced(url):
            return
        asset_id = image.asset_id
        db.session.rollback()  # release the read transaction before remote I/O
        get_storage().delete(asset_id)
        db.session.execute(sa.delete(LocationImage).where(LocationImage.url == url))
        db.session.commit()
    except Exception as exc:
        log.warning("Location image cleanup needs review: %s", type(exc).__name__)
