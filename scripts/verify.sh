#!/usr/bin/env bash
set -euo pipefail

export INGESTION_SCHEDULER_ENABLED=false
pnpm --dir apps/api exec tsc --noEmit --incremental false
pnpm --dir apps/api test --runInBand
pnpm --dir apps/api test:e2e --runInBand
pnpm --dir apps/api build
pnpm --dir apps/api smoke:categories
pnpm --dir apps/api smoke:briefs
pnpm --dir apps/api smoke:worker
pnpm --dir apps/web test
pnpm --dir apps/web lint
pnpm --dir apps/web build
node --test scripts/check-dist.test.mjs scripts/publish.test.mjs
