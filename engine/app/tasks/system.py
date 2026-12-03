import os
import socket

from . import emitter


def ping(nonce: str, sid: str | None = None) -> dict:
    result = {"pong": nonce, "worker_pid": os.getpid(), "worker_host": socket.gethostname()}
    if sid:
        emitter().emit("system:pong", result, to=sid)
    return result
