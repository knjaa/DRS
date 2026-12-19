"""GET /api/role-requests/me (myRoleRequests) and GET /api/role-requests (listRoleRequests)."""

from datetime import UTC, datetime, timedelta, timezone

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import OperationalError

from app.extensions import db
from app.models import Role, RoleRequestStatus
from tests.role_requests_support import (
    add_request,
    add_user,
    assert_error,
    bearer,
    token_for,
)

MINE = "/api/role-requests/me"
ALL = "/api/role-requests"
BASE = datetime(2026, 10, 1, 8, 0, tzinfo=UTC)
PENDING = RoleRequestStatus.PENDING
APPROVED = RoleRequestStatus.APPROVED
REJECTED = RoleRequestStatus.REJECTED


def get(app, url, user_id, **params):
    return app.test_client().get(url, headers=bearer(token_for(app, user_id)), query_string=params)


def ids(response) -> list[int]:
    return [item["id"] for item in response.get_json()["items"]]


@pytest.fixture
def reader(app) -> int:
    return add_user(app)


@pytest.fixture
def admin(app) -> int:
    return add_user(app, Role.ADMIN)


# --- empty and access ---------------------------------------------------------------------


@pytest.mark.parametrize("role", [Role.READER, Role.AUTHOR])
def test_empty_personal_history(app, role):
    response = get(app, MINE, add_user(app, role))
    assert response.status_code == 200
    assert response.get_json() == {"items": [], "page": 1, "page_size": 20, "total": 0}


def test_empty_admin_list(app, admin):
    response = get(app, ALL, admin)
    assert response.status_code == 200
    assert response.get_json() == {"items": [], "page": 1, "page_size": 20, "total": 0}


@pytest.mark.parametrize("url", [MINE, ALL])
def test_guest_is_401(app, url):
    assert_error(app.test_client().get(url), 401, "unauthorized")
    assert_error(app.test_client().get(url, headers=bearer("x")), 401, "unauthorized")


def test_admin_has_no_personal_history(app, admin):
    assert_error(get(app, MINE, admin), 403, "forbidden")


@pytest.mark.parametrize("role", [Role.READER, Role.AUTHOR])
def test_only_admins_list_all_requests(app, role):
    assert_error(get(app, ALL, add_user(app, role)), 403, "forbidden")


def test_access_is_checked_before_parameters(app, reader):
    assert_error(get(app, ALL, reader, page="x"), 403, "forbidden")
    assert_error(app.test_client().get(MINE, query_string={"page": "x"}), 401, "unauthorized")


# --- privacy and representation -----------------------------------------------------------


def test_personal_history_shows_only_own_requests(app, reader):
    other = add_user(app)
    mine = add_request(app, reader, REJECTED, created_at=BASE, reason="Add details.")
    add_request(app, other, PENDING, created_at=BASE + timedelta(hours=1))
    add_request(app, other, REJECTED, created_at=BASE + timedelta(hours=2))

    response = get(app, MINE, reader)

    assert response.status_code == 200
    assert response.get_json() == {
        "items": [
            {
                "id": mine,
                "user_id": reader,
                "status": "rejected",
                "rejection_reason": "Add details.",
                "created_at": "2026-10-01T08:00:00Z",
                "decided_at": "2026-10-01T08:01:00Z",
            }
        ],
        "page": 1,
        "page_size": 20,
        "total": 1,  # the other user's two rows are not counted either
    }


def test_author_sees_the_approved_request(app):
    author = add_user(app, Role.AUTHOR)
    approved = add_request(app, author, APPROVED, created_at=BASE)
    item = get(app, MINE, author).get_json()["items"][0]
    assert item == {
        "id": approved,
        "user_id": author,
        "status": "approved",
        "rejection_reason": None,
        "created_at": "2026-10-01T08:00:00Z",
        "decided_at": "2026-10-01T08:01:00Z",
    }


def test_admin_list_shows_every_user(app, admin, reader):
    other = add_user(app)
    first = add_request(app, reader, PENDING, created_at=BASE)
    second = add_request(app, other, PENDING, created_at=BASE + timedelta(seconds=1))
    response = get(app, ALL, admin)
    assert ids(response) == [second, first]
    assert [item["user_id"] for item in response.get_json()["items"]] == [other, reader]
    assert response.get_json()["items"][0]["decided_at"] is None
    assert response.get_json()["items"][0]["rejection_reason"] is None


def test_timestamps_are_utc_whatever_the_offset(app, reader):
    belgrade = timezone(timedelta(hours=2))
    add_request(app, reader, PENDING, created_at=datetime(2026, 10, 1, 10, 0, 5, 999, belgrade))
    assert get(app, MINE, reader).get_json()["items"][0]["created_at"] == "2026-10-01T08:00:05Z"


# --- order and pagination -------------------------------------------------------------------


def test_newest_first_with_ties_broken_by_id(app, admin, reader):
    older = add_request(app, reader, REJECTED, created_at=BASE)
    tie_a = add_request(app, add_user(app), PENDING, created_at=BASE + timedelta(hours=1))
    tie_b = add_request(app, add_user(app), PENDING, created_at=BASE + timedelta(hours=1))
    newest = add_request(app, reader, PENDING, created_at=BASE + timedelta(hours=2))

    assert ids(get(app, ALL, admin)) == [newest, tie_b, tie_a, older]
    # The same order across pages: no row is skipped or repeated.
    pages = [ids(get(app, ALL, admin, page=n, page_size=1)) for n in (1, 2, 3, 4, 5)]
    assert pages == [[newest], [tie_b], [tie_a], [older], []]


def test_pages_and_totals(app, reader):
    created = [
        add_request(app, reader, REJECTED, created_at=BASE + timedelta(minutes=i))
        for i in range(25)
    ]
    newest_first = created[::-1]

    first = get(app, MINE, reader)
    assert first.get_json()["total"] == 25
    assert first.get_json()["page_size"] == 20
    assert ids(first) == newest_first[:20]

    second = get(app, MINE, reader, page=2)
    assert second.get_json()["page"] == 2
    assert ids(second) == newest_first[20:]

    beyond = get(app, MINE, reader, page=3)
    assert beyond.get_json() == {"items": [], "page": 3, "page_size": 20, "total": 25}

    assert ids(get(app, MINE, reader, page=1, page_size=100)) == newest_first
    assert ids(get(app, MINE, reader, page=5, page_size=6)) == newest_first[24:]
    assert get(app, MINE, reader, page=2147483647).get_json()["items"] == []


def test_status_filter_counts_after_filtering(app, admin, reader):
    other = add_user(app)
    rejected = add_request(app, reader, REJECTED, created_at=BASE)
    approved = add_request(app, other, APPROVED, created_at=BASE + timedelta(minutes=1))
    pending = add_request(app, reader, PENDING, created_at=BASE + timedelta(minutes=2))
    pending_other = add_request(app, add_user(app), PENDING, created_at=BASE + timedelta(hours=1))

    expected = {
        "pending": [pending_other, pending],
        "approved": [approved],
        "rejected": [rejected],
    }
    for status, wanted in expected.items():
        response = get(app, ALL, admin, status=status)
        assert response.status_code == 200
        assert ids(response) == wanted
        assert response.get_json()["total"] == len(wanted)
        assert {item["status"] for item in response.get_json()["items"]} == {status}
    assert get(app, ALL, admin).get_json()["total"] == 4
    one = get(app, ALL, admin, status="pending", page=2, page_size=1).get_json()
    assert (one["total"], [item["id"] for item in one["items"]]) == (2, [pending])


def test_one_statement_reads_total_and_items(app, admin, reader):
    """total and items come from one snapshot, so they agree under concurrent writes."""
    add_request(app, reader, PENDING)
    statements = []
    with app.app_context():
        engine = db.engine

        def record(_conn, _cursor, statement, *_args):
            if "role_requests" in statement:
                statements.append(statement)

        sa.event.listen(engine, "before_cursor_execute", record)
        try:
            response = get(app, ALL, admin, status="pending")
        finally:
            sa.event.remove(engine, "before_cursor_execute", record)
    assert response.get_json()["total"] == 1
    assert len(statements) == 1


# --- invalid parameters ---------------------------------------------------------------------


@pytest.mark.parametrize(
    ("params", "fields"),
    [
        ({"page": "0"}, {"page"}),
        ({"page": "-1"}, {"page"}),
        ({"page": "+1"}, {"page"}),
        ({"page": "01"}, {"page"}),
        ({"page": "1.5"}, {"page"}),
        ({"page": "abc"}, {"page"}),
        ({"page": ""}, {"page"}),
        ({"page": " 1"}, {"page"}),
        ({"page": "2147483648"}, {"page"}),
        ({"page": "99999999999999999999"}, {"page"}),
        ({"page_size": "0"}, {"page_size"}),
        ({"page_size": "101"}, {"page_size"}),
        ({"page": "0", "page_size": "0"}, {"page", "page_size"}),
        ({"sort": "id"}, {"sort"}),
        ({"page": ["1", "2"]}, {"page"}),
    ],
)
@pytest.mark.parametrize("url", [MINE, ALL])
def test_invalid_paging_is_422(app, admin, reader, url, params, fields):
    user = admin if url == ALL else reader
    assert_error(get(app, url, user, **params), 422, "validation_error", fields)


@pytest.mark.parametrize("value", ["", "PENDING", "Pending", "cancelled", "pending "])
def test_invalid_status_is_422(app, admin, value):
    assert_error(get(app, ALL, admin, status=value), 422, "validation_error", {"status"})


def test_personal_history_has_no_status_filter(app, reader):
    assert_error(get(app, MINE, reader, status="pending"), 422, "validation_error", {"status"})


@pytest.mark.parametrize("url", [MINE, ALL])
def test_database_failure_is_503(app, admin, reader, url, monkeypatch):
    user = admin if url == ALL else reader
    token = token_for(app, user)

    def fail(*_args, **_kwargs):
        raise OperationalError("SELECT secret", {}, Exception("connection refused"))

    monkeypatch.setattr(db.session, "execute", fail)
    response = app.test_client().get(url, headers=bearer(token))
    assert_error(response, 503, "service_unavailable")
