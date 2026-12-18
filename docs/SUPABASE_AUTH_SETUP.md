# Supabase Google Auth — single owner setup

Blind Spot Interval is configured for one human owner. The application does not support public registration or multiple human accounts.

## Required owner identity

Before the first login, configure the exact Google account email that owns this instance in both places below:

1. Set `OWNER_EMAIL` in the private environment of the Fastify API.
2. Update the single row in `private.owner_config` in Supabase:

```sql
update private.owner_config
set owner_email = lower('YOUR_GOOGLE_EMAIL@example.com'),
    updated_at = now()
where singleton = true;
```

Replace the example with the exact Google account email. Do not put the email in source control. The Auth database trigger rejects every sign-up until this value is configured and rejects all other email addresses after configuration. The API independently checks the verified Supabase JWT's email against `OWNER_EMAIL`.

The database value and API environment value must match. Do not create an additional human account for testing; use synthetic fixtures.

## Supabase Auth provider

In Supabase Dashboard → Authentication → Sign In / Providers → Google:

- Enable Google only. Disable Email/Password, phone, anonymous and any other sign-in providers.
- The database trigger also rejects any Auth user whose provider is not Google, so dashboard settings are not the only enforcement layer.
- Configure the Google OAuth Client ID and Client Secret.
- In Google Cloud Console, add the Supabase-provided callback URL as an authorized redirect URI.
- In Supabase Auth URL Configuration, add the exact app origin to the allowed redirect URLs (for local development and the eventual production origin).
- Keep the app's OAuth flow on PKCE.

The frontend needs these public build-time variables:

- `VITE_BACKEND=supabase`
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`

The Fastify API needs these private runtime variables:

- `SUPABASE_URL` — same project URL.
- `OWNER_EMAIL` — exact single-owner email.
- `DATABASE_URL` — Supabase PostgreSQL connection string, preferably the session pooler for a long-running Node API.

The anon key is public and may be included in the browser bundle. Never expose a database password, service-role key, Calendar encryption key, Google OAuth client secret, or MCP signing secret in `VITE_*` variables.

## API security

The Fastify API verifies Supabase JWT signatures against the project's JWKS endpoint, checks the issuer and `authenticated` audience, and checks the token email against `OWNER_EMAIL`. The application user ID is the JWT subject and is the same UUID as `auth.users.id`.

The database's `auth.users` trigger creates the matching `public.users` profile automatically. Calendar OAuth remains a separate Google consent flow; its callback is bound to the owner UUID stored in the one-time OAuth state and HttpOnly state cookie.

## Current limitation

The owner email and provider credentials are intentionally not configured in code. They must be supplied/configured by the owner before Google login can succeed. No account has been created and no production Firebase authentication has been changed.


## Local development

1. Copy `.env.supabase.example` to `.env`.
2. Fill the Supabase URL, public anon/publishable key, PostgreSQL pooler URL, and the exact owner email after configuring it in `private.owner_config`.
3. Configure the Google provider in Supabase Dashboard as described above.
4. Start the web app, Fastify API and PostgreSQL worker together:

```bash
npm run dev:supabase
```

The Supabase API process uses `AUTH_MODE=supabase`; the existing Firebase and legacy development commands are unchanged. Do not run a local Firebase emulator for the Supabase mode.


## PostgreSQL connection mode for Vercel

Use the Supabase **Shared Session Pooler** connection string (port `5432`), not the Transaction Pooler (port `6543`). The Calendar worker uses session-level advisory locks to prevent concurrent syncs for the same owner, and the current Postgres.js client pipelines queries. Supabase documents that transaction mode does not preserve session-level locks and that Postgres.js pipelining can hang or mismatch results in that mode.

- Copy the Shared Session Pooler URI from Supabase Dashboard → Connect → Session pooler.
- Use the pooler username shown by Supabase (typically `postgres.<project-ref>`).
- Set `DATABASE_POOL_SIZE=2` in Vercel. One connection is held for the per-owner advisory lock while the second executes the Calendar sync queries.
- The database client enforces SSL for Supabase hosts and enables prepared statements in session mode.
- Do not switch to port `6543` unless the worker's locking and Postgres.js transaction behavior have first been redesigned and tested.

References: [Supabase connection modes and transaction-pooler limitations](https://supabase.com/docs/guides/database/connecting-to-postgres).
