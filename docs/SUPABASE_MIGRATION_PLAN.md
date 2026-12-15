# Supabase migration plan

## Goal

Move Blind Spot Interval to a zero-cost-first Supabase architecture while preserving product behavior. The new Supabase installation will start with an empty database: **no Firebase users, topics, tags, review history, schedules, preferences, or Calendar data will be migrated or imported.** This does not authorize production cutover or deletion of Firebase resources.

## Target architecture

- Frontend: existing React/Vite PWA, deployed as static assets (initially Cloudflare Pages Free or another verified no-cost static host).
- Identity: evaluate Supabase Auth with Google OAuth as the preferred consolidated option. Keep Firebase Authentication as a temporary compatibility option until identity migration is tested.
- Database: Supabase PostgreSQL, with Drizzle/Postgres domain persistence where appropriate.
- API: port the existing Fastify route/domain behavior into Supabase Edge Functions only where runtime compatibility is verified. Keep shared domain and scheduling packages independent of the hosting runtime.
- MCP: preserve the existing Streamable HTTP protocol, tool names/schemas, per-client scopes, consent/approval modes, OAuth discovery and revocation. Validate long-lived streaming and OAuth compatibility before choosing Edge Functions as the final MCP host; do not weaken authentication or expose service-role credentials.
- Calendar: preserve separate Google Calendar consent, encrypted refresh grants, idempotent event writes, inbound incremental sync, durable outbox/jobs, retry/backoff, watch renewal and reconciliation. Use PostgreSQL transactions and scheduled invocation; verify the free-plan runtime limits.
- Realtime: use Supabase Realtime only as a notification/refresh mechanism; PostgreSQL remains the source of truth.
- Backups: implement user-controlled export and an independent scheduled database export because the Free plan does not provide automatic backups.

## Repository findings

- Current production app uses Firebase Authentication, Firestore, Cloud Functions v2 (Node 24), and Firebase Hosting.
- Current Firestore rules permit owner reads of safe user documents and deny browser writes; server API is the mutation boundary.
- Domain behavior includes FSRS-7, transactional exactly-once review completion, audited latest-rating correction, availability scheduling, topic materials/tags and user preferences.
- Calendar uses a separate OAuth grant, AES-256-GCM encrypted refresh tokens, durable jobs, retry/backoff, incremental sync, push-watch renewal and reconciliation.
- Legacy PostgreSQL implementation remains in apps/api, apps/worker and packages/database. It contains Fastify, postgres.js, Drizzle schema and migrations. It predates the Firebase model and uses Google OIDC sessions / UUID user IDs, so its schema is not assumed to be a drop-in match for Firebase Auth UIDs.
- Current MCP server is implemented under functions/src/connect and uses the MCP SDK plus custom OAuth/consent/approval logic. Porting it requires a runtime compatibility spike, not a simple database connection change.
- No Supabase project named Blind Spot Interval was found in the connected account at audit time.

## Migration principles

1. No production writes or destructive changes until a tested staging project and explicit cutover approval exist.
2. Export and verify all existing data before migration.
3. Preserve review IDs, timestamps, FSRS card snapshots, parameters, algorithm version and corrections.
4. Preserve owner isolation with PostgreSQL Row Level Security and server-side authorization. Never expose the service-role key in the browser.
5. Preserve all MCP tool names, schemas, scopes, approval behavior and OAuth security.
6. Keep Calendar refresh tokens encrypted; secrets belong in managed secrets, never source control or client bundles.
7. Do not replace the production backend until parity tests pass.
8. Do not configure a paid plan or create a resource with a non-zero quoted cost without explicit user approval.
9. Keep Firebase available for rollback until the new system has passed live acceptance.
10. Verify quota behavior and export recovery on the actual Free plan.

## Staged implementation

### Stage 0 — Audit (completed)
- Inventory current Firebase routes, Firestore collections, security rules, triggers, scheduled jobs and MCP tools.
- Inventory legacy PostgreSQL migrations, schema and domain/API code.
- Compare current Firestore model with legacy SQL model.
- Identify runtime blockers for MCP and Calendar on Edge Functions.
- Record test and rollback requirements.

### Stage 1 — Supabase project and schema design
- Create a dedicated Supabase project only after the user selects the organization and the creation quote is confirmed to be $0.
- Use a region selected for acceptable latency and data residency.
- Design a new canonical PostgreSQL schema keyed to the chosen auth identity.
- Add RLS policies and indexes; test cross-user isolation.
- Do not import production data yet.

### Stage 2 — Auth and persistence adapter
- Implement Google OAuth with Supabase Auth, or a temporary verified Firebase-token bridge if needed.
- Add typed repositories and API adapter.
- Port domain operations while retaining transaction boundaries and idempotency.
- Add schema migrations and local integration tests.

### Stage 3 — MCP compatibility spike and migration
- Prove Streamable HTTP request/response and streaming behavior on the intended host.
- Preserve OAuth metadata, PKCE, token lifecycle, scopes, per-client approvals and revocation.
- Port every existing tool and test both read and write paths with ChatGPT, Claude and Gemini.

### Stage 4 — Calendar and jobs
- Port OAuth callback and encrypted token lifecycle.
- Implement durable outbox, leases, retries, backoff and idempotency in PostgreSQL.
- Implement scheduled reconciliation and watch renewal.
- Test inbound changes, outbound updates, deletes, reconnects and stale workers.

### Stage 5 — Data migration and parity
- Build a read-only Firebase export and deterministic import.
- Validate counts, ownership, IDs, review history, FSRS state and Calendar connection state.
- Run dual-read or staging parity checks; avoid unsafe dual-writes.
- Test restore from an independent export.

### Stage 6 — Cutover
- Only after explicit approval: freeze writes briefly, export final delta, import, validate, switch frontend/API, and monitor.
- Keep Firebase deployment and export available for rollback.
- Remove Blaze dependencies and paid resources only after successful acceptance.

## Acceptance checklist

- [ ] Google sign-in through Supabase Auth (no Firebase identity mapping)
- [ ] Strict owner isolation and RLS tests
- [ ] Topic/tag/material CRUD
- [ ] FSRS-7 review scheduling parity
- [ ] Exactly-once review completion and latest-rating correction
- [ ] Review history and statistics
- [ ] Multi-device synchronization
- [ ] Offline PWA behavior
- [ ] MCP tools: full read/write parity
- [ ] MCP OAuth discovery, PKCE, scopes, approval and revocation
- [ ] ChatGPT, Claude and Gemini live connection tests
- [ ] Google Calendar OAuth and full sync lifecycle
- [ ] Durable retries, reconciliation and watch renewal
- [ ] Backup export and restore test
- [ ] Free-tier quota and inactivity behavior
- [ ] Production rollback test (Firebase remains untouched during migration)

## Project decision\n\nThe user selected the existing Supabase organization and approved project creation at a quoted $0/month. The dedicated project exists and is active.\n\n## Execution status — 16 December 2026

- Supabase project created: `blind-spot-interval` (`mqupnlmgvsftulwdzvnn`), Frankfurt (`eu-central-1`), initial project quote $0/month.
- Existing Supabase project `true-alarm` was paused at the user's direction to free an active Free-project slot. Its data was not deleted.
- Initial PostgreSQL schema applied as migration `20261215204208_initial_bsi_schema`.
- RLS helper hardening applied as `20261215204337_tighten_rls_helper`.
- Schema currently contains the core domain tables: users, user_preferences, topics, topic_materials, tags, topic_tags, memory_states, review_schedules, review_logs, review_corrections, calendar_connections, calendar_events, sync_jobs, sessions and oauth_states.
- Every application table has RLS enabled. Browser-facing policies currently permit owner-scoped reads only; no browser write policies have been added. Sensitive Calendar credentials, worker jobs, OAuth state and server sessions have no authenticated-client policies.
- Supabase security/performance/health checks currently report no issues at warning severity or above.
- The new database is empty. No Firebase users, topics, reviews, Calendar tokens or other production data have been copied.
- Firebase production remains unchanged. No hosting, authentication, MCP endpoint or production traffic has been switched.

## Next work

1. Commit the exact applied SQL migrations into this repository and verify schema drift.
2. Audit current Firebase collection shapes against every SQL column, including user revision/deletion state and Calendar job generation/lease metadata; add missing fields before data import.
3. Build a deterministic Firebase UID to Supabase Auth user/profile mapping and test Google sign-in without changing production auth.
4. Port and test all domain transactions, FSRS-7 behavior and MCP tools.
5. Prove the MCP Streamable HTTP/OAuth deployment runtime before selecting the hosting target.
6. Only then prepare a reversible test-data import and parity suite. Production import and cutover still require separate explicit approval.


## Compatibility audit result — 16 December 2026

The source audit is documented in [`docs/FIREBASE_SUPABASE_COMPATIBILITY_AUDIT.md`](./FIREBASE_SUPABASE_COMPATIBILITY_AUDIT.md).

The initial schema is a scaffold, not yet feature-complete. Important current Firebase state not yet represented includes user revision/deletion state, topic sort/pending-review projections, memory latest-review metadata, schedule recovery flags, Calendar generation/watch/job metadata, durable worker leases, MCP grants/ephemeral OAuth/client registrations/action confirmations/rate limits, account-deletion workflows, and Web Push settings/devices/queues.

The legacy PostgreSQL API uses its own Google OIDC and cookie-session flow. Current production instead verifies Firebase ID tokens and requires Google sign-in. Therefore the legacy auth implementation is reference material only; it is not a drop-in replacement.

**Gate:** schema reconciliation must be completed before implementing the authentication adapter or importing any production data. Firebase remains the production source of truth.


## Updated implementation direction — fresh Supabase install

- User explicitly confirmed that the Supabase database may remain clean; no existing Firebase application data needs to be carried over.
- Firebase-specific UID compatibility, identity bridging, data export/import, and historical record conversion are out of scope.
- Supabase Auth UUID becomes the only canonical application user identity.
- New database records are created naturally as users begin using the Supabase version.
- Feature parity remains mandatory: topics/materials/tags, FSRS-7, schedules, review logs/corrections, preferences, multi-device sync, PWA/offline behavior, Google Calendar, MCP OAuth/tools/approvals, and account lifecycle.
- Firebase production remains unchanged and is not connected to the new app during implementation.
- The prior Firebase compatibility migration is now considered transitional scaffolding; simplify it safely on the empty Supabase project rather than carrying legacy identity fields into the final schema.


## Implementation progress — clean-install foundation

- Updated this plan to remove all Firebase data import/export and identity-mapping work.
- Applied `clean_supabase_auth_identity` to the empty Supabase project. `public.users.id` is now the same UUID as `auth.users.id`, enforced by a foreign key with cascade delete. Firebase UID and Google-subject bridge columns are removed.
- Updated `current_app_user_id()` to resolve directly to `auth.uid()`; the users self-read policy now checks `id = auth.uid()`.
- Completed Drizzle declarations for the operational tables (MCP OAuth/client/grants/actions, account deletion, locks, rate limits, push settings/devices/queue) and aligned topic/tag relation IDs with the deployed text columns.
- Added a branch-only GitHub Actions typecheck workflow. A workflow run has not yet been observed, so TypeScript compilation is **not yet verified**.
- Verified live database state: project is active; application users/topics/review logs/MCP grants/Calendar connections are all zero rows; legacy identity columns are absent; the Auth foreign key and users self-read policy exist.
- Supabase issue checks returned no warning-level issues. Security advisor reports informational `RLS enabled, no policy` findings on server-only operational tables; this is intentional for tables that must not be exposed directly to authenticated clients. Server-side access must use a trusted backend and narrowly scoped credentials.

### Current gate

Before implementing the auth adapter, verify the Drizzle schema with a real TypeScript typecheck and review how the current frontend and API consume identity. Then implement Supabase Google sign-in and profile bootstrap in the migration branch only. No production auth or traffic changes.
