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
- `bin/compare.mjs` — R2 (via CDN) ↔ old line; writes `_status/compare.json`
- `bin/quiet.mjs` — runs a producer with summary-only output; full log AES-256-GCM-encrypted with secret `LOG_KEY` (artifact, 7 days); `bin/decrypt-log.mjs` decrypts it locally
- `.github/actions/checkout-web` — the only way buscosun-web is read

## Local

- `npm run r2:check` — S3 round trip under `_test/`, CDN cache and CORS headers
- `npm run seed`, `npm run bootstrap -- --product <p>`, `npm run compare -- --products seed,citytemp`
- `npm test`

## Switches (repo variables)

- `CITYTEMP_R2=1` — scheduled citytemp runs publish to R2 (dispatch/push to `r2-dry/citytemp` = dry run under `_dry/`)
- `WEB_REF` — producer ref of buscosun-web (empty = `main`)
