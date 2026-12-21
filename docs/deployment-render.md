# Deployment: Vercel + Render Free + Neon + Render Key Value (demonstration)

This is a **student demonstration environment that holds synthetic data only.** It trades
availability and durability for zero cost (see [Limitations](#limitations-and-risks)). Never put
real personal data or reused passwords into it.

| Component | Service | Plan / URL |
|---|---|---|
| Client (React) | Vercel | https://drs-client-mu.vercel.app |
| Engine (Flask + Socket.IO, gunicorn) **and** RQ worker | Render Web Service `drs-engine` (Docker, Frankfurt) | Free, 512 MB RAM, https://drs-engine.onrender.com |
| PostgreSQL 16 | Neon | Free |
| Redis-compatible store (cache, RQ queue, Socket.IO pub/sub, JWT blocklist) | Render Key Value, Valkey 8.1.13, Frankfurt | Free: 25 MB, 50 connections, `noeviction`, internal authentication on, external access off |
| Image storage | Cloudinary | Free |
| Transactional e-mail | Brevo | Free |
| Fallback store (temporary, not in use) | Redis Cloud | Free: 30 MB, 30 connections, no TLS |

Local development (Docker Compose) and CI keep using **Redis 7** (`redis:7-alpine`, and
`fakeredis` in the tests). Only the cloud deployment uses Valkey; the Engine talks plain Redis
protocol through redis-py and RQ and needs no code changes for it. The local stack still runs
`migrate`, `engine` and `worker` as separate services from the same image; only Render uses the
start script below.

## Verification status

On **13 December 2026 (UTC)** the team verified main revision
[`36b9af2a515e7c407f1ec83c02dacd9a19efa6c9`](https://github.com/knjaa/DRS/commit/36b9af2a515e7c407f1ec83c02dacd9a19efa6c9).
This record applies to that deployment only. Check each new revision independently.

| Evidence | Observed result |
|---|---|
| [DRS CI](https://github.com/knjaa/DRS/actions/runs/49048838180) | Frontend, Backend and Docker Integration passed. The last job completed at 01:04:14. |
| [GitHub deployment 8504906146](https://api.github.com/repos/knjaa/DRS/deployments/8504906146) | Render automatically deployed `main - drs-engine` after CI. The [deployment statuses](https://api.github.com/repos/knjaa/DRS/deployments/8504906146/statuses) show `in_progress` at 01:04:18 and `success` at 01:05:05. |
| [Manual Production smoke](https://github.com/knjaa/DRS/actions/runs/49049228561) | 156 offline checks passed. All 20 mandatory production checks passed, 0 failed, 0 blocked. Overall PASS, exit 0. |

The run verified Vercel and Render revision agreement, frontend HTML, JavaScript and build
metadata, Engine health, Neon connectivity, migrations, Key Value, RQ worker registration,
CORS and Socket.IO. **Production RQ job execution remains NOT VERIFIED.**
**Production Cloudinary operations remain NOT VERIFIED** despite the
[successful local test](#local-cloudinary-verification). **Production Brevo delivery remains NOT VERIFIED** pending
an authorized business flow. The [local test](#local-brevo-verification) used a separate worker.

Vercel and Render deploy automatically. A team member starts
[Production smoke](cloud-smoke.md#run-after-deployment) manually after both services are ready.
Render `deployment_status` events were available for the observed deployment. Automatic
smoke triggering is [deferred](cloud-smoke.md#trigger-safety).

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

The web service is defined by the Blueprint [render.yaml](../render.yaml). The Key Value
instance is **not** part of the Blueprint: it was created once in the dashboard and is only
referenced through `REDIS_URL`, so a Blueprint sync can never create, replace or delete it.
Do not add a `keyvalue` resource to `render.yaml`.

| Setting | Value |
|---|---|
| Service type / runtime | Web Service / Docker |
| Instance type | Free |
| Region | Frankfurt (must match the Key Value region for the private network) |
| Branch | `main` |
| Dockerfile path | `./engine/Dockerfile` |
| Docker build context | `./engine` |
| Docker command | `bash deploy/render-start.sh` |
| Health check path | `/api/health` (200 only when database, migrations and Redis are OK) |
| Auto-deploy | **After CI Checks Pass** (`autoDeployTrigger: checksPass`) |

**Auto-deploy after checks.** Vercel builds the frontend from `main` independently.
Render waits for the commit's supported [CI checks](https://render.com/docs/deploys).
Check all runs on the SHA, including the three required [application jobs](../CONTRIBUTING.md#required-ci-checks).
A failed check can prevent deployment. A manual deployment alone cannot verify this policy.

### When an automatic deployment is missing

The team resolved an incident where Render had connected GitHub credentials but lacked
access to `knjaa/DRS`. The team requested repository access, the organization owner approved
the Render GitHub App, and the team confirmed repository access and the automatic deployment
[recorded above](#verification-status).

1. Check the `drs-engine` repository connection, `knjaa/DRS`, branch `main` and **After CI
   Checks Pass**. Compare the pushed SHA and the checks on that SHA with Render Events.
2. Ask the infrastructure owner to inspect Render **Git Deployment Credentials** and the
   GitHub App's repository selection separately. Confirm organization approval and access
   to this repository. Request only the access needed. Keep credential identities, tokens
   and administrative screenshots private.
3. Distinguish a missing event from a skipped, queued or failed deployment. Check the
   build and startup logs for the latter. Confirm the live SHA in Render and `/api/health`,
   then compare it with the Vercel production SHA before following the smoke runbook.
   Escalate unresolved discrepancies to the infrastructure owner.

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
| `REDIS_URL` | yes | the Key Value instance's **Internal URL** (see below) |
| `CORS_ORIGINS` | yes | `https://drs-client-mu.vercel.app` (comma separated if more; no `*`, no trailing slash) |
| `REDIS_MAX_CONNECTIONS` | no | `4` (per pool; see the connection budget) |
| `GUNICORN_THREADS` | no | `25`; each open WebSocket holds one thread |
| `MALLOC_ARENA_MAX` | no | `2` (less glibc memory fragmentation with many threads) |
| `SHUTDOWN_TIMEOUT` | no | `25` seconds |
| `PORT` | — | set by Render; do not override |

Neon shows connection strings starting with `postgresql://`; replace the scheme with
`postgresql+psycopg://` (the Engine uses psycopg 3). Keep `sslmode=require`.

Do **not** set `SYSTEM_DIAGNOSTICS` (the `/api/system/*` endpoints stay disabled, D15) or
`FLASK_DEBUG` (rejected in production).

**Vercel.** The client project builds `client/` with `npm run build` and sets
`VITE_API_BASE=https://drs-engine.onrender.com` (a public URL, not a secret), so REST calls and
Socket.IO go directly to the Engine. The Engine accepts them because the Vercel origin is in
`CORS_ORIGINS`.

## Key Value connection (private network)

- **Internal URL only.** `REDIS_URL` is the *Internal Key Value URL* from the instance's
  dashboard page (Connect → Internal). It points at the instance's private hostname on port
  6379 and, because internal authentication is enabled, includes the generated credentials. It
  is a secret: paste it only into the `drs-engine` Environment page, never into the repository,
  logs, issues or chat.
- **Private network.** The web service and the Key Value instance are in the same region
  (Frankfurt) and workspace, so traffic stays on Render's private network. **External access is
  disabled** (no allowed IP ranges), so the instance cannot be reached from the internet, from
  developer machines or from CI. The URL scheme is `redis://`: traffic is not TLS-encrypted, but
  it never leaves Render's private network, unlike the previous Redis Cloud setup.
- **Authentication.** Internal authentication stays enabled, so even services in the same
  private network need the credentials. If the credentials are rotated in the dashboard, update
  `REDIS_URL` and redeploy.
- **Compatibility.** Valkey 8.1 speaks the Redis protocol; redis-py, RQ (including its
  scheduler) and the Flask-SocketIO message queue work unchanged. `/api/health` reports the
  connection and the registered worker.

## Image storage (Cloudinary) and e-mail (Brevo)

Both integrations are selected by environment variables (D19) and are **configured** on the
`drs-engine` service. Production uploads, deletions and e-mail delivery still require verification
(see [Verification status](#verification-status)). Without the variables the service
falls back to the local defaults: images on the ephemeral local disk, e-mail over SMTP (no
working server on Render). Set a backend together with its credentials; selecting a backend
without valid credentials stops start-up with a message naming the missing variables (never
their values). Add them in the Render dashboard (Environment), not in `render.yaml`, then
redeploy.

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

### Image storage

Use `get_storage()` in the Engine. Both backends accept JPEG, PNG and WebP bytes up to
`MAX_IMAGE_BYTES` (5 MiB by default). The declared MIME type must match the signature.
Pillow checks the container and decodes every frame. To bound memory and work, the limits
are 8,192 pixels per side, 64 frames and 12,582,912 canvas pixels across all frames
(one 4096 × 3072 photo). These are per-image limits. Bound multipart reads and concurrent
decodes separately when adding endpoints, especially on Render Free.

Cloudinary requests use server-side SHA-1 signatures, HTTPS, no redirects and 5 s connect
and 30 s read timeouts. Each upload gets a random public ID `drs/<32 hex>` with
`overwrite=false` and `allowed_formats=jpg,png,webp`. The service accepts only the standard
versioned delivery URL `https://res.cloudinary.com/<cloud>/image/upload/v<version>/<public_id>.<format>`
matching the returned image metadata and generated ID. Custom delivery domains are unsupported.
Deletion requests include `invalidate=true`. Only `ok` and `not found` confirm an outcome.

### Local Cloudinary verification

On 2026-12-15 an isolated local Docker runner used the project's storage service with
one synthetic 16 × 16 PNG and the real Cloudinary API. The asset's **public ID** was
`drs/570eab7d126940939df1854c3dc97ab5`. The runner confirmed the following results.

| Step | Evidence |
|---|---|
| Image validation | `VALIDATED` |
| Upload | HTTP 200, `IDENTITY_OK` for the generated public ID and versioned HTTPS URL |
| Retrieval | HTTP 200, `PIXELS_OK` against the original synthetic pixels |
| Deletion | HTTP 200, `DESTROY_OK` for that public ID |
| CDN checks | HTTP 200, then 404, then 404 at the same URL |
| Result | **PASS**. All 16 offline runner scenarios also passed. |

The first CDN read still returned the image after deletion. The two subsequent reads
confirmed absence at the tested URL from that client. Other cache locations may differ.
**Production Cloudinary operations remain NOT VERIFIED.** The run did not exercise Render,
business endpoints or database cleanup.

### Integrating images

Location writes are implemented in [the Engine](../engine/app/api/locations.py).
Migration `67a20d356b9c` adds `location_images`. Each successful upload records the
provider, account or local directory, asset ID and URL before the location write.
On replacement or deletion the Engine checks for remaining references after commit.
It also checks a new image after rollback. Only recorded assets for the configured
provider and account are eligible for deletion. Local files are served through
`/uploads/<asset_id>` while a location references them.

Failed cleanup leaves records for manual review. Check for in-flight writes and references
in locations, comments, catches and user profiles before reconciling orphan records.
For ambiguous uploads inspect the logged asset ID and provider state. No worker sweeps
orphans automatically. Legacy URL-only images remain untouched.

The following policy also covers [proposed writes](api/openapi.yaml). Authenticate the caller
and check current roles and ownership in PostgreSQL before accepting a multipart image.
Derive owner fields from the authenticated user. Never accept client-supplied storage IDs,
URLs or destination filenames.

| Record | Proposed access and image policy |
|---|---|
| Profile | Readers and authors can replace only their own optional avatar. Require an image for `replaceAvatar`. |
| Fishing location | Authors must supply an image on creation. Only the owning author may replace it or delete the location. |
| Catch | Readers and authors may attach an optional image. Only the catch owner may replace it or delete the catch. |
| Comment | Readers and authors may attach an optional image at creation. The commenter owns the comment. No separate image edit or delete operation is proposed. |

1. In a Flask application context, call `get_storage().upload(data, content_type)` on
   bounded file bytes. Keep the current image when a PATCH omits the image part.
   Return the stored URL to the client. Keep the backend, provider account reference
   and `StoredImage.asset_id` with the owning record. This field holds the Cloudinary
   **public ID** or the local filename. Profiles, catches and comments still store URLs only.
2. Upload the new file before replacing the reference. In a short database transaction,
   recheck ownership and compare the previous ID to prevent concurrent lost updates.
   Commit the new reference and a durable cleanup record for the old file together.
   Before deleting a parent, capture IDs for all cascading rows, including catches
   and comments on a location. Never delete a referenced asset before commit.
3. After commit, check that no reference remains and call `storage.delete(asset_id)`
   on the recorded backend and account. A confirmed rollback or lost update requires
   compensating cleanup of the new file. Record that work separately from the rolled-back
   transaction. If the commit outcome is unknown, reconcile database state first.
4. For `UncertainStorageError`, retain the operation and generated ID for reconciliation.
   Check provider state and ownership before any further action. Never blindly repeat
   an upload or deletion. Reconcile interrupted operations and potential orphans after
   a grace period. Flag unknown ownership, collisions and legacy URL-only records for
   review. A URL or the `drs/` prefix alone cannot prove ownership.

**Team approval required** before rollout for the schema and migration, legacy asset mapping, endpoint
and removal semantics, durable cleanup processing and orphan retention policy.
Keep secrets, signed requests, private image data and raw provider responses out of logs.

### Email jobs

In the Engine's Flask application context, enqueue once after the business transaction
commits successfully. Skip this step on rollback. Leave delivery to the worker.

```python
from app.services.jobs import enqueue_email

# After the business transaction has committed successfully
job = enqueue_email(to, subject, body)
```

The helper returns an RQ job on `default`. Record only `job.id` for correlation.
Handle enqueue errors separately from delivery errors. Do not repeat the business write.
Role decisions and comments still need their business triggers.

The worker reads credentials from its environment and runs `send_email(to, subject, body)`.
With `brevo` it uses the [transactional API](https://developers.brevo.com/reference/send-transac-email)
over HTTPS with redirects disabled, a 5 s connect timeout and a 15 s read timeout. For a single
recipient we require HTTP 201 and a nonempty printable `messageId` without whitespace.
This confirms acceptance only. Check Brevo's delivery event and the recipient's mailbox separately.
Any other 2xx outcome is uncertain. RQ records a failure and cancels retries. Check transactional
logs before considering a resend. Redirects and permanent failures also stop retries.

Transport failures, HTTP 408, 429 and 5xx allow three retries after 10, 30 and 60 seconds
via the worker scheduler. For an approved single attempt use `enqueue_email(to, subject, body,
retries=False)`. A lost response can lead to duplicate delivery. Brevo documents a 30-minute
[batch idempotency window](https://developers.brevo.com/docs/heterogenous-versions-batch-emails).
This single-message sender does not use it or guarantee exactly-once delivery.

The helper uses a constant job description. The worker suppresses descriptions, including those
of older jobs, and removes email arguments from structured RQ failure logs. Brevo errors use
local categories and HTTP status codes. Keep raw job data and provider responses private.

| Limit | Rationale |
|---|---|
| Queue TTL 15 min | Allow a short worker interruption while expiring stale notifications. |
| Execution timeout 60 s per attempt | Leave margin for connection and response handling while bounding worker occupancy. |
| Success retention 5 min | Allow a brief status check and release the message payload quickly. |
| Failure retention 15 min | Allow short troubleshooting without the default year of failed-job retention. |

RQ 2.6 removes the queue expiry at execution. The task restores it before sending so that
the payload also expires if a delayed retry waits for a sleeping worker. Each attempt
renews this window. Terminal states use their own retention limits. A missing job alone
cannot establish whether a message was sent.

### Local Brevo verification

On 2026-12-14, an isolated local PostgreSQL and Redis setup exercised
`enqueue_email(to, subject, body, retries=False)` and a real RQ worker created by
`build_worker()`. The first attempt failed. Its root cause is unknown because no HTTP
status or failure category was retained. The second attempt used a new reference.

| Second attempt | Verified result |
|---|---|
| Commit | `f141215c457a631fbb39db9c52975c124d9198d5` |
| Reference | `DRS-1797287284911-f141215` |
| RQ job | `50d46113-e863-427b-b527-f219e1d8408f` |
| API acceptance | HTTP 201 |
| Worker | `finished`, queue depth 0, no scheduled retry |
| Delivery | The operator manually confirmed both the Brevo `Delivered` event and mailbox receipt. |

This verifies one local delivery. Production delivery remains **NOT VERIFIED** until an
authorized business flow exercises the production worker and delivery is confirmed.

## Resource budget

**Memory (512 MB).** One gunicorn worker plus one RQ worker in the same container, a single
Flask app per process, no preload. Measured locally with `docker run --memory=512m` on this
image: about 150 MiB after start-up and 154 MiB after 300 health requests at 50 in parallel.
RQ forks a short-lived process per job (copy-on-write).

**Key Value connections (50 for the instance).** Every pool is bounded and waits up to 2 s for
a free connection instead of opening more (`REDIS_MAX_CONNECTIONS`):

| Client | Connections |
|---|---|
| Engine cache/auth/blocklist pool | ≤ `REDIS_MAX_CONNECTIONS` (4) |
| Engine RQ producer pool (enqueue, worker count in `/api/health`) | ≤ `REDIS_MAX_CONNECTIONS` (4) |
| Engine Socket.IO message queue (pub/sub listener + publish) | 2 |
| RQ worker (queue + command channel + scheduler for delayed retries) | 3 |
| Running job (its own app pool and Socket.IO emitter) | about 2 |
| **Worst case per instance** | **about 15** |

Measured idle (locally, against Redis): 7 connections with the scheduler; no rejected
connections. During a deploy Render briefly runs the old and the new instance side by side;
both together stay at about 30, well inside the 50-connection limit. The budget was sized for
the 30-connection Redis Cloud fallback and still fits it.

**Memory in Key Value (25 MB).** Job results expire after 5 minutes and caches have TTLs (see
`engine/app/services/cache.py`). The eviction policy is **noeviction**, so RQ jobs and the JWT
blocklist are never silently evicted; a full instance returns errors that the Engine already
handles (fail closed).

## Rollback

Render keeps every previous deploy. Choose the step that matches the failure:

1. **Bad application deploy.** In `drs-engine` → Events, pick the last good deploy and use
   **Rollback** (or revert the commit on `main` through a pull request; the revert deploys after
   checks pass). A rollback does not undo database migrations: the older code then runs on the
   newer schema, so check that the two are compatible first. A schema downgrade is a separate,
   explicitly approved operation on Neon (`flask --app wsgi db downgrade` over the direct
   connection), never automatic.
2. **Key Value problem** (unreachable, out of memory, connection limit). Switch `REDIS_URL` to
   the retained Redis Cloud fallback in the Environment page and redeploy. The cache, queue,
   pub/sub and blocklist start empty there (see the next point). Note that this re-introduces
   unencrypted Redis traffic over the internet (see [Limitations](#limitations-and-risks)); switch
   back to the Internal URL as soon as Key Value is healthy again.
3. **State after a switch.** Nothing is migrated between Redis stores. Lost: cached data
   (rebuilt on demand), queued but unfinished jobs, and JWT blocklist entries (tokens logged
   out before the switch become valid again until they expire, at most 60 minutes). For a clean
   cut, also rotate `JWT_SECRET_KEY` so every session must sign in again.
4. **Auto-deploy problem.** If `checksPass` misbehaves, set Auto-Deploy to **Off** in the
   dashboard and deploy manually; do not switch back to deploying on every commit.

**Redis Cloud is a temporary fallback.** Its free database is kept, unused, only for step 2.
Remove it (and its credentials) once the Key Value setup has run through KT1 without problems.

## Limitations and risks

- **Key Value Free has no persistence.** The free instance keeps data in memory only; a
  restart or maintenance of the instance loses caches, queued jobs and the JWT blocklist (same
  effects as point 3 of [Rollback](#rollback)). Acceptable for a demonstration only.
- **Key Value Free limits.** 25 MB of memory, 50 connections, a single node without high
  availability. A demo with a handful of users stays far below this; load tests would not.
- **Redis Cloud fallback has no TLS.** If the fallback is ever used, the Redis password, JWT
  blocklist entries, Socket.IO messages and RQ job payloads cross the internet unencrypted.
  Accepted only for synthetic data and short-term use; rotate its password after use.
- **Spin-down.** Render Free stops the web service after about 15 minutes without HTTP traffic
  and starts it on the next request (around a minute, including the migration check). The RQ
  worker sleeps with it, so queued jobs wait until the next request wakes the service.
- **Ephemeral disk.** `/data/uploads` and `/data/reports` are lost on every restart or deploy;
  `STORAGE_BACKEND=cloudinary` keeps images. PDF reports stay local for now.
- **E-mail payloads in Redis.** RQ stores the recipient, subject and body during queueing,
  retries and [terminal retention](#email-jobs). The helper's limits apply to new jobs only.
  Use synthetic content and an approved recipient for verification.
- **Neon cold start.** Neon suspends idle compute; the first query after a pause takes longer.
  `pool_pre_ping` replaces stale connections.
- **Neon pooler.** The Engine uses the pooled endpoint. If errors about prepared statements
  appear, point `DATABASE_URL` at the direct endpoint as well (a single instance stays far
  below Neon's direct-connection limit).
- **Single instance.** One container is a single point of failure; the health check restarts it
  when the database, migrations or Redis are unhealthy.
- **Public health endpoint.** `/api/health` is unauthenticated and shows component status and
  the registered worker count and a validated commit SHA when available. See the
  [post-deployment smoke procedure](cloud-smoke.md) before dispatching a production check.
