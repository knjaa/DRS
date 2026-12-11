"""Engine entry point.

Production (Docker):  gunicorn -k gthread -w 1 --threads 50 -b 0.0.0.0:5000 wsgi:app
Development:          python wsgi.py          (requires APP_ENV=development or testing)
Migrations:           flask --app wsgi schema upgrade
"""

import os

from dotenv import load_dotenv

load_dotenv()

from app import create_app  # noqa: E402
from app.extensions import socketio  # noqa: E402

app = create_app()

if __name__ == "__main__":
    if app.config["APP_ENV"] == "production":
        raise SystemExit("The development server must not run in production; use gunicorn.")
    socketio.run(
        app,
        host="0.0.0.0",
        port=int(os.getenv("PORT", "5000")),
        debug=app.config["DEBUG"],
        allow_unsafe_werkzeug=True,
    )
