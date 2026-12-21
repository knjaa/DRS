# DRS 2026/27 — Fishing Location & Catch Sharing Platform: Architecture

Source of truth: the course specification *"Platforma za razmenu ribolovnih lokacija i ulova"*
(Distribuirani računarski sistemi 2026/2027). This document maps every requirement in that
specification to the component that owns it and records the implementation choices the
specification leaves open.

## 1. Components

The specification prescribes four components plus an external weather API. The client talks
**only** to the Engine; the Engine is the **only** component that touches the database, Redis and
the weather API. Local Compose runs the Engine and RQ worker separately. The
[Render deployment](deployment-render.md) supervises both in one container (D18).
The smoke script reads Vercel revision metadata separately from application traffic.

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
    M[Mailpit in development / Brevo on Render]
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
    W -- SMTP or HTTPS --> M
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
| **Mail** | SMTP to Mailpit locally, Brevo HTTPS API on Render when configured | Delivering notification e-mails | — |
| **Weather API** | Open-Meteo (no key needed) | Forecast data by latitude/longitude | — |

## 2. State ownership

| Data | Owner | Store | Lifetime |
|---|---|---|---|
| Users, roles, profile data, password hashes | Engine | PostgreSQL `users` | permanent |
| Author role requests (+ rejection reason) | Engine | PostgreSQL `role_requests` | permanent |
| Locations, ratings, favourites, follows, comments, catches | Engine | PostgreSQL | permanent |
| Images (profile, location, catch, comment) | Engine | `/data/uploads` on the development Compose volume by default. Cloudinary when configured. Location uploads also retain provider IDs. [Asset ownership and cleanup](deployment-render.md#integrating-images) | Until replacement or deletion |
| Failed-login counter | Engine | Redis `auth:fail:<email>` | TTL 15 min |
| Login lockout | Engine | Redis `auth:lock:<email>` | TTL 15 min |
| Revoked JWTs | Engine | Redis `jwt:blocklist:<jti>` | TTL = remaining token lifetime |
| Socket.IO sessions per user (for forced re-authorisation) | Engine | Redis set `ws:user:<id>:sids` | TTL 24 h, refreshed on connect |
| Diagnostics ping rate limit | Engine | Redis `ratelimit:system:ping` | fixed 60 s window |
| Schema version | migrate step | PostgreSQL `alembic_version` | permanent |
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

These flows cover both current and planned features. Check [§5](#5-requirement--component-map)
for implementation progress, [OpenAPI](api/openapi.yaml) for REST status and
[Socket.IO](api/websocket.md#event-catalogue) for implemented and proposed events.
The [Backend CI job](../CONTRIBUTING.md#required-ci-checks) runs both
[contract suites](api/README.md#run-the-checks). Passing schema tests alone cannot
establish that a proposed route or event exists.

### 3.1 Login with lockout (Auth)
1. Client `POST /api/auth/login {email, password}`.
2. Engine checks `auth:lock:<email>`; if present → `429` with the remaining TTL in `Retry-After`.
   E-mails are lowercased before they are stored, looked up or used in a key.
3. Engine verifies the password hash (werkzeug `scrypt`; an unknown e-mail costs the same work
   and counts the same). On failure: `INCR auth:fail:<email>` (TTL 15 min from the first
   failure); the 3rd failure sets `auth:lock:<email> EX 900`, deletes the counter and already
   answers `429`. Each outcome is one `WATCH`/`MULTI` transaction over both keys
   (`services/auth_guard.py`), so parallel attempts cannot exceed three guesses: an attempt that
   finishes after the lock gets `429` even if its password was right.
4. On success: delete the counter, return access JWT (`jti`, `sub` = user id as a decimal
   string). A `role` claim may be included for the UI, but the Engine never authorises from
   it: roles are always read from the database (§3.8).
5. Logout: `POST /api/auth/logout` calls `services.auth.revoke_token()` (stores
   `jwt:blocklist:<jti>` with TTL = `exp - now`), then `realtime.disconnect_user_sockets()`.
   Protected endpoints use the helpers of §3.10. Plain `jwt_required()` also fails closed (`401`) but
   does not check that the account still exists.

### 3.2 Author role request (real-time + e-mail)

The React screens use the agreed contracts. Submission (`POST /api/role-requests`), the
`role_request:new` event, the request lists (`GET /api/role-requests/me` for readers and
authors, `GET /api/role-requests` for admins), the decision (`PATCH /api/role-requests/<id>`)
and its email trigger are implemented. The admin user endpoints are pending. Client tests with
simulated responses do not verify live delivery.

Every writer of a user's requests or role locks the applicant's `users` row first
(`SELECT ... FOR UPDATE`) and the request row second (`engine/app/api/role_requests.py`):

- Submission checks the current role under that lock, inserts the row and commits; the partial
  unique index `uq_role_requests_user_pending` allows one pending request per user, and a
  submission queued behind an approval sees the new role and is refused.
- The decision accepts only a pending request (otherwise 409), sets `decided_at` in UTC and, on
  approval, changes the reader's role to author in the same transaction (an admin is never
  lowered). After the commit it queues the email and, when the role changed, calls
  `disconnect_user_sockets`; each side effect is attempted on its own and a failure is logged
  without personal data while the response reports the committed decision.
- Lists are newest first with ties by id; filters and the owner check are in SQL, and the
  total and the page come from one statement.

1. Reader `POST /api/role-requests` → row in `role_requests` (status `pending`).
2. Engine emits `role_request:new` to Socket.IO room `admins` → admin dashboard updates live.
3. Admin `PATCH /api/role-requests/<id>` approve/reject (reason required on reject).
4. After commit, Engine calls `app.services.jobs.enqueue_email` with the applicant's address,
   the decision and any rejection reason. The worker sends the message asynchronously.

Readers check their latest request on `/#/account` before submitting. Only a confirmed
account refresh changes the displayed role. On `/#/admin/role-requests`, the pending count
and list come from REST. The shared socket signals when to refresh, including after
reconnection. Duplicate events are coalesced and cannot approve requests or replay writes.
An unconfirmed decision requires a manual list reload before another decision.

The administrator directory at `/#/admin/users` supports pagination only. The UI waits
for HTTP 204 before removing an account. Administrator and self-deletion remain unavailable
pending team agreement. The Engine must enforce permissions, handle concurrent changes
and confirm deletion cascades before live use.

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
Proposed flow (the comment endpoints and email trigger are pending). After committing the
comment, Engine calls `app.services.jobs.enqueue_email` for the location
author with the commenter, location name and text. The HTTP handler waits for enqueueing only.
See the [retry and privacy policy](deployment-render.md#email-jobs).

#### Location interaction limits

The [REST proposals](api/openapi.yaml) require server authorization. Client tests and browser
checks use simulated responses. Live ratings, favourites, comments, image uploads through the
comment endpoint and author notifications remain unverified.

- Readers and authors can rate another user's location. The API cannot read a previous
  personal rating. The form starts unselected and shows only the last confirmed value on
  this visit. The public average is refreshed independently after a successful PUT.
- A location has a public count but no personal membership flag or single-item lookup.
  The client searches the caller's favourites in pages of 100 until a match or the end.
  Incomplete reads, duplicate IDs and changing totals leave membership unknown. Large lists
  require multiple requests and pagination provides no snapshot across concurrent changes.
  A successful PUT or DELETE confirms membership only. Refresh the count separately.
- Comments are publicly readable. Readers and authors can post a title, text and optional
  image. The proposal does not exclude the location owner. The team still needs to decide
  whether authors can comment on their own locations. No edit or delete operation exists,
  even for the commenter or location owner.
- The client never retries uncertain writes automatically. Recheck favourites or reload
  the location before another attempt. A comment has no client idempotency key, so a
  manual resubmission after a lost response could duplicate it.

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
| location coordinates changed or location deleted | `wx:<old lat>:<old lon>`, `wx:last:<old lat>:<old lon>` |

All key names and TTLs are centralised in `engine/app/services/cache.py`.

### 3.8 Real-time authentication and re-authorisation (D17)

1. The client connects with `auth: { token }` (or no token for public, anonymous events). The
   `auth` callback runs on every (re)connect, so the current token is always sent.
2. `realtime.on_connect` calls `services.auth.authenticate_token()`: signature/expiry, token
   type must be `access`, explicit Redis blocklist check, strict `sub` parsing, the user must
   still exist. Rooms come from the database: `user:<id>`, `admins` only if the *current*
   `users.role` is admin, `location:<id>` for each followed location.
3. Invalid, expired, revoked, refresh or orphaned tokens are refused with
   `connect_error {"message": "unauthorized"}`. If Redis or PostgreSQL cannot be reached the
   connection is refused too (`authentication unavailable`): authentication fails closed.
4. Each authenticated sid is recorded in `ws:user:<id>:sids`. Rooms are fixed at connect time,
   so every change to a user's authorisation must, **after its database commit**, call
   `disconnect_user_sockets(user_id)`:

   | Event (logout done, others future) | Before the call | Effect after reconnect |
   |---|---|---|
   | Logout | `revoke_token(jti, exp)` | token refused; client becomes anonymous once it drops the token |
   | Account deleted (R12) | row deleted | token refused (user no longer exists) |
   | Role changed (R9) | `users.role` updated | rooms recomputed, e.g. `admins` gained or lost |

   With the Redis message queue the disconnect reaches whichever Engine replica holds each
   socket; the worker can trigger it too via `disconnect_user_sockets(uid, sio=emitter())`.
   The client reconnects automatically after such a server-initiated disconnect
   (`client/src/api/socket.js`) and calls `reconnectSocket()` after login/logout (§3.11).

5. Socket.IO ignores a disconnect request for a socket whose connect handler is still running,
   and a token can expire while a socket is open. One background thread per authenticated socket
   (`realtime._supervise`) covers both: once the connection is established it repeats step 2 and
   disconnects the socket if the result differs (or cannot be verified); later it disconnects the
   socket when the token expires. A connection still pending after 10 s, or at token expiry, loses
   its rooms immediately and is disconnected once it completes; the client then reconnects. This
   relies on library behaviour, so `python-socketio` is pinned. Each replica supervises only the sockets it holds, so this
   needs no shared state and expiry works even while Redis is down. An idle thread per
   authenticated socket is the price; gunicorn already spends one per WebSocket (D4).

### 3.9 Schema migrations (D11)

- The schema is owned by Alembic revisions in `engine/migrations/versions/`, generated from the
  SQLAlchemy models. The Engine and the worker never create or alter tables.
- `flask --app wsgi schema upgrade` is the only start-up path that changes the schema. It takes
  a PostgreSQL advisory lock (concurrent runs wait, then find the schema at head and do
  nothing), refuses databases created by `db.create_all()`, and is safe to repeat.
- Docker Compose runs it as the one-time `migrate` service; `engine` and `worker` depend on
  it with `service_completed_successfully`, so a failed migration keeps them from starting.
  `/api/health` reports `migrations: pending` (and `503`) if the Engine ever runs against a
  database that is not at the head.
- New revision after a model change: `flask --app wsgi db migrate -m "<what changed>"`, review
  the generated file (enum types, constraints, data), commit it with the model change. CI
  re-runs the migration and `flask --app wsgi schema diff` to catch model/migration drift.

#### Adopting a database created by `db.create_all()`

Databases from before D11 have the tables but no `alembic_version`; `schema upgrade` refuses
them on purpose. Nothing is dropped, reset or stamped automatically. To adopt one:

1. Back it up: `docker compose exec db pg_dump -U drs -d drs > backup.sql`.
2. Verify it matches the initial revision exactly (tables, columns, types, indexes, foreign
   keys, enum labels, named CHECK constraints):
   `docker compose run --rm migrate flask --app wsgi schema diff`. Continue only if it prints
   "Database schema matches the SQLAlchemy models." Any difference must be resolved by hand
   first (or, for disposable development data only, start from an empty database).
3. With the owner's explicit approval, record the baseline without running DDL:
   `docker compose run --rm migrate flask --app wsgi db stamp 9afd918dc71e`.
4. `docker compose up -d`; `/api/health` must show `migrations: ok`.

### 3.10 Authorising REST endpoints

Helpers for every blueprint, in `engine/app/api/authorization.py` and `common.py`. The caller is
verified with the same `authenticate_token()` as Socket.IO, and the role comes from the `users`
row on every request: a role change or deletion applies to the next request, whatever the token
says.

| Helper | Use | Failure |
|---|---|---|
| `register_error_handlers(bp)` | once per blueprint; turns the errors below and Redis/SQL failures into `Error` bodies | — |
| `@auth_required` | any signed-in user; caller in `g.identity` (`user_id`, `role`, `is_admin`) | 401, 503 |
| `@roles_required(Role.X, ...)` | only the listed roles; includes `auth_required`, do not stack them | 401, 403, 503 |
| `require_owner(row.author_id)` | inside the view, after loading the row: the caller must be that user | 403 |
| `raise not_found()` / `raise forbidden()` | missing row / any other denied action | 404 / 403 |

```python
bp = Blueprint("locations", __name__)
register_error_handlers(bp)


@bp.post("")
@roles_required(Role.AUTHOR)  # exactly the operation's x-roles
def create_location():
    location = Location(author_id=g.identity.user_id, ...)  # never an id from the request


@bp.patch("/<int:location_id>")
@roles_required(Role.AUTHOR)
def update_location(location_id):
    location = db.session.get(Location, location_id)
    if location is None:
        raise not_found()
    require_owner(location.author_id)
    ...


@bp.get("/catches/<int:catch_id>")
@roles_required(Role.READER, Role.AUTHOR)  # several roles
def get_catch(catch_id): ...
```

- The route decorator goes first (on top). With the order reversed Flask registers the
  unprotected function.
- Roles are not ranked. An admin passes only where `Role.ADMIN` is listed, and `require_owner`
  has no exception for admins: they cannot edit other people's locations or catches.
- Code that changes a role or deletes a user still has to call `disconnect_user_sockets(user_id)`
  after committing (§3.8). REST needs nothing extra.
- When an operation is marked `implemented` in `docs/api/openapi.yaml`, the contract suite checks
  that it answers 401 without a token and 403 for each role missing from its `x-roles`.

### 3.11 Client session and page access

`client/src/auth/AuthContext.jsx` owns the session. Pages read it with `useAuth()`; nothing else
touches the stored token or opens and closes the shared socket.

| `status` | Meaning |
|---|---|
| `loading` | a token is stored and `GET /api/users/me` is being asked about it |
| `authenticated` | `user` holds the Engine's answer, including the current database role |
| `unavailable` | a token is stored but could not be checked (network failure, 502/503); it is kept, and the check repeats on "Try again" or when the socket connects again |
| `anonymous` | no token |

- The token stays in `localStorage` under `token`, with its expiry in `token_expires_at`. The
  session ends on the device after 60 minutes; there is no refresh token (D7).
- Only a `401` to the token stored right now ends the session. `api()` reports it for **every**
  call, so pages must not handle expired sessions themselves. A 403, 503 or network failure never
  signs anyone out; show `describeError(error)` from `src/api/errors.js`.
- Logout clears the device first and then revokes the token. If the Engine cannot confirm it, the
  user is told that the token may stay valid until it expires.
- Every start or end of a session, also in another tab, invalidates requests still in flight, so a
  late answer cannot restore it.
- An authenticated `system:hello` reloads the user. The Engine closes sockets after a role change
  (§3.8), so an approved author sees the new role without signing in again.
- `socket.js` reconnects after a forced disconnect with back-off (at once, then 1 s up to 30 s).
  After `connect_error: unauthorized` the session is first checked over REST, so a revoked token
  is not retried.

**Adding a page.** Register the route in `client/src/App.jsx` inside the `AppLayout` route:

```jsx
<Route path="locations" element={<LocationsPage />} />              {/* public */}
<Route element={<RequireAuth />}>                                   {/* any signed-in user */}
  <Route path="favorites" element={<FavoritesPage />} />
</Route>
<Route element={<RequireAuth roles={[ROLES.AUTHOR]} />}>            {/* exactly the x-roles */}
  <Route path="locations/new" element={<NewLocationPage />} />
</Route>
```

Inside a guarded page `useAuth().user` is always set. For a single control use
`hasRole(ROLES.ADMIN) && <DeleteButton />`, and compare `user.id` with the owner for ownership.
Roles are not ranked: list every role that may enter. Navigation links go into
`components/AppLayout.jsx`, forms can use `components/useForm.js` and `Field.jsx`, and live events
use `socket.on`/`socket.off` in an effect, without `connect()` or `disconnect()`.

The guards only decide what is shown. Every endpoint still needs the helpers of §3.10. If an
action answers 403 although the page allowed it, call `refreshUser()`: the role may have changed.

### 3.12 Fishing location integration status (R14–R15)

The Engine exposes public list and detail reads under `/api/locations`. Filters combine
with AND. The default 20-item first page sorted by popularity without filters uses the
10-minute Redis cache. Other reads query PostgreSQL directly.

Only authors can publish. Only the owning author can edit or delete a location. The
Engine validates multipart fields and image bytes. It checks ownership before accepting
an edit, then locks and rechecks the current author and location after upload. A conflicting
photo replacement during upload returns 409. PostgreSQL cascades deletion to dependent
rows. See [image storage and cleanup](deployment-render.md#integrating-images).

Send one part per species or tag. PATCH preserves omitted fields, including the image.
To remove the last tag, the editor sends `clear_tags=true` without `tags`. The Engine
rejects both fields together. After an uncertain write, reload before resubmitting.
Browser tests simulate Engine responses. API tests use PostgreSQL and local files.
A local check exercised the client API through Vite against Flask and a migrated PostgreSQL
database using fake Redis. Live cloud behavior still needs verification.

## 4. Failure handling

| Failure | Behaviour |
|---|---|
| Weather API slow/down | 5 s timeout, circuit breaker in Redis, stale cache fallback, page still works (3.4) |
| Worker down | Jobs stay queued in Redis and run when a worker returns; forecast scoring falls back to inline computation |
| Mail server down | RQ job fails and is retried (3 retries with back-off); user action already committed |
| Redis down | `/api/health` reports `degraded`; login fails closed with `503` (lockout cannot be verified); so do protected endpoints (blocklist cannot be checked); authenticated Socket.IO connections are refused; diagnostics pings return `503`; cache reads are treated as misses |
| Migration fails | `migrate` exits non-zero; Compose does not start `engine`/`worker`; the transaction is rolled back (PostgreSQL DDL is transactional) |
| Invalid configuration | Engine, worker and `migrate` stop at start-up with a `ConfigError` listing the variable names (never values) |
| PostgreSQL down | `/api/health` reports `degraded`; data endpoints return `503` |
| Engine replica down | Stateless — client reconnects (Socket.IO auto-reconnect) to any replica; events still reach it via Redis pub/sub |

## 5. Requirement → component map

| # | Spec requirement | Owning component | Communication | Data store | Status |
|---|---|---|---|---|---|
| R1 | Client is React/Angular SPA (React → Vite) | Client | REST + WebSocket to Engine | — | Shell, authentication, profile and administration screens implemented. Location list, details and author forms implemented. |
| R2 | Engine is Flask, handles all REST, emits real-time events | Engine | REST, Socket.IO | — | health, diagnostics, authentication, own profile read, author requests, location CRUD and system events implemented. Other business operations pending |
| R3 | Relational DB (PostgreSQL/MySQL, not SQLite) via ORM | Database / Engine | SQLAlchemy + Alembic | PostgreSQL | models + initial migration done |
| R4 | Redis as cache | Engine → Redis | redis-py | Redis | Popular locations cached with a 10-minute TTL and write invalidation. |
| R5 | Login with email + password, JWT | Engine `api/auth` | REST | PostgreSQL, Redis | done (tested): backend and client session (§3.11) |
| R6 | 3 failed logins → 15 min lockout (TTL key) | Engine `services/auth_guard` | — | Redis | done (tested, including parallel attempts); the client shows a countdown from `Retry-After` |
| R7 | Logout via JWT blocklist until expiry | Engine | REST | Redis | done (tested): endpoint, blocklist for REST and Socket.IO, socket re-authorisation, client logout |
| R8 | Registration with full profile; default role *reader* | Engine `api/auth` | REST | PostgreSQL `users` | done (tested): backend and registration page |
| R9 | Request author role; admin approves/rejects with reason | Client + Engine `api/role_requests` | REST | PostgreSQL `role_requests` | Engine endpoints implemented and tested: submission (one pending request per user), personal history, admin list and decision (reason required on rejection, role change in the same transaction). Reader and administrator UI ready. The admin list identifies applicants by user ID. |
| R10 | E-mail on role decision | Worker `tasks/email` | RQ via Redis, SMTP or Brevo HTTPS | — | Role decision trigger implemented: `decideRoleRequest` queues the job after commit (tested against a fake Redis queue). [Local Brevo delivery verified](deployment-render.md#local-brevo-verification) separately. |
| R11 | Admin sees role requests in real time | Engine → Client | Socket.IO room `admins` | — | Room membership, admin UI, the `role_request:new` event (after commit, admins only) and the REST list the client refreshes on the event and on reconnect (`listRoleRequests`) implemented. |
| R12 | Admin lists/deletes users | Client + Engine `api/users` | REST | PostgreSQL | Admin UI ready for pagination and confirmed reader/author deletion. REST endpoints pending. Admin deletion, including self-deletion, stays unavailable pending team agreement. |
| R13 | Edit own profile + profile picture | Client + Engine `api/users` | REST (JSON and multipart) | PostgreSQL + uploads | Profile reads implemented. Client forms ready for readers and authors. Server writes pending. |
| R14 | Authors create locations (all listed fields, lat/lon ranges) | Client + Engine `api/locations` | REST | PostgreSQL `locations` | Public reads and filters implemented. Authors can publish locations with validated images. |
| R15 | Only the author edits/deletes own location | Client + Engine (authorization) | REST | PostgreSQL | Owner-only PATCH and DELETE implemented with image replacement and database cascades. |
| R16 | Rate 1–5, favourite, comment on locations | Client + Engine | REST | PostgreSQL | Rating UI ready for non-owner readers and authors. No personal rating read is defined. Readers and authors can manage favourites and submit comments. Membership uses the paginated personal list, and counts come from REST. Server endpoints and live verification pending. |
| R17 | Catch log CRUD, list per location, record catch | Engine `api/catches` | REST | PostgreSQL `catches` | model done, endpoints pending |
| R18 | Forecast from public weather API by coordinates (temp, wind speed/dir, pressure, 3–5 days) | Engine `services/weather` | HTTPS to Open-Meteo | Redis cache | client + fallback done, endpoint pending |
| R19 | Favourability score 0–100, category, recommendation | Worker `tasks/forecast` + `services/scoring` | RQ | — | initial formula done |
| R20 | Timeout + circuit breaker; stale cache fallback | Engine `services/circuit_breaker` | — | Redis | done (unit-tested) |
| R21 | Follow location; real-time notification on new catch | Engine | Socket.IO room `location:<id>` | PostgreSQL `follows` | model done, event pending |
| R22 | Comment (title, text, optional image) → e-mail to author | Client + Engine + Worker | REST, RQ, SMTP or Brevo HTTPS | PostgreSQL `comments` | Public list and multipart form implemented. The proposal allows reader and author submissions. Self-comments remain under review. No edit or delete operation is defined. Server endpoints and the email trigger are pending despite [verified local Brevo delivery](deployment-render.md#local-brevo-verification). |
| R23 | Author profile page with stats | Engine `api/users` | REST | PostgreSQL (+ cache) | pending |
| R24 | Admin totals + PDF report (top 5 authors, top species, total catches) | Engine + Worker `tasks/reports` | REST + RQ + Socket.IO | PostgreSQL, `reports` volume | pending |
| R25 | Redis caches weather, popular locations, top authors with TTL + invalidation | Engine `services/cache` | — | Redis | key/TTL registry and popular first page cache implemented |
| R26 | Separate processes for scoring, PDF, e-mail | Worker | RQ over Redis | Redis | local diagnostic job tested. Production worker registration verified, job execution NOT VERIFIED |
| R27 | Dockerise all components | `docker-compose.yml`, Dockerfiles | — | — | done |
| R28 | Run across multiple machines | Stateless Engine + Redis message queue; configurable hosts via env | — | — | design ready; documented in README |
| R29 | Client + server validation; hashed passwords | Client + Engine | — | — | scrypt hashing and validation on both sides done for registration and login; other forms and endpoints pending |
| R30 | Config in env vars; CORS limited to client URL | Engine `config.py` | — | `.env` | done; per-environment validation (`APP_ENV`, D16) |
| R31 | Use a virtual environment | Engine | — | — | documented in README |
| R32 | Optional cloud deployment (Render/Neon/Redis/Cloudinary) | Client on Vercel, Engine and worker on Render Free, Neon and Key Value | — | — | [Automatic deployment](deployment-render.md#verification-status) and [manual revision-aware smoke](cloud-smoke.md) verified for one main revision. Automatic smoke deferred. [Local Cloudinary E2E passed](deployment-render.md#local-cloudinary-verification). Production Cloudinary operations, RQ execution and Brevo delivery **NOT VERIFIED** |

## 6. Decisions (where the spec leaves a choice open)

| ID | Decision | Why |
|---|---|---|
| D1 | **React + Vite** (not Angular) | Spec requires Vite if React is chosen; smallest setup |
| D2 | **PostgreSQL 16** | Spec's first suggestion; matches optional Neon/Supabase deployment |
| D3 | **Flask-SocketIO** (Socket.IO protocol) for real-time | Rooms, auto-reconnect and Redis message-queue fan-out out of the box |
| D4 | **gunicorn `gthread` + `simple-websocket`** instead of eventlet/gevent | eventlet is deprecated; threading mode is supported by Flask-SocketIO and avoids monkey-patching. One gunicorn worker per container (Socket.IO needs sticky sessions); scale by adding containers |
| D5 | **RQ (Redis Queue)** worker processes | Satisfies "zasebni procesi/worker" with infrastructure we already need (Redis); simpler than Celery |
| D6 | Redis as **Socket.IO message queue** | Lets the worker emit events and lets several Engine replicas on different machines share rooms |
| D7 | **Flask-JWT-Extended**, access token only, exactly 60 min (`config.ACCESS_TOKEN_LIFETIME`) | Simplest JWT setup with a built-in blocklist hook. The API contract fixes `expires_in` at 3600, so the lifetime is not configurable: `JWT_ACCESS_MINUTES` was removed, and start-up refuses any value other than 60 left in an old `.env` |
| D8 | Circuit breaker implemented in-house (~60 lines), state in Redis | Small, explainable at the defense, shared across replicas |
| D9 | **Open-Meteo** weather API | Free, no API key, has hourly pressure/wind |
| D10 | **ReportLab** for PDF | Pure Python, no system dependencies |
| D11 | **Flask-Migrate / Alembic** migrations, applied by a one-time `migrate` step before Engine and worker start (replaces `db.create_all()`) | Versioned, reviewable schema changes; one migrator with an advisory lock instead of every replica racing to create tables; legacy databases are verified and stamped explicitly, never automatically (§3.9) |
| D12 | nginx in the client container reverse-proxies `/api` and `/socket.io` to the Engine | Same-origin in Docker (no CORS issues); Engine host is configurable for multi-machine runs |
| D13 | **Mailpit** as dev SMTP sink | E-mails required by spec are inspectable locally at http://localhost:8025 without real credentials |
| D14 | Images stored on a Docker volume in dev | Simplest; Cloudinary noted for deployment |
| D15 | `/api/system/*` diagnostics only when `SYSTEM_DIAGNOSTICS_ENABLED` (off by default in production), pings validated and rate-limited, job status limited to ping jobs | Keeps the round-trip demo and smoke test without exposing job results or an unbounded job queue in production |
| D16 | `APP_ENV` = development / testing / production; production validates secrets, URLs and CORS at start-up and defaults when `APP_ENV` is unset | A forgotten variable stops the deployment instead of running with development fallbacks; Compose sets `development` explicitly |
| D17 | Socket.IO authorisation from the database at connect time, plus forced reconnect (`disconnect_user_sockets`) on logout, deletion and role change | JWT claims can be stale or forged by a holder of an old token; one reconnect path re-authorises sockets on every replica (§3.8) |
| D18 | Demonstration deployment runs Engine and worker as two supervised processes in one Render Free container (`engine/deploy/render-start.sh`), migrating first; bounded Redis pools (`REDIS_MAX_CONNECTIONS`); Redis in the cloud is a Render Key Value Free instance (Valkey 8.1) reached only over Render's private network, managed outside the Blueprint, with Redis Cloud kept temporarily as a fallback | Render Free has no background workers or pre-deploy step and allows 512 MB; Key Value Free allows 50 connections (the pools were sized for Redis Cloud's 30) and keeps Redis traffic off the public internet. Compose and CI keep Redis 7 and separate services ([deployment-render.md](deployment-render.md)) |
| D19 | Pluggable providers selected by environment: `STORAGE_BACKEND` = local/cloudinary (`services/storage.py`), `EMAIL_BACKEND` = smtp/brevo (`tasks/email.py`); both call the providers' HTTPS REST APIs with `requests`; the worker runs RQ's scheduler so `Retry(interval=...)` works | Local defaults keep Compose and the existing deployment unchanged; no new SDK dependencies; Brevo's HTTPS API works where SMTP is unavailable; permanent e-mail errors cancel retries ([deployment-render.md](deployment-render.md)) |
| D20 | Backend tests run on a disposable PostgreSQL database (`docker-compose.test.yml` locally, a service container in the Backend CI job) selected only by `TEST_DATABASE_URL`; SQLite is rejected in every environment | The specification forbids SQLite; enums, CHECK constraints, cascades and the migration lock are now tested where they run. Destructive fixtures verify a local `*_test` database first (`engine/tests/database.py`) |
| D21 | Client routing with React Router (`react-router` 7) and hash URLs (`/#/login`), implemented in the client, decision still proposed for team approval | Links and reloads work on every host without server configuration. Path URLs (`/login`) would need an SPA rewrite on Vercel, i.e. a deployment change; with it, replace `HashRouter` by `BrowserRouter` in `client/src/App.jsx` |

## 7. Repository layout

```
client/            React + Vite SPA, Dockerfile (build → nginx), nginx template
  src/
    api/           REST and Socket.IO clients, error texts
    auth/          session (AuthContext), route guards, registration/login validation
    components/    layout, form helpers, session states
    pages/         one component per route
engine/            Flask Engine + RQ worker (same image)
  app/
    api/           REST blueprints (one module per resource)
    models/        SQLAlchemy models (single source of schema)
    services/      cache keys/TTL, circuit breaker, weather client, scoring, auth, login lockout,
                   password hashing, schema,
                   image storage (local / Cloudinary)
    tasks/         RQ jobs executed by the worker process
    realtime.py    Socket.IO handlers, room naming, forced re-authorisation
    cli.py         `flask schema upgrade|diff`
    config.py      per-environment configuration and validation
  migrations/      Alembic environment and revisions (versions/)
  tests/           pytest unit tests
  deploy/          render-start.sh: Render start command (migrate, supervise gunicorn + worker)
  wsgi.py          Engine entry point (gunicorn / dev server / flask CLI)
  worker.py        Worker entry point
docs/              architecture, deployment and production smoke runbooks
  api/             REST and Socket.IO contracts, schemas and validation tests
scripts/           local stack integration and read-only deployment checks
docker-compose.yml all components
docker-compose.test.yml  disposable PostgreSQL (and test runner) for the backend tests
render.yaml        Render Blueprint (demonstration deployment)
```

## 8. Pending work (after bootstrap)

For R13, the client uses the implemented `GET /api/users/me`. The Engine still needs
the proposed `PATCH /api/users/me` and `PUT /api/users/me/avatar` operations. The client
requires a matching account response before reporting success. An interrupted request
may have reached the server, so reload the account before retrying.
See [verification limits](deployment-render.md#verification-status) for cloud follow-up.

Everything marked *pending* in §5, in a suggested order: ratings/favourites/
comments (R16, R22) → catches + follow notifications (R17, R21) → user administration
(R12) → forecast endpoint + UI (R18–R20) → author profile + caches (R23, R25) →
PDF reports (R24) → validation polish and seed data for the defense.
