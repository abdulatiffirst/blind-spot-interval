# Firebase → Supabase Compatibility Audit

Date: 16 December 2026  
Scope: source-code and schema audit only. No production data was read or copied. No Firebase production configuration was changed.

## Executive finding

The first Supabase schema is **not yet a drop-in representation of the current Firebase production model**. The repository contains a useful legacy PostgreSQL implementation, but that implementation is older and has a different identity/session model. Reusing it unchanged would risk losing current Firebase-era behavior.

Do not implement the auth cutover or import production data against the initial schema. First reconcile the schema with the current Firebase domain and operational state described below.

## Current production architecture observed in the repository

- React/Vite PWA frontend.
- Firebase Authentication; the HTTP API accepts verified Firebase ID tokens and specifically requires the Google sign-in provider.
- Firestore is the current source of truth. Browser Firestore rules deny all writes; domain mutations go through the trusted API.
- Firebase Functions v2 hosts the HTTP API, Firestore job trigger and scheduled maintenance.
- The HTTP API exposes the BSI domain API and the Streamable HTTP MCP endpoint.
- MCP Connect has its own OAuth authorization server, PKCE, registered clients, per-client grants, scopes, approval settings, action confirmation and revocation.
- Google Calendar uses encrypted refresh credentials, OAuth state, generation-aware sync, durable jobs, retries, watch channels, incremental sync and reconciliation.
- Web Push is implemented as an optional feature with per-device subscriptions and a queue.
- Account deletion is asynchronous and includes Calendar token revocation, MCP cleanup, user data deletion and Firebase Auth deletion.

## Current Firestore model and required PostgreSQL representation

| Firebase path / record | Current purpose and observed fields | Initial SQL schema status |
|---|---|---|
| `users/{firebaseUid}` | Identity/profile plus `email`, `display_name`, `timezone`, `revision`, `topicIndexVersion`, `created_at`, `deleting` | `users` exists, but revision/index/deletion state is absent. UUID internal ID and Firebase UID mapping need an explicit migration rule. |
| `users/{uid}/preferences/default` | Full scheduling preferences and language; defaults are merged by the domain layer | `user_preferences.settings` JSONB can hold this, but exact defaults, versioning and timezone synchronization need parity tests. |
| `topics/{id}` | `user_id`, title, initial knowledge, importance, target retention, duration, status, tags array, `pendingScheduleId`, timestamps, `nextReviewAt`, `importanceOrder` | `topics` lacks pending schedule pointer, tag projection and sort projections. Current sort fields are derived and should either be stored consistently or replaced with equivalent indexed queries. |
| `topicMaterials/{topicId}` | One document per topic containing an `items` array of text, safe URL and position | Initial `topic_materials` models one row per material. This is a valid normalized design only if adapter/import logic preserves ordering, URL semantics and empty arrays. |
| `tags/{sha256(normalizedName)}` | User-scoped tag ID, name and normalized name; topics also carry denormalized tag names | SQL tags and topic_tags exist. Stable ID mapping and the denormalized topic tag projection must be reconciled. |
| `memoryStates/{topicId}` | FSRS card, stability, difficulty, algorithm version, parameters, review count, last review, `latestReviewId`, `latestRating` | SQL table exists, but latest review pointer and latest rating are missing. |
| `reviewSchedules/{scheduleId}` | Topic, ideal/scheduled timestamps, duration, status, mode, adjustment reason, recovery flag and created time | SQL table exists, but `recovery` is missing. Preserve IDs and exact timestamp values. |
| `reviewHistory/{scheduleId}` | Original/mapped rating, completion time, previous/new state, FSRS log, algorithm version, parameters, optional correction timestamp | SQL `review_logs` mostly maps. Verify JSON serialization and corrected-review behavior. |
| `reviewCorrections/{id}` | Review ID, old/new ratings, old state and correction timestamp | SQL table exists. |
| `calendarConnections/{uid}` | Encrypted tokens, scopes, connected flag, generation, calendar ID, sync token, watch channel state, pending watch state, reconcile/outbound/inbound job pointers, repair state, last sync and error | SQL table is incomplete: generation, pending channel fields, job pointers and repair/reconciliation metadata are missing. |
| `calendarEvents/{scheduleId}` | Google event ID, etag, sync status, deletion count, last deleted time, published hash/start/end | SQL table lacks published hash/start/end and should retain exact external-event reconciliation metadata. |
| `syncJobs/{jobId}` | UID, job type, generation, status, attempts, retry time, creation time, schedule IDs, full/periodic outbound mode, reset cursor, lease token/expiry, error and TTL expiry | SQL table is incomplete: generation, schedule IDs, mode flags, reset cursor, lease token/lease expiry and expiry are missing. |
| `syncLocks/{uid}`, `calendarOAuthLocks/{uid}` | Per-user worker and Calendar OAuth mutual exclusion leases | No equivalent tables in initial schema. Need explicit transactional lock/lease design. |
| `oauthStates/{hash(state)}` | Calendar OAuth state, UID, PKCE verifier and expiry | SQL `oauth_states` is shaped for the legacy login/calendar OAuth flow; current Firebase Calendar flow differs. Do not conflate it with MCP ephemeral OAuth state. |
| `mcpAccounts/{uid}` | Per-user MCP client grants, scopes, expiry, approval mode and recent grant expiry/reset state | Missing. Must preserve per-application authorization and approval preferences. |
| `mcpEphemeral/{hash(kind:value)}` | Short-lived MCP consent, authorization-code and token/grant transient state with TTL | Missing. Needs secure expiring persistence and atomic consume semantics. |
| `mcpClients/{clientId}` | Dynamic OAuth client registration details and expiry | Missing. |
| `mcpActions/{actionId}` | Idempotent write request, preview, approval state, signature, grant identity, expiry and receipt | Missing. Critical for MCP confirmation and exactly-once write behavior. |
| `rateLimits/{key}` | Per-minute request counters with expiry | Missing. Add bounded atomic rate limiting or an equivalent trusted edge/service implementation. |
| `mcpConfiguration/gemini` | Optional Gemini redirect registry | Missing; may be represented as protected server configuration rather than user-facing data. |
| `accountDeletions/{hashedUid}` | Deletion workflow state, retries, lease and late-arriving Calendar tokens | Missing. Account deletion must be ported before auth migration/cutover. |
| `pushSettings/{uid}`, nested `pushDevices`, `pushQueue` | Device subscriptions, notification preferences, device count, badge/binding, scheduled notification queue and seed cursor | Entirely absent from initial SQL schema. Preserve if push notifications are part of the feature set for migration. |

## Critical compatibility gaps in the first Supabase schema

1. **Identity mismatch:** Firebase uses a Firebase UID as the primary owner key. The new database uses UUID application IDs and optional `firebase_uid` mapping. The mapping must be deterministic, unique and transactionally created. Do not assume Firebase UID equals Google `sub`, email or Supabase Auth UUID.
2. **Current Firebase Auth differs from the legacy PostgreSQL auth:** Current production verifies Firebase ID tokens and enforces Google sign-in. The old PostgreSQL API performs its own Google OIDC flow and cookie sessions. The legacy implementation is reference material, not the selected identity contract.
3. **Review state is incomplete:** recovery flags, latest-review pointers/ratings and user revision fields are necessary for current behavior, concurrency and correction semantics.
4. **Calendar state is incomplete:** generation fencing, pending watch state, job pointers, published event snapshots, lease fields and reconciliation state are necessary to avoid stale workers overwriting newer connections or events.
5. **MCP persistence is missing:** the initial SQL schema cannot yet support the current OAuth server, dynamic client registration, grants, per-connection scopes, approval modes, consent/authorization-code lifecycle, action confirmation, idempotency, revocation and rate limits.
6. **Push and deletion are missing:** these are current production capabilities and must be explicitly preserved or consciously scoped out before cutover.
7. **The initial schema's normalized materials/tags design differs from Firestore's denormalized documents:** adapter and import transformations must preserve semantics, stable IDs, tag ordering/normalization and material positions.
8. **RLS is not the whole authorization design:** browser access currently is read-only; all domain writes, MCP, OAuth, Calendar tokens, job leases and account deletion remain trusted-server operations. Do not grant browser write access simply to make the new client work.

## Recommended target architecture

- Keep the React PWA as a client of a trusted BSI API for domain mutations and MCP/OAuth operations.
- Use Supabase Auth only after proving Google-only login, stable identity mapping, session refresh/revocation behavior and a staged migration path for existing Firebase users.
- Use PostgreSQL as the canonical transactional store. Preserve owner isolation with RLS for any direct client reads, and keep sensitive operational tables private to trusted server code.
- Port FSRS and scheduling logic from the shared packages without changing algorithms or serialized review snapshots.
- Port MCP Connect as a distinct security subsystem. Keep grants, scopes, approval modes, dynamic clients, ephemeral OAuth records, action confirmations and idempotency separate from ordinary topic data.
- Port Calendar sync using generation fencing, durable leases, per-user serialization, retries/backoff, watch renewal, incremental sync and reconciliation.
- Port account deletion and push notification lifecycle before feature parity is claimed.
- Prove the target runtime for long-lived/streamable MCP requests and background workers before choosing a hosting platform. Supabase database availability alone does not prove that the full service can run on the free tier.

## Work sequence and gates

### Gate A — schema reconciliation (current)
- Expand the SQL schema to cover all current Firebase fields and operational collections.
- Decide which derived Firestore projections remain stored and which become SQL queries.
- Add indexes and constraints only after checking real query patterns.
- Re-run Supabase security/performance advisors and ownership tests.

### Gate B — backend compatibility layer
- Build a server-side repository interface with Firebase and PostgreSQL implementations or a test-only adapter seam.
- Keep domain logic shared; avoid changing FSRS/scheduling semantics during storage migration.
- Add parity tests for create/edit/archive/restore, review completion, duplicate completion, correction, rescheduling, daily limits and multi-device concurrent writes.

### Gate C — identity and MCP
- Prototype Google sign-in with Supabase Auth in an isolated test environment.
- Map existing Firebase UID to a Supabase Auth user without relying on email as a unique identity.
- Port MCP OAuth and tool persistence, then test ChatGPT, Claude and Gemini flows, read/write scopes, confirmation and revocation.

### Gate D — Calendar, push and deletion
- Port Calendar OAuth/token encryption and sync worker semantics.
- Port notification subscriptions and queue if retaining push.
- Port deletion with credential revocation, retries and idempotent cleanup.

### Gate E — migration and cutover
- Export a consistent Firebase snapshot, transform it, import into staging and compare counts/hashes/review snapshots.
- Run dual-read or shadow parity tests without production writes.
- Obtain explicit approval before production import, auth switch, traffic cutover or Firebase decommissioning.

## Current decision

**Do not build the auth adapter or run a production import yet.** First update the target schema for the current Firestore model and the MCP/Calendar operational state. The initial SQL migrations are a scaffold and should not be treated as feature-complete.


## Execution update — 16 December 2026

- Inspected the deployed Supabase schema and confirmed the project is `ACTIVE_HEALTHY`; all application tables are empty.
- Applied migration `preserve_firebase_document_ids` successfully. It changes `topics.id`, `tags.id`, and dependent topic/tag foreign-key columns to `text`, preserving the SHA-256 hex identifiers used by current Firebase code. It also adds `users.revision` and `users.topic_index_version`.
- RLS policies that depended on altered columns were dropped and recreated within the migration. Supabase's security, performance and health checks returned no warning-or-higher findings after the change.
- Important adapter requirement: current Firestore `topicMaterials/{topicId}` stores an `items` array, while SQL stores one material per row. The adapter must map the array to ordered rows and reconstruct it on reads.
- Important transaction requirement: current `mutate()` increments the owner user's revision inside the same Firestore transaction as domain writes. The PostgreSQL adapter must serialize per-user mutations and increment `revision` atomically; independent CRUD statements are not equivalent.
- No auth adapter, production import, MCP deployment, Calendar migration or production cutover has been performed.


## Schema expansion — 16 December 2026

Applied Supabase migration `add_firebase_operational_state` to the new, empty project. It is additive and does not import or modify Firebase production data. It adds user deletion state; topic projections; latest-review metadata; schedule recovery state; Calendar generation, pending-watch, reconciliation and job-pointer fields; Calendar event published snapshots; durable job generation, schedule lists and leases; per-user sync and Calendar OAuth locks; account-deletion workflow; MCP client/grant/ephemeral/action/configuration/rate-limit tables; and Web Push settings/devices/queue tables. All new operational tables have RLS enabled and no authenticated-client policies. This is a target-schema scaffold: exact field mapping, constraints and transaction semantics still require comparison with source call sites and tests before adapters are implemented.


## Drizzle alignment update — 16 December 2026

The existing Drizzle schema was partially aligned with the deployed target schema on branch `supabase-migration`:

- Topic and tag IDs and all topic foreign-key columns now use text to match Firebase SHA-256 IDs.
- The user model now represents the Supabase Auth UUID, Firebase UID, optional Google subject, revision, topic-index version and account-deletion state.
- Topic projections, latest-review metadata and review-schedule recovery fields were added.
- Calendar connection generation/pending-watch/reconciliation fields, Calendar event published snapshots, and sync-job generation/lease fields were added.

This is not yet a complete Drizzle schema: the new operational tables (MCP, locks, deletion queue, push and rate-limit state) still need typed declarations, and the repository has not yet been typechecked in a build environment. Do not use the current Drizzle schema for production writes until schema parity and compile/integration tests pass.


## Scope change — clean Supabase installation

The user confirmed that no Firebase application data needs to be migrated. The Supabase project is intentionally a fresh install. Firebase UID and Google-subject compatibility are not required. The application profile now uses the Supabase Auth UUID directly as `public.users.id`; the previous `auth_user_id`, `firebase_uid`, and `google_sub` bridge fields were removed from the empty Supabase schema. No production Firebase records were imported.
