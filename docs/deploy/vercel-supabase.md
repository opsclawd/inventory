# Vercel + Supabase Deployment & Mobile QR Verification Runbook

This runbook covers staging and production HTTPS deployment of the Brockville Cannabis & Salvage ERP on **Vercel** with **Supabase** (PostgreSQL + Auth) and **Cloudflare R2** object storage.

---

## 1. Architecture & Least-Privilege Database Boundary

- **Runtime (`DATABASE_URL`, port `6543`)**: Next.js server routes, Server Actions, and Server Components connect exclusively through the **Supavisor transaction pooler** (`?pgbouncer=true&sslmode=require`) authenticating as least-privilege role **`erp_app_user`** (`NOBYPASSRLS`). `validateRuntimeDatabaseUrl()` in `src/infrastructure/db/prisma.ts` fails closed if port `6543`, `pgbouncer=true`, or `erp_app_user` is missing.
- **Migrations & Seed (`DIRECT_URL`, port `5432`)**: Used **only** by `pnpm db:migrate` (`prisma migrate deploy`) and `pnpm db:seed` (`prisma/seed.ts`). **Never** configure `DIRECT_URL` as the Next.js runtime connection string, and do not grant `erp_app_user` DDL or `BYPASSRLS` privileges.
- **Readiness Probe (`GET /api/health`)**: Executes a bare `SELECT 1 AS ok` via the runtime `erp_app_user` pooler connection without touching any tenant table or calling `set_config`. Returns `200 { "status": "ok", "db": "connected" }` or `503 { "status": "degraded", "db": "unavailable" }` with `Cache-Control: no-store, max-age=0` and zero credential, stack-trace, or tenant-ID disclosure.

---

## 2. Vercel Environment Variables

Configure the following environment variables in **Vercel Project Settings -> Environment Variables** (separately for **Production** and **Preview/Staging** Supabase/R2 projects):

| Variable | Vercel Scope | Value / Format | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | Production, Preview | `postgresql://erp_app_user.<project-ref>:<password>@<pooler-host>:6543/postgres?pgbouncer=true&sslmode=require` | Runtime Supavisor transaction pooler (`erp_app_user` only). |
| `DIRECT_URL` | Production, Preview (CI/Migrate only) | `postgresql://postgres:<password>@db.<project-ref>.supabase.co:5432/postgres?sslmode=require` | Direct PostgreSQL for `prisma migrate deploy` only. |
| `NEXT_PUBLIC_SUPABASE_URL` | Production, Preview | `https://<project-ref>.supabase.co` | Public Supabase project URL. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Production, Preview | `<supabase-anon-or-publishable-key>` | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` is also accepted. |
| `R2_ACCOUNT_ID` | Production, Preview | `<cloudflare-r2-account-id>` | Cloudflare account identifier. |
| `R2_ACCESS_KEY_ID` | Production, Preview | `<r2-access-key-id>` | R2 S3 API access key ID. |
| `R2_SECRET_ACCESS_KEY` | Production, Preview | `<r2-secret-access-key>` | R2 S3 API secret key. |
| `R2_PUBLIC_MEDIA_BUCKET` | Production, Preview | `erp-public-media` | Public-read salvage listing media bucket. |
| `R2_PRIVATE_EVIDENCE_BUCKET` | Production, Preview | `erp-private-evidence` | Private compliance/COA bucket (must differ from public bucket). |
| `R2_PUBLIC_MEDIA_BASE_URL` | Production, Preview | `https://media.example.com` | Strict `https://` origin (no path, query, or fragment). |

> **Never** set `TEST_DATABASE_URL` in Vercel. That variable is strictly for local/CI `pnpm test:db:rls`.

---

## 3. Edge Security Headers (`vercel.json`)

`vercel.json` configures `framework: "nextjs"` and attaches global response headers to `/(.*)`:

- `Permissions-Policy: camera=(self), microphone=(), geolocation=(), payment=(), usb=()` — enables same-origin mobile camera access for `@zxing/browser` QR scanning while blocking unused hardware APIs.
- `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload` — enforces HTTPS on mobile browsers.
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options: DENY`
- `Referrer-Policy: strict-origin-when-cross-origin`

---

## 4. Supabase Auth Redirect URLs

In **Supabase Dashboard -> Authentication -> URL Configuration**:

1. **Site URL**:
   - Production Supabase project: `https://<your-production-domain>`
   - Staging Supabase project: `https://<your-staging-domain>`
2. **Redirect URLs** (add exact `/auth/callback` endpoints):
   - **Production Supabase project**:
     - `https://<your-production-domain>/auth/callback`
   - **Staging Supabase project**:
     - `https://<your-staging-domain>/auth/callback`
     - `https://*.vercel.app/auth/callback` *(staging/preview only)*
     - `http://localhost:3000/auth/callback`

> **Security Rule**: Never add wildcard `https://*.vercel.app/auth/callback` or `http://localhost:3000/auth/callback` to the **Production** Supabase project. Keep production and staging on separate Supabase projects.

---

## 5. Pre-Deploy Migration Checklist

1. Run database migrations against the target Supabase instance using `DIRECT_URL` (`:5432`):
   ```bash
   DIRECT_URL="postgresql://postgres:<password>@db.<project-ref>.supabase.co:5432/postgres?sslmode=require" pnpm db:migrate
   ```
2. Verify `erp_app_user` exists, has `NOBYPASSRLS`, and has no `BYPASSRLS` or `SUPERUSER` flags.
3. Deploy to Vercel (`git push` or `vercel deploy --prod`). Vercel runs `pnpm build` (`prisma generate && next build`) automatically.

---

## 6. Post-Deploy Smoke Tests

### 6.1 Readiness Health Probe (`GET /api/health`)
```bash
curl -i https://<your-domain>/api/health
```
Expected:
- HTTP `200 OK`
- `Cache-Control: no-store, max-age=0`
- Body: `{"status":"ok","db":"connected"}`
- `Permissions-Policy` header includes `camera=(self)`

### 6.2 Auth Callback & Workspace Switcher
1. Visit `https://<your-domain>/login` and sign in with a valid operator account.
2. Confirm `/auth/callback` completes without `missing_code` or `exchange_failed` and redirects into the Workspace Hub (`/`).
3. Verify `OrganizationWorkspaceSwitcher` loads only active memberships (`OrganizationMembership.isActive = true`).

### 6.3 Mobile HTTPS Camera & QR Verification (Brockville Floor)
1. Open `https://<your-domain>` on a mobile phone/tablet (iOS Safari or Android Chrome) over **HTTPS**.
2. Navigate to a QR-enabled workflow (e.g. `/intake/part`, `/intake/vehicle`, or `/cannabis/propagation`).
3. Tap **Start camera**:
   - Confirm the browser prompts for camera permission (allowed by `Permissions-Policy: camera=(self)` and HTTPS secure context).
   - Scan a physical QR tag and verify the barcode payload populates and submits cleanly.
4. **Fallback check**: Deny camera permission (or test on plain HTTP in local dev) and confirm `QrScannerInput` displays the clear HTTPS/permission operator guidance while the **Manual / Simulated Barcode** field (`simulated-barcode-input`) and **Submit Scan** (`simulated-barcode-submit`) remain 100% functional.

---

## 7. Cloudflare R2 Buckets & CORS Setup

Direct-to-R2 browser uploads (`POST /api/storage/presign-upload` -> `PUT` -> `confirm`) and short-lived private downloads (`GET /api/storage/presign-download`) require two physically segregated Cloudflare R2 buckets:

1. **Bucket Segregation**:
   - `R2_PUBLIC_MEDIA_BUCKET` (`erp-public-media`): Public-read bucket attached to `R2_PUBLIC_MEDIA_BASE_URL` (`https://media.example.com`) for wholesale lot macro photos (`{organizationId}/lot-photos/{lotId}/{uuid}`) and salvage part media (`{organizationId}/media/{uuid}.webp`).
   - `R2_PRIVATE_EVIDENCE_BUCKET` (`erp-private-evidence`): Strictly private bucket with **public access disabled** and **no custom domain** attached, storing Lab CoAs (`coa`), PCP documents (`pcp`), destruction witness photos (`destruction`), and expense receipts (`expenses`). Configure R2 object lifecycle/retention rules to preserve 7-year CRA / 25-year Health Canada retention.

2. **CORS Policy (`docs/deploy/cloudflare-r2-cors.json`)**:
   - Apply `docs/deploy/cloudflare-r2-cors.json` to **both** `R2_PUBLIC_MEDIA_BUCKET` and `R2_PRIVATE_EVIDENCE_BUCKET` in **Cloudflare Dashboard -> R2 -> Bucket -> Settings -> CORS Policy** (or via `wrangler r2 bucket cors set <bucket> --file docs/deploy/cloudflare-r2-cors.json`).
   - Replace `https://<your-production-domain>` and `https://<your-staging-domain>` with your exact Vercel domains.
   - **Security Rule**: Keep production and staging on separate R2 buckets, and **never** include `http://localhost:3000` or wildcard preview origins in the **Production** R2 bucket CORS policy.

3. **AWS SDK v3 Checksum Compatibility**:
   - `createR2S3Client()` in `src/modules/shared-ops/storage/r2-storage.adapter.ts` explicitly sets `region: 'auto'`, `requestChecksumCalculation: 'WHEN_REQUIRED'`, and `responseChecksumValidation: 'WHEN_REQUIRED'`. This prevents `@aws-sdk/s3-request-presigner` from injecting `x-amz-checksum-crc32` query parameters into browser presigned `PUT` URLs, while still locking `Content-Type` and `Content-Length` in the SigV4 signature.
