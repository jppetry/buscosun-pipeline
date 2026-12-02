# buscosun-pipeline

GitHub Actions workflows that build buscosun data and upload it to the Cloudflare R2 bucket `buscosun-data`.

## Configuration

Local:

1. Copy the template: `cp .env.example .env`
2. Fill in the values in `.env` (see the comments in `.env.example`).
3. Never commit `.env` — it is ignored via `.gitignore`.

GitHub Actions — set under **Settings → Secrets and variables → Actions**:

- **Secrets:** `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`
- **Variables:** `R2_BUCKET`, `R2_PUBLIC_BASE`

## Layout

- `lib/r2.mjs` — SigV4 client (put/get/head/delete, retry, parallel), no dependencies
- `lib/manifest.mjs` — per-product manifest `_pipeline/manifest/<p>.json`, tree hashing, diff
- `lib/cachePolicy.mjs` — Content-Type / Cache-Control per path (`products/<p>.json` → `immutable`)
- `lib/oldline.mjs` — anonymous, read-only sparse fetch of buscosun-data at a fixed SHA
- `bin/publish.mjs` — data → pointers → manifest → deletes of the previous run; skips unchanged files
- `bin/seed.mjs`, `bin/bootstrap.mjs` — seed stage 1 / stage 2; `bin/materialize.mjs`; `bin/drop.mjs` (`_dry/`, `_test/` only)
- `bin/compare.mjs` — R2 (via CDN) ↔ old line; writes `_status/compare.json`. Daily 06:05 `--full` (compare.yml): a path
  no product owns is an error of its own (`unowned`, annotation per directory). `lib/relabel.mjs`: INCA slots the old
  line relabelled (also chains, proven against R2's previous slot) are explained
- `bin/point-watch.mjs`, `lib/pointwatch.mjs` — hourly :20 (point-watchdog.yml): red when R2 `point/index.json` is older
  than 120 min, a tier is behind the old line at two consecutive checks, or one point job failed in its last two
  scheduled runs; `_status/point-watch.json`. With `--catch-up` (the workflow, unless `POINT_CATCHUP=0`): a failed or
  timed-out t1/t2/t3 is dispatched once more, at most one per check, not after 429/503
- `lib/ledger.mjs`, `bin/point-ledger.mjs` — hourly (ledger.yml) source holdings of every point run and tier of both
  lines in `_pipeline/ledger/point.json` (the producers prune t1 after 9 h); `_status/point-sources.json` = last 24 h,
  red when R2 lost source files. `ledger/point-recorded.json` = holdings measured before the ledger existed
- `bin/input-check.mjs` — after a glacier melt run: its HTTP cross-reads (`INPUT_LOG`, `lib/data-base.mjs`) and its cube
  against the old line → `_pipeline/ledger/glacier-melt.json`; `compare` explains other melt values with it
- `bin/drift.mjs`, `lib/drift.mjs` — daily (drift.yml): buscosun-data `.github/workflows/*.yml` and buscosun-web
  `scripts/**/workflow-*.yml` against `ledger/drift-baseline.json` (hashes per file and step); new/changed steps →
  `_status/drift.json` ok:false, red. After porting: `node bin/drift.mjs --data <old checkout> --web <web checkout> --write`
- `bin/quiet.mjs` — runs a producer with summary-only output; full log AES-256-GCM-encrypted with secret `LOG_KEY` (artifact, 7 days), also written every 20 s while the producer runs (a job killed at its time limit keeps its log); `bin/decrypt-log.mjs` decrypts it locally
- `bin/retry.sh` — up to 3 attempts for setup steps (point: `npm install`), never for producers
- `lib/fetch-meter.mjs` — fetch preload: request meter, GeoSphere guard, 429 retries (`RETRY_429_HOSTS`), broken large
  downloads continued with Range (`RESUME_HOSTS`; point: DWD)
- `.github/actions/checkout-web` — the only way buscosun-web is read

## Local

- `npm run r2:check` — S3 round trip under `_test/`, CDN cache and CORS headers
- `npm run seed`, `npm run bootstrap -- --product <p>`, `npm run compare -- --products seed,citytemp`
- `npm test`

## Switches (repo variables)

- `CITYTEMP_R2=1` — scheduled citytemp runs publish to R2 (dispatch/push to `r2-dry/citytemp` = dry run under `_dry/`)
- `WEB_REF` — producer ref of buscosun-web (empty = `main`)
