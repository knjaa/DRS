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

The application runs locally with Docker Compose and has a cloud demonstration deployment.

- **Accounts.** Registration, login with a lockout countdown, session restoration, logout,
  role-based page guards and reading the signed-in user's profile are implemented.
  The Engine exposes `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`
  and `GET /api/users/me`. Protected requests use current database roles and the JWT blocklist.
  See [client sessions and page access](docs/architecture.md#311-client-session-and-page-access).
- **Infrastructure.** Alembic runs before the Engine and worker. `GET /api/health` reports database,
  migration, Redis and worker registration state. Socket.IO supports guest and authenticated
  connections. The local `POST /api/system/ping` diagnostic exercises the REST → RQ →
  Socket.IO round trip. Keep diagnostics disabled in production.
- **Fishing locations (R14 and R15).** Anyone can browse, filter and open locations at
  `/#/locations`. Authors can publish at `/#/locations/new` and manage their own locations
  from the detail page. Apply migrations before use. See [image handling](docs/architecture.md#312-fishing-location-integration-status-r14r15).
- **Still in development.** Profile editing, user administration,
  ratings, follows, catches, comments, forecasts and PDF reports have proposed contracts.
  The weather client, circuit breaker, stale-cache fallback and initial scoring logic have
  unit tests. See [feature status by requirement](docs/architecture.md#5-requirement--component-map)
  before relying on an endpoint or event.

Start with the [team workflow](CONTRIBUTING.md#branches-and-pull-requests).
Use the [REST contract](docs/api/openapi.yaml) and [Socket.IO event catalogue](docs/api/websocket.md#event-catalogue)
to identify implemented and proposed operations. Run the [contract checks](docs/api/README.md#run-the-checks)
alongside the application tests.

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
| http://localhost:8025 | Mailpit inbox (default local SMTP setup) |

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

Run the worker in a second terminal. On Windows run `docker compose up -d worker` from
the repository root because RQ needs `fork`. On Linux/macOS/WSL use the Engine's
virtual environment for that platform.

```sh
cd engine
. .venv/bin/activate
python worker.py
```

Client, in a third terminal (Vite proxies `/api` and `/socket.io` to `http://localhost:5000`).
The dev server uses port 5173 and stops with an error if that port is busy. To use another
port, set `$env:CLIENT_DEV_PORT = "5174"` before `npm run dev` **and** add
`http://localhost:5174` to `CORS_ORIGINS` in `engine/.env` (then restart the Engine); otherwise
the real-time Socket.IO connection is rejected with HTTP 400.

```powershell
cd client
npm ci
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

Vercel builds the client from `main`. Render deploys the Engine and worker automatically
after CI checks pass. **Production smoke is manual.** Follow the
[smoke runbook](docs/cloud-smoke.md#run-after-deployment) only after both services serve the
expected revision and no newer rollout is pending. Automatic smoke triggering is deferred.

The [13 December 2026 verification](docs/deployment-render.md#verification-status) confirmed
revision agreement, frontend assets, database connectivity, migrations, Key Value, worker
registration, CORS and Socket.IO for that deployment. Production RQ job execution remains unverified.
The [local Cloudinary test](docs/deployment-render.md#local-cloudinary-verification) verified upload,
retrieval and deletion on 15 December 2026. **Production Cloudinary operations remain NOT VERIFIED.**
A [local Brevo test](docs/deployment-render.md#local-brevo-verification)
confirmed mailbox receipt on 14 December 2026. **Production Brevo delivery remains NOT VERIFIED.**
For backend notifications, [enqueue email after commit](docs/deployment-render.md#email-jobs). See the
[deployment guide](docs/deployment-render.md) for settings, limitations and rollback.

## Directory map

```
client/              React + Vite SPA
  api/revision.js    Vercel deployment metadata for smoke checks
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
docs/api/            REST and Socket.IO contracts, examples and tests
scripts/smoke.ps1    local end-to-end test including a diagnostic worker job
scripts/cloud-smoke.ps1  read-only deployment checks
docker-compose.yml   all components
.env.example         configuration template (copy to .env, never commit .env)
```
