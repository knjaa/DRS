# DRS 2026/27 — Fishing Location & Catch Sharing Platform: Architecture

Source of truth: the course specification *"Platforma za razmenu ribolovnih lokacija i ulova"*
(Distribuirani računarski sistemi 2026/2027). This document maps every requirement in that
specification to the component that owns it and records the implementation choices the
specification leaves open.

## 1. Components

The specification prescribes four components plus an external weather API. The client talks
**only** to the Engine; the Engine is the **only** component that touches the database, Redis and
the weather API. Every component runs in its own Docker container.

```mermaid
flowchart LR
    subgraph Browser
        C[Client<br/>React + Vite SPA]
    end

    subgraph "client container"
        N[nginx<br/>static files + reverse proxy]
    end

    subgraph "engine container(s)"
        E[Engine<br/>Flask + Flask-SocketIO<br/>gunicorn gthread]
    end

    subgraph "worker container"
        W[Worker process(es)<br/>RQ worker]
    end

    DB[(Database<br/>PostgreSQL 16)]
    R[(Redis 7<br/>cache · lockout · blocklist ·<br/>circuit breaker · job queue ·<br/>Socket.IO message bus)]
    M[Mail server<br/>Mailpit in dev / SMTP in prod]
    WX[[Open-Meteo<br/>public weather API]]

    C -- "HTTP /api/* (REST, JWT)" --> N
    C <-- "WebSocket /socket.io" --> N
    N -- proxy --> E
    E -- "SQLAlchemy ORM (CRUD)" --> DB
    E -- "cache, TTL keys, enqueue jobs" --> R
    E -- "HTTP + timeout + circuit breaker" --> WX
    W -- "dequeue jobs" --> R
    W -- "read-only queries for reports" --> DB
    W -- "publish Socket.IO events" --> R
    R -- "fan-out events" --> E
    W -- SMTP --> M
```

> The Worker is a *process* inside the Engine tier (the spec's "Upotreba procesa" section), not a
> fifth logical component: it runs the same Python package as the Engine, from the same image,
> started with a different entry point. It never talks to the Client directly.

### 1.1 Responsibilities

| Component | Technology | Owns | Does **not** do |
|---|---|---|---|
| **Client** (`client/`) | React 18 + Vite, `socket.io-client`, served by nginx | UI, client-side validation, JWT storage in memory/localStorage, subscribing to real-time events | Never calls DB, Redis or weather API |
| **Engine** (`engine/app`) | Python Flask, Flask-SQLAlchemy, Flask-JWT-Extended, Flask-SocketIO, `redis-py`, `requests` | All REST endpoints, server-side validation, authorization (roles), JWT issue/revoke, cache read/write/invalidation, weather fetch with circuit breaker, emitting real-time events, enqueuing background jobs | Long-running/CPU-bound work (PDF, scoring, email) — delegated to the worker |
| **Worker** (`engine/worker.py`, `engine/app/tasks`) | RQ (Redis Queue) worker process | Sending e-mails, generating PDF reports, computing the fishing-favourability score, publishing completion events | Serving HTTP |
| **Database** | PostgreSQL 16 (SQLite is forbidden by the spec) | All persistent data (users, locations, catches, ratings, favourites, follows, comments, role requests, images metadata) | — |
| **Redis** | Redis 7 | Ephemeral/derived state only: caches with TTL, login-failure counters and lockouts, JWT blocklist, circuit-breaker state, RQ queues, Socket.IO pub/sub | Never the source of truth for business data |
| **Mail** | Mailpit (dev), any SMTP (prod: Brevo/Mailtrap/Gmail) | Delivering notification e-mails | — |
| **Weather API** | Open-Meteo (no key needed) | Forecast data by latitude/longitude | — |

## 2. State ownership

| Data | Owner | Store | Lifetime |
|---|---|---|---|
| Users, roles, profile data, password hashes | Engine | PostgreSQL `users` | permanent |
| Author role requests (+ rejection reason) | Engine | PostgreSQL `role_requests` | permanent |
| Locations, ratings, favourites, follows, comments, catches | Engine | PostgreSQL | permanent |
| Images (profile, location, catch) | Engine | `engine/uploads/` volume in dev; Cloudinary in prod (path/URL stored in DB) | permanent |
| Failed-login counter | Engine | Redis `auth:fail:<email>` | TTL 15 min |
| Login lockout | Engine | Redis `auth:lock:<email>` | TTL 15 min |
| Revoked JWTs | Engine | Redis `jwt:blocklist:<jti>` | TTL = remaining token lifetime |
| Weather data per location | Engine | Redis `wx:<lat>:<lon>` (fresh, TTL 30 min) + `wx:last:<lat>:<lon>` (stale fallback, TTL 7 days) | see TTL |
| Popular locations list | Engine | Redis `cache:locations:popular` | TTL 10 min + explicit invalidation |
| Top authors list | Engine | Redis `cache:authors:top` | TTL 10 min + explicit invalidation |
| Circuit-breaker state for weather API | Engine | Redis `cb:weather:*` (shared by all Engine replicas) | until reset |
| Background jobs | Engine (producer) / Worker (consumer) | Redis RQ queue `default` | until processed |
| Real-time event fan-out | Engine & Worker | Redis pub/sub channel `flask-socketio` | transient |

Because every piece of cross-request state lives in PostgreSQL or Redis, Engine containers are
**stateless** and can be started on several machines pointing at the same DB/Redis (spec grading
item "Pokretanje na više računara").

## 3. Main data flows

### 3.1 Login with lockout (Auth)
1. Client `POST /api/auth/login {email, password}`.
2. Engine checks `auth:lock:<email>`; if present → `429` with remaining TTL.
3. Engine verifies password hash (werkzeug `scrypt`/`pbkdf2`). On failure: `INCR auth:fail:<email>`
   (set TTL 15 min on first increment); on the 3rd failure `SET auth:lock:<email> EX 900`.
4. On success: delete the counter, return access JWT (`jti`, `sub`, `role`).
5. Logout: `POST /api/auth/logout` stores `jwt:blocklist:<jti>` with TTL = `exp - now`;
   the JWT `token_in_blocklist_loader` rejects revoked tokens on every request.

### 3.2 Author role request (real-time + e-mail)
1. Reader `POST /api/role-requests` → row in `role_requests` (status `pending`).
2. Engine emits `role_request:new` to Socket.IO room `admins` → admin dashboard updates live.
3. Admin `PATCH /api/role-requests/<id>` approve/reject (reason required on reject).
4. Engine commits the decision, then enqueues `tasks.email.send_email` → worker sends e-mail;
   the HTTP request returns immediately.

### 3.3 New catch notification to followers
1. User `POST /api/locations/<id>/catches` → row in `catches`.
2. Engine emits `catch:new` to room `location:<id>`; every follower joined that room when
   connecting (Engine joins the socket to rooms for all locations the user follows).
3. Cache entries that depend on catches (record catch, author profile) are invalidated.

### 3.4 Forecast with circuit breaker and stale fallback
1. Client `GET /api/locations/<id>/forecast`.
2. Engine looks up fresh cache `wx:<lat>:<lon>` → hit: return.
3. Miss: if circuit **open** → skip the call. Otherwise call Open-Meteo with a 5 s timeout.
   Success → store fresh + last-known copies, close the breaker. Failure → record failure;
   after 3 consecutive failures open the breaker for 60 s (then half-open: one trial call).
4. If no fresh data: return last-known copy with `"stale": true` and a "may be outdated" note,
   or `"available": false` with "forecast currently unavailable". The endpoint never fails with
   5xx because of the weather API, so the rest of the location page renders normally.
5. Daily favourability scores (0–100 → *unfavourable* 0–39, *moderate* 40–69, *favourable*
   70–100, plus a short recommendation) are computed by the **worker** (`tasks.forecast.score_forecast`);
   the Engine waits on the job with a short timeout and falls back to computing inline if the worker
   is unavailable. The formula lives in `engine/app/services/scoring.py` and is documented there.

### 3.5 Comment → e-mail to the location author
Engine stores the comment, then enqueues `tasks.email.send_email` with commenter, location name
and text. Delivery failures are retried by RQ and never affect the HTTP response.

### 3.6 Admin PDF report
Admin `POST /api/reports` → Engine enqueues `tasks.reports.generate_report` and returns `202`
with a job id. Worker queries DB (top 5 authors by average rating, most-caught species, total
catches), renders PDF with ReportLab into the shared `reports` volume, emits `report:ready` to the
admin. Client downloads via `GET /api/reports/<job_id>`.

### 3.7 Cache invalidation strategy
TTL on every key (no unbounded cache) **plus** explicit delete on writes:

| Write event | Keys deleted |
|---|---|
| location created / updated / deleted | `cache:locations:popular`, `cache:authors:top` |
| new / changed rating | `cache:locations:popular`, `cache:authors:top` |
| favourite added / removed | `cache:locations:popular` |
| location coordinates changed | `wx:<old lat>:<old lon>` |

All key names and TTLs are centralised in `engine/app/services/cache.py`.

## 4. Failure handling

| Failure | Behaviour |
|---|---|
| Weather API slow/down | 5 s timeout, circuit breaker in Redis, stale cache fallback, page still works (3.4) |
| Worker down | Jobs stay queued in Redis and run when a worker returns; forecast scoring falls back to inline computation |
| Mail server down | RQ job fails and is retried (3 retries with back-off); user action already committed |
| Redis down | `/api/health` reports `degraded`; login fails closed (lockout cannot be verified); cache reads are treated as misses |
| PostgreSQL down | `/api/health` reports `degraded`; data endpoints return `503` |
| Engine replica down | Stateless — client reconnects (Socket.IO auto-reconnect) to any replica; events still reach it via Redis pub/sub |

## 5. Requirement → component map

| # | Spec requirement | Owning component | Communication | Data store | Status |
|---|---|---|---|---|---|
| R1 | Client is React/Angular SPA (React → Vite) | Client | REST + WebSocket to Engine | — | scaffolded |
| R2 | Engine is Flask, handles all REST, emits real-time events | Engine | REST, Socket.IO | — | scaffolded |
| R3 | Relational DB (PostgreSQL/MySQL, not SQLite) via ORM | Database / Engine | SQLAlchemy | PostgreSQL | scaffolded (models) |
| R4 | Redis as cache | Engine → Redis | redis-py | Redis | scaffolded (key registry) |
| R5 | Login with email + password, JWT | Engine `api/auth` | REST | PostgreSQL, Redis | pending |
| R6 | 3 failed logins → 15 min lockout (TTL key) | Engine `services/auth_guard` | — | Redis | pending (keys defined) |
| R7 | Logout via JWT blocklist until expiry | Engine | REST | Redis | blocklist check wired; endpoint pending |
| R8 | Registration with full profile; default role *reader* | Engine `api/auth` | REST | PostgreSQL `users` | model done, endpoint pending |
| R9 | Request author role; admin approves/rejects with reason | Engine `api/role_requests` | REST | PostgreSQL `role_requests` | model done, endpoint pending |
| R10 | E-mail on role decision | Worker `tasks/email` | RQ via Redis, SMTP | — | task done, trigger pending |
| R11 | Admin sees role requests in real time | Engine → Client | Socket.IO room `admins` | — | room naming done, event pending |
| R12 | Admin lists/deletes users | Engine `api/users` | REST | PostgreSQL | pending |
| R13 | Edit own profile + profile picture | Engine `api/users` | REST (multipart) | PostgreSQL + uploads | pending |
| R14 | Authors create locations (all listed fields, lat/lon ranges) | Engine `api/locations` | REST | PostgreSQL `locations` | model done, endpoint pending |
| R15 | Only the author edits/deletes own location | Engine (authorization) | — | — | pending |
| R16 | Rate 1–5, favourite, comment on locations | Engine | REST | PostgreSQL | models done, endpoints pending |
| R17 | Catch log CRUD, list per location, record catch | Engine `api/catches` | REST | PostgreSQL `catches` | model done, endpoints pending |
| R18 | Forecast from public weather API by coordinates (temp, wind speed/dir, pressure, 3–5 days) | Engine `services/weather` | HTTPS to Open-Meteo | Redis cache | client + fallback done, endpoint pending |
| R19 | Favourability score 0–100, category, recommendation | Worker `tasks/forecast` + `services/scoring` | RQ | — | initial formula done |
| R20 | Timeout + circuit breaker; stale cache fallback | Engine `services/circuit_breaker` | — | Redis | done (unit-tested) |
| R21 | Follow location; real-time notification on new catch | Engine | Socket.IO room `location:<id>` | PostgreSQL `follows` | model done, event pending |
| R22 | Comment (title, text, optional image) → e-mail to author | Engine + Worker | RQ, SMTP | PostgreSQL `comments` | model done, pending |
| R23 | Author profile page with stats | Engine `api/users` | REST | PostgreSQL (+ cache) | pending |
| R24 | Admin totals + PDF report (top 5 authors, top species, total catches) | Engine + Worker `tasks/reports` | REST + RQ + Socket.IO | PostgreSQL, `reports` volume | pending |
| R25 | Redis caches weather, popular locations, top authors with TTL + invalidation | Engine `services/cache` | — | Redis | key/TTL registry done |
| R26 | Separate processes for scoring, PDF, e-mail | Worker | RQ over Redis | Redis | worker running; ping job verified |
| R27 | Dockerise all components | `docker-compose.yml`, Dockerfiles | — | — | done |
| R28 | Run across multiple machines | Stateless Engine + Redis message queue; configurable hosts via env | — | — | design ready; documented in README |
| R29 | Client + server validation; hashed passwords | Client + Engine | — | — | pending |
| R30 | Config in env vars; CORS limited to client URL | Engine `config.py` | — | `.env` | done |
| R31 | Use a virtual environment | Engine | — | — | documented in README |
| R32 | Optional cloud deployment (Render/Neon/Upstash/Cloudinary) | all | — | — | out of scope for bootstrap |

## 6. Decisions (where the spec leaves a choice open)

| ID | Decision | Why |
|---|---|---|
| D1 | **React + Vite** (not Angular) | Spec requires Vite if React is chosen; smallest setup |
| D2 | **PostgreSQL 16** | Spec's first suggestion; matches optional Neon/Supabase deployment |
| D3 | **Flask-SocketIO** (Socket.IO protocol) for real-time | Rooms, auto-reconnect and Redis message-queue fan-out out of the box |
| D4 | **gunicorn `gthread` + `simple-websocket`** instead of eventlet/gevent | eventlet is deprecated; threading mode is supported by Flask-SocketIO and avoids monkey-patching. One gunicorn worker per container (Socket.IO needs sticky sessions); scale by adding containers |
| D5 | **RQ (Redis Queue)** worker processes | Satisfies "zasebni procesi/worker" with infrastructure we already need (Redis); simpler than Celery |
| D6 | Redis as **Socket.IO message queue** | Lets the worker emit events and lets several Engine replicas on different machines share rooms |
| D7 | **Flask-JWT-Extended**, access token only (60 min) | Simplest JWT setup with a built-in blocklist hook |
| D8 | Circuit breaker implemented in-house (~60 lines), state in Redis | Small, explainable at the defense, shared across replicas |
| D9 | **Open-Meteo** weather API | Free, no API key, has hourly pressure/wind |
| D10 | **ReportLab** for PDF | Pure Python, no system dependencies |
| D11 | `db.create_all()` on startup for now; Flask-Migrate later | Fastest working baseline; switch to migrations once the schema settles |
| D12 | nginx in the client container reverse-proxies `/api` and `/socket.io` to the Engine | Same-origin in Docker (no CORS issues); Engine host is configurable for multi-machine runs |
| D13 | **Mailpit** as dev SMTP sink | E-mails required by spec are inspectable locally at http://localhost:8025 without real credentials |
| D14 | Images stored on a Docker volume in dev | Simplest; Cloudinary noted for deployment |

## 7. Repository layout

```
client/            React + Vite SPA, Dockerfile (build → nginx), nginx template
engine/            Flask Engine + RQ worker (same image)
  app/
    api/           REST blueprints (one module per resource)
    models/        SQLAlchemy models (single source of schema)
    services/      cache keys/TTL, circuit breaker, weather client, scoring
    tasks/         RQ jobs executed by the worker process
    realtime.py    Socket.IO handlers, room naming
  tests/           pytest unit tests
  wsgi.py          Engine entry point (gunicorn / dev server)
  worker.py        Worker entry point
docs/              architecture (this file)
scripts/           smoke test
docker-compose.yml all components
```

## 8. Pending work (after bootstrap)

Everything marked *pending* in §5, in a suggested order: auth (R5–R8) → locations/ratings/
favourites/comments (R14–R16, R22) → catches + follow notifications (R17, R21) → role requests
+ admin (R9–R12) → forecast endpoint + UI (R18–R20) → author profile + caches (R23, R25) →
PDF reports (R24) → validation polish and seed data for the defense.
