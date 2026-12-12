## Summary

<!-- What does this PR change and why? Link the requirement (R#) from docs/architecture.md §5 or the issue. -->

## Type of change

- [ ] Feature (`feat`)
- [ ] Bug fix (`fix`)
- [ ] Refactor / code quality (`refactor`, `chore`)
- [ ] Documentation (`docs`)
- [ ] CI / build (`ci`, `build`)
- [ ] Tests only (`test`)

## How was it tested?

<!-- Commands you ran and their result, plus any manual checks (browser, Mailpit, smoke test). -->

- [ ] `client`: `npm run lint`, `npm run format:check`, `npm run test`, `npm run build`
- [ ] `engine`: `ruff check .`, `ruff format --check .`, `pytest -q` (PostgreSQL test database, see CONTRIBUTING.md)
- [ ] `docker compose up -d --build` + `./scripts/smoke.ps1` (if Docker, compose or engine startup changed)

## Checklist

- [ ] New behaviour is covered by tests; no tests or lint rules were disabled to make CI pass
- [ ] Architecture boundaries respected (Client talks only to the Engine; slow work goes to the RQ worker)
- [ ] `docs/architecture.md` / README updated if behaviour, configuration or a requirement status changed
- [ ] No secrets, `.env` files or generated files (`dist/`, `node_modules/`, `__pycache__/`) committed
- [ ] Lockfile updated together with `package.json` (if client dependencies changed)
