# DRS 2026/27 — Fishing Location & Catch Sharing Platform

Project for *Distribuirani računarski sistemi 2026/2027*: a platform for sharing fishing
locations, catch logs and fishing forecasts.

| Component | Tech | Container |
|---|---|---|
| Client | React 18 + Vite, served by nginx | `client` |
| Engine | Python Flask + Flask-SocketIO (gunicorn gthread) | `engine` |
| Worker processes | RQ worker (same code as Engine) | `worker` |
| Database | PostgreSQL 16 | `db` |
| Cache | Redis 7 | `redis` |
| Dev mail sink | Mailpit | `mailpit` |

Architecture, data flows, decisions and the requirement → component map:
**[docs/architecture.md](docs/architecture.md)**.

## Status

This branch is the **architecture bootstrap**. What runs today:

- all six containers start with one command;
- `GET /api/health` checks PostgreSQL, the migration state, Redis and the number of running
  workers;
- the schema is created by Alembic migrations, applied by a one-time `migrate` step before the
  Engine and worker start;
- Socket.IO connections are authenticated against the JWT blocklist and the current database
  role (anonymous connections stay allowed for public events);
- authentication API: `POST /api/auth/register`, `/login` (lockout after three failures) and
  `/logout`, `GET /api/users/me` (contract: [docs/api](docs/api/README.md));
- client: registration, login with lockout countdown, session restore, logout, and route guards by
  role ([how to add a page](docs/architecture.md#311-client-session-and-page-access));
- `POST /api/system/ping` shows the Client → Engine → Redis queue → Worker → Socket.IO → Client
  round trip (template for e-mail, PDF and scoring jobs);
- unit-tested circuit breaker, weather client with stale-cache fallback and initial
  favourability scoring.

The remaining feature endpoints and UI (users, locations, catches, comments,
forecast page, admin, PDF reports) are **pending** — see the status column in
[docs/architecture.md §5](docs/architecture.md#5-requirement--component-map) and the order in §8.

## Prerequisites

- Docker Desktop (Compose v2)
- For local development without Docker: Python 3.12 and Node.js 22 (22.13 or newer 22.x; see `client/.nvmrc`)
- PowerShell (commands below; the bash equivalents are analogous)

## Run everything with Docker

```powershell
Copy-Item .env.example .env
```

Edit `.env`: set `POSTGRES_PASSWORD`, `SECRET_KEY` and `JWT_SECRET_KEY` (generate secrets with
`python -c "import secrets; print(secrets.token_hex(32))"`). Keep `APP_ENV=development` for local
work; `APP_ENV=production` enforces real secrets, a PostgreSQL URL and https CORS origins, and is
also what the Engine assumes when `APP_ENV` is missing. If a host port is already in use,
change `DB_PORT`, `REDIS_PORT`, `ENGINE_PORT`, `CLIENT_PORT` or `MAILPIT_PORT`.

```powershell
docker compose up -d --build
```

The `migrate` service applies database migrations first; `engine` and `worker` start only if
it succeeds. A database created by an older version of this stack (before migrations) is
refused rather than modified: see
[docs/architecture.md §3.9](docs/architecture.md#39-schema-migrations-d11).

| URL | What |
|---|---|
| http://localhost:8080 | Client (nginx proxies `/api` and `/socket.io` to the Engine) |
| http://localhost:5000/api/health | Engine directly |
| http://localhost:8025 | Mailpit inbox (all e-mails sent in dev) |

### Verify

```powershell
.\scripts\smoke.ps1
```

It checks health (database, migrations, Redis, worker), a real Socket.IO connection through
nginx (`system:hello`, refusal of an invalid token), the REST → worker job round trip and the
worker → Redis → Socket.IO `system:pong` event. Expected last line: `SMOKE TEST PASSED`
(use `-BaseUrl http://localhost:<CLIENT_PORT>` if you changed the port). In the browser, open
http://localhost:8080/#/diagnostics and click **Ping worker**: a `system:pong` event from the worker
appears in the list. The page exists only on the dev server and on `localhost`.

```powershell
docker compose -f docker-compose.test.yml run --rm --build tests   # Ruff + pytest on PostgreSQL
```

Scale worker processes: `docker compose up -d --scale worker=3`. Stop: `docker compose down`
(add `-v` to delete the database volume).

## Local development (hot reload)

Start only the infrastructure in Docker (if you ran the full stack before, first free port
5000 with `docker compose stop engine client`):

```powershell
docker compose up -d db redis mailpit
```

Engine (uses a virtual environment, as the spec requires). `wsgi.py` and `worker.py` load
`engine/.env`, so copy the root `.env` there. In `engine/.env`, `DATABASE_URL` must match
`POSTGRES_PASSWORD` and `DB_PORT` (e.g. change `localhost:5432` if you changed `DB_PORT`).

```powershell
cd engine
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements-dev.txt
Copy-Item ..\.env .env
flask --app wsgi schema upgrade   # create/upgrade the schema (safe to repeat)
python wsgi.py
```

`engine/.env` must contain `APP_ENV=development` (an `.env` copied from an older
`.env.example` lacks it, and the Engine then refuses to start with production checks).

Worker, in a second terminal (RQ needs `fork`, so on Windows run the worker in Docker instead:
`docker compose up -d worker`; on Linux/macOS/WSL):

```powershell
cd engine; .\.venv\Scripts\Activate.ps1; python worker.py
```

Client, in a third terminal (Vite proxies `/api` and `/socket.io` to `http://localhost:5000`).
The dev server uses port 5173 and stops with an error if that port is busy. To use another
port, set `$env:CLIENT_DEV_PORT = "5174"` before `npm run dev` **and** add
`http://localhost:5174` to `CORS_ORIGINS` in `engine/.env` (then restart the Engine); otherwise
the real-time Socket.IO connection is rejected with HTTP 400.

```powershell
cd client
npm install
npm run dev
```

Open http://localhost:5173.

## Code quality and tests

Lint, format and test commands for `client/` and `engine/` (the same ones CI runs), plus branch
and commit conventions, are in **[CONTRIBUTING.md](CONTRIBUTING.md)**.

## Running on several machines

Engine containers are stateless; all shared state is in PostgreSQL and Redis, and Socket.IO
events are fanned out through Redis. Example split:

- **Machine A:** `docker compose up -d db redis mailpit` (ports 5432/6379 must be reachable).
- **Machine B:** run `engine` and `worker` with `DATABASE_URL` / `REDIS_URL` pointing at machine A.
- **Machine C:** run `client` with `ENGINE_UPSTREAM=<machine B IP>:5000` and add the client URL
  to `CORS_ORIGINS`.

## Cloud deployment (demonstration)

A demonstration deployment with synthetic data only:

| Part | Where |
|---|---|
| Client | Vercel: https://drs-client-mu.vercel.app |
| Engine + RQ worker (one container) | Render Free: https://drs-engine.onrender.com |
| PostgreSQL | Neon |
| Redis-compatible store | Render Key Value Free (Valkey 8.1, private network only) |
| Images / e-mail | Cloudinary / Brevo |

Render deploys `main` automatically after the CI checks pass. Local development and CI keep
using Redis 7. Settings, the private Key Value connection, free-tier limits, the rollback
procedure (including the temporary Redis Cloud fallback) and what is still unverified in the
cloud (image upload, e-mail delivery, background jobs; checked during KT1) are in
[docs/deployment-render.md](docs/deployment-render.md).

After Render confirms deployment, follow the [production smoke procedure](docs/cloud-smoke.md)
to check both deployed revisions, readiness, CORS and Socket.IO.

## Directory map

```
client/              React + Vite SPA
  src/api/           REST (http.js) and Socket.IO (socket.js) clients
  src/auth/          session, route guards, validation
  src/pages/         one component per route
  nginx.conf.template  reverse proxy to the Engine (ENGINE_UPSTREAM)
engine/              Flask Engine and worker (one image, two entry points)
  app/api/           REST blueprints        app/models/   SQLAlchemy models
  app/services/      cache keys/TTL, circuit breaker, weather, scoring, job queue
  app/tasks/         jobs run by the worker  app/realtime.py  Socket.IO rooms/handlers
  tests/             pytest unit tests
  wsgi.py            Engine entry point      worker.py     Worker entry point
docs/architecture.md architecture and requirement map
scripts/smoke.ps1    end-to-end smoke test for a running stack
docker-compose.yml   all components
.env.example         configuration template (copy to .env, never commit .env)
```
