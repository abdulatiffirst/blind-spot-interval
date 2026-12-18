# Supabase and Vercel Deployment Guide

This guide describes the production configuration required after the Supabase migration branch has passed its automated and integration tests.

**Do not deploy the branch until the migration acceptance criteria pass.** The current Vercel project is not yet linked to this repository, and the worker schedule is intentionally not installed yet.

## 1. Supabase project

Project reference: `mqupnlmgvsftulwdzvnn`  
Region: Frankfurt (`eu-central-1`)

Use the Supabase project URL and publishable/anon key from the project dashboard. The browser key is public by design; never put a service-role key or database password in a `VITE_*` variable.

### Database connection

Copy the **Session pooler** connection string from Supabase Connect. The application currently uses session-level advisory locks, so do not replace this with the transaction pooler without first migrating those locks to a transaction-safe design.

Set:

- `DATABASE_URL`: Session pooler connection string, port 5432.
- `DATABASE_POOL_SIZE=2`.
- `SUPABASE_URL`: project URL.
- `VITE_SUPABASE_URL`: same project URL.
- `VITE_SUPABASE_ANON_KEY`: publishable/anon key.
- `AUTH_MODE=supabase`.
- `VITE_BACKEND=supabase`.

The service-role key is not required by the current server implementation and must not be added to the browser bundle.

## 2. Single-owner configuration

The owner email is already configured in the private Supabase configuration row for the intended Google account. Set the same address as `OWNER_EMAIL` in Vercel Preview and Production environments. Do not commit the address to the repository or expose it to the browser. If the owner account ever changes, update both locations together through the trusted database/admin path; do not run an example statement with a placeholder value. The database auth trigger and API allowlist both fail closed when the owner identity is not configured.

There is no public registration. The first successful Google OAuth identity must match the configured owner email.

## 3. Supabase Google authentication

Enable Google as a Supabase Auth provider.

Add this Google OAuth redirect URI in Google Cloud Console:

```
https://mqupnlmgvsftulwdzvnn.supabase.co/auth/v1/callback
```

Add the deployed application origin to Supabase Auth's allowed redirect URLs, including the preview origin if preview authentication is required.

The Supabase Auth callback is separate from the Google Calendar callback below.

## 4. Vercel environment variables

Create the Vercel project only after the branch is ready for preview validation. Set variables for the appropriate Preview and Production environments.

### Application and database

- `AUTH_MODE=supabase`
- `VITE_BACKEND=supabase`
- `SUPABASE_URL`
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `DATABASE_URL`
- `DATABASE_POOL_SIZE=2`
- `OWNER_EMAIL`
- `APP_ORIGIN=https://YOUR_VERCEL_DOMAIN`
- `API_ORIGIN=https://YOUR_VERCEL_DOMAIN`
- `WEBHOOK_ORIGIN=https://YOUR_VERCEL_DOMAIN`

### Google Calendar

The Calendar consent flow is independent of Supabase application authentication. The `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` variables below must contain the credentials from the separate **Blind Spot Interval Calendar** OAuth client in Google Cloud Console, not the Web client configured as the Supabase Auth provider. Keep the Supabase Auth client credentials only in Supabase Auth provider settings.

- `GOOGLE_CLIENT_ID` (Calendar OAuth client)
- `GOOGLE_CLIENT_SECRET` (Calendar OAuth client)
- `TOKEN_ENCRYPTION_KEY`: 64 hexadecimal characters representing 32 random bytes.
- `WEBHOOK_ORIGIN`: deployed application origin.

Generate the encryption key locally, for example:

```bash
openssl rand -hex 32
```

Register the following Google Calendar OAuth redirect URI:

```
https://YOUR_VERCEL_DOMAIN/api/v1/calendar/callback
```

Enable the Google Calendar API in the associated Google Cloud project. The webhook endpoint is:

```
https://YOUR_VERCEL_DOMAIN/api/v1/webhooks/google-calendar
```

### Background worker

Generate a high-entropy secret locally:

```bash
openssl rand -base64 32
```

Set the result as the server-only Vercel variable `WORKER_SECRET`. Do not expose it through a `VITE_*` variable or commit it.

### Web Push

Generate a VAPID key pair locally:

```bash
npm exec --workspace functions -- web-push generate-vapid-keys --json
```

Set `WEB_PUSH_VAPID` as a server-only JSON value containing:

- `subject`: a `mailto:` contact or HTTPS URL.
- `publicKey`: generated VAPID public key.
- `privateKey`: generated VAPID private key.

Never expose the private key to the browser. The API returns only the public key.

### MCP Connect

Keep these disabled until actual MCP clients pass the OAuth, tool discovery, read, write, approval and revocation tests:

- `BLIND_SPOT_CONNECT_ENABLED`
- `BLIND_SPOT_CONNECT_WRITES`

Configure `BLIND_SPOT_CONNECT_ORIGIN`, `BLIND_SPOT_CONNECT_CLIENTS` and `BLIND_SPOT_CONNECT_REGISTRATION_REDIRECTS` for the intended clients. Do not enable write access before the approval and idempotency tests pass.

## 5. Durable worker schedule using Supabase Cron

The project already has `pg_cron`, `pg_net` and Supabase Vault installed. The worker endpoint is:

```
POST https://YOUR_VERCEL_DOMAIN/api/worker
Authorization: Bearer YOUR_WORKER_SECRET
```

The endpoint compares the bearer secret in constant time. It must never be exposed without this authorization check.

After the Vercel deployment and environment variable are configured, store the worker URL and the exact same secret in Vault:

```sql
SELECT vault.create_secret(
  'https://YOUR_VERCEL_DOMAIN/api/worker',
  'bsi_worker_url',
  'Blind Spot Interval worker URL',
  NULL
);

SELECT vault.create_secret(
  'YOUR_WORKER_SECRET',
  'bsi_worker_secret',
  'Blind Spot Interval worker authorization',
  NULL
);
```

Then schedule the worker once per minute:

```sql
SELECT cron.schedule(
  'blind-spot-interval-worker',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := (
      SELECT decrypted_secret
      FROM vault.decrypted_secrets
      WHERE name = 'bsi_worker_url'
    ),
    body := '{}'::jsonb,
    params := '{}'::jsonb,
    headers := jsonb_build_object(
      'Authorization',
      'Bearer ' || (
        SELECT decrypted_secret
        FROM vault.decrypted_secrets
        WHERE name = 'bsi_worker_secret'
      )
    ),
    timeout_milliseconds := 10000
  );
  $$
);
```

Before scheduling, verify that no job named `blind-spot-interval-worker` already exists. Do not create duplicate schedules.

Inspect job history with:

```sql
SELECT *
FROM cron.job_run_details
ORDER BY start_time DESC
LIMIT 30;
```

Inspect HTTP responses with:

```sql
SELECT *
FROM net._http_response
ORDER BY created DESC
LIMIT 30;
```

The job is not installed by this guide because the Vercel origin and worker secret are not yet configured.

## 6. Security: private owner configuration

RLS is enabled on `private.owner_config` with no browser policies. A direct privilege check confirmed that `anon`, `authenticated` and `service_role` have no SELECT access; the trusted `postgres` role owns the table and has access. The private schema remains excluded from the browser Data API.

The applied migration is recorded as `20261215231137_private_owner_config_rls`. Do not create browser policies or grant browser roles access to this table. Keep owner configuration server-side only.

## 7. Production verification

Before production deployment, verify all of the following:

- Owner Google login and rejection of unauthorized accounts.
- Session refresh and immediate rejection after session revocation.
- Topic and review workflows.
- FSRS-7 scheduling parity.
- Calendar OAuth, event synchronization, watch renewal and recovery.
- Push subscription, test notification, review reminder and daily summary delivery.
- MCP authorization independently for ChatGPT, Claude, Gemini and another compatible client.
- MCP write approval, idempotency and revocation.
- Worker scheduling, retries and interrupted-job recovery.
- PWA installation and read-only offline access.
- Export and account deletion.
- Vercel preview smoke tests and production smoke tests.

Keep Firebase production intact until the Supabase/Vercel application has passed these checks.


## 8. Free-tier constraints and operational risks

The target is to avoid recurring infrastructure charges, not to assume unlimited free operation.

### Supabase Free

Current documented Free-plan allowances include:

- 500 MB database size per project.
- 5 GB egress.
- 1 GB Storage.
- 50,000 monthly active users.
- 500,000 Edge Function invocations.
- 2 million Realtime messages and 200 peak connections.

Supabase can pause Free projects after a seven-day period of insufficient user database activity. The project can be resumed for up to 90 days after pausing. Do not assume that an internal cron job alone guarantees that the project will never pause.

Free-plan projects do not receive automatic daily database backups. Maintain regular logical exports using the Supabase CLI `db dump` command and use the application's data export as an additional recovery copy. A downloaded export must be stored somewhere outside the Supabase project.

Useful documentation:

- [Supabase Free project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)
- [Supabase database backups](https://supabase.com/docs/guides/platform/backups)
- [Supabase billing and quotas](https://supabase.com/docs/guides/platform/billing-on-supabase)

### Vercel Hobby

The connected Vercel team is on the Hobby plan. Current documented allowances include:

- 1 million Function invocations per month.
- 4 active CPU hours.
- 360 GB-hours of provisioned memory.
- Up to 100 deployments per day.
- A 60-second maximum function duration without Fluid Compute; 300 seconds with Fluid Compute.

The current API function is configured for a 60-second maximum, so it does not depend on the longer Fluid Compute limit.

Hobby is intended for personal, non-commercial use. It is appropriate only while Blind Spot Interval remains a personal application. If it becomes a commercial service, reassess the hosting plan or move to a provider whose free tier permits that use.

Useful documentation:

- [Vercel Hobby plan](https://vercel.com/docs/plans/hobby)
- [Vercel Function limits](https://vercel.com/docs/functions/limitations)
- [Vercel Function usage and pricing](https://vercel.com/docs/functions/usage-and-pricing)

### Other components

- Google OAuth and Calendar API usage is subject to Google's quotas and policies; monitor quota consumption.
- Web Push uses VAPID and browser push services; no separate hosting service is required.
- A custom domain, if purchased, is a separate cost.
- No paid Supabase, Vercel or third-party service has been activated as part of this migration.

Recheck current plan limits before production launch and periodically afterwards. Free-tier quotas and terms can change.
