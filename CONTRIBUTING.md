# Contributing to DRS 2026/27

This guide covers the day-to-day workflow: branches, local checks, tests and commit messages.
Architecture and requirement ownership live in [docs/architecture.md](docs/architecture.md);
setup and running the stack are in the [README](README.md).

## Prerequisites

- Docker Desktop (Compose v2) for the full stack and the smoke test
- Node.js 22 (22.13 or newer 22.x; `client/.nvmrc` and `engines` in `client/package.json`) for
  `client/`. Other major versions are not supported and make npm print an EBADENGINE warning.
- Python 3.12 for `engine/` (CI and the Docker image use 3.12; match it locally)
- PowerShell (Windows) or any POSIX shell; commands below work in both unless noted

## Branches and pull requests

`main` is protected: every change goes through a pull request and must pass the three required
CI checks **Frontend**, **Backend** and **Docker Integration**.

1. Branch from an up-to-date `main`: `feat/<topic>`, `fix/<topic>`, `chore/<topic>`, `docs/<topic>`
   or `ci/<topic>`.
2. Keep each PR focused on one concern; fill in the pull request template.
3. Run the local checks below before pushing. CI runs exactly the same commands.
4. Do not rename CI jobs or their display names: they are required status checks.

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
pytest -q
```

Without a local Python 3.12 you can run the same checks in the Engine image (it runs as a
non-root user that cannot write cache directories, hence the no-cache flags):

```powershell
docker compose build engine
docker compose run --rm --no-deps engine sh -c "ruff check --no-cache . && ruff format --no-cache --check . && pytest -q -p no:cacheprovider"
```

### Database migrations (`engine/`)

The schema lives in Alembic revisions under `engine/migrations/versions/` (decision D11).

```powershell
flask --app wsgi schema upgrade              # apply all migrations; safe to repeat
flask --app wsgi db migrate -m "add X to Y"  # after changing a model: generate a revision
flask --app wsgi schema diff                 # compare the database with the models
```

Always read a generated revision before committing it (enum types, constraints, data
migrations) and commit it in the same PR as the model change. Never edit a revision that is
already on `main`; add a new one. Databases created before migrations existed are adopted by
the documented, explicit procedure in docs/architecture.md §3.9, never automatically.

### Full stack

```powershell
Copy-Item .env.example .env   # first time only
docker compose up -d --build
.\scripts\smoke.ps1           # expect: SMOKE TEST PASSED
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
- **Engine**: pytest in `engine/tests/`. Use `fakeredis` for Redis and monkeypatch outbound
  HTTP; unit tests must not need a running database, Redis or network.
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
