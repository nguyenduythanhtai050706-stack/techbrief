# TechBrief

TechBrief is a zero-cost technology news briefing platform.

It collects trusted technology updates, groups related stories,
and presents a source-linked daily brief readable in 1–3 minutes.

## Current status

TechBrief MVP is complete and runs locally. The current version includes an
image-aware feed, EN/VI labels, theme controls, responsive layout, PostgreSQL
persistence, RSS/Atom ingestion, cross-source deduplication, and
scheduled ingestion.

In production, the web app reads verified static JSON from Cloudflare Pages.
The NestJS worker runs on GitHub Actions, so serving the feed requires
no always-on API server. The [deployment workflow](.github/workflows/deploy-free.yml)
checks for a refresh every four hours. Both `DEPLOY_ENABLED` and
`SCHEDULE_ENABLED` must be `true` for scheduled runs. See the
[deployment and recovery guide](DEPLOYMENT.md) for account setup, data
import, quotas, backups and rollback.

## Tech stack

TechBrief uses TypeScript, Node.js and pnpm across both environments.

| Component | Local development | Production |
| --- | --- | --- |
| Frontend | React with the Vite dev server | React built with Vite and hosted on Cloudflare Pages |
| Feed data | NestJS HTTP API | Static JSON served by Cloudflare Pages |
| RSS/Atom ingestion | NestJS scheduler | NestJS worker on GitHub Actions |
| Database | PostgreSQL via Docker Compose | Neon PostgreSQL |

The production worker uses Gemini 3.5 Flash-Lite to generate English and
Vietnamese article summaries before publishing the feed.

## Local infrastructure

TechBrief uses PostgreSQL for local development.

1. Copy the environment template:

   ```powershell
   Copy-Item .env.example .env
   ```

2. Start the services:

   ```powershell
   docker compose up -d
   ```

3. Verify their status:

   ```powershell
   docker compose ps
   ```

4. Stop the services:

   ```powershell
   docker compose down
   ```

## Run the MVP locally

Start PostgreSQL first:

```powershell
docker compose up -d
```

In one terminal, migrate the database and start the API:

```powershell
pnpm --dir apps/api db:migrate
pnpm --dir apps/api start:dev
```

In another terminal, start the web app:

```powershell
pnpm --dir apps/web dev
```

Open the Vite URL shown in the terminal, usually `http://localhost:5173`.
The API is available at `http://localhost:3000`.

Stop the local infrastructure when finished:

```powershell
docker compose down
```

## Completion boundary

The MVP is considered complete when the application can be started locally,
read articles from PostgreSQL through the API, ingest
registered RSS/Atom sources, and render the feed in the web app. The current
database may contain fixture content until real sources are registered.

## API development

The API runs from `apps/api`. Nest loads `apps/api/.env` or environment
variables. Compose reads the root `.env`. When overriding the default
local database settings, keep both environments in sync. Install
dependencies and start the API in development mode:

```powershell
pnpm --dir apps/api install
pnpm --dir apps/api db:migrate
pnpm --dir apps/api start:dev
```

The migration is safe to run repeatedly. It creates the PostgreSQL `sources`,
`articles`, and `article_sources` tables. Ingestion persists normalized previews
and retains provenance without overwriting the first-seen article metadata.

Available endpoints:

- `GET /health` checks PostgreSQL with SELECT 1. It returns HTTP 200 when the
  database responds and HTTP 503 otherwise. The response now contains only
  the status and postgres fields. The redis field has been removed.
- `GET /sources` returns sources ordered by newest first.
- `POST /sources` accepts `{ "name": "...", "url": "https://..." }`.
  Duplicate URLs return `409 Conflict`.
- `POST /ingestion/run` reads all registered RSS 2.0 or Atom sources and
  persists normalized previews. Each successful source includes
  `insertedItems` and `duplicateItems`; a persistence failure is isolated to
  that source with error code `PERSIST_FAILED`.
- `GET /articles` returns persisted articles newest first. It defaults to
  `page=1` and `limit=20`; `limit` is at most `100`. Optional `sourceId`,
  `from`, and `to` filters are supported. Each article includes all reporting
  sources. Results expose `nextCursor: null` as a future pagination seam.
- `GET /articles/:id` returns one persisted article with full source provenance,
  or `404` when it does not exist.

Article reads query PostgreSQL directly.

## Database and AI limits

Run `pnpm --dir apps/api db:migrate` before using the worker, including
after upgrading an existing database. Migration 009 adds persistent usage
counters and a release status row. Reapplying it preserves both.

Local commands use `POSTGRES_*`. With `NODE_ENV=production`, both migration
and ingestion require a direct Neon `DATABASE_URL` with
[`sslmode=verify-full`](https://neon.com/docs/connect/connect-securely).
Keep this URL and `GEMINI_API_KEY` in GitHub Secrets. Use a dedicated
Free Tier project without billing. Never use a `VITE_` prefix for secrets.

For summaries, set `GEMINI_API_KEY` and three positive integer limits in
`apps/api/.env` locally or in the worker environment. Check your project's
[active Gemini limits](https://ai.google.dev/gemini-api/docs/rate-limits)
before choosing these values.

| Variable | Controls |
| --- | --- |
| `GEMINI_RPM` | Requests per minute, spaced evenly in the running process |
| `GEMINI_TPM` | Input tokens per minute, conservatively estimated using UTF-8 request bytes over the last 60 seconds |
| `GEMINI_RPD` | Daily requests stored in PostgreSQL, reset at midnight Pacific time |

Missing or invalid limits disable AI, including locally. RSS stays available.
Production uses `gemini-3.5-flash-lite`. Each batch handles at most ten
articles. Each request, including a length repair, consumes a daily slot
before it is sent. Failed attempts keep their slots. A 429 stops the batch.
Minute limits are process-local. Run one worker at a time and avoid
back-to-back restarts or sharing its project with other apps.

The worker stops before ingestion if a release is pending, database size
reaches 800 MB, or 200 starts have been reserved for the UTC month.
Manual runs count too. These application limits do not measure provider
egress or total project storage. Check the [Neon dashboard](https://console.neon.tech/)
for actual usage.

## Run a single ingestion

After migrating PostgreSQL, run the worker from the repository root.
It writes to the configured database and can use Gemini quota when a key
is configured. It starts no HTTP listener or internal cron job.

```powershell
pnpm --dir apps/api build
pnpm --dir apps/api worker refresh
```

The worker exits with a failure code if no feed supplies usable items or
any source fails to persist. A failed feed can be skipped when another
feed returns items. To exercise two runs against a temporary in-memory
database with a local RSS fixture and Gemini disabled, run
`pnpm --dir apps/api smoke:worker`.

To export public JSON locally, set `SNAPSHOT_DIR` to a new directory
under an existing parent, outside the repository. Run
`pnpm --dir apps/api worker bootstrap` with no Pages origin for a first
local export. For subsequent exports set `PAGES_ORIGIN` to the HTTPS
project origin on pages.dev and use a fresh directory. `refresh` ingests
feeds and reuses verified blocks. `rebuild` skips ingestion and reads
every block from PostgreSQL. Both require a valid previous index.
Production bootstrap requires the deploy job to confirm an empty project.

For isolated browser tests, set `WORKER_FIXTURE_DIR` to a new absolute
path before running `smoke:worker` to retain its 49 sample articles.
Never publish this test directory.

`pnpm --dir apps/web dev` keeps the local HTTP API. A production build
reads only static JSON. To preview it locally, run
`pnpm --dir apps/web build`, copy your snapshot directory to
`apps/web/dist/data` (so it contains `index.json` and `blocks/`), then run
`pnpm --dir apps/web preview`. Use localhost or HTTPS for Web Crypto.
Each new build clears the previous data directory.

## Local HTTP scheduler

Scheduled ingestion is enabled by default and shares the same ingestion service
as `POST /ingestion/run`:

```dotenv
INGESTION_SCHEDULER_ENABLED=true
INGESTION_CRON=0 * * * *
```

Set `INGESTION_SCHEDULER_ENABLED=false` to disable only scheduled execution.
The overlap guard is in-memory, so it prevents overlapping runs within one API
process only; a multi-process deployment needs a later distributed lock.

Safe persistence verification:

```powershell
docker compose up -d
pnpm --dir apps/api db:migrate
pnpm --dir apps/api smoke:persistence
```

Quick verification:

```powershell
Invoke-RestMethod http://localhost:3000/health
$body = @{ name = 'TechBrief Demo'; url = 'https://example.com/feed.xml' } | ConvertTo-Json
Invoke-RestMethod http://localhost:3000/sources -Method Post -ContentType 'application/json' -Body $body
Invoke-RestMethod http://localhost:3000/ingestion/run -Method Post
Invoke-RestMethod http://localhost:3000/sources
Invoke-RestMethod 'http://localhost:3000/articles?page=1&limit=20'
Invoke-RestMethod 'http://localhost:3000/articles?sourceId=1&from=2026-08-01T00:00:00.000Z'
Invoke-RestMethod 'http://localhost:3000/articles/1'
```

## Development note

AI tools were used as a pair-programming assistant for scaffolding,
debugging, and documentation. The architecture, implementation,
testing, and final review were completed and verified by the author.
