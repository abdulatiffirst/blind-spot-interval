# Blind Spot Interval — single-owner Supabase migration

## Product and ownership model

Blind Spot Interval is a **single-user, single-owner application**. The only authorized human user is its owner. The application is not a SaaS product and must not implement public registration, multiple customer accounts, organizations, teams, invitations, roles, or tenant-management features.

Single-user does not mean single-device or single-client:
- The owner signs in with Google through Supabase Auth.
- The same account is used across the owner's desktop, laptop, phone, and other authorized devices.
- ChatGPT, Claude, Gemini, and other explicitly authorized MCP clients connect independently through MCP OAuth. Their grants, scopes, approval settings, and revocation remain separate.
- Google Calendar is connected for the same owner account.
- PostgreSQL is the canonical synchronized source of truth; Realtime may notify devices to refresh.

The owner account must be allowlisted. Public sign-up must be disabled or rejected server-side. The exact owner email is configuration, not hard-coded into source control. Do not create a second human account for testing; use synthetic fixtures and isolated test data.

## Non-negotiable constraints

1. Supabase is a **fresh installation**. Do not migrate or import Firebase users, topics, tags, review history, schedules, preferences, or Calendar data.
2. Preserve all existing product features and behavior; simplify only features that exist solely to support multiple human users.
3. Keep Firebase production untouched. No production cutover, Firebase deletion, or traffic switch without explicit approval.
4. Keep the project on the Supabase Free plan. No paid resources, upgrades, billing changes, or non-zero recurring services without a fresh explicit approval. A previous $0 quote is not approval for future spending.
5. Never expose service-role credentials, Google Calendar refresh tokens, MCP bearer tokens, OAuth secrets, or encryption keys to the browser or repository.
6. Keep domain logic independent of hosting/runtime. Do not assume Edge Functions can host a long-lived MCP Streamable HTTP server or durable worker without a compatibility test.
7. Work only on branch `supabase-migration`; do not merge to `main` or deploy production unless asked.

## Features that must remain

- Google sign-in and secure session handling for the single owner.
- Topic creation, editing, archiving, materials, tags, notes, importance and initial-knowledge ratings.
- FSRS-7 memory state, adaptive scheduling, review sessions, review history, rating corrections and recovery after missed/deleted schedules.
- Preferences, timezone handling, session duration and review-time settings.
- PWA installation, responsive desktop/mobile UX, offline behavior and safe synchronization after reconnect.
- Multi-device synchronization, conflict handling, idempotent writes and revision/version protection.
- Google Calendar OAuth as a separate consent, encrypted refresh-token storage, outbound event updates, inbound incremental sync, deletes, retry/backoff, watch renewal and reconciliation.
- MCP Streamable HTTP server and OAuth lifecycle: discovery, PKCE, registered clients, independent grants, scopes, read/write tools, approval modes (Always ask / Always allow where supported), action confirmations, idempotency, audit receipts and revocation.
- ChatGPT, Claude and Gemini interoperability, verified by actual client tests.
- Account export, secure owner account deletion and cleanup of related secrets/tokens/jobs.
- Existing push-notification behavior only to the extent it is implemented and currently part of the product; do not invent new features.

AI remains outside the BSI product UI. AI clients interact through MCP only.

## Target architecture

- **Frontend:** existing React/Vite PWA on a verified no-cost static host.
- **Identity:** Supabase Auth with Google OAuth. One configured owner email; no public registration. Enforce the allowlist server-side (for example, an Auth before-user-created hook or trusted auth gateway), not only in frontend UI.
- **Database:** Supabase PostgreSQL. Use the Supabase Auth UUID as the sole owner identity and as `public.users.id`. A one-row profile/preferences model is acceptable; all user-owned records reference that owner. Keep RLS and server-side authorization as defense in depth.
- **Persistence:** typed Drizzle/PostgreSQL repositories and transactional domain operations. Avoid Firebase ID compatibility fields and multi-tenant abstractions.
- **Realtime:** subscribe only the owner's authenticated devices; events are hints, PostgreSQL remains source of truth.
- **MCP:** preserve the current OAuth and Streamable HTTP contract. MCP client registrations/grants are distinct because multiple AI clients must connect, even though there is one human owner. Prove streaming/runtime compatibility before selecting the host.
- **Google Calendar:** one owner connection, separate Google consent, encrypted refresh tokens, durable jobs/leases/retries, idempotent sync and reconciliation.
- **Jobs:** use a durable PostgreSQL queue and a runtime that can reliably claim leases, retry and reconcile. Do not rely on short-lived edge execution for work that needs a persistent worker.
- **Secrets:** managed environment secrets / vault. No secrets in Vite variables, Git, logs or client-visible tables.
- **Backups:** user-controlled export and tested restore procedure compatible with the Free plan's limitations.

## Single-owner data and security model

- `auth.users.id` is the canonical owner UUID.
- `public.users.id` references `auth.users.id` with cascade delete.
- No `firebase_uid`, `google_sub`, identity bridge, customer table, organization table or tenant ID.
- Owner data is scoped to the one authenticated UUID. Keep RLS policies on browser-accessible tables; do not expose server-only tables (Calendar credentials, MCP token hashes, OAuth ephemeral state, worker leases, rate limits) through direct client access.
- Trusted server operations verify the authenticated owner and use narrowly scoped service credentials.
- MCP client IDs and grants remain per AI client; they are not separate human users.
- A second human account must be rejected even if Google OAuth succeeds.

## Repository findings

- Production currently uses Firebase Authentication, Firestore, Cloud Functions v2 (Node 24), and Firebase Hosting.
- Domain behavior includes FSRS-7, transactional review completion, rating correction, availability scheduling, topic materials/tags and preferences.
- Calendar includes separate OAuth, AES-256-GCM encrypted refresh tokens, durable jobs, retries, incremental sync, watch renewal and reconciliation.
- Existing MCP code is under `functions/src/connect`, using the MCP SDK and custom OAuth/consent/approval behavior.
- Legacy PostgreSQL code exists in `apps/api`, `apps/worker` and `packages/database`; it is reference material, not assumed to be a drop-in replacement.
- Supabase project: `blind-spot-interval`, ID `mqupnlmgvsftulwdzvnn`, Frankfurt (`eu-central-1`), active. Database is empty; no Firebase data was imported.

## Implementation stages

### Stage 0 — audit
- Inventory all current user-visible features, domain rules, MCP tools, Calendar jobs, PWA/offline behavior and security boundaries.
- Distinguish product features from multi-tenant infrastructure that can be removed.

### Stage 1 — single-owner schema and auth
- Keep the database empty and establish Supabase Auth UUID as owner identity.
- Enforce one allowlisted Google account and reject all other sign-ups server-side.
- Complete schema/Drizzle consistency and RLS review.
- Verify first login, profile bootstrap and session refresh on multiple devices.

### Stage 2 — domain persistence and PWA
- Port repositories and transactional operations.
- Preserve FSRS-7 behavior, review idempotency, corrections, schedules and history.
- Implement offline queueing, conflict handling and multi-device refresh.
- Run parity tests with synthetic fixtures.

### Stage 3 — MCP
- Prove Streamable HTTP and OAuth on the intended host.
- Port all tools, scopes, approvals, client registrations, revocation, idempotency and audit receipts.
- Test read and write from ChatGPT, Claude and Gemini separately.

### Stage 4 — Google Calendar
- Port OAuth, encrypted token lifecycle, event reconciliation and durable worker jobs.
- Test inbound/outbound changes, deleted events, retries, watch renewal, stale leases and reconnects.

### Stage 5 — hardening and acceptance
- Test PWA/offline and multiple devices.
- Test owner allowlist, RLS, server-only table access, secret handling and account deletion.
- Test export/restore and Free-plan quotas/inactivity behavior.
- Confirm MCP and Calendar behavior without paid services.

### Stage 6 — production cutover
- Requires separate explicit approval.
- Firebase remains untouched until acceptance and approval.
- No production traffic switch or deployment is authorized by this plan.

## Acceptance checklist

- [ ] Exactly one human Google account can sign in; other accounts are rejected server-side.
- [ ] Same owner session works across multiple devices.
- [ ] Topic/material/tag CRUD.
- [ ] FSRS-7 scheduling, reviews, corrections, history and recovery.
- [ ] Preferences, timezone and session settings.
- [ ] PWA installability, offline operation and reconnect synchronization.
- [ ] Conflict resolution and idempotent writes.
- [ ] Google Calendar OAuth and complete bidirectional sync lifecycle.
- [ ] Durable jobs, leases, retries, reconciliation and watch renewal.
- [ ] MCP Streamable HTTP and OAuth discovery/PKCE.
- [ ] Independent ChatGPT, Claude and Gemini client grants.
- [ ] MCP read/write scopes, approval modes, confirmations and revocation.
- [ ] Export, deletion and secure cleanup.
- [ ] No service-role keys or OAuth secrets in client code.
- [ ] $0/month operation validated; no unapproved paid dependencies.
- [ ] Firebase production unchanged until explicit cutover approval.

## Execution status — 16 December 2026

- Supabase project created and active at the $0/month initial quote.
- Database was confirmed empty before clean identity changes; no Firebase data was imported.
- Migration `clean_supabase_auth_identity` applied: `public.users.id` references `auth.users.id`; legacy Firebase/Google identity bridge columns were removed; `current_app_user_id()` resolves to `auth.uid()`.
- User self-read policy was updated for the canonical UUID.
- Drizzle topic identifiers were corrected to match the deployed TEXT topic/tag IDs. A syntax defect in earlier Drizzle edits was found during review and corrected in commit `35a2d5e`; a complete typecheck is still required.
- A branch-only GitHub Actions typecheck workflow was added; no successful workflow result has yet been confirmed.
- Firebase production has not been modified; no production cutover has occurred.

## Immediate next actions

1. Complete Drizzle schema consistency against actual PostgreSQL columns and run the repository's real typecheck/build.
2. Inspect current frontend auth/session code and implement the one-owner Supabase Google sign-in flow.
3. Add a server-enforced owner allowlist; do not rely on hiding a sign-up button.
4. Port topic/review persistence and validate FSRS-7 with synthetic test data.
5. Prove MCP hosting compatibility before moving the MCP server.
6. Port Calendar and durable worker behavior.


## Single-owner authentication implementation progress

- Added a browser Supabase Auth PKCE flow using Google OAuth, session persistence, refresh-token rotation, cross-tab session updates and sign-out.
- The React entry point selects Supabase Auth only when `VITE_BACKEND=supabase`; existing Firebase and legacy auth modes remain available for the untouched production path and existing tests.
- Added Fastify JWT verification against the Supabase project's JWKS endpoint. Supabase-mode API requests require the `authenticated` JWT role, reject anonymous sessions, and match the token email against `OWNER_EMAIL`.
- Added a database-side Auth trigger that rejects all providers except Google and rejects every email except the configured owner. The owner email is intentionally unset, so account creation currently fails closed.
- Added an Auth trigger that automatically creates the matching `public.users` profile using the exact `auth.users.id` UUID.
- Applied both single-owner guard migrations to the Supabase project. Verification showed zero Auth users, zero application users, zero topics, and both database triggers present.
- Added `AUTH_MODE=supabase` to the dedicated local API command, `npm run dev:supabase`, and a safe `.env.supabase.example` template. The old cookie-based API auth remains available only outside Supabase mode so existing legacy tests and reference behavior are not broken.
- Added an authenticated Calendar OAuth URL endpoint so the Supabase bearer token is sent before redirecting the browser to Google's consent screen.
- A Supabase-specific TypeScript check passed after the first complete auth implementation. A later CI run exposed a missing import in the preserved legacy auth branch; this was corrected. The newest CI run is still pending.
- The general CI run previously passed lint and production build, but its legacy test suite failed because the API was temporarily enforcing Supabase JWT auth in the default test mode. The API now selects the legacy cookie path unless `AUTH_MODE=supabase`; the rerun is pending.

### Configuration still required before a real sign-in

1. The owner must provide the exact Google account email. It will be set in Supabase's private `private.owner_config` row and in the API's `OWNER_EMAIL` environment variable; it will not be committed to Git.
2. Enable Google as the only Supabase Auth provider and configure its Google OAuth credentials and redirect URLs.
3. Add local Supabase URL, public anon/publishable key and database pooler URL to the local environment file.
4. Configure Calendar's separate Google OAuth client and encryption key when Calendar migration testing begins.

No Supabase Auth account has been created. No Firebase production resource, live user data, deployment, or production traffic has been changed.

### Remaining feature-parity work

Authentication is only the foundation, not the completed migration. MCP OAuth/Streamable HTTP, all MCP read/write tools and approval flows, full Calendar worker/reconciliation, push notifications, account deletion, offline persistence and multi-device conflict handling still require porting and acceptance tests. Do not mark migration complete until those features work end-to-end.


## Final hosting target and deployment authorization

The completed Supabase-backed application must be deployed to Vercel after the migration is fully implemented and all required acceptance tests pass. The user has explicitly authorized this final Vercel deployment as part of the completion task.

Deployment is a final release gate, not an intermediate migration step:
- Do not deploy an incomplete or partially migrated application.
- Before deployment, verify the production build, automated tests, Supabase Auth and owner allowlist, database/RLS policies, all topic and review flows, FSRS-7 scheduling, offline and multi-device synchronization, MCP OAuth and Streamable HTTP behavior, Google Calendar synchronization and durable jobs, push behavior where supported, export/deletion, and security checks.
- Confirm that Vercel runtime capabilities support the chosen MCP and worker architecture; use an appropriate separate durable runtime if Vercel Functions cannot provide required long-lived or background behavior.
- Configure production secrets only in Vercel's encrypted environment settings; never commit them or expose service-role credentials to the browser.
- Deploy a preview first, run end-to-end smoke tests against the preview, then promote/deploy production.
- Keep the existing Firebase production site and data intact until the Vercel production deployment has been verified. Do not delete Firebase resources or perform an irreversible cutover without a separate explicit instruction.
- Target hosting: Vercel. Target database/auth: the existing Supabase project `blind-spot-interval`.


## Database security and MCP groundwork update

- The browser does not use Supabase's public Data API for application data; it talks to the authenticated Fastify API. The public schema's inherited `PUBLIC` usage grant and explicit `anon`/`authenticated` schema/table/sequence/function grants have been revoked. Verified: `anon` and `authenticated` have no public-schema usage and no table grants; the trusted `postgres` and `service_role` database roles retain the required schema usage.
- The 28 application tables have RLS enabled. Owner-readable policies remain for the limited authenticated read paths, but the browser Data API is not part of the application data plane. Server-only operational tables intentionally have no client policies.
- Supabase security advisors still report 17 informational `rls_enabled_no_policy` findings for server-only operational tables. These are not public access paths after the schema privilege revocation; keep the advisor findings visible and re-check after each schema change.
- Added the missing MCP grant metadata needed for independent AI-client grants: opaque grant handles, client name/host, connection timestamp, grant expiry, account-level expiry notices and authorization reset state.
- Added indexes for operational foreign keys and a partial unique index enforcing at most one active grant per owner/client.
- Added the first PostgreSQL-backed MCP OAuth provider implementation in `apps/api/src/connect/oauth.ts`. It uses the new `mcp_clients`, `mcp_grants`, `mcp_ephemeral`, `mcp_accounts`, `mcp_configuration` and `rate_limits` tables. This is an implementation foundation only; it is not yet wired into the HTTP server or verified end-to-end.
- Supabase's current migration history was reconciled with repository migration filenames. Migration file prefixes now match the applied version IDs, including the two recorded idempotent single-owner guard entries. Do not use the legacy `packages/database/migrate.ts` runner for Supabase migrations; it targets the separate legacy PostgreSQL test database.
- The remaining MCP work is to port SQL-backed read/write tools and approval actions, wire OAuth/MCP routes into the API, test ChatGPT/Claude/Gemini-compatible clients independently, and prove stateless Streamable HTTP behavior on the final Vercel runtime.


## MCP PostgreSQL port — implementation status (not yet acceptance-tested)

- Ported the MCP OAuth provider to PostgreSQL persistence. It uses opaque, hashed ephemeral authorization codes/access/refresh tokens, PKCE, dynamic and configured static clients, client authentication, per-client scopes, refresh-token replay detection, grant expiry/revocation, consent state, rate limits, and per-application approval mode.
- Static MCP clients are persisted to `mcp_clients` on lookup so the `mcp_grants.client_id` foreign key is valid for both static and dynamically registered clients.
- Ported all nine existing read tools to SQL-backed queries: topic listing/details, due reviews, review history, topic history, learning statistics, weak-topic ranking and learning profile. Analytics remain bounded and explicitly report sampling coverage.
- Ported the three existing write tools: create topic, complete review, and reschedule review. Durable `mcp_actions` records now store the original payload, preview, grant handle, approval expiry, automatic/manual execution mode and receipt. Idempotency keys are scoped by user, client and action type.
- Mutation execution uses transaction guards: the active account, grant, scope, approval mode and reviewed target are rechecked inside the same database transaction as the topic/review mutation. Action completion and its receipt commit atomically with the underlying change.
- Restored Calendar-aware conflict checks for topic creation, review completion, manual rescheduling and automatic rescheduling. A changed preview causes the MCP mutation transaction to roll back rather than silently applying a stale schedule.
- Ported the existing stateless JSON Streamable HTTP MCP handler and OAuth/account routes into the Fastify API. Added a local Express adapter, form-body parsing, public OAuth route exemptions, and Vite proxy-compatible paths.
- MCP remains disabled in `.env.supabase.example` until end-to-end tests pass and its production client redirect allowlist and secrets are configured. No MCP account grants or tokens have been created in Supabase yet.
- **Not yet verified:** the latest Supabase typecheck and full CI runs are queued. OAuth authorization-code exchange, client registration, token refresh/replay, each read/write tool, confirmation UI, multi-client revocation, and the final Vercel runtime still require end-to-end acceptance tests. Do not claim MCP feature parity until these tests pass.


---

## Execution update — 2026-12-16

This section records changes made after the original migration plan was written. It does not mark the migration complete.

### Completed in this execution pass

- Corrected Vercel rewrites for the MCP OAuth authorization-server and protected-resource discovery paths.
- Fixed the Supabase account-deletion frontend TypeScript error.
- Fixed the recent-authentication deletion flow so a stale session redirects to Google and does not submit the destructive request until the user returns with a fresh session; the confirmation dialog resumes after the callback.
- Strengthened API authentication by checking the Supabase session row and deriving recent authentication time from the JWT AMR claim.
- Added tests for owner identity, missing/revoked sessions and AMR authentication timestamps.
- Added a migration-specific CI workflow that includes typecheck, lint, unit tests and a Supabase production build.
- Added Supabase Web Push API routes for device registration/removal, preferences and test notifications.
- Added transactional review-notification queue projection through PostgreSQL triggers.
- Added durable push delivery, retry, expiration cleanup, quiet-hour handling, timezone-aware daily summaries and VAPID support.
- Added unit tests for push endpoint validation, quiet hours and timezone-aware summary scheduling.
- Applied the push migration to Supabase. The applied migration version is `20261215224343`; the repository migration filename has been aligned to that exact version.
- Added deployment documentation for Supabase Auth, Google Calendar, Vercel secrets, Vault and the worker schedule.
- Reduced the Vercel worker's Calendar batch size to one job per invocation to leave execution time for push and deletion work.

### Verified against the active Supabase project

- Project status: ACTIVE_HEALTHY; Frankfurt region.
- Database is a clean installation; no Firebase application data was imported.
- The migration history includes the push migration.
- The new push columns, triggers and functions exist.
- The push projection function's empty-user smoke test succeeds.
- PostgreSQL successfully parses the push queue's idempotent upsert plan.
- `pg_cron`, `pg_net`, `pgcrypto` and Supabase Vault are installed.
- No Cron jobs are currently scheduled.
- No owner email is configured in `private.owner_config`.
- The private owner configuration table has RLS disabled. A privilege check confirmed that anon, authenticated and service_role lack schema/table access; the postgres role has access. The RLS warning remains open for explicit review.

### Still incomplete or blocked

- The latest code has not yet received a successful CI run. The previous CI run failed at the TypeScript build stage; the reported type error has been corrected, but the new commit has not been re-tested by GitHub Actions.
- Local execution of the repository test suite is unavailable in this execution environment because GitHub cannot be reached from the local container.
- The Google Calendar port still needs parity work for generation fencing, safe watch-channel replacement, incremental synchronization, conflict handling, reconciliation and disconnect/revocation.
- Push delivery has not yet been verified with a real browser subscription and configured VAPID keys.
- The worker is not yet scheduled. The schedule must be created only after the Vercel worker URL and matching `WORKER_SECRET` have been configured.
- MCP has not yet passed independent real-client interoperability tests for ChatGPT, Claude, Gemini and another compatible client.
- Google OAuth provider configuration and Calendar credentials have not been supplied/configured for the Supabase/Vercel deployment.
- The owner email must be configured in both `OWNER_EMAIL` and `private.owner_config.owner_email`.
- No Vercel project is linked to this repository yet. No preview or production deployment has been created.
- Production deployment, production smoke tests, full security sign-off and final feature-parity acceptance remain pending.

The working branch remains `supabase-migration`. Do not merge it into `main` or disable Firebase production before the remaining acceptance criteria pass.
