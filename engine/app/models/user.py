import enum
from datetime import UTC, datetime

from ..extensions import db


def utcnow() -> datetime:
    return datetime.now(UTC)


class Role(str, enum.Enum):
    READER = "reader"  # ribolovac (default after registration)
    AUTHOR = "author"  # may publish locations
    ADMIN = "admin"


class Gender(str, enum.Enum):
    MALE = "male"
    FEMALE = "female"
    OTHER = "other"


class RoleRequestStatus(str, enum.Enum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"


class User(db.Model):
    __tablename__ = "users"

    id = db.Column(db.Integer, primary_key=True)
    first_name = db.Column(db.String(80), nullable=False)
    last_name = db.Column(db.String(80), nullable=False)
    email = db.Column(db.String(255), nullable=False, unique=True, index=True)
    password_hash = db.Column(db.String(255), nullable=False)
    date_of_birth = db.Column(db.Date, nullable=False)
    gender = db.Column(db.Enum(Gender, name="gender"), nullable=False)
    country = db.Column(db.String(80), nullable=False)
    street = db.Column(db.String(120), nullable=False)
    street_number = db.Column(db.String(20), nullable=False)
    role = db.Column(db.Enum(Role, name="role"), nullable=False, default=Role.READER)
    avatar_url = db.Column(db.String(500))
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)


class RoleRequest(db.Model):
    __tablename__ = "role_requests"
    # At most one pending request per user. PostgreSQL stores the enum member names
    # ('PENDING'), not their values. Decided requests keep the history.
    __table_args__ = (
        db.Index(
            "uq_role_requests_user_pending",
            "user_id",
            unique=True,
            postgresql_where=db.text("status = 'PENDING'"),
        ),
    )

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    status = db.Column(
        db.Enum(RoleRequestStatus, name="role_request_status"),
        nullable=False,
        default=RoleRequestStatus.PENDING,
    )
    rejection_reason = db.Column(db.Text)
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)
    decided_at = db.Column(db.DateTime(timezone=True))
