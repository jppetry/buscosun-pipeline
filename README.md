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
- `lib/oldline.mjs` — the one place that knows the old line (buscosun-data): the switch `OLD_LINE`, what counts as an
  old-line address, and the anonymous, read-only access of the comparison tools
- `bin/old-line-guard.mjs` — first step of every production job: with `OLD_LINE=0` git refuses the old line
- `lib/data-base.mjs` — fetch preload of every producer: cross-reads of old-line addresses go to R2 (`products/live.json`);
  with `OLD_LINE=0` any other old-line address ends the process (exit 86)
- `bin/inputs.mjs`, `lib/inputs.mjs` — inputs of a producer from R2 (data → pointers → prune)
- `bin/publish.mjs` — data → pointers → manifest → deletes of the previous run; skips unchanged files
- `bin/bootstrap.mjs` — start state of a product (default: server-side copy of the R2 product, see "Recovery");
  `bin/materialize.mjs`; `bin/drop.mjs` (`_dry/`, `_test/` only)
- `bin/dry-snapshot.mjs`, `bin/dry-diff.mjs` — what a dry run wrote, and two such snapshots against each other
- `bin/health.mjs`, `lib/health.mjs` — daily 06:35 (health.yml): age of the newest data per product and source, and every
  manifest file there with the right size and headers; `_status/health.json`, red on any finding
- `bin/compare.mjs` — R2 (via CDN) ↔ old line; writes `_status/compare.json`. By hand (compare.yml, `--full`): a path
  no product owns is an error of its own (`unowned`, annotation per directory). `lib/relabel.mjs`: INCA slots the old
  line relabelled (also chains, proven against R2's previous slot) are explained
- `bin/point-watch.mjs`, `lib/pointwatch.mjs` — hourly :20 (point-watchdog.yml): red when R2 `point/index.json` is older
  than 120 min, a tier is behind the old line at two consecutive checks, or one point job failed in its last two
  scheduled runs; without the old line: a tier's live run older than 7/15/30 h (t1/t2/t3); `_status/point-watch.json`. With `--catch-up` (the workflow, unless `POINT_CATCHUP=0`): a failed or
  timed-out t1/t2/t3 is dispatched once more, at most one per check, not after 429/503
- `lib/ledger.mjs`, `bin/point-ledger.mjs` — hourly (ledger.yml) source holdings of every point run and tier of both
  lines in `_pipeline/ledger/point.json` (the producers prune t1 after 9 h); `_status/point-sources.json` = last 24 h,
  red when R2 lost source files. `ledger/point-recorded.json` = holdings measured before the ledger existed
- `lib/holdings.mjs`, `bin/point-gate.mjs` — the usual file count per source, median of the R2 line's own runs in the ledger.
  Gate between cube and publish (t1/t2/t3): without a core source (t1 icon_d2, t2 icon_eu/icon_global, t3 icon_global/ifs_hres)
  the job fails, the live run stays, the watchdog starts the tier again. The ledger turns red for any source below half of its
  usual count (C-LAEF: named only)
- `bin/input-check.mjs` — after a glacier melt run: its HTTP cross-reads (`INPUT_LOG`, `lib/data-base.mjs`) and its cube
  against the old line → `_pipeline/ledger/glacier-melt.json`; `compare` explains other melt values with it
- `bin/drift.mjs`, `lib/drift.mjs` — daily (drift.yml): buscosun-data `.github/workflows/*.yml` and buscosun-web
  `scripts/**/workflow-*.yml` against `ledger/drift-baseline.json` (hashes per file and step); new/changed steps →
  `_status/drift.json` ok:false, red. After porting: `node bin/drift.mjs --web <web checkout> --write`
- `bin/quiet.mjs` — runs a producer with summary-only output; full log AES-256-GCM-encrypted with secret `LOG_KEY` (artifact, 7 days), also written every 20 s while the producer runs (a job killed at its time limit keeps its log); `bin/decrypt-log.mjs` decrypts it locally
- `bin/retry.sh` — up to 3 attempts for setup steps (point: `npm install`), never for producers
- `lib/fetch-meter.mjs` — fetch preload: request meter, GeoSphere guard, 429 retries (`RETRY_429_HOSTS`), broken large
  downloads continued with Range (`RESUME_HOSTS`; point: DWD)
- `.github/actions/checkout-web` — the only way buscosun-web is read

## Local

- `npm run r2:check` — S3 round trip under `_test/`, CDN cache and CORS headers
- `npm run bootstrap -- --product <p> --key-prefix _test/x/`, `npm run compare -- --products static,citytemp`
- `npm test`

## Static files

`products/static.json` owns the files no cron writes (hand-built tables, climatologies, `glacier/v1/static/**`). New build:
`node --env-file=.env bin/materialize.mjs --product static --dir t`, replace the files in `t`, then
`bin/publish.mjs --product static --dir t`, then refresh the backup: `bin/bootstrap.mjs --product static --key-prefix _backup/`.

`products/seo.json` works the same way for the pictures of the static pages (`seo/v1/`, rendered with `scripts/seo/relief` in
buscosun-web): materialize, add pictures under new names, publish with `--product seo`, refresh `_backup/`.

## Recovery (without the old line)

- **A product is broken or a file is lost:** run its workflow again — every cron product rebuilds its newest run from the
  sources. History (older runs) grows back within the retention.
- **The manifest is lost:** `bin/bootstrap.mjs --product <p> --from empty --key-prefix '' --live`, then run the producer.
- **Static files and `road/v1/static/`** (no cron builds them) have a second copy under `_backup/`:
  `bin/bootstrap.mjs --product static --from _backup/ --key-prefix '' --live` (radar: add `--only road/v1/static/`,
  and stop the long run first: it keeps its manifest in memory).
- Carried states (`glacier/v1/melt/state.json`, `snowpack/state.json`, `road/vs/v1/state.json.gz`, calibration): a producer
  starts without them and needs its window (melt 14 days) to converge.

## Switches (repo variables)

- `OLD_LINE` — `0`: production workflows never read buscosun-data, every attempt is an error. Empty: HTTP reads of paths
  that are not in `products/live.json` still pass and are metered. Comparison tools are not affected; they report an
  unreachable old line as a warning. Push to `r2-cut/<p>` = dry run under `_dry/cut/` with the old line cut off
- `OLD_LINE_COMPARE` — `0`: the comparison tools (compare, drift, input-check, lag-probe, point-ledger, point-watch) do not
  read buscosun-data either, as in a cut-off dry run: they check the R2 side alone and stay green. With `OLD_LINE=0` the
  R2 line then has no contact with buscosun-data at all. Empty: they compare with the old line.

- `POINT_GATE` — `0`: point tiers are published without the holdings check (`bin/point-gate.mjs`)
- `CITYTEMP_R2=1` — scheduled citytemp runs publish to R2 (dispatch/push to `r2-dry/citytemp` = dry run under `_dry/`)
- `SKY_R2=1` — scheduled runs of sky.yml publish the night files of the stargazing map to R2 (dispatch = dry run under `_dry/`)
- `FIRE_OSM=1` — the weekly run of fire-osm.yml publishes hydrants, ponds and rescue points (OpenStreetMap) to R2
- `WEB_REF` — producer ref of buscosun-web (empty = `main`)
- `AIRPORT_FLIGHTS_KILL` — `1`: airport.yml asks adsb.lol no more and publishes no landings and no wind by aircraft; cancel the
  running job to make it count at once
- `AIRPORT_METAR` — `1`: airport.yml also publishes METAR/TAF of aviationweather.gov (empty: off)
- `ADSB_QUOTA` — questions a day airport.yml may ask adsb.lol (empty: 500, the limit without a key); secret `ADSB_LOL_KEY`
- `ROAD_TRAFFIC_KILL` — `1`: road-traffic.yml publishes no messages of Die Autobahn GmbH any more; cancel the running job to
  make it count at once (the watchdog starts the next one within the hour), the page then says "keine Daten"
