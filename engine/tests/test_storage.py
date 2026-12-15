"""Image storage: validation, local filesystem and Cloudinary (network mocked)."""

import hashlib
from io import BytesIO

import pytest
import requests
from PIL import Image

from app.services import storage
from app.services.storage import (
    CloudinaryStorage,
    ImageValidationError,
    LocalStorage,
    StorageError,
    StoredImage,
    UncertainStorageError,
    get_storage,
    validate_image,
)


def _image(fmt, size=(2, 2), color="blue"):
    output = BytesIO()
    with Image.new("RGB", size, color) as image:
        image.save(output, format=fmt)
    return output.getvalue()


PNG = _image("PNG")
JPEG = _image("JPEG")
WEBP = _image("WEBP")
SECRET = "cloudinary-test-secret-0123456789abcdef"
LIMIT = 1024


# --- validation --------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("data", "content_type", "extension"),
    [(PNG, "image/png", "png"), (JPEG, "image/jpeg", "jpg"), (WEBP, "IMAGE/WEBP; q=1", "webp")],
)
def test_valid_images_are_accepted(data, content_type, extension):
    assert validate_image(data, content_type, LIMIT) == extension


@pytest.mark.parametrize(
    ("data", "content_type", "reason"),
    [
        (b"", "image/png", "empty"),
        (PNG + b"\x00" * LIMIT, "image/png", "limit"),
        (PNG, "image/gif", "content type"),
        (PNG, "text/html", "content type"),
        (PNG, "", "content type"),
        (PNG, "image/jpeg", "does not match"),  # mislabelled file
        (b"<svg onload=alert(1)>", "image/png", "does not match"),
        (b"GIF89a" + b"\x00" * 16, "image/png", "does not match"),
        ("https://attacker.example/a.png", "image/png", "bytes"),  # never a URL
    ],
)
def test_invalid_uploads_are_rejected(data, content_type, reason):
    with pytest.raises(ImageValidationError, match=reason):
        validate_image(data, content_type, LIMIT)


@pytest.mark.parametrize(
    ("data", "mime"), [(PNG, "image/png"), (JPEG, "image/jpeg"), (WEBP, "image/webp")]
)
def test_reject_truncated_or_malformed_images(data, mime, tmp_path):
    for invalid in (
        data[:-1],
        data[:12],
        data + b"extra",
        data[:12] + bytes(len(data) - 24) + data[-12:],
    ):
        with pytest.raises(ImageValidationError):
            LocalStorage(tmp_path, LIMIT).upload(invalid, mime)
    assert not list(tmp_path.iterdir())


def test_limits_before_decode(monkeypatch):
    assert validate_image(PNG, "image/png", len(PNG)) == "png"
    with pytest.raises(ImageValidationError, match="byte limit"):
        validate_image(PNG, "image/png", len(PNG) - 1)
    with pytest.raises(ImageValidationError, match="decoded"):
        validate_image(_image("PNG", (8193, 1)), "image/png", LIMIT)
    monkeypatch.setattr(storage, "MAX_PIXELS", 3)
    with pytest.raises(ImageValidationError, match="decoded"):
        validate_image(PNG, "image/png", LIMIT)


def test_animated_pixel_budget(monkeypatch):
    output = BytesIO()
    first = Image.new("RGB", (2, 2), "blue")
    second = Image.new("RGB", (2, 2), "red")
    first.save(output, format="PNG", save_all=True, append_images=[second])
    assert validate_image(output.getvalue(), "image/png", LIMIT) == "png"
    monkeypatch.setattr(storage, "MAX_PIXELS", 7)
    with pytest.raises(ImageValidationError, match="decoded"):
        validate_image(output.getvalue(), "image/png", LIMIT)


# --- local filesystem --------------------------------------------------------------------------


def test_local_upload_creates_unique_files(tmp_path):
    store = LocalStorage(tmp_path / "uploads", LIMIT)
    first = store.upload(PNG, "image/png")
    second = store.upload(PNG, "image/png")
    assert first.asset_id != second.asset_id
    assert first.asset_id.endswith(".png")
    assert len(first.asset_id) == 36
    assert first.url == f"/uploads/{first.asset_id}"
    assert (tmp_path / "uploads" / first.asset_id).read_bytes() == PNG


def test_local_upload_never_overwrites(tmp_path, monkeypatch):
    store = LocalStorage(tmp_path, LIMIT)

    class FixedUUID:
        hex = "a" * 32

    monkeypatch.setattr(storage.uuid, "uuid4", lambda: FixedUUID)
    stored = store.upload(PNG, "image/png")
    with pytest.raises(FileExistsError):
        store.upload(_image("PNG", color="red"), "image/png")
    assert (tmp_path / stored.asset_id).read_bytes() == PNG


def test_local_delete(tmp_path):
    store = LocalStorage(tmp_path, LIMIT)
    stored = store.upload(JPEG, "image/jpeg")
    assert store.delete(stored.asset_id) is True
    assert store.delete(stored.asset_id) is False
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize(
    "asset_id",
    ["../secret.png", "/etc/passwd", "..\\x.png", "a" * 32 + ".exe", "A" * 32 + ".png", "", None],
)
def test_local_delete_rejects_foreign_identifiers(tmp_path, asset_id):
    victim = tmp_path / "secret.png"
    victim.write_bytes(PNG)
    with pytest.raises(ImageValidationError):
        LocalStorage(tmp_path / "uploads", LIMIT).delete(asset_id)
    assert victim.exists()


# --- Cloudinary --------------------------------------------------------------------------------


class FakeResponse:
    def __init__(self, status_code, body):
        self.status_code = status_code
        self._body = body

    def json(self):
        if self._body is None:
            raise ValueError("not json")
        return self._body


@pytest.fixture
def cloud(monkeypatch):
    calls = []
    responses = []

    def fake_post(url, data=None, files=None, timeout=None, allow_redirects=True):
        assert allow_redirects is False
        assert timeout == (5, 30)
        calls.append({"url": url, "data": data, "files": files, "timeout": timeout})
        result = responses.pop(0)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(storage.requests, "post", fake_post)
    store = CloudinaryStorage("demo-cloud", "123456789012345", SECRET, LIMIT)
    return store, calls, responses


def expected_signature(params):
    signed = {k: v for k, v in params.items() if k not in ("api_key", "signature")}
    payload = "&".join(f"{k}={signed[k]}" for k in sorted(signed)) + SECRET
    return hashlib.sha1(payload.encode()).hexdigest()


def upload_ok(call):
    public_id = call["data"]["public_id"]
    extension = call["files"]["file"][0].split(".")[-1]
    return FakeResponse(
        200,
        {
            "public_id": public_id,
            "version": 123,
            "resource_type": "image",
            "type": "upload",
            "format": extension,
            "secure_url": (
                f"https://res.cloudinary.com/demo-cloud/image/upload/v123/{public_id}.{extension}"
            ),
        },
    )


def test_cloudinary_upload_is_signed_and_never_overwrites(cloud, monkeypatch):
    store, calls, _ = cloud
    monkeypatch.setattr(storage.requests, "post", _respond_with(calls, upload_ok))

    stored = store.upload(PNG, "image/png")

    call = calls[0]
    data = call["data"]
    assert call["url"] == "https://api.cloudinary.com/v1_1/demo-cloud/image/upload"
    assert call["timeout"] == storage.CLOUDINARY_TIMEOUT
    assert data["overwrite"] == "false"
    assert data["allowed_formats"] == "jpg,png,webp"
    assert data["api_key"] == "123456789012345"
    assert data["signature"] == expected_signature(data)
    assert SECRET not in repr(call)  # the secret only feeds the signature
    _, payload, content_type = call["files"]["file"]
    assert isinstance(payload, bytes)
    assert payload == PNG
    assert content_type == "image/png"
    assert stored == StoredImage(
        data["public_id"],
        f"https://res.cloudinary.com/demo-cloud/image/upload/v123/{stored.asset_id}.png",
    )
    assert stored.asset_id.startswith("drs/")
    assert len(stored.asset_id) == 36


def _respond_with(calls, make_response):
    def fake_post(url, data=None, files=None, timeout=None, allow_redirects=True):
        assert allow_redirects is False
        calls.append({"url": url, "data": data, "files": files, "timeout": timeout})
        return make_response(calls[-1])

    return fake_post


def test_cloudinary_upload_ids_are_unique(cloud, monkeypatch):
    store, calls, _ = cloud
    monkeypatch.setattr(storage.requests, "post", _respond_with(calls, upload_ok))
    assert store.upload(PNG, "image/png").asset_id != store.upload(PNG, "image/png").asset_id


def test_cloudinary_rejects_invalid_images_without_network(cloud):
    store, calls, _ = cloud
    with pytest.raises(ImageValidationError):
        store.upload(b"not an image", "image/png")
    assert calls == []


@pytest.mark.parametrize(
    ("failure", "reason"),
    [
        (requests.Timeout(), "timed out"),
        (requests.ConnectionError(), "transport error"),
        (FakeResponse(401, {"error": {"message": "Invalid Signature"}}), "HTTP 401"),
        (FakeResponse(500, None), "HTTP 500"),
        (FakeResponse(200, {"public_id": "drs/other", "secure_url": "https://x"}), "unexpected"),
    ],
)
def test_cloudinary_upload_failures(cloud, failure, reason):
    store, _, responses = cloud
    responses.append(failure)
    with pytest.raises(StorageError, match=reason) as info:
        store.upload(PNG, "image/png")
    assert SECRET not in str(info.value)


def test_cloudinary_rejects_plain_http_urls_and_existing_assets(cloud, monkeypatch):
    store, calls, _ = cloud

    def http_url(call):
        response = upload_ok(call)
        response._body["secure_url"] = response._body["secure_url"].replace("https:", "http:")
        return response

    monkeypatch.setattr(storage.requests, "post", _respond_with(calls, http_url))
    with pytest.raises(StorageError, match="unexpected"):
        store.upload(PNG, "image/png")

    def existing(call):
        body = upload_ok(call)._body
        return FakeResponse(200, {**body, "existing": True})

    monkeypatch.setattr(storage.requests, "post", _respond_with(calls, existing))
    with pytest.raises(StorageError, match="existing"):
        store.upload(PNG, "image/png")


@pytest.mark.parametrize(("result", "deleted"), [("ok", True), ("not found", False)])
def test_cloudinary_delete(cloud, result, deleted):
    store, calls, responses = cloud
    responses.append(FakeResponse(200, {"result": result}))
    asset_id = "drs/" + "b" * 32
    assert store.delete(asset_id) is deleted
    data = calls[0]["data"]
    assert calls[0]["url"].endswith("/image/destroy")
    assert data["public_id"] == asset_id
    assert data["invalidate"] == "true"
    assert data["signature"] == expected_signature(data)


def test_cloudinary_delete_failures(cloud):
    store, calls, responses = cloud
    for asset_id in ("../drs/x", "drs/" + "b" * 31, "other/" + "b" * 32, "https://x/y"):
        with pytest.raises(ImageValidationError):
            store.delete(asset_id)
    assert calls == []
    responses.append(FakeResponse(200, {"result": "error"}))
    with pytest.raises(StorageError):
        store.delete("drs/" + "c" * 32)
    responses.append(requests.Timeout())
    with pytest.raises(StorageError, match="timed out"):
        store.delete("drs/" + "c" * 32)


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("res.cloudinary.com", "res.cloudinary.com.example.invalid"),
        ("res.cloudinary.com", "res.cloudinary.com@example.invalid"),
        ("demo-cloud", "other"),
        ("image/upload", "video/upload"),
        ("v123", "v124"),
        ("drs/", "drs/other"),
        (".png", ".jpg"),
        (".png", ".png?extra"),
    ],
)
def test_delivery_url_identity(cloud, monkeypatch, old, new):
    store, calls, _ = cloud

    def wrong_url(call):
        response = upload_ok(call)
        response._body["secure_url"] = response._body["secure_url"].replace(old, new)
        return response

    monkeypatch.setattr(storage.requests, "post", _respond_with(calls, wrong_url))
    with pytest.raises(UncertainStorageError, match="URL") as info:
        store.upload(PNG, "image/png")
    assert len(calls) == 1
    assert info.value.asset_id == calls[0]["data"]["public_id"]


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("version", True),
        ("version", 0),
        ("public_id", "drs/other"),
        ("format", "jpg"),
        ("type", "private"),
        ("resource_type", "video"),
        ("secure_url", None),
        ("existing", 0),
        ("error", {}),
    ],
)
def test_upload_metadata(cloud, monkeypatch, field, value):
    store, calls, _ = cloud

    def bad_field(call):
        response = upload_ok(call)
        response._body[field] = value
        return response

    monkeypatch.setattr(storage.requests, "post", _respond_with(calls, bad_field))
    with pytest.raises(UncertainStorageError):
        store.upload(PNG, "image/png")
    assert len(calls) == 1


@pytest.mark.parametrize("action", ["upload", "destroy"])
@pytest.mark.parametrize(
    "reply",
    [
        FakeResponse(307, {}),
        FakeResponse(308, {}),
        FakeResponse(503, {"error": {"message": SECRET}}),
        FakeResponse(200, None),
        FakeResponse(200, []),
        FakeResponse(200, "message"),
        FakeResponse(200, {"result": ["ok"]}),
        FakeResponse(200, {"result": "ok", "error": SECRET}),
        requests.Timeout(SECRET),
        requests.ConnectionError(SECRET),
    ],
)
def test_uncertain_outcome_never_retried(cloud, action, reply, caplog):
    store, calls, responses = cloud
    responses.append(reply)
    operation, args = (
        (store.upload, (PNG, "image/png"))
        if action == "upload"
        else (store.delete, ("drs/" + "a" * 32,))
    )
    with pytest.raises(UncertainStorageError) as info:
        operation(*args)
    assert len(calls) == 1
    assert info.value.asset_id == calls[0]["data"]["public_id"]
    assert SECRET not in str(info.value) + caplog.text


def test_provider_text_is_private(cloud, caplog):
    store, calls, responses = cloud
    responses.append(FakeResponse(400, {"error": {"message": SECRET}}))
    with pytest.raises(StorageError, match="HTTP 400") as info:
        store.upload(PNG, "image/png")
    assert not isinstance(info.value, UncertainStorageError)
    assert SECRET not in str(info.value) + caplog.text
    assert len(calls) == 1


# --- backend selection -------------------------------------------------------------------------


def test_get_storage_follows_configuration(make_app, tmp_path):
    with make_app(UPLOAD_DIR=str(tmp_path)).app_context():
        assert isinstance(get_storage(), LocalStorage)
    cloudinary = {
        "STORAGE_BACKEND": "cloudinary",
        "CLOUDINARY_CLOUD_NAME": "demo-cloud",
        "CLOUDINARY_API_KEY": "123456789012345",
        "CLOUDINARY_API_SECRET": SECRET,
    }
    with make_app(**cloudinary).app_context():
        assert isinstance(get_storage(), CloudinaryStorage)
