"""SQLAlchemy models: the single source of truth for the relational schema."""

from .location import Catch, Comment, Difficulty, Favorite, Follow, Location, Rating
from .user import Gender, Role, RoleRequest, RoleRequestStatus, User

__all__ = [
    "Catch",
    "Comment",
    "Difficulty",
    "Favorite",
    "Follow",
    "Gender",
    "Location",
    "Rating",
    "Role",
    "RoleRequest",
    "RoleRequestStatus",
    "User",
]
