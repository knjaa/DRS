"""Password hashing (werkzeug scrypt with a random salt per password)."""

import secrets
import threading
from functools import lru_cache

from werkzeug.security import check_password_hash, generate_password_hash

# Each scrypt computation needs about 32 MiB, and the Engine runs in 512 MB on Render with up to
# 25 request threads (deployment-render.md), so only a few may run at once; the rest wait.
_slots = threading.BoundedSemaphore(4)


def hash_password(password: str) -> str:
    with _slots:
        return generate_password_hash(password)


@lru_cache(maxsize=1)
def _unknown_user_hash() -> str:
    return hash_password(secrets.token_hex())


def verify_password(password_hash: str | None, password: str) -> bool:
    """Check a password. Pass None for an unknown account: it takes as long and never matches."""
    known = password_hash is not None
    stored = password_hash if known else _unknown_user_hash()
    with _slots:
        matches = check_password_hash(stored, password)
    return matches and known
