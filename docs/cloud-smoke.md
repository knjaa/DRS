# Production smoke checks

Run a bounded, read-only check of the public fishing platform after deployment. The
React build runs on Vercel. Render Free runs the Flask Engine and a supervised RQ
worker in one service. The Engine uses Neon PostgreSQL and private Render Key Value
(Valkey) for Redis operations, queuing and Socket.IO distribution.

## Run after deployment

1. In the merged PR or the main commit list, copy the full **main commit** SHA.
   For a merge commit use the merge SHA. Check the existing Frontend, Backend
   and Docker Integration jobs for that commit.
2. In Render, open the Engine service's Events and deployment details. Confirm
   a successful live deployment for that SHA. Check that it is still the tip
   of main and no newer push or deploy is pending. Record whether Render started
   the deployment automatically or manually. A manual success leaves auto-deploy
   unverified. In Vercel, open
   Deployments, filter to Production and check the Git source SHA, Ready state
   and assignment to `drs-client-mu.vercel.app`. A preview URL is insufficient.
3. Before dispatch, inspect the production GET response for `/version.json`.
   Record only Cache-Control, Age and X-Vercel-Cache, including missing headers.
   Check the SHA there and at `/api/health` against the same main SHA. If the
   header policy is missing or freshness is uncertain, investigate before dispatch.
4. After the workflow is merged, choose **Actions → Production smoke → Run workflow**.
   Coordinate a quiet merge window and recheck the main tip immediately before
   submitting. If the tip changed, wait for that deployment and start again.
   Select main and enter the confirmed full SHA as `expected_sha`. Read the step summary
   and JSON log. Require all 20 mandatory checks to pass, overall PASS and exit 0.
   The separate worker execution row stays NOT VERIFIED for KT1.
   Both FAIL and BLOCKED produce an unsuccessful Actions run.
   The workflow never rolls back, redeploys, restarts, migrates or changes data.

For a workstation with PowerShell 7.5+ and Git, run from the repository root.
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

**Revision metadata.** The Vite build emits `dist/version.json` from
[Vercel's Vite variable](https://vercel.com/docs/environment-variables/framework-environment-variables)
`VITE_VERCEL_GIT_COMMIT_SHA`. Verify that the project uses Vite, has Git source
metadata and exposes system environment variables at build time. No unprefixed
fallback is used. GET https://drs-client-mu.vercel.app/version.json should yield
the following shape.

```json
{"commit_sha":"0123456789abcdef0123456789abcdef01234567"}
```

**Engine.** GET https://drs-engine.onrender.com/api/health reports
[Render's commit](https://render.com/docs/environment-variables) from
`RENDER_GIT_COMMIT`. Both producers emit lowercase full SHAs or JSON null for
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
no-cache/no-store request headers. Explicit stale signals fail freshness checks.
For static metadata a CDN HIT needs a valid Age. Positive Age requires an
unexpired s-maxage or max-age, in that order. A HIT with max-age=0 and no
shared lifetime is unconfirmed even at Age zero. A matching SHA cannot override
stale evidence. Engine metadata requires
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
- Cache evidence: a detail such as `cached response, CDN HIT Age=1016 >= max-age=0`
  means the response could not establish freshness. Only recognized cache labels,
  numeric Age, lifetime and warning codes appear in diagnostics. Never paste raw
  headers. Vercel [caches static files](https://vercel.com/docs/caching/cdn-cache)
  for the deployment lifetime. Distinct query strings may still hit that cache.
  The project root is documented as `client/`. Its `vercel.json` requests
  `Cache-Control: no-store` only for `/version.json`. This leaves other asset
  policies unchanged. Confirm the root in Vercel and check the actual response
  after deployment. A no-store header alone cannot override a HIT or positive Age.
  If both reads remain blocked, escalate to the owner before changing delivery.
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
For an isolated end-to-end fixture, pass the same full test SHA to the Vite
build process and the Engine runtime using the two variables above. Rebuild
the client and recreate the Engine in the temporary stack. Run with
`-Local -ExpectedSha $sha -MaxAttempts 1`. Expect PASS with one deferred worker
row. Repeat with an older Engine SHA to exercise BLOCKED. These values are
controlled test inputs and establish no provider deployment evidence.
Use the existing `scripts/smoke.ps1` only for its separate local diagnostic
round trip. Run the normal frontend, backend and [contract tests](api/README.md)
for producer and schema coverage.
