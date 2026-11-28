# CLAUDE.md — buscosun-pipeline

Public repo `jppetry/buscosun-pipeline`. GitHub Actions workflows that produce everything the
buscosun-data line produces today a second time and publish it to Cloudflare R2
(bucket `buscosun-data`, public via `https://cdn.buscosun-data.com`).
**Same paths, same bytes** — only the transport changes: no Git as storage, direct upload,
order data → pointer → delete, correct `Cache-Control`. The old line and the app stay
untouched; switching the app to R2 is a later phase.

Project constitution: `C:\dev\buscosun-web\CLAUDE.md` (language rules, naming rule
"buscosun Fusion", honesty rules). Inventory: `docs/inventory.md`. Design: `docs/design.md`.

## Hard rules

1. **buscosun-data and buscosun-archiv are read-only.** No commits, pushes, workflow
   dispatches, variable changes or CDN purges there — ever.
2. **buscosun-web:** `src/` and `main` stay untouched. Producer changes only on branch
   `feat/r2-publish`, **no-op by default**: with the R2 switch off, the old path is
   byte-identical, proven with the producer's `verify:*` scripts. The pipeline reads that
   branch via repo variable `WEB_REF`.
3. **buscosun-web will become private.** Producer code is fetched only through the
   composite action `.github/actions/checkout-web` (sparse, depth 1, ref `WEB_REF`,
   secret `WEB_READ_TOKEN` if set, else anonymous). No other way of reading buscosun-web.
4. **This repo is public.** Never commit `.env` or any secret. No `set -x`. Never log
   tokens, credentialed URLs, signed URLs or producer source code. Secrets only via
   `${{ secrets.* }}`/env, masked. Producer output never reaches the public Actions log: run
   producers through `bin/quiet.mjs` (summary only; full log encrypted with `LOG_KEY`).
   `docs/inventory.md` and `docs/design.md` are local only (gitignored), never commit them.
5. **Reuse, never fork.** Producers and decoders come from buscosun-web as they are; no
   algorithm logic is copied or re-implemented here. Only the publish step differs.
6. **Respect source caps.** Running both lines doubles calls to every source; crons run on
   the **same minutes** as the old line (Jan, Gate A — the +7 min offset of design §9 is
   dropped), and per-source caps of the producers stay in force.
7. **Cost gate:** ≤ 3 M Class A operations/month and ≤ 8 GB stored on R2 (Jan, Gate A). Above that:
   STOP and ask Jan. No bucket listing (`ListObjects`) in routine runs; deletes come from
   the previous pointer/manifest only.
8. **Cache-Control / Content-Type:**
   - path-unique files (run/slot in the path): `public, max-age=31536000, immutable`
   - fixed-path mutable files (pointers, `index.json`, `meta.json`, `status.json`,
     `latest*`, static catalogs that may change): `public, max-age=30`
   - always the correct `Content-Type` (and `Content-Encoding` only where the old line
     served it so — bytes stay identical).
9. **Order per run:** upload data → upload pointer(s) → delete expired objects. Keep one
   slot of slack beyond the old line's retention so a reader holding the previous pointer
   never hits a 404.
10. **No browser, no screenshots.**
11. **Rights:** push to buscosun-pipeline (including workflows); push branch
    `feat/r2-publish` of buscosun-web. Nothing else. Cloudflare dashboard settings (cache
    rules, custom domain, CORS, lifecycle) are not changed by agents: tell Jan the exact
    values.

12. **Security:** never open, print, grep or log `.env` or any secret. Scripts read
    `process.env` only (locally via `node --env-file=.env`).
13. **Fix policy:**
    a. Transport/efficiency fixes with identical output: do them.
    b. Fixes that change output: allowed, each logged in `docs/deviations.md` (what, why,
       old vs new, effect on the app) and whitelisted in `compare`. STOP and ask Jan if it
       could change what the app shows.
    c. Drift template ↔ deployed: match what the old line produces today, unless the
       template fixes a bug → (b).
    d. Producer changes only on buscosun-web branch `feat/r2-publish`, default = old
       behaviour, proven with `verify:*`. Fixes that would also help the old line go to
       `docs/deviations.md` under „auch für die alte Linie“.

## Conventions

- Docs in German, code/comments/commits in English, Conventional Commits.
- No commits without an explicit task; Jan reviews and decides about pushes unless the task
  says to push.
- Local config: `.env` (see `.env.example`, README "Configuration").
