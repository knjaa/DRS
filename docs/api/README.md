# DRS REST and Socket.IO contracts
Dejan
See [Socket.IO](websocket.md) for connection behavior, room access, delivery limits,
event examples and [payload schemas](schemas/). The two system events and role_request:new
are implemented. The other two business events are proposals. Only system:pong uses
development diagnostics.

[openapi.yaml](openapi.yaml) is the English OpenAPI 3.1.0 contract for the Client and Engine.
Open it with a local OpenAPI 3.1 preview or read the YAML directly. The relative server is
`/api` on the Engine origin. In [http.js](../../client/src/api/http.js) pass only the path
after that prefix. In Docker nginx proxies the request. In the cloud VITE_API_BASE selects
the Engine. Avoid sending requests from a preview to the demonstration deployment.

## Status and scope

- `x-implementation-status: implemented` describes the current Flask routes.
  Health is public. Both operations marked `x-development-only: true` are diagnostics
  (D15), disabled by default in production. Their absence means Flask can return its ordinary
  404. The ping result includes development process metadata. Never reuse it for business jobs.
- The implemented account operations are `register`, `login`, `logout` and `getProfile`
  (R5–R8 and the read part of R13). The client uses them through
  [AuthContext](../../client/src/auth/AuthContext.jsx).
- The author role request operations `requestAuthor` (with its `role_request:new` event),
  `myRoleRequests`, `listRoleRequests` and `decideRoleRequest` (with its decision e-mail job)
  are implemented (R9-R11).
- The Engine implements `listLocations`, `getLocation`, `createLocation`, `updateLocation`
  and `deleteLocation` (R14 and R15). For PATCH, omit `tags` to keep them, send repeated
  `tags` parts to replace them or send only `clear_tags=true` to clear them.
- `x-implementation-status: proposed` describes a future operation for review. No other
  business wire contract has recorded team approval yet. Architecture §3 already specifies
  login/logout, role submission and decision, logging a catch, forecast and report flows.
  Keep those decisions. Payload details remain drafts. Record any future approval here by
  operation ID and review link while keeping the implementation status proposed until shipped.
- The document version tracks contract revisions. There is no version segment in the URL.
  Examples use synthetic independent snapshots. Binary examples illustrate a filename or
  signature, not an actual upload or a usable report.

## Using a REST operation

1. Start with the [requirement map](#requirement-coverage). Find the `operationId` in
   [OpenAPI](openapi.yaml) and check its path, method, implementation status and
   development flag. The Vercel [revision function](../../client/api/revision.js) is
   a deployment probe on the frontend host, outside the Engine API.
2. Read `security`, `x-roles` and ownership restrictions before coding the UI or route.
   For example, R13 `getProfile` reads the current account at `GET /api/users/me`.
   A valid Bearer token is required. The 200 schema is `UserPrivate`. Profile editing
   is still proposed. Client guards complement the Engine's authorization checks.
3. Follow each `$ref` to its parameter, request body or response definition. Match the
   media type, required fields, constraints, nullable values and headers. Test each
   documented error as well as success. On a validation error, display field messages
   from `ApiError.data.details` where present and use `ApiError.data.code` for program logic.
4. Apply pagination only where declared. For example, proposed `listLocations` combines
   filters such as `water_type` and `species` with AND. Send the documented query names,
   start at `page=1`, and use `page_size` (default 20, maximum 100). Read `items` and
   `total`, keeping filters and sort order consistent across pages.

## Run the checks

From the repository root, create a Python 3.12 virtual environment or activate an existing
one. Install the contract requirements there. They include the Engine test dependencies.

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r docs/api/requirements.txt
python -m pytest -q docs/api/
ruff check --config engine/pyproject.toml docs/api/
ruff format --check --config engine/pyproject.toml docs/api/
```

To isolate failures, run `python -m pytest -q docs/api/test_openapi.py` for REST or
`python -m pytest -q docs/api/test_websocket_contracts.py` for Socket.IO.

Or run both suites in an isolated environment with uv

```powershell
uv run --isolated --python 3.12 --with-requirements docs/api/requirements.txt python -m pytest -q docs/api/
```

For Docker, use a disposable runner with only the required source and manifests mounted read-only.
This installs development dependencies inside the container only. The initial install needs
package network access. The tests use no cloud credentials or external services.

```powershell
docker run --rm `
  -v "${PWD}/docs/api:/repo/docs/api:ro" `
  -v "${PWD}/engine/app:/repo/engine/app:ro" `
  -v "${PWD}/engine/requirements.txt:/repo/engine/requirements.txt:ro" `
  -v "${PWD}/engine/requirements-dev.txt:/repo/engine/requirements-dev.txt:ro" `
  -w /repo -e PYTHONDONTWRITEBYTECODE=1 python:3.12-slim `
  sh -c "pip install -q -r docs/api/requirements.txt && python -m pytest -q -p no:cacheprovider docs/api/"
```

The standard [Compose test runner](../../docker-compose.test.yml) mounts only engine/.
This suite is outside its discovery tree. The Backend CI job runs it from the repository root.
Run it explicitly alongside the [normal checks](../../CONTRIBUTING.md). A missing contract
fails collection. PyYAML rejects duplicate keys through the test loader, openapi-spec-validator
checks the OAS document and jsonschema checks Draft 2020-12 samples and negative cases.
The Flask tests register real blueprints in a minimal app with fake Redis and patched SQL
and migration checks, and validate the auth responses on a stand-in for the users table.
They cover current routes only. They cannot certify production
connectivity, delivery, permissions on future endpoints or PDF contents.
The [Socket.IO suite](test_websocket_contracts.py) checks standalone schemas against
OpenAPI, exercises the current connect handler and captures the diagnostic task output.
It does not prove business event delivery, live WebSocket transport or access enforcement
across replicas. Keep the separate local integration smoke test.

## Client and server conventions

- Use snake_case, positive integer IDs, string job IDs and diagnostic SIDs, ISO dates and
  RFC 3339 UTC timestamps. Send enum values in lowercase (Python values, not SQL labels).
  Omit unchanged PATCH fields. Send null only when the schema permits it. Do not send
  owner IDs, computed values or roles. Validate on both sides. Server checks prevail.
- Empty `security` and `x-roles` allow anonymous access. Otherwise send a Bearer access JWT.
  Validate signature, expiry, type, revocation and account existence. Resolve the current
  role in PostgreSQL for every protected operation. Enforce ownership separately.
  Admin has no implicit override on fishing resources. Never use a role claim to grant access.
- D7 fixes the access token at 60 minutes (`expires_in` is always 3600, not configurable). Login failures for unknown email and wrong password
  share one response. The third failure within 15 minutes starts a 15-minute lock.
  Respect Retry-After in seconds. Revoke until expiration on logout. Reauthorize sockets
  after logout, account deletion and role changes per D17.
- Business errors require human-readable `error` for ApiError and a stable `code`.
  Optional `details` maps field names to message arrays. Use 400 for unreadable input,
  401 for credentials or invalid sessions, 403 for denied permissions, 404 for missing
  resources, 409 for state conflicts, 413/415 for size/type and 422 for field constraints.
  JSON bodies over 64 KiB count as unreadable (400 `bad_request`); 413 is for images only.
  A network failure reported as status 0 by the wrapper is not an HTTP response.
  The Engine maps every rejected token (missing, malformed, expired, revoked, wrong type,
  deleted account) to 401 `unauthorized` and an unverifiable one (Redis or PostgreSQL down)
  to 503 `service_unavailable`. Protect new operations with the helpers in
  [architecture §3.10](../architecture.md#310-authorising-rest-endpoints) to get the same bodies.
  `test_access_rules` checks 401 and `x-roles` for every operation marked implemented.
  Existing health and diagnostics retain their own bodies. Accept health 503 explicitly.
- Use FormData with repeated field names for arrays and omit the Content-Type header so
  the browser supplies the boundary. Parse typed parts before validation. Send bytes only,
  never a storage URL or public ID. Use the Engine [storage service](../deployment-render.md#integrating-images)
  for size, MIME type, signature and decoded image checks (D19).
  Append one text part per species or tag. Send numbers as decimal text using a dot.
  Resolve returned root-relative image paths against the Engine origin. Cloudinary returns
  HTTPS URLs. Vite and nginx proxy local `/uploads/` requests to the Engine. The schema checks URL shape,
  not reachability or trust. Validate uploads independently of the example filenames.
- A successful mutation commits before notifications. Invalidate dependent rankings after
  location, rating, favorite or cascading account changes (architecture §3.7). Recompute
  affected catch records and author aggregates. RQ handles emails, scoring and PDF work.
  Never roll back a committed operation because email delivery failed. Do not retry a
  write blindly after an ambiguous network failure.
- For reports, POST once, then GET the returned job ID under /reports, including after
  reconnect. For 202 wait Retry-After seconds and retry for at most two minutes, then
  offer a manual status check. A ready notification is a hint. Stop on PDF or error.
  The existing wrapper reads text. Coordinate a binary response mode that preserves JSON
  errors and Bearer headers before shipping. Reading Content-Disposition across origins
  requires exposing that header. Avoid public file links and /system/jobs.

## Requirement coverage

IDs refer to [architecture §5](../architecture.md#5-requirement--component-map). This table maps responsibilities.
It does not mark any feature complete.

| ID | Contract or owning mechanism |
|---|---|
| R1 | React/Vite consumption through http.js and socket.js |
| R2 | Flask blueprints, getHealth and every REST operation |
| R3 | SQLAlchemy, Alembic and getHealth migration status |
| R4 | Engine cache registry, listLocations, rankAuthors and getForecast |
| R5 | login and bearerAuth |
| R6 | login lockout and Retry-After |
| R7 | logout and D17 reauthorization |
| R8 | register and UserPrivate |
| R9 | requestAuthor, myRoleRequests, listRoleRequests, decideRoleRequest |
| R10 | decideRoleRequest queues email |
| R11 | requestAuthor triggers role_request:new for admins |
| R12 | listUsers and deleteUser |
| R13 | getProfile, updateProfile and replaceAvatar |
| R14 | createLocation, listLocations and getLocation |
| R15 | updateLocation and deleteLocation |
| R16 | rateLocation, listFavorites, addFavorite, removeFavorite and createComment |
| R17 | myCatches, listCatches, createCatch, getCatch, updateCatch, deleteCatch and getRecord |
| R18 | getForecast and ForecastDay |
| R19 | getForecast merges score_day output by date |
| R20 | getForecast fresh, stale and unavailable variants |
| R21 | listFollows, addFollow, removeFollow and createCatch triggering catch:new |
| R22 | listComments and createComment with author email |
| R23 | getAuthor and AuthorProfile |
| R24 | getStatistics, createReport and getReport |
| R25 | listLocations sorted by popularity, rankAuthors, getForecast and write invalidation |
| R26 | RQ side effects above, enqueuePing and getPing for development only |
| R27 | Docker Compose and image definitions, no additional API |
| R28 | Stateless Engine replicas and Redis message queue, architecture §1 |
| R29 | Request schemas, client/server checks and server password hashing |
| R30 | Environment validation and CORS, D16 |
| R31 | Python virtual environment, setup in the root README |
| R32 | getHealth and [deployment guide](../deployment-render.md), D18–D19 |

## Open decisions for review

The table mixes existing constraints with open decisions for proposed operations.
Keep implemented behavior until a reviewed change supersedes it. Agree on how a changed
email affects active sessions, and how to handle a committed write if a subsequent
notification or session refresh fails. Public catch reads and follower-only alerts
have different audiences. Confirm whether publishing user IDs there is appropriate.

| Owner | Proposed resolution |
|---|---|
| Client and API owners | Keep paths and methods as specified. Public reads include locations, comments, catches by location, forecast and authors. Individual diary entries remain owner-only. Review anonymous visibility and author self-comments. |
| Auth | Use access_token, token_type and expires_in in seconds. Registration requires password although the PDF registration list omits it, 8–128 characters and no role input. Implemented: emails are stored and matched in lowercase, the third failure itself answers 429, the failure window starts at the first failure, surrounding whitespace is trimmed from profile text and blank values are refused. Confirm profile email changes. |
| All API owners | Agree on the Error schema, status/code pairs, field details and one-based page/page_size with items and total (20 default, 100 maximum). Confirm filter names and ordering. |
| Profiles and storage | Require an image when creating a location. Avatar, catch and comment images are optional. Confirm removal semantics, storage ID persistence, migration and cleanup policy before implementing the proposed writes. |
| Locations | Require the PDF descriptive fields even where legacy columns allow null. Require positive recommended_anglers and a nonempty target_fish list despite its empty database default. Tags may be omitted. Confirm free-text categories and whether a separate bait field is needed alongside equipment. |
| Roles and admin | One pending request per reader, conflict on duplicates or repeated decisions. Require a rejection reason despite nullable storage. Confirm cascade consequences and admin account deletion policy. |
| Ratings and follows | One updatable rating per non-owner. Rank popular locations by favorite count. Keep favorites separate from follows. Refresh all live sessions after committed follow changes. |
| Catches | JSON numbers with storage precision, kg to three places and cm to one. Reject future dates. Lowest ID wins equal weight. Largest author catch means their own recorded catch. |
| Authors and reports | Average rated location averages equally, exclude unrated authors from ranking, break ties by ID. Confirm species normalization, alphabetical ties, totals excluding admins and full author location lists. |
| Worker and UI | Bound scoring wait with inline fallback per §3.4. Review PDF owner-only downloads, progress states, polling limit, five-minute retention and ephemeral file loss. Track owner and terminal state long enough to distinguish 404 from 410. |

## Changing a contract

1. Identify the requirement, operation or event and affected consumers in the PR. For
   removals, stricter validation, changed access, status codes or payloads, agree on
   compatibility and rollout order with the Client, Engine and contract owners first.
2. Update the definition, linked examples, requirement mapping and negative cases together.
   For Socket.IO also check sender, audience and [recovery](websocket.md#delivery-and-review).
3. Compare the real Flask route, authorization and response bodies with the contract.
   Run both contract suites and the relevant Engine and client tests. Only promote a
   proposal to `implemented` once the behavior is verified. Update the tests that track
   implemented operations and record feature progress in architecture §5.
4. If behavior differs, open a separate issue for the feature owner with the operation
   or event ID, sanitized reproduction, expected and observed results. Keep the agreed
   contract intact pending review. Follow the [team workflow](../../CONTRIBUTING.md).
