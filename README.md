# Virallens

## Phase 0 status

The monorepo, Docker Compose services, strict TypeScript configuration, environment validation, migrations, RLS policies, and real-Postgres cross-user isolation tests are implemented in this phase.

Run:

```bash
cp .env.example .env
npm install
docker compose up --build
```

Local Docker verification requires Docker Desktop or Docker Engine to be installed and available on `PATH`.

## Phase 0 verification

- `lint`: passed locally.
- `typecheck`: passed locally.
- `format:check`: passed locally.
- Real-Postgres RLS tests: implemented, but not runnable locally because PostgreSQL/Docker was not available on `PATH` during the gate.
