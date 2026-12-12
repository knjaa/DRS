# CLAUDE.md

Guidance for AI coding agents (Claude Code and similar) working in this repository. Humans:
see [CONTRIBUTING.md](CONTRIBUTING.md) for the same rules in more detail.

## Project

DRS 2026/27 course project: a fishing location and catch sharing platform. The source of truth
for requirements, data ownership and decisions is [docs/architecture.md](docs/architecture.md)
(requirement map in §5, decisions D1–D20 in §6, pending work order in §8). Read the relevant
section before changing behaviour.

## Architecture (do not change without an explicit request)

| Component | Path | Tech |
|---|---|---|
| Client | `client/` | React 18 + Vite, **JavaScript** (no TypeScript), `socket.io-client`; nginx in Docker, Vercel later |
| Engine | `engine/app/` | Python 3.12, Flask, Flask-SQLAlchemy, Flask-JWT-Extended, Flask-SocketIO (threading mode, gunicorn gthread) |
| Worker | `engine/worker.py`, `engine/app/tasks/` | **RQ** (not Celery), same image as the Engine |
| Database | — | PostgreSQL 16 via SQLAlchemy (SQLite is forbidden by the spec) |
| Cache / queue / pub-sub | — | Redis 7 |
| Dev mail | — | Mailpit |

Hard boundaries:

- The Client talks **only** to the Engine (`/api/*` REST via `src/api/http.js`, Socket.IO via
  `src/api/socket.js`). Never call the DB, Redis or the weather API from the browser.
- Only the Engine touches PostgreSQL, Redis and Open-Meteo. Slow work (e-mail, PDF, scoring)
  is enqueued to RQ and run by the worker; HTTP handlers return immediately.
- Engine replicas are stateless: cross-request state lives in PostgreSQL or Redis only.
- Every Redis key name and TTL is defined in `engine/app/services/cache.py`.
- SQLAlchemy models in `engine/app/models/` define the schema; Alembic revisions in
  `engine/migrations/versions/` apply it (decision D11). Changing a model is a schema change:
  only when the task asks for it, and always together with a reviewed revision
  (`flask --app wsgi db migrate -m "..."`). Never call `db.create_all()` in application code,
  never edit an already-merged revision, and never drop, reset or stamp a database without
  verification (`flask --app wsgi schema diff`) and the user's explicit approval.
- Configuration comes from environment variables through `engine/app/config.py`
  (`load_config`, `APP_ENV` = development/testing/production, decision D16). Add new settings
  there and to `.env.example`; validate anything security-relevant for production. Never
  hard-code or commit secrets or `.env` files, and never log secret values or connection URLs.
- Authorise from the database, never from JWT claims. Protect REST endpoints with
  `auth_required`, `roles_required(Role.X)` and `require_owner(row.author_id)` from
  `app/api/authorization.py` (examples in docs/architecture.md §3.10), not plain
  `jwt_required()`; failures follow the `Error` schema in docs/api/openapi.yaml. Socket.IO
  connections are authenticated in `app/services/auth.py`; code that logs a user out,
  deletes a user or changes a role must call `realtime.disconnect_user_sockets(user_id)` after
  committing (docs/architecture.md §3.8).
- Render deployment (docs/deployment-render.md, D18): `engine/deploy/render-start.sh` migrates,
  then supervises gunicorn and the RQ worker in one container. Keep it working when changing
  entry points, and keep Redis clients bounded (`extensions.redis_from_url`; Key Value Free
  allows 50 connections, the Redis Cloud fallback 30). The Key Value instance is not in
  `render.yaml`; do not add one.
- Images go through `app/services/storage.py` (`get_storage()`: local or Cloudinary) and e-mail
  through `app/tasks/email.py` in the worker (SMTP or Brevo); both selected by environment
  (D19). Never put credentials in job arguments, and never accept URLs or client-chosen names
  as upload sources.
- `/api/system/*` is diagnostics only (D15): disabled by default in production. Do not build
  product features on it.

## Commands

Client (run in `client/`):

```
npm ci
npm run lint          # ESLint 10 flat config + react-hooks, --max-warnings=0
npm run format:check  # Prettier (npm run format to write)
npm run test          # Vitest single run (test:watch for watch mode)
npm run build         # production build
```

Engine (run in `engine/`, Python 3.12 virtualenv):

```
pip install -r requirements-dev.txt
ruff check .          # config in engine/pyproject.toml
ruff format --check .
pytest -q             # needs TEST_DATABASE_URL (below)
flask --app wsgi schema upgrade             # apply migrations (needs DATABASE_URL)
flask --app wsgi db migrate -m "<change>"   # new revision after a model change; review it
flask --app wsgi schema diff                # database vs models; exit 1 on drift
```

Full stack: `docker compose up -d --build`, then `./scripts/smoke.ps1` (PowerShell) must print
`SMOKE TEST PASSED`.

## Coding standards

- Formatting is owned by Prettier (client: no semicolons, single quotes, width 100) and Ruff
  format (engine: width 100, double quotes). Run the formatter; don't hand-format.
- Fix lint findings in the code. Do not disable rules, add blanket `eslint-disable`/`noqa`,
  or loosen configs to make a check pass. A justified, line-scoped suppression must state why.
- Keep changes minimal and on-task: no drive-by refactors, renames or dependency upgrades.
- Match existing patterns: one blueprint module per resource in `app/api/`, RQ jobs in
  `app/tasks/` enqueued via `services/jobs.get_queue()`, Socket.IO rooms named in
  `app/realtime.py`.
- Python: type hints on public functions; Python 3.12 syntax. JS: function components and hooks.

## Testing requirements

- Any behaviour change ships with tests; bug fixes include a regression test.
- Client tests: Vitest + React Testing Library (`src/**/*.test.{js,jsx}`), mocking at the
  `src/api/*` boundary. Query by role/label/text the user sees.
- Engine tests: pytest in `engine/tests/` against a disposable PostgreSQL test database
  (`docker compose -f docker-compose.test.yml up -d --wait`, then
  `TEST_DATABASE_URL=postgresql+psycopg://drs_test:drs_test@127.0.0.1:55432/drs_test`; or run
  everything with `docker compose -f docker-compose.test.yml run --rm --build tests`). SQLite is
  rejected everywhere, tests included. `APP_ENV=testing` uses only `TEST_DATABASE_URL`, never
  `DATABASE_URL`. The `app`/`make_app`/`migration_app` fixtures in `tests/conftest.py` start
  every database test on an empty schema and drop it afterwards; `tests/database.py` refuses
  anything but a local database named `*_test`. Never weaken those checks or point tests at
  another database. Redis stays `fakeredis`; HTTP is monkeypatched; no network.
- Never skip, delete or weaken existing tests to get a green build.
- Before reporting work as done, run the relevant commands above and report their real
  output. Do not claim a check passed unless you ran it.

## CI and repository rules

- `.github/workflows/ci.yml` jobs `frontend` / `backend` / `integration` with display names
  **Frontend**, **Backend**, **Docker Integration** are required status checks on `main`.
  Never rename them; add steps inside the existing jobs instead.
- `main` is protected. Work on a branch; commits follow Conventional Commits
  (`feat:`, `fix:`, `chore:`, `docs:`, `ci:`, `test:`, `refactor:`).
- Dependencies: client changes must update `package-lock.json` via npm; engine dependencies are
  pinned exactly in `requirements.txt` / `requirements-dev.txt`.

## Repository hygiene (permanent rules)

- Keep the repository clean and production-ready: `main` must always be buildable, tested and
  free of leftovers.
- Commit only what the project needs: source code, tests, configuration, lockfiles and relevant
  documentation.
- Exclude generated, temporary, personal and machine-specific files (build output, caches,
  coverage, logs, virtualenvs, `node_modules`, `.vercel`, IDE settings,
  `.claude/settings.local.json`) with precise `.gitignore` rules. Avoid broad patterns that
  could hide source files, and remember `.gitignore` does not untrack files already committed.
- Never commit secrets or credentials. Real values belong in local `.env` files; only the
  sanitised `.env.example` is committed. Keep `.dockerignore` files excluding `.env*` as well.
- Never run destructive Docker, database, filesystem or Git operations without explicit
  approval from the user, for example `docker compose down -v`, `docker volume rm`,
  `docker system prune`, dropping tables, `rm -rf` outside generated folders, `git clean`,
  `git reset --hard` or force-pushing.
- Before proposing a commit, inspect `git status` (including untracked files) and the full
  `git diff`, and confirm that each file belongs in the change.
- Preserve the existing CI checks and branch-protection compatibility (see the CI section above).
- Never commit, push or merge automatically. The user performs these operations.

## Agent instructions

- Do not commit, push, merge, open PRs or change repository settings unless the user asks.
- Do not migrate the client to TypeScript, replace RQ with Celery, or change the database
  models or business logic unless that is the explicit task.
- Do not configure production deployment (Vercel, Render, etc.) unless asked.
- Preserve compatibility with Windows development (PowerShell), Linux CI, Docker and Vercel:
  use forward-slash paths in code, LF line endings (CRLF only for `*.ps1`), and no
  shell-specific syntax in `package.json` scripts.
- When a requirement's status changes, update the status column in docs/architecture.md §5.
- Ask before destructive operations (dropping volumes, deleting data, force-pushing).
