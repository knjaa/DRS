"""Image storage: local filesystem (development, tests) or Cloudinary (hosted, D19).

The Engine only ever hands raw bytes it received itself to `ImageStorage.upload`; nothing here
accepts a URL or a caller-chosen name, so a client can neither make the server fetch arbitrary
URLs nor choose where a file lands. Every upload gets a fresh random identifier and is created
without overwriting, and identifiers given to `delete` must match the format this module
generates (no path traversal).

Uploads to Cloudinary are signed server-side with the API secret (authenticated uploads; no
unsigned upload preset is involved), over HTTPS with the existing `requests` dependency.

Usage (inside an app context):
    stored = get_storage().upload(data, content_type)   # -> StoredImage(asset_id, url)
    get_storage().delete(stored.asset_id)                # -> True if something was deleted
"""

import hashlib
import re
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

import requests
from flask import current_app

# Allowed declared content type -> file extension (also the Cloudinary format name).
ALLOWED_TYPES: dict[str, str] = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}
CLOUDINARY_FOLDER = "drs"
CLOUDINARY_TIMEOUT = (5, 30)  # seconds: connect, read
_LOCAL_ASSET_ID = re.compile(r"[0-9a-f]{32}\.(?:jpg|png|webp)")
_CLOUDINARY_ASSET_ID = re.compile(rf"{CLOUDINARY_FOLDER}/[0-9a-f]{{32}}")


class StorageError(RuntimeError):
    """The storage provider failed or is unreachable. Messages contain no credentials."""


class ImageValidationError(ValueError):
    """The upload is not an acceptable image (size, type or content)."""


@dataclass(frozen=True)
class StoredImage:
    asset_id: str  # stable identifier to keep in the database and pass to delete()
    url: str


class ImageStorage(Protocol):
    def upload(self, data: bytes, content_type: str) -> StoredImage: ...

    def delete(self, asset_id: str) -> bool: ...


def detect_image_type(data: bytes) -> str | None:
    """Content type from the file's signature (magic bytes), or None if not an allowed image."""
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def validate_image(data: bytes, content_type: str, max_bytes: int) -> str:
    """Return the file extension for a valid upload, else raise ImageValidationError.

    The declared content type must be allowed *and* match the actual file signature, so a
    renamed or mislabelled file is rejected."""
    if not isinstance(data, bytes | bytearray):
        raise ImageValidationError("image data must be bytes")
    if not data:
        raise ImageValidationError("image is empty")
    if len(data) > max_bytes:
        raise ImageValidationError(f"image exceeds the {max_bytes} byte limit")
    declared = (content_type or "").split(";", 1)[0].strip().lower()
    if declared not in ALLOWED_TYPES:
        raise ImageValidationError("content type must be one of: " + ", ".join(ALLOWED_TYPES))
    if detect_image_type(bytes(data[:16])) != declared:
        raise ImageValidationError("file content does not match the declared image type")
    return ALLOWED_TYPES[declared]


class LocalStorage:
    """Files under `root`, served later by the Engine at `url_prefix/<asset_id>`."""

    def __init__(self, root: str | Path, max_bytes: int, url_prefix: str = "/uploads") -> None:
        self.root = Path(root)
        self.max_bytes = max_bytes
        self.url_prefix = url_prefix.rstrip("/")

    def upload(self, data: bytes, content_type: str) -> StoredImage:
        extension = validate_image(data, content_type, self.max_bytes)
        self.root.mkdir(parents=True, exist_ok=True)
        asset_id = f"{uuid.uuid4().hex}.{extension}"
        # "x" = exclusive create: never overwrites, even on an (astronomically unlikely) clash.
        with open(self.root / asset_id, "xb") as fh:
            fh.write(data)
        return StoredImage(asset_id, f"{self.url_prefix}/{asset_id}")

    def delete(self, asset_id: str) -> bool:
        if not _LOCAL_ASSET_ID.fullmatch(asset_id or ""):
            raise ImageValidationError("invalid asset id")
        try:
            (self.root / asset_id).unlink()
        except FileNotFoundError:
            return False
        return True


class CloudinaryStorage:
    """Signed uploads through the Cloudinary Upload API (REST, HTTPS)."""

    def __init__(self, cloud_name: str, api_key: str, api_secret: str, max_bytes: int) -> None:
        self._base = f"https://api.cloudinary.com/v1_1/{cloud_name}/image"
        self._api_key = api_key
        self._api_secret = api_secret
        self.max_bytes = max_bytes

    def _sign(self, params: dict[str, str]) -> dict[str, str]:
        # https://cloudinary.com/documentation/authentication_signatures (SHA-1, the default).
        payload = "&".join(f"{k}={params[k]}" for k in sorted(params)) + self._api_secret
        signature = hashlib.sha1(payload.encode(), usedforsecurity=False).hexdigest()
        return {**params, "api_key": self._api_key, "signature": signature}

    def _post(self, action: str, data: dict[str, str], files=None) -> dict:
        try:
            resp = requests.post(
                f"{self._base}/{action}", data=data, files=files, timeout=CLOUDINARY_TIMEOUT
            )
        except requests.Timeout:
            raise StorageError(f"Cloudinary {action} timed out") from None
        except requests.RequestException as exc:
            raise StorageError(f"Cloudinary {action} failed: {exc.__class__.__name__}") from None
        try:
            body = resp.json()
        except ValueError:
            body = {}
        if resp.status_code != 200:
            # Cloudinary's error message names the problem (e.g. invalid signature, format),
            # never the secret; it is truncated to keep log lines bounded.
            message = str((body.get("error") or {}).get("message", ""))[:200]
            raise StorageError(f"Cloudinary {action} returned HTTP {resp.status_code}: {message}")
        return body

    def upload(self, data: bytes, content_type: str) -> StoredImage:
        extension = validate_image(data, content_type, self.max_bytes)
        public_id = f"{CLOUDINARY_FOLDER}/{uuid.uuid4().hex}"
        params = self._sign(
            {
                "public_id": public_id,
                "overwrite": "false",
                "allowed_formats": ",".join(sorted(set(ALLOWED_TYPES.values()))),
                "timestamp": str(int(time.time())),
            }
        )
        # The file is sent as multipart bytes, never as a string, so Cloudinary cannot be
        # told to fetch a remote URL.
        body = self._post(
            "upload", params, files={"file": (f"upload.{extension}", bytes(data), content_type)}
        )
        url = body.get("secure_url", "")
        if body.get("public_id") != public_id or not url.startswith("https://"):
            raise StorageError("Cloudinary upload returned an unexpected response")
        if body.get("existing"):
            raise StorageError("Cloudinary reported an existing asset; nothing was overwritten")
        return StoredImage(public_id, url)

    def delete(self, asset_id: str) -> bool:
        if not _CLOUDINARY_ASSET_ID.fullmatch(asset_id or ""):
            raise ImageValidationError("invalid asset id")
        params = self._sign(
            {"public_id": asset_id, "invalidate": "true", "timestamp": str(int(time.time()))}
        )
        result = self._post("destroy", params).get("result")
        if result == "ok":
            return True
        if result == "not found":
            return False
        raise StorageError("Cloudinary destroy returned an unexpected result")


def get_storage() -> ImageStorage:
    """The storage backend selected by STORAGE_BACKEND (validated in config.py)."""
    cfg = current_app.config
    if cfg["STORAGE_BACKEND"] == "cloudinary":
        return CloudinaryStorage(
            cfg["CLOUDINARY_CLOUD_NAME"],
            cfg["CLOUDINARY_API_KEY"],
            cfg["CLOUDINARY_API_SECRET"],
            cfg["MAX_IMAGE_BYTES"],
        )
    return LocalStorage(cfg["UPLOAD_DIR"], cfg["MAX_IMAGE_BYTES"])
