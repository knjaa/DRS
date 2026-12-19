# DRS Socket.IO contract

This companion to [OpenAPI](openapi.yaml) covers R7, R9–R12, R17, R21, R24 and R26.
The course specification requires live author requests and follower alerts (pp. 3–4).
Report completion is a project proposal. See [architecture §3.8](../architecture.md#38-real-time-authentication-and-re-authorisation-d17)
and [deployment constraints](../deployment-render.md). Only the two system events exist today.

## Connection and trust boundary

The shared [socket.io-client instance](../../client/src/api/socket.js) uses the Engine
origin (VITE_API_BASE or same origin), transport path `/socket.io` and namespace `/`.
WebSocket carries frames. Engine.IO v4 handles the transport session, heartbeats and
possible upgrade from HTTP polling. Socket.IO v5 adds namespace connection, named events
and rooms (D3). The browser client does not force WebSocket. The local smoke script
uses WebSocket directly with `/socket.io/?EIO=4&transport=websocket`. There, 0 opens
Engine.IO, 40 connects Socket.IO, 42 carries an event and 44 signals refusal. Engine.IO
2/3 heartbeats are separate from system:pong. Examples below show the event argument
after decoding. Sending bare JSON over a WebSocket cannot establish this session.

Flask-SocketIO uses threading with Gunicorn gthread and simple-websocket (D4).
Redis distributes room messages across replicas and from workers (D6). RQ queues work
separately. Only the Engine talks to browsers. The origin allowlist applies to the
handshake. A permitted origin confers no identity.

### Current handshake

1. Install listeners once before connecting. The singleton starts with autoConnect disabled.
   Its auth callback reads the current token on every connect attempt. With no truthy
   stored token it sends `{}`. Otherwise the namespace auth object is
   `{"token":"<access-token>"}` with the raw token, without a Bearer prefix.
2. [on_connect](../../engine/app/realtime.py) treats a missing token as anonymous.
   No private rooms or authenticated SID tracking apply. A mapping with a null token,
   missing auth, null auth or a non-object reaching this handler follows the same path.
   A malformed protocol packet may fail earlier. An explicit empty token string, number,
   boolean, array or object inside the mapping is refused when verification is available.
   Extra fields cannot grant identity, role or membership.
3. [authenticate_token](../../engine/app/services/auth.py) verifies signature and expiry,
   access type, nonempty jti, Redis blocklist and positive decimal string sub (1–18 digits).
   Load the existing user and current role from PostgreSQL. Ignore JWT role assertions.
   Resolve follows and register the SID in Redis before joining private rooms.
4. On success expect a namespace connection and a greeting. The handler emits during
   connect, so install the listener before waiting for the namespace acknowledgement.
   A greeting alone cannot authorize a REST request.

**Proposed tightening.** Reserve omitted auth and an empty object for guests. Reject
explicit null tokens, malformed containers and unexpected keys. Coordinate with the
auth owner before changing compatibility. The current browser callback already maps
an empty stored string to guest mode.

### Refusals and transport errors

The namespace refusal payloads surface through the client connect_error message.

| Payload | Current cause | Proposed client action |
|---|---|---|
| `{"message":"unauthorized"}` | Invalid signature, malformed, expired, revoked, wrong token type, bad identity or deleted user | Stop retrying that token. Clear private state, check for a newer token and otherwise request login. |
| `{"message":"authentication unavailable"}` | Verification, follow lookup or tracking failed, including Redis or SQL errors | Keep private views closed. Preserve credentials and retry explicitly with bounded backoff. |

A rejected authenticated attempt never falls back to guest access. Anonymous
connections do not check the stores. Transport loss uses the Socket.IO manager's
reconnection logic. On a server disconnect or a refusal other than `unauthorized`,
the shared client retries immediately and backs off to a maximum delay of 30 seconds.

For `unauthorized`, [AuthProvider](../../client/src/auth/AuthContext.jsx) first
rechecks the session through REST. A 401 for the current token ends that session.
If the same session remains, the client retries with backoff. An authenticated
`system:hello` refreshes the current profile. Keep tokens, raw auth, SIDs and
private payloads out of logs.

## Rooms and reauthorization

The server assigns membership on successful authentication. Removal below describes
the required integration with REST handlers. The logout endpoint performs it. Other writes
are still future work, and nothing watches the database for changes. IDs in room names are
positive decimal representations of REST integer IDs. No client-selected join or
leave event exists. A connection also has a private SID destination managed by Socket.IO.

| Room | Eligibility at connect | Proposed delivery | Removal |
|---|---|---|---|
| `admins` | Current users.role is admin | role_request:new | Disconnect after demotion or account removal |
| `user:{id}` | Verified identity equals id, across tabs and devices | report:ready only for the requesting admin | Disconnect on account or authorization changes |
| `location:{id}` | A Follow row links the verified user to this location | catch:new for this location only | Refresh all sessions after unfollow |

All rooms end with disconnection. [D17](../../engine/app/realtime.py) requires
`disconnect_user_sockets(user_id)` after successful logout revocation, committed
account deletion (deleteUser) or committed role change (decideRoleRequest).
The helper reads known SIDs, requests disconnect on / through the shared manager and
removes those IDs. Its count measures known SIDs, not confirmed delivery. The client
explicitly calls connect on `io server disconnect`, with back-off if it keeps happening.
Each session presents its own current token again. Logout revokes the specific token until expiry. Other valid
tokens for that account may reconnect. A deleted account cannot authenticate.

Let AuthProvider coordinate token changes and `reconnectSocket()` on login, logout
and cross-tab updates. The helper reconnects active or interrupted sessions and
leaves intentionally closed sockets alone. Refresh private REST state only for the
newly verified identity.

**Server enforcement.** The replica holding an authenticated socket repeats the full
authorization right after the connection is established and disconnects the socket if the
token, account, role or follows changed while it was connecting. It also disconnects the
socket when its token expires (60 minutes, D7). Both arrive as `io server disconnect`. The
reconnect with an expired token is refused with `unauthorized`, so request login then.

**Current limits.** Forced disconnect finds sockets through the Redis SID set. Redis loss
leaves live sockets untracked, and then only token expiry ends them. Disconnect
cleanup suppresses Redis errors. Forced disconnect propagates Redis failures and may only
partly complete.
A completed database commit remains committed. Record the refresh failure, retry
with bounds and withhold private delivery if current access cannot be established.
For review, recheck eligibility before sensitive delivery. This guarantee is still missing.

### Follow changes and races (proposal)

After addFollow or removeFollow commits a changed relation, use the D17 helper for
all sessions across replicas. On reconnect the database grants the new room or omits
the removed one. Favorites alone never subscribe. If reconnect is delayed, a new
follower can miss an alert. Reload listFollows, then listCatches and getRecord for
still-followed locations. Remove stale views immediately on local unfollow.

A catch can commit between unfollow commit and disconnect. A stale room can still
receive a broadcast, especially on Redis failure or concurrent connects. Already
sent packets cannot be recalled. Reconnect alone cannot enforce immediate revocation.
Before shipping, the follow and auth owners must agree on enforcing current membership
at dispatch, such as checking eligible recipients and targeting verified sessions,
or suppressing delivery during uncertain transitions. Client filtering is only a UI aid.

## Event catalogue

| Event | Status | Sender → receiver | REST operation IDs |
|---|---|---|---|
| system:hello | implemented | Engine → connecting SID | login, logout (session transitions) |
| system:pong | implemented, development only | RQ worker via Engine → supplied SID destination | enqueuePing, getPing |
| role_request:new | implemented | Engine → admins | requestAuthor, listRoleRequests |
| catch:new | proposed | Engine → location:{id} | createCatch, listFollows, listCatches, getRecord |
| report:ready | proposed | RQ worker via Engine → user:{id} | createReport, getReport |

All listed properties are required. No optional or extra fields are permitted.
Each linked Draft 2020-12 schema validates one decoded payload. Business events carry
no private user details, worker metadata, credentials or storage addresses.

### system:hello

[Schema](schemas/system-hello.schema.json) · Each accepted connect receives its own
nonempty Socket.IO namespace sid and a boolean authenticated flag. Guests receive
false and verified users true. The SID is transient, distinct from the Engine.IO ID,
and proves no identity. Replace it on reconnect. Discard it on disconnect. If the
greeting is missing or malformed, leave SID-dependent diagnostics disabled and reconnect.

```json
{"sid":"example-session-id","authenticated":false}
```

### system:pong

[Schema](schemas/system-pong.schema.json) · D15 development diagnostics only.
POST /api/system/ping enqueues a nonce and optional sid. On execution the
[ping task](../../engine/app/tasks/system.py) publishes the result via Redis pub/sub
only for a supplied nonempty destination. The eight lowercase hex characters in pong
match the nonce. worker_pid is a positive integer and worker_host a nonempty string.
The server validates SID syntax only. The destination is a room name, so neither
ownership nor exclusive delivery is verified. Never reuse this pattern for private data.
Keep diagnostics disabled in production. Ignore mismatched nonces. On timeout or SID
change inspect GET /api/system/jobs/{job_id} for this ping only. A completed job
does not prove delivery to a disconnected client. No automatic replay occurs.

```json
{"pong":"a1b2c3d4","worker_pid":7,"worker_host":"example-worker"}
```

### role_request:new

[Schema](schemas/role-request-new.schema.json) · After a reader's requestAuthor
commits a new pending RoleRequest, send only its positive integer id to currently
authorized administrators. Never emit on rollback, duplicate rejection, refusal or
a later approval/rejection. Refresh listRoleRequests filtered by pending on receipt
and after reconnect. If the request has already been decided, trust the current list.
On access denial close the admin view. No applicant profile is needed.

```json
{"id":2}
```

### catch:new

[Schema](schemas/catch-new.schema.json) · Only after createCatch by a reader or
author commits, notify verified current followers of that location, including the
creator if following. No events on failed writes, updateCatch or deletion. catch_id
maps to Catch.id and location_id to Location.id (both 1–2147483647). species has
1–120 characters. weight_kg is 0.001–999.999 in thousandths and length_cm is
0.1–99999.9 in tenths. caught_on is a calendar date. No fisher identity is needed.
Refresh listCatches and getRecord on receipt or reconnect after checking listFollows.
Do not call owner-only getCatch for another person's catch. If the location is gone,
remove the stale entry and refresh follows.

```json
{"catch_id":5,"location_id":3,"species":"carp","weight_kg":2.125,"length_cm":45.5,"caught_on":"2026-09-30"}
```

### report:ready

[Schema](schemas/report-ready.schema.json) · After createReport returns 202, the
worker may notify only when the PDF and completion state are available. Resolve the
requesting admin from trusted job ownership and verify current privileges. Use the
private user room for that account, including its other authorized sessions.

**Open issue for the report and realtime owners.** Architecture §3.6 and this
proposal limit delivery to the requesting admin. The [handler comment](../../engine/app/realtime.py)
lists the shared admins room. Resolve the audience before implementing the event.
Keep the current proposal and enforce ownership on every REST download.

Send only job_id, a 1–64 character string of ASCII letters, digits or hyphens.
Never send the file, URL, storage path or token.

```json
{"job_id":"6a518a4f-008a-44b2-af02-ce010d165896"}
```

Match a known job and call getReport with fresh Bearer authentication. Independently
verify admin role and ownership on every GET. Resume pending GETs after reconnect
even without an event. Save the 200 PDF, respect Retry-After on 202 for up to two
minutes, then offer manual status checks. Stop on 401/403, unknown job (404),
lost or expired file (410) or failed generation (500). Retry temporary 503 with bounds.
No ready event on failure. Retention of five minutes and handling ephemeral disk loss
remain proposals. The HTTP wrapper still needs binary support.

## Delivery and review

Treat events as transient hints. Redis pub/sub provides no offline inbox here.
There is no application acknowledgement, replay or exactly-once contract. If publish
fails after commit, keep the write and recover through REST. Do not repeat a mutation
just to obtain an alert. Reject malformed payloads, coalesce duplicate refreshes by
request id, catch_id or job_id, and discard late results from a previous identity.
After reconnection install no duplicate listeners. Fetch authorized REST snapshots,
including subsequent pages as needed, and refresh again if events arrived during
the fetch. REST state wins over stale or reordered messages.

Open decisions include strict auth input, revocation failure
handling, follow transition ordering, creator self-notifications, payload projections,
report routing and retention, and retry limits. Review with auth, location, report
and client owners before implementing. When changing an event, review the catalogue
row and linked schema together. Test valid and invalid payloads, denied recipients
and reconnection. Follow the [contract review procedure](README.md#changing-a-contract)
and [validation instructions](README.md#run-the-checks).
