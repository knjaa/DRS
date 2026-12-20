import enum

from ..extensions import db
from .user import utcnow


class Difficulty(str, enum.Enum):
    BEGINNER = "beginner"
    INTERMEDIATE = "intermediate"
    ADVANCED = "advanced"


class Location(db.Model):
    __tablename__ = "locations"
    __table_args__ = (
        db.CheckConstraint("latitude BETWEEN -90 AND 90", name="ck_location_lat"),
        db.CheckConstraint("longitude BETWEEN -180 AND 180", name="ck_location_lon"),
    )

    id = db.Column(db.Integer, primary_key=True)
    author_id = db.Column(db.ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name = db.Column(db.String(200), nullable=False)
    latitude = db.Column(db.Float, nullable=False)
    longitude = db.Column(db.Float, nullable=False)
    water_type = db.Column(db.String(40), nullable=False)  # river, lake, canal, sea, gravel pit...
    target_fish = db.Column(db.JSON, nullable=False, default=list)  # one or more species
    season = db.Column(db.String(120))
    time_of_day = db.Column(db.String(120))
    trip_duration = db.Column(db.String(80))
    difficulty = db.Column(db.Enum(Difficulty, name="difficulty"), nullable=False)
    recommended_anglers = db.Column(db.Integer)
    equipment = db.Column(db.Text)
    technique_steps = db.Column(db.Text)
    image_url = db.Column(db.String(500))
    tags = db.Column(db.JSON, nullable=False, default=list)  # night, free, kid-friendly, permit
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)
    updated_at = db.Column(db.DateTime(timezone=True), onupdate=utcnow)


class Rating(db.Model):
    __tablename__ = "ratings"
    __table_args__ = (
        db.UniqueConstraint("user_id", "location_id", name="uq_rating_user_location"),
        db.CheckConstraint("value BETWEEN 1 AND 5", name="ck_rating_value"),
    )

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    location_id = db.Column(
        db.ForeignKey("locations.id", ondelete="CASCADE"), nullable=False, index=True
    )
    value = db.Column(db.SmallInteger, nullable=False)
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)


class Favorite(db.Model):
    __tablename__ = "favorites"

    user_id = db.Column(db.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    location_id = db.Column(db.ForeignKey("locations.id", ondelete="CASCADE"), primary_key=True)
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)


class Follow(db.Model):
    __tablename__ = "follows"

    user_id = db.Column(db.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    location_id = db.Column(db.ForeignKey("locations.id", ondelete="CASCADE"), primary_key=True)
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)


class Comment(db.Model):
    __tablename__ = "comments"

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    location_id = db.Column(
        db.ForeignKey("locations.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title = db.Column(db.String(200), nullable=False)
    text = db.Column(db.Text, nullable=False)
    image_url = db.Column(db.String(500))
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)


class Catch(db.Model):
    __tablename__ = "catches"
    __table_args__ = (
        db.CheckConstraint("weight_kg > 0", name="ck_catch_weight"),
        db.CheckConstraint("length_cm > 0", name="ck_catch_length"),
    )

    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    location_id = db.Column(
        db.ForeignKey("locations.id", ondelete="CASCADE"), nullable=False, index=True
    )
    species = db.Column(db.String(120), nullable=False, index=True)
    weight_kg = db.Column(db.Numeric(6, 3), nullable=False)
    length_cm = db.Column(db.Numeric(6, 1), nullable=False)
    caught_on = db.Column(db.Date, nullable=False)
    image_url = db.Column(db.String(500))
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)


class LocationImage(db.Model):
    """Proof of upload. Keep the record after a location disappears until cleanup succeeds."""

    __tablename__ = "location_images"

    url = db.Column(db.String(500), primary_key=True)
    asset_id = db.Column(db.String(80), nullable=False)
    backend = db.Column(db.String(20), nullable=False)
    account = db.Column(db.Text, nullable=False)
    created_at = db.Column(db.DateTime(timezone=True), nullable=False, default=utcnow)
