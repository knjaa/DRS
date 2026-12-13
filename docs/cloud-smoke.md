# Production smoke checks

Run a bounded, read-only check of the public fishing platform after deployment. The
React build runs on Vercel. Render Free runs the Flask Engine and a supervised RQ
worker in one service. The Engine uses Neon PostgreSQL and private Render Key Value
(Valkey) for Redis operations, queuing and Socket.IO distribution.

## Run after deployment

1. Confirm the Vercel project remains on Hobby and has available quota. In the
   merged PR or the main commit list, copy the full **main commit** SHA.
   For a merge commit use the merge SHA. Check the existing Frontend, Backend
   and Docker Integration jobs for that commit.
2. In Render, open the Engine service's Events and deployment details. Confirm
   a successful live deployment for that SHA. Check that it is still the tip
   of main and no newer push or deploy is pending. Record whether Render started
   the deployment automatically or manually. A manual success leaves auto-deploy
   unverified. In Vercel, open
   Deployments, filter to Production and check the Git source SHA, Ready state
   and assignment to `drs-client-mu.vercel.app`. A preview URL is insufficient.
3. Run the preflight below once. Require two fresh function responses with
   distinct request nonces, a matching build manifest and matching Engine health.
   Stop on missing evidence. Confirm no newer deployment is queued or running.
4. After the workflow is merged, choose **Actions → Production smoke → Run workflow**.
   Coordinate a quiet merge window and recheck the main tip immediately before
   submitting. If the tip changed, wait for that deployment and start again.
   Select main and enter the confirmed full SHA as `expected_sha`. Read the step summary
   and JSON log. Require all 20 mandatory checks to pass, overall PASS and exit 0.
   The separate worker execution row stays NOT VERIFIED for KT1.
   Both FAIL and BLOCKED produce an unsuccessful Actions run.
   The workflow never rolls back, redeploys, restarts, migrates or changes data.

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

Refresh origin/main before using local ancestry evidence. Use the following
example only when origin/main is the revision you confirmed in the dashboards.

```powershell
git fetch origin
$sha = git rev-parse origin/main
pwsh -NoProfile -File scripts/cloud-smoke.ps1 -ExpectedSha $sha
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
execution remains **NOT VERIFIED** for KT1. Neither process supervision nor a
Socket.IO heartbeat demonstrates job execution or worker-to-client Redis pub/sub.
Use an approved KT1 task or seek approval for a private, short-lived, bounded
no-op job receipt tied to a deployment. Keep D15 diagnostics off in production.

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
| 0 | PASS | All mandatory KT1 checks including revision agreement passed |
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

- Missing SHA: check provider Git integration, framework preset, system variable
  exposure and whether the deployed revision includes the metadata producers.
- For `cached response, revision CDN HIT`, nonce mismatch or an invalid timestamp,
  verify function routing, the production alias and clock synchronization.
  Record only the fixed reason, validated Age or recognized cache status.
  Never share raw headers, nonces, response bodies or environment values.
  Escalate repeated failures to the owner. Keep the freshness checks intact.
- Degraded dependency or zero workers: review Render startup, migration and
  supervisor logs with the owner. Verify Neon and Key Value availability there.
  Never connect to private production stores from this test.
- HTML or asset failure: check the production alias and Vite output. For CORS
  or socket failures compare the allowed production origin and transport logs.
- Share the workflow URL, expected SHA, timestamp, failing row, attempts and
  sanitized detail in the team channel. Notify the frontend or Engine owner and
  escalate persistent outages, origin or auth failures to the infrastructure
  owner. Do not paste secrets or raw payloads. Wait for an approved remediation
  and confirmed deployment before rerunning.

## Trigger safety

[Render checksPass](https://render.com/docs/deploys) waits for GitHub checks.
A check on the target SHA that waits for deployment can therefore delay the
deployment it needs. A separate workflow or
[workflow_run](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)
does not guarantee exclusion. The main merge ec8ccb4 showed three successful
CI check runs and a Vercel status, with zero GitHub deployment records for that
SHA. There is no established Render deployment_status signal. A frontend event
alone cannot establish Render readiness. [Render webhooks](https://render.com/docs/webhooks)
require a paid plan.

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

Automatic integration remains pending. Prefer a trusted successful Render
completion event carrying the production service identity and immutable SHA
if one becomes available without additional infrastructure. Verify the event
source, environment and ancestry before running the same bounded checks.
An alternative would require proving that a dedicated automation ref's check
SHA cannot coincide with or gate the deploying main SHA, including concurrent
merges. Require infrastructure review and observed provider evidence before
enabling either approach.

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
