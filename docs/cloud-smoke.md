# Production smoke checks

Run a bounded, read-only check of the public fishing platform after deployment. The
React build runs on Vercel. Render Free runs the Flask Engine and a supervised RQ
worker in one service. The Engine uses Neon PostgreSQL and private Render Key Value
(Valkey) for Redis operations, queuing and Socket.IO distribution.

## Run after deployment

Vercel and Render deploy application changes automatically. A team member runs
[Production smoke](../.github/workflows/cloud-smoke.yml) manually via
`workflow_dispatch`. See the [verified deployment](deployment-render.md#verification-status)
for a historical example. Read [trigger safety](#trigger-safety) before dispatch.

1. Copy the full SHA at the tip of `main` after merge. Use the actual merged or
   squashed commit. Confirm the **push** run of DRS CI for this SHA passed
   **Frontend**, **Backend** and **Docker Integration**.
2. In Render, check **drs-engine → Events** and confirm that SHA is live. Record
   whether deployment was automatic or manual. If missing, use the
   [deployment troubleshooting steps](deployment-render.md#when-an-automatic-deployment-is-missing).
3. Confirm the Vercel project remains on Hobby with quota available. Under
   **Deployments → Production**, verify the same Git SHA, Ready state and alias
   `drs-client-mu.vercel.app`. A preview deployment is insufficient.
4. In a quiet merge window, run the [preflight](#post-merge-preflight) once.
   Require both fresh function responses, the build manifest and Engine health
   to match. Stop if evidence is missing or a newer rollout is pending.
5. Open [GitHub Actions → Production smoke](https://github.com/knjaa/DRS/actions/workflows/cloud-smoke.yml).
   Select **Run workflow**, choose **main** and enter the full 40-character SHA
   in `expected_sha`. Recheck the main tip and both deployment queues immediately
   before submitting. If the tip changed, wait for both deployments and start over.
6. Submit **Run workflow**. Compare the run SHA and JSON `expectedSha` with the
   verified SHA. Inspect the Actions summary and the JSON in **Verify deployed main
   revision**. Require all 20 mandatory rows to pass, overall PASS and exit 0.
   [Record the result](#record-the-result) even if the run was unsuccessful.

The workflow never rolls back, redeploys, restarts, migrates or changes application data.

### Post-merge preflight

Use PowerShell 7.5+ at the repository root after both dashboards show the
merged SHA. Compare the printed tip to that SHA before sending requests.
This uses the same strict validators as the workflow with no retries. Inspect
only the selected headers locally. Share sanitized results only.

```powershell
git fetch origin
if ($LASTEXITCODE) { throw 'Fetch failed' }
$sha = git rev-parse origin/main
$sha
```

```powershell
. ./scripts/cloud-smoke.ps1 -ExpectedSha $sha
if (!(Test-MainCommit $sha)) { throw 'Invalid main SHA' }
$clock = [Diagnostics.Stopwatch]::StartNew()
$limit = 60000
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $handler.UseCookies = $false
$client = [Net.Http.HttpClient]::new($handler)
$client.MaxResponseContentBufferSize = 8MB
try {
    $previous = $null
    foreach ($i in 1,2) {
        $r = Get-VercelRevision
        $why = $null
        $state = try { Get-RevisionState $r -CacheDetail ([ref]$why) } catch { 'invalid JSON' }
        [pscustomobject]@{
            Read = $i
            HTTP = $r.Code
            State = $state
            NoStore = 'no-store' -in ($r.Headers['Cache-Control'] -split '\s*,\s*')
            Age = if ($r.Headers.Age -match '\A[0-9]{1,10}\z') { $r.Headers.Age }
            Edge = if ($r.Headers['X-Vercel-Cache'] -match '\A(MISS|BYPASS|HIT|STALE|UPDATING|REVALIDATED)\z') { $Matches[1] }
        } | Format-List
        if ($state -ne 'matched' -or $r.RequestNonce -ceq $previous) {
            throw "Revision unconfirmed $state $why"
        }
        $previous = $r.RequestNonce
    }
    if (!(Test-BuildManifest (Get-Response "$front/version.json"))) { throw 'Build mismatch' }
    $health = Get-Response "$engine/api/health"
    if ((Get-RevisionState $health -Backend) -ne 'matched') { throw 'Engine unconfirmed' }
    'Preflight passed'
} finally { $client.Dispose() }
```

### Workstation smoke

As a fallback, use PowerShell 7.5+ and Git from the repository root. This creates
no GitHub check. Confirm the deployments and copy the verified SHA as above. Use
`-Json` for a report or omit it for a table. Run only once.

```powershell
git fetch origin
if ($LASTEXITCODE) { throw 'Fetch failed' }
$sha = git rev-parse origin/main
if ($sha -ne (Read-Host 'Full SHA confirmed on both deployments')) { throw 'Main changed' }
pwsh -NoProfile -File scripts/cloud-smoke.ps1 -ExpectedSha $sha -Json
```

Without `-ExpectedSha` the script checks availability only. Revision rows stay
BLOCKED. The CLI accepts exactly 40 hex digits and compares the entire normalized
SHA. The workflow additionally requires a commit object reachable from origin/main
in a full checkout. It passes the input as data through an environment variable.
No provider keys, user tokens, custom URLs or deployment secrets are inputs.

| Parameter | Default | Meaning |
| --- | ---: | --- |
| HttpSeconds | 15 | Per HTTP request, including response buffering |
| SocketSeconds | 20 | Per connect, send or complete message. Close output has a two-second cap |
| InitialDelay | 3 | First retry delay in seconds |
| MaxDelay | 20 | Cap for exponential delay in seconds |
| MaxAttempts | 10 | Maximum rounds per polling or readiness loop |
| SyncSeconds | 180 | Initial deployment polling budget |
| ReadinessSeconds | 180 | Shared backend and frontend readiness budget after polling |
| TotalSeconds | 300 | Overall monotonic budget, including waits and final reads |
| Json | off | Print a JSON report instead of a table |
| Local | off | Fixed loopback Docker targets, unavailable as a workflow input |

The overall limit takes precedence over individual limits. Render can sleep and
Neon can take time to wake. Initial synchronization polls both services together.
Readiness retries transport errors, HTTP 408, 425, 429, 500, 502, 503, 504 and
temporary module asset failures and integer worker counts below one. Backoff doubles
to the cap. A longer Retry-After
(date or seconds) takes precedence if it fits. No sleep starts if it would consume
the remaining budget. CORS and sockets run once. A transient final read failure
or unconfirmed cache freshness allows at most one more paired round. Both URLs
get new nonces. MaxAttempts, Retry-After and the remaining overall budget still
apply. A confirmed change or supersession stops retries immediately. There is no
periodic keep-alive. A deadline can prevent later checks from running. Zero
attempts and an explicit status then appear in the report.

## Evidence and acceptance

The [script](../scripts/cloud-smoke.ps1) requires these 20 checks for PASS.

| Check IDs | Required evidence |
|---|---|
| `revision.vercel.start`, `revision.render.start` | Both fresh revisions match the expected SHA in the same polling round. |
| `health.http`, `health.json`, `health.status` | HTTP 200, JSON object with a checks object, status exactly `ok`. |
| `database`, `migrations`, `redis` | Database query, migration head and Redis ping each report `ok`. |
| `workers` | At least one registered worker, reported as a positive integer. |
| `revision.render.health` | Readiness response still confirms the matched Engine revision. This row can be absent if the initial match or health JSON was unavailable. |
| `frontend` | DRS HTML and module assets are usable. In revision mode the static build manifest also matches. |
| `cors.allowed.GET`, `cors.allowed.OPTIONS` | Exact frontend origin allowed, including GET preflight with Authorization and Content-Type. |
| `cors.denied.GET`, `cors.denied.OPTIONS` | No allow-origin header for the unrelated origin on either request. |
| `socket.hello`, `socket.jwt`, `socket.origin` | Anonymous handshake and greeting, invalid token refusal, and transport refusal for a disallowed origin. |
| `revision.vercel.end`, `revision.render.end` | Both services still return fresh matching revisions after the operational checks. |

The separate `worker.execution` row is **NOT VERIFIED** and never contributes
to PASS, FAIL or BLOCKED.

The production targets are fixed. HTTP redirects and cookies are disabled. TLS
verification stays enabled. Module links are limited to root-relative Vite asset
names on the same host. Results omit response bodies, tokens, packet contents,
session IDs, private addresses and exception text.

**Frontend.** GET https://drs-client-mu.vercel.app requires HTTP 200, text/html,
the DRS Fishing Platform title, React root, one to eight module entry tags and
no recognized hosting error markers or base override. Fetch every referenced
entry under `/assets/` and require HTTP 200 and nonempty JavaScript with a JS
media type. This samples the current Vite HTML format. It does not execute the
bundle or validate lazy imports.

**Deployment freshness.** With the [Vite](https://vercel.com/docs/frameworks/frontend/vite)
project root set to `client/`, Vercel detects `api/revision.js` as one
[Node.js function](https://vercel.com/docs/functions/runtimes/node-js).
The smoke script calls `GET /api/revision?nonce=<32 hex digits>` on the
production frontend. The function reads only the runtime
[VERCEL_GIT_COMMIT_SHA](https://vercel.com/docs/environment-variables/system-environment-variables)
and returns exactly three fields on success.

```json
{"commit_sha":"0123456789abcdef0123456789abcdef01234567","timestamp":"2026-12-13T00:00:00.000Z","nonce":"0123456789abcdef0123456789abcdef"}
```

Invalid queries return 400, other methods 405 and missing or invalid system
metadata 503. Error bodies are empty. All responses set `no-store` on
`Cache-Control`, `CDN-Cache-Control` and `Vercel-CDN-Cache-Control`.
[Vercel consumes its own highest-priority header](https://vercel.com/docs/caching/cache-control-headers).
Require `Cache-Control: no-store` and check any visible CDN policies for the same
directive. Reject HIT, STALE, UPDATING, positive or malformed Age and stale warnings.

Every request uses a new cryptographically random 128-bit nonce. Require an
exact case-sensitive echo and a UTC timestamp with three fractional digits
and a literal Z. Allow five seconds of clock skew before request start or
after the measured request duration, bounded by HttpSeconds. An echoed nonce
binds the response to this request. It provides no authentication. The public
function has no session, storage, Engine or external service access.

The [Hobby plan](https://vercel.com/docs/plans/hobby) includes
[functions within its limits](https://vercel.com/docs/functions/limitations)
for personal, non-commercial use. Confirm eligibility and project usage in the
dashboard. A normal revision run sends two function requests. Defaults allow
at most 10 initial and 2 final requests, or 30 initial and 2 final at the
highest MaxAttempts. The preflight adds two. Availability mode sends none.
These bounds apply to the smoke client. Other public traffic also consumes quota.

**Build consistency.** The Vite build emits `dist/version.json` from
[Vercel's Vite variable](https://vercel.com/docs/environment-variables/framework-environment-variables)
`VITE_VERCEL_GIT_COMMIT_SHA`. Verify that the project uses Vite, has Git source
metadata and exposes system environment variables at build time. No unprefixed
fallback is used. GET https://drs-client-mu.vercel.app/version.json should yield
the following shape.

```json
{"commit_sha":"0123456789abcdef0123456789abcdef01234567"}
```

In revision mode the existing frontend row also requires HTTP 200, JSON and
exactly this single field matching the expected full SHA. An invalid or
mismatched artifact fails that row. Vercel [caches static files by design](https://vercel.com/docs/caching/cdn-cache).
Production returned HIT with Age 61 and 118 despite the route-specific
`no-store` rule. Keep that rule and accept cached artifacts only for the build
comparison. The static manifest never substitutes for a fresh function response.

**Engine.** GET https://drs-engine.onrender.com/api/health reports
[Render's commit](https://render.com/docs/environment-variables) from
`RENDER_GIT_COMMIT`. The static manifest and Engine emit lowercase full SHAs or JSON null for
missing or malformed metadata, including ordinary Docker and local builds.
Older Engine responses may omit the field. Both 200 and 503 responses include
the field in the updated Engine and send Cache-Control no-store.

```json
{"status":"ok","checks":{"database":"ok","migrations":"ok","redis":"ok","workers":1},"commit_sha":"0123456789abcdef0123456789abcdef01234567"}
```

Check HTTP 200, application/json, the object structure, exact ok status,
database SELECT 1, migrations at head and Redis ping independently through
the health response. Dependencies can return a degraded HTTP 503. Revision
metadata never changes the Engine's readiness decision.

**RQ.** The smoke check additionally requires a JSON integer worker count of at
least one even on HTTP 200. Registration can outlive useful processing. Job
execution remains **NOT VERIFIED**. Neither process supervision nor a
Socket.IO heartbeat demonstrates job execution or worker-to-client Redis pub/sub.
Keep D15 diagnostics off in production.

**Revision agreement.** Each polling round uses fresh query nonces and
no-cache/no-store request headers. A matching SHA cannot override missing or
stale freshness evidence. An inconclusive HTTP 200 from the function is
eligible for the same bounded paired retry as a cached response. Engine metadata requires
no-store, no positive Age and no cache HIT. HTML fallbacks, duplicate JSON keys
and unexpected fields in the static manifest cannot confirm a SHA. Both services must
match in the same initial round. Check the Engine SHA again on the readiness
response after an initial match. Read both revisions once more at the end.
An observed change from a match to another valid SHA fails. Missing evidence
blocks confirmation. This sampling cannot exclude a change between reads.
It establishes what the production URLs report, not the provider's internal
deployment status or cryptographic provenance.

Only a different observed descendant verified with Git ancestry on origin/main
is classified as superseding the target. SHA strings have no time ordering.
An older or unknown SHA may reflect rollout lag, a skipped build, cancellation,
a failed deploy or stale history. Exhaustion leaves the revision unconfirmed.
Do not infer a provider failure. Confirm the deployment timeline in both
dashboards, including any concurrent merges. For a skipped or superseded
deployment use the newer confirmed main SHA in a separate run.

**CORS.** Sample GET and OPTIONS on health for the production frontend and
`https://unrelated.invalid`. The allowed response must carry the exact origin.
The GET preflight must permit GET, Authorization and Content-Type. The unrelated
origin must receive no allow-origin header on either request (200/204/403).
Wildcards and arbitrary reflection fail. Other routes and browser flows may vary.

**Socket.IO.** Connect to
`wss://drs-engine.onrender.com/socket.io/?EIO=4&transport=websocket` with the
frontend Origin. Check upgrade, Engine.IO v4 open fields and Socket.IO v5
default namespace acknowledgement. Accept the anonymous system:hello before
or after acknowledgement with matching nonempty SID and boolean false.
Answer Engine.IO ping with pong when received. Reassemble fragmented text
below 16 KiB and bound the exchange to 12 packets after open. Separate
connections require connect_error with unauthorized for a synthetic invalid
token and transport refusal (400 or 403) for the unrelated Origin. No business
events or production diagnostics are invoked.

## Results and troubleshooting

| Exit | Result | Interpretation |
| ---: | --- | --- |
| 0 | PASS | All 20 mandatory checks including revision agreement passed |
| 1 | FAIL | A mandatory check failed, including a verified supersession, changed revision or operational timeout. Takes precedence |
| 2 | BLOCKED | No mandatory failure but required revision evidence is missing or inconclusive |

The manual verification step uses `pwsh -File` to preserve exit 2. The default
Actions PowerShell wrapper uses `-Command`, which can map a script's nonzero exit
to 1. Both 1 and 2 fail the Actions step. Check the JSON and summary for the
distinction between FAIL and BLOCKED.

The deferred worker row never changes the code. Invalid arguments or a rejected
workflow input fail before polling. Example excerpts from a run on older services:

```text
workers                PASS          1   157  HTTP 200, registered: 1
revision.render.end    BLOCKED       1   205  metadata unavailable
worker.execution       NOT VERIFIED  0     0  KT1 deferred, no job or pub/sub probe
BLOCKED in 6432 ms (exit 2)
```

| Symptom | Next step |
|---|---|
| Missing or mismatched SHA, unavailable deployment | Compare Git source, live alias and rollout history on both platforms. Check build and runtime system variables. An older or unknown SHA alone cannot prove supersession. |
| Superseded revision | Check main ancestry and concurrent merges. Record the old result and verify the newer SHA separately after both rollouts. |
| Stale response, nonce mismatch or invalid timestamp | Check function routing, CDN policy, Age and clock synchronization. A static HIT can only confirm build consistency. Check the Vite build SHA if the manifest differs. |
| Cold start or exhausted budget | Inspect attempts, elapsed time and the first missing prerequisite. Render Free and Neon can wake slowly. Wait for readiness and investigate repeated timeouts with the owner. Avoid periodic retries. |
| Database or migrations | Check Neon availability and Engine connection errors. Review startup migration logs and the expected Alembic head. Never apply migrations from smoke. |
| Redis or workers | Check private Key Value availability and connection limits, then worker startup and supervisor logs. Keep the store private. |
| Frontend or CORS | Check the production alias, Vite entry assets, exact frontend origin and Engine allowlist. Inspect preflight methods and headers. |
| Socket.IO | Check upgrade, Engine.IO open, namespace acknowledgement and greeting separately. Review origin and invalid-token refusals with the Engine owner. |

### Record the result

In the PR or linked task, record UTC time, full main SHA, CI and smoke run links
(or workstation run), Render deployment ID and trigger, Vercel production revision,
PASS/FAIL/BLOCKED counts, overall result and exit code. Include
`worker.execution: NOT VERIFIED`. If the report is missing, record the failed
step or cancellation and leave verification open.

For an unsuccessful run include the failing check, attempts and sanitized reason.
Notify the affected feature owner and escalate deployment, origin or authentication
issues to the infrastructure owner. Never share raw headers, payloads, nonces, tokens,
connection strings or private logs. Confirm remediation and deployment before rerunning.

## Trigger safety

[Render checksPass](https://render.com/docs/deploys) waits for GitHub checks.
A check on the target SHA that waits for deployment can therefore delay the
deployment it needs. A separate workflow or
[workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)
does not guarantee exclusion. A frontend event alone cannot establish Render readiness.

The approved workflow uses only workflow_dispatch, contents read, no persisted
credentials, one concurrency group and an eight-minute job limit. The Ubuntu 24.04
runner runs the offline regression suite before contacting production. A missing
or inconsistent report fails the step. The existing Backend job runs the contract
suite separately from cloud smoke.

Keep the smoke workflow out of required checks. GitHub associates a
[manual dispatch](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)
with the selected ref's tip. The SHA input controls comparison only. A check can
already exist by the time input validation runs. Neither ancestry validation nor
concurrency isolates a pending main commit from Render. Dispatch only after the
current main tip has gone live on both platforms, with no queued or active main
rollout. If another merge is imminent, use the workstation command instead.
If a merge races dispatch, compare the run SHA, input and both dashboards before
interpreting the result. Escalate a blocked Render deployment to the owner.
The workstation fallback also requires both deployments to be live.

**Automatic smoke triggering is deferred.** The team reviewed an event-driven
design after observing Render [deployment statuses](deployment-render.md#verification-status).
No event starts smoke automatically. Revisit only with renewed infrastructure-owner
approval and evidence that pending, failed or blocked GitHub checks cannot interfere
with Render `checksPass`, including during concurrent merges.

## Offline and local checks

```powershell
pwsh -NoProfile -File scripts/tests/cloud-smoke.Tests.ps1
pwsh -NoProfile -File scripts/cloud-smoke.ps1 -Local -MaxAttempts 1 -Json
```

The standalone test runner uses scoped fixtures, .NET tasks and a simulated
clock without a Pester dependency. Use a full Git checkout with origin/main and
its parent for ancestry cases. No cloud services are contacted by the tests.
The second command needs an isolated Docker stack serving the frontend on
http://localhost:58080 and Engine on http://127.0.0.1:55000, with the frontend
origin in that stack's local env file. Expect BLOCKED without revision evidence.

For the revision fixture, run only the isolated Engine, database, Redis and
worker, with `RENDER_GIT_COMMIT` set to the test SHA. Leave port 58080 free.
The local Vite dev proxy and Docker nginx do not run Vercel Functions.
With Node 22, the locked client dependencies and pwsh on PATH, run from the root.

```powershell
$env:VITE_VERCEL_GIT_COMMIT_SHA = git rev-parse HEAD
npm --prefix client run build
node scripts/tests/revision-local.mjs
```

The loopback fixture serves the build and real handler with controlled metadata.
It checks matching revisions, recovery, replay, revision change, a mismatched
build and availability mode, then closes the server. These inputs establish
no provider deployment evidence.
Use the existing `scripts/smoke.ps1` only for its separate local diagnostic
round trip. Run the normal frontend, backend and [contract tests](api/README.md)
for producer and schema coverage.
