# Deployment: Render Free + Neon + Redis Cloud (demonstration)

This is a **student demonstration environment that holds synthetic data only.** It trades
availability and transport security for zero cost (see [Limitations](#limitations-and-risks)).
Never put real personal data or reused passwords into it.

| Component | Service | Plan |
|---|---|---|
| Engine (Flask + Socket.IO, gunicorn) **and** RQ worker | Render Web Service (Docker) | Free, 512 MB RAM |
| PostgreSQL 16 | Neon | Free |
| Redis 7.4 (cache, RQ queue, Socket.IO pub/sub, JWT blocklist) | Redis Cloud | Free: 30 MB, 30 connections, 100 ops/s, no TLS |
| Client (React) | Vercel | configured later |

The local Docker Compose stack is unchanged: it still runs `migrate`, `engine` and `worker` as
separate services from the same image. Only Render uses the start script below.

## How the container starts

Render runs the existing `engine/Dockerfile` with the start command
`bash deploy/render-start.sh` ([engine/deploy/render-start.sh](../engine/deploy/render-start.sh)):

1. **Migrations** run first with the existing command `flask --app wsgi schema upgrade`, over
   `MIGRATION_DATABASE_URL` (falls back to `DATABASE_URL`). That command validates the
   production configuration, takes the PostgreSQL advisory lock and refuses a legacy schema
   (§3.9 of [architecture.md](architecture.md)). Any failure exits before anything is served,
   so Render keeps the previous deploy running. Render's pre-deploy command is not available on
   the free plan, so this happens on every start; on an up-to-date database it is a no-op.
2. **gunicorn** (one gthread worker, `GUNICORN_THREADS` threads, bound to `0.0.0.0:$PORT`) and
   **`python worker.py`** (RQ) start as two supervised child processes.
3. If either process exits for any reason, the script stops the other and exits non-zero, so
   Render restarts the whole service instead of serving without a worker (or vice versa).
4. On `SIGTERM` (redeploy, manual restart, spin-down) both processes get `SIGTERM`: gunicorn
   drains for up to 20 s, RQ finishes the current job (warm shutdown). Anything still running
   after `SHUTDOWN_TIMEOUT` (25 s, inside Render's 30 s grace period) is killed.

## Render settings

Create the service from the Blueprint [render.yaml](../render.yaml) (Dashboard → New →
Blueprint) or manually with the same values:

| Setting | Value |
|---|---|
| Service type / runtime | Web Service / Docker |
| Instance type | Free |
| Region | Frankfurt (choose Neon and Redis Cloud regions close to it) |
| Branch | `main` |
| Dockerfile path | `./engine/Dockerfile` |
| Docker build context | `./engine` |
| Docker command | `bash deploy/render-start.sh` |
| Health check path | `/api/health` (200 only when database, migrations and Redis are OK) |
| Auto-deploy | on commit (default) |

## Environment variables

Enter secret values only in the Render dashboard (`sync: false` in `render.yaml`); never commit
them. The Engine prints variable names, never values, when validation fails.

| Variable | Required | Value |
|---|---|---|
| `APP_ENV` | yes | `production` (enables fail-fast validation, debug off, diagnostics off) |
| `SECRET_KEY` | yes | random, 32+ characters (Blueprint: `generateValue`) |
| `JWT_SECRET_KEY` | yes | random, 32+ characters, different from `SECRET_KEY` (Blueprint: `generateValue`) |
| `DATABASE_URL` | yes | Neon **pooled** connection: `postgresql+psycopg://<user>:<password>@<endpoint>-pooler.<region>.aws.neon.tech/<db>?sslmode=require` |
| `MIGRATION_DATABASE_URL` | recommended | Neon **direct** connection (same, host without `-pooler`). Migrations need it: the migration lock is a session-level advisory lock, which a transaction-mode pooler does not keep |
| `REDIS_URL` | yes | Redis Cloud: `redis://default:<password>@<host>:<port>/0` |
| `CORS_ORIGINS` | yes | the client's https origin(s), comma separated, e.g. `https://<project>.vercel.app` (no `*`, no trailing slash) |
| `REDIS_MAX_CONNECTIONS` | no | `4` (per pool; see the connection budget) |
| `GUNICORN_THREADS` | no | `25`; each open WebSocket holds one thread |
| `MALLOC_ARENA_MAX` | no | `2` (less glibc memory fragmentation with many threads) |
| `SHUTDOWN_TIMEOUT` | no | `25` seconds |
| `PORT` | — | set by Render; do not override |

Neon shows connection strings starting with `postgresql://`; replace the scheme with
`postgresql+psycopg://` (the Engine uses psycopg 3). Keep `sslmode=require`.

Do **not** set `SYSTEM_DIAGNOSTICS` (the `/api/system/*` endpoints stay disabled, D15) or
`FLASK_DEBUG` (rejected in production). Vercel is configured in a later task.

## Image storage (Cloudinary) and e-mail (Brevo)

Both integrations are **opt-in** (D19). Without the variables below the service keeps running as
before: images on the ephemeral local disk, e-mail over SMTP (no working server on Render). Set
a backend together with its credentials; selecting a backend without valid credentials stops
start-up with a message naming the missing variables (never their values). Add them in the
Render dashboard (Environment), not in `render.yaml`, then redeploy.

| Variable | Value | Activates |
|---|---|---|
| `STORAGE_BACKEND` | `cloudinary` | Cloudinary image storage |
| `CLOUDINARY_CLOUD_NAME` | cloud name from the Cloudinary console | |
| `CLOUDINARY_API_KEY` | API key | |
| `CLOUDINARY_API_SECRET` | API secret (secret) | |
| `MAX_IMAGE_BYTES` | optional, default `5242880` (5 MiB) | upload size limit (both backends) |
| `EMAIL_BACKEND` | `brevo` | Brevo transactional e-mail |
| `BREVO_API_KEY` | Brevo API v3 key, `xkeysib-...` (secret; not the SMTP key) | |
| `BREVO_SENDER_EMAIL` | a sender address verified in Brevo | |
| `BREVO_SENDER_NAME` | optional, default `DRS` | |

**Images.** `app/services/storage.py` uploads with a request signed by the API secret (no
unsigned upload preset; the secret never leaves the server). The Engine sends only bytes it
received and validated itself: JPEG, PNG or WebP, declared type matching the file signature,
at most `MAX_IMAGE_BYTES`. Each upload gets a new random public id `drs/<32 hex>` with
`overwrite=false` and `allowed_formats=jpg,png,webp`; the stored identifier and `https://`
`secure_url` are returned. Deletion accepts only identifiers of that form. Cloudinary's
upload API uses SHA-1 signatures by default; keep that account setting.

**E-mail.** `send_email(to, subject, body)` still runs in the RQ worker; with `brevo` it calls
`POST https://api.brevo.com/v3/smtp/email` (5 s connect, 15 s read timeout). Timeouts,
connection errors, HTTP 408/429 and 5xx are retryable (the job's `Retry` policy applies); other
4xx responses (invalid key, unverified sender, bad recipient, no credits) fail the job at once
without retries. The API key is read by the worker from its environment; job payloads in Redis
contain only the recipient, subject and body. Logs and job errors contain the HTTP status and
Brevo's error code, never the key, headers, subject or body.

**Duplicate delivery.** Brevo has no idempotency key. If Brevo accepts a message but the
response is lost (read timeout, connection reset, the instance stopping mid-job), the retry
sends it a second time. Write notifications so that an occasional duplicate is harmless.

## Resource budget

**Memory (512 MB).** One gunicorn worker plus one RQ worker in the same container, a single
Flask app per process, no preload. Measured locally with `docker run --memory=512m` on this
image: about 150 MiB after start-up and 154 MiB after 300 health requests at 50 in parallel.
RQ forks a short-lived process per job (copy-on-write).

**Redis connections (30 for the whole database).** Every pool is bounded and waits up to 2 s
for a free connection instead of opening more (`REDIS_MAX_CONNECTIONS`):

| Client | Connections |
|---|---|
| Engine cache/auth/blocklist pool | ≤ `REDIS_MAX_CONNECTIONS` (4) |
| Engine RQ producer pool (enqueue, worker count in `/api/health`) | ≤ `REDIS_MAX_CONNECTIONS` (4) |
| Engine Socket.IO message queue (pub/sub listener + publish) | 2 |
| RQ worker (queue + command channel + scheduler for delayed retries) | 3 |
| Running job (its own app pool and Socket.IO emitter) | about 2 |
| **Worst case per instance** | **about 15** |

Measured idle: 6 connections before the scheduler was enabled (7 after a load burst), one more
with it; no rejected connections. During a deploy Render briefly runs the old and the new
instance side by side; the theoretical worst case of both together reaches the 30-connection
cap, so lower `REDIS_MAX_CONNECTIONS` to `3` if "max number of clients reached" ever appears.

**Operations (100/s).** The RQ worker blocks on the queue instead of polling, Socket.IO listens
with a blocking subscription, and caches are read-through, so idle load is a few operations per
minute. A demo with a handful of users stays far below the limit; load tests would not.

**Memory in Redis (30 MB).** Job results expire after 5 minutes and caches have TTLs (see
`engine/app/services/cache.py`). Set the Redis Cloud eviction policy to **noeviction**, so RQ
jobs and the JWT blocklist are never silently evicted; a full database then returns errors that
the Engine already handles (fail closed).

## Limitations and risks

- **No TLS to Redis (security limitation, demonstration only).** Redis Cloud Free does not offer
  TLS, so the Redis password, JWT blocklist entries, Socket.IO messages and RQ job payloads
  cross the internet between Render and Redis Cloud unencrypted. Anyone on the network path
  could read them or, with the password, alter queue and session data. This is accepted only
  because the deployment holds synthetic data. Mitigations: a long random password used nowhere
  else, rotation after the demonstration, no real user data. For anything beyond a
  demonstration use a Redis plan with TLS and a `rediss://` URL (already accepted by the
  configuration validation).
- **Spin-down.** Render Free stops the service after about 15 minutes without HTTP traffic and
  starts it on the next request (around a minute, including the migration check). The RQ
  worker sleeps with it, so queued jobs wait until the next request wakes the service.
- **Ephemeral disk.** `/data/uploads` and `/data/reports` are lost on every restart or deploy;
  set `STORAGE_BACKEND=cloudinary` so images survive. PDF reports stay local for now.
- **E-mail payloads in Redis.** Queued e-mail jobs (recipient, subject, body) sit in Redis,
  which is reached without TLS (above). Acceptable only for synthetic data.
- **Neon cold start.** Neon suspends idle compute; the first query after a pause takes longer.
  `pool_pre_ping` replaces stale connections.
- **Neon pooler.** The Engine uses the pooled endpoint. If errors about prepared statements
  appear, point `DATABASE_URL` at the direct endpoint as well (a single instance stays far
  below Neon's direct-connection limit).
- **Single instance.** One container is a single point of failure; the health check restarts it
  when the database, migrations or Redis are unhealthy.
- **Public health endpoint.** `/api/health` is unauthenticated and shows component status and
  the worker count, no data.
