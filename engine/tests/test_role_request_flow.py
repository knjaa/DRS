"""The whole author request flow across submission, lists and decisions (R9-R11).

These tests need all three role request endpoints, so they live apart from the per-endpoint
test files.
"""

import pytest

from app.api import role_requests
from app.models import Role, RoleRequestStatus
from app.realtime import disconnect_user_sockets
from tests.role_requests_support import (
    add_request,
    add_user,
    assert_error,
    bearer,
    connect,
    received,
    requests_of,
    start,
    token_for,
    user_role,
    user_row_locked,
    wait_for_lock_waiters,
)

EVENT = "role_request:new"


@pytest.fixture
def emails(monkeypatch):
    sent = []
    monkeypatch.setattr(role_requests, "enqueue_email", lambda *args: sent.append(args))
    return sent


def call(app, method, url, user_id, **kwargs):
    return app.test_client().open(
        url, method=method, headers=bearer(token_for(app, user_id)), **kwargs
    )


def test_reject_resubmit_and_approve(app, emails, monkeypatch):
    monkeypatch.setattr(role_requests, "disconnect_user_sockets", disconnect_user_sockets)
    admin = add_user(app, Role.ADMIN)
    reader = add_user(app)
    other = add_user(app)
    admin_socket = connect(app, token_for(app, admin))
    admin_socket.get_received()

    # 1. Submission notifies administrators, who refresh the pending list over REST.
    first = call(app, "POST", "/api/role-requests", reader).get_json()
    [[event]] = received(admin_socket, EVENT)
    pending = call(app, "GET", "/api/role-requests", admin, query_string={"status": "pending"})
    assert [item["id"] for item in pending.get_json()["items"]] == [event["id"]] == [first["id"]]
    assert call(app, "GET", "/api/role-requests/me", other).get_json()["total"] == 0

    # 2. A duplicate is refused and announces nothing.
    assert_error(call(app, "POST", "/api/role-requests", reader), 409, "conflict")
    assert received(admin_socket, EVENT) == []

    # 3. A rejection without a reason changes nothing; with a reason it is in the history.
    body = {"status": "rejected"}
    response = call(app, "PATCH", f"/api/role-requests/{first['id']}", reader, json=body)
    assert_error(response, 403, "forbidden")
    response = call(app, "PATCH", f"/api/role-requests/{first['id']}", admin, json=body)
    assert_error(response, 422, "validation_error", {"rejection_reason"})
    body["rejection_reason"] = "Describe your fishing experience."
    assert (
        call(app, "PATCH", f"/api/role-requests/{first['id']}", admin, json=body).status_code == 200
    )
    history = call(app, "GET", "/api/role-requests/me", reader).get_json()
    assert history["items"][0]["rejection_reason"] == "Describe your fishing experience."
    assert len(emails) == 1

    # 4. A new request, then approval: role, second e-mail, reconnect with the same token.
    second = call(app, "POST", "/api/role-requests", reader).get_json()
    assert received(admin_socket, EVENT) == [[{"id": second["id"]}]]
    token = token_for(app, reader)
    reader_socket = connect(app, token)
    reader_socket.get_received()
    approve = {"status": "approved"}
    assert (
        call(app, "PATCH", f"/api/role-requests/{second['id']}", admin, json=approve).status_code
        == 200
    )
    assert user_role(app, reader) is Role.AUTHOR
    assert len(emails) == 2
    assert not reader_socket.is_connected()
    profile = app.test_client().get("/api/users/me", headers=bearer(token))
    assert profile.get_json()["role"] == "author"

    # 5. As an author: no new request, but the history stays visible.
    assert_error(call(app, "POST", "/api/role-requests", reader), 403, "forbidden")
    mine = call(app, "GET", "/api/role-requests/me", reader).get_json()
    assert [item["status"] for item in mine["items"]] == ["approved", "rejected"]
    assert received(admin_socket, EVENT) == []
    admin_socket.disconnect()


def test_submission_queued_behind_a_real_approval_is_refused(app, emails, monkeypatch):
    """Submission and approval for the same user, ordered deterministically by the user lock:
    the approval decides first, the waiting submission then sees the author role."""
    monkeypatch.setattr(role_requests, "disconnect_user_sockets", lambda _uid: 0)
    admin = add_user(app, Role.ADMIN)
    reader = add_user(app)
    pending = add_request(app, reader)
    approve = {"status": "approved"}
    with user_row_locked(app, reader):
        decision = start(
            lambda: call(app, "PATCH", f"/api/role-requests/{pending}", admin, json=approve)
        )
        wait_for_lock_waiters(app, 1)
        submission = start(lambda: call(app, "POST", "/api/role-requests", reader))
        wait_for_lock_waiters(app, 2)
    assert decision().status_code == 200
    assert_error(submission(), 403, "forbidden")
    assert requests_of(app, reader) == [(RoleRequestStatus.APPROVED, None)]
    assert user_role(app, reader) is Role.AUTHOR
    assert len(emails) == 1


def test_submission_before_a_rejection_keeps_one_pending_request(app, emails):
    """Reversed order: a submission that locks first meets the existing pending request (409);
    the rejection queued behind it still decides that request."""
    admin = add_user(app, Role.ADMIN)
    reader = add_user(app)
    pending = add_request(app, reader)
    reject = {"status": "rejected", "rejection_reason": "Not yet."}
    with user_row_locked(app, reader):
        submission = start(lambda: call(app, "POST", "/api/role-requests", reader))
        wait_for_lock_waiters(app, 1)
        decision = start(
            lambda: call(app, "PATCH", f"/api/role-requests/{pending}", admin, json=reject)
        )
        wait_for_lock_waiters(app, 2)
    assert_error(submission(), 409, "conflict")
    assert decision().status_code == 200
    assert requests_of(app, reader) == [(RoleRequestStatus.REJECTED, "Not yet.")]
