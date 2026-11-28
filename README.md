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
