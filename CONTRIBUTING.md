# Contributing to DRS 2026/27

This guide covers the day-to-day workflow: branches, local checks, tests and commit messages.
Architecture and requirement ownership live in [docs/architecture.md](docs/architecture.md);
setup and running the stack are in the [README](README.md).

## Prerequisites

- Docker Desktop (Compose v2) for the full stack and the smoke test
- Node.js 22 (22.13 or newer 22.x; `client/.nvmrc` and `engines` in `client/package.json`) for
  `client/`. Other major versions are not supported and make npm print an EBADENGINE warning.
- Python 3.12 for `engine/` (CI and the Docker image use 3.12; match it locally)
- Examples use PowerShell from the repository root unless noted. Use PowerShell 7.5+
  (`pwsh`) for cloud smoke and its offline suite. The local stack smoke also supports
  Windows PowerShell 5.1. Use equivalent shell syntax on Linux/macOS.

## Branches and pull requests

1. Start with a clean working tree. Preserve any local work before switching branches.
   Update protected `main` and create a focused `feat/<topic>`, `fix/<topic>`,
   `chore/<topic>`, `docs/<topic>` or `ci/<topic>` branch. Here is a location search example.

   ```powershell
   git status -sb
   git switch main
   git pull --ff-only origin main
   git switch -c feat/location-search
   ```

   Stop if the update cannot fast-forward. Resolve the divergence with the team.
2. Find the [requirement](docs/architecture.md#5-requirement--component-map), then read the
   [REST operation](docs/api/README.md#using-a-rest-operation) and any related
   [Socket.IO events](docs/api/websocket.md#event-catalogue). Agree on proposed or breaking
   changes with the frontend, backend and contract owners before depending on them.
3. Implement one concern within the [architecture](docs/architecture.md). Add success and
   failure tests, update affected contracts and documentation, then run the applicable
   [local checks](#local-checks) before pushing.
4. Stage only intended files. Inspect `git status -sb`, `git diff --cached` and
   `git diff --cached --check`. Use [Conventional Commits](#commit-messages) and push
   the feature branch with `git push -u origin HEAD`.
5. Open a PR against `main` using the [repository template](.github/pull_request_template.md).
   Explain what changed and why, link the requirement or task, and cover API/event impact,
   migrations, security, tests and results, limitations, deployment and verification.
   Mark inapplicable items and distinguish local evidence from production results.
6. Request review from the affected owners, address feedback and obtain the applicable
   approvals and all three required checks on the final revision. Merge through the PR.
7. After merge, check the CI run for the **new main SHA** and confirm both automatic
   deployments with the infrastructure owner. For production verification, follow the
   [manual smoke runbook](docs/cloud-smoke.md#run-after-deployment) and record the
   [result](docs/cloud-smoke.md#record-the-result) in the PR or linked task.

### Who reviews what

| Role | Responsibility |
|---|---|
| Feature implementer | Own the change, regression coverage, PR evidence and verification follow-up. |
| Frontend developer | Check request encoding, session state, error handling and event recovery in the shared clients. |
| Backend developer | Verify input, database roles, ownership, migrations, response bodies and event audiences. |
| Contract maintainer | Keep operation IDs, event schemas, examples, negative tests and status labels consistent. |
| PR reviewer | Check boundaries, compatibility, test evidence, security and rollout risks before approval. |
| Infrastructure owner | Confirm provider access, deployed revisions and rollout timing. Coordinate smoke runs and incident handling. |

### Required CI checks

[DRS CI](.github/workflows/ci.yml) runs on PRs targeting `main`, pushes to `main` and
manual dispatch. Keep these job IDs and display names unchanged.

| Required check | Validation |
|---|---|
| Frontend (`frontend`) | Clean npm install, ESLint, Prettier, Vitest and Vite production build. |
| Backend (`backend`) | Ruff lint and format, pytest against PostgreSQL, then Ruff and both contract suites from the repository root. |
| Docker Integration (`integration`) | After both jobs pass, validate Compose, build and start the stack, run the local smoke, repeat migrations and check schema drift. |

[Production smoke](.github/workflows/cloud-smoke.yml) is a separate manual check after
deployment. It is outside the three required checks.

## Local checks

### Client (`client/`)

```powershell
cd client
npm ci                 # install exactly what package-lock.json pins
npm run lint           # ESLint (fails on any warning)
npm run format:check   # Prettier, read-only
npm run test           # Vitest, single non-interactive run
npm run build          # production build (what Docker and Vercel run)
```

`npm run format` rewrites files with Prettier; `npm run test:watch` re-runs tests on save;
`npm run dev` starts the Vite dev server.

### Engine (`engine/`)

```powershell
cd engine
python -m venv .venv
.\.venv\Scripts\Activate.ps1      # Linux/macOS: source .venv/bin/activate
pip install -r requirements-dev.txt
ruff check .                      # lint (add --fix for safe automatic fixes)
ruff format --check .             # formatting, read-only (drop --check to apply)
cd ..                             # keep the virtual environment active
```

#### Backend tests (PostgreSQL)

The tests run against PostgreSQL, never SQLite (the specification forbids it). They use a
disposable test database from `docker-compose.test.yml` (project `drs-test`, port `55432` on
localhost, data in memory), separate from the development stack and its `drs` database.
`APP_ENV=testing` selects the database **only** from `TEST_DATABASE_URL`.
The safety check also reads `DATABASE_URL` to reject the same database.

```powershell
# from the repository root: start the test database (once per session)
docker compose -f docker-compose.test.yml up -d --wait

cd engine
$env:TEST_DATABASE_URL = "postgresql+psycopg://drs_test:drs_test@127.0.0.1:55432/drs_test"
# Linux/macOS: export TEST_DATABASE_URL=postgresql+psycopg://drs_test:drs_test@127.0.0.1:55432/drs_test
pytest -q

# return to the repository root before stopping the disposable database
cd ..
docker compose -f docker-compose.test.yml down
```

Without a local Python 3.12, run Ruff and the tests in the Engine image against the same test
database (it mounts the current `engine/` sources read-only):

```powershell
docker compose -f docker-compose.test.yml run --rm --build tests
```

The fixtures drop and recreate the test database's `public` schema around every database test.
Before that, `tests/database.py` refuses any database that is not PostgreSQL on localhost with a
name ending in `_test`, that is the database `DATABASE_URL` points at, or whose server reports a
different name. Without `TEST_DATABASE_URL` the database tests fail with instructions (they are
never skipped). `TEST_DB_PORT` changes the host port if 55432 is taken. Redis stays faked
(`fakeredis`) in unit tests.

### Database migrations (`engine/`)

The schema lives in Alembic revisions under `engine/migrations/versions/` (decision D11).
Run these commands from `engine/` with its virtual environment active and the
[local development database](README.md#local-development-hot-reload) configured.

```powershell
flask --app wsgi schema upgrade              # apply all migrations; safe to repeat
flask --app wsgi db migrate -m "add X to Y"  # after changing a model: generate a revision
flask --app wsgi schema diff                 # compare the database with the models
```

Always read a generated revision before committing it (enum types, constraints, data
migrations) and commit it in the same PR as the model change. Never edit a revision that is
already on `main`; add a new one. Databases created before migrations existed are adopted by
the documented, explicit procedure in docs/architecture.md §3.9, never automatically.

### Contract and offline checks

Run the [REST and Socket.IO checks](docs/api/README.md#run-the-checks) separately from
Engine pytest. They validate examples, schemas and selected real handlers with controlled
dependencies. The Compose backend test runner covers only `engine/`.

For the offline cloud regressions, use a full Git checkout with `origin/main` and its parent.
The script uses simulated responses and does not contact production.

```powershell
pwsh -NoProfile -File scripts/tests/cloud-smoke.Tests.ps1
```

### Full stack

Follow the [local setup](README.md#run-everything-with-docker) to configure the development
`.env` on first use. Run the following commands from the repository root.

```powershell
docker compose config --quiet
docker compose up -d --build
.\scripts\smoke.ps1           # expect: SMOKE TEST PASSED
docker compose run --rm migrate
docker compose run --rm migrate flask --app wsgi schema diff
docker compose down
```

The `migrate` service applies migrations before `engine` and `worker` start. Run the smoke
test whenever you touch Docker files, `docker-compose.yml`, migrations, Engine start-up, the
queue or Socket.IO wiring.

## Code standards

- **Formatting is automated**: Prettier (client) and Ruff format (engine). Don't hand-format or
  argue style in review; `.editorconfig` keeps editors consistent (LF, UTF-8, final newline).
- **Linting**: ESLint with React Hooks rules (client) and Ruff (engine; rule set in
  `engine/pyproject.toml`). Fix the code rather than disabling a rule. If a suppression is truly
  needed, scope it to one line and give the reason (`# noqa: E402  (load .env first)`).
- **JavaScript, not TypeScript**, in the client. Python 3.12 syntax in the engine.
- **Architecture boundaries** (see docs/architecture.md): the Client calls only the Engine;
  only the Engine touches PostgreSQL, Redis and the weather API; slow work (e-mail, PDF,
  scoring) goes to the RQ worker; every Redis key/TTL is defined in `app/services/cache.py`.
- **Configuration** comes from environment variables. Never commit `.env` or secrets; add new
  settings to `.env.example` with a safe placeholder.

## Testing

- Every bug fix gets a test that fails without the fix; every feature gets tests for its main
  path and its failure path.
- **Client**: Vitest + React Testing Library in `src/**/*.test.{js,jsx}`. Test behaviour the
  user sees (roles, labels, text), not implementation details. Mock the Engine at the
  `src/api/http.js` / `src/api/socket.js` boundary.
- **Engine**: pytest in `engine/tests/`. Use `fakeredis` and monkeypatch outbound HTTP.
  Keep unit tests independent of live services. Database integration tests use only the
  disposable PostgreSQL instance above.
- **Smoke coverage**: the local stack exercises a diagnostic RQ job and Socket.IO delivery.
  The read-only production workflow checks deployed revisions, readiness and public
  interfaces. It verifies worker registration only.
- Never skip, delete or weaken a test just to make CI green.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <imperative summary, max ~72 chars>

<optional body: what and why, wrapped at ~100 chars>
```

Types: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `ci`, `build`, `perf`. Useful
scopes: `client`, `engine`, `worker`, `docker`, `deps`. Examples:

```
feat(engine): add login endpoint with Redis lockout
fix(client): keep ping button disabled until the socket connects
chore(deps): bump vitest to 4.1.12
```

## Dependencies

- Client: add with `npm install <pkg>` (or `--save-dev`) so `package-lock.json` is updated, and
  commit both files together. CI uses `npm ci` and fails if they disagree.
- Engine: pin exact versions in `requirements.txt` (runtime) or `requirements-dev.txt`
  (tooling/tests only).
- Dependabot opens weekly update PRs for npm, pip and GitHub Actions; review them like any PR.
