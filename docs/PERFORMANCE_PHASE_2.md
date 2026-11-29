# Blind Spot Interval performance phase 2

The baseline is Phase 1 merge `ce1e5cd29ee6658dce8d16e50ad65ac3a7ec589a`. The first [performance report](PERFORMANCE_STABILITY.md) and [measurements](performance-stability-benchmarks.json) remain the reference for the public shell, caching, lazy Functions entry point, concurrency and the original resource model. The [Phase 2 measurements](performance-phase-2-benchmarks.json) contain the paired fixture counts and individual browser, scheduler, idle and startup samples.

## Firestore scheduling and MCP

Automatic placement orders eligible study days by the lower bound of the existing score. It reads busy reviews for a day, stops once no unread day can win, and uses one remaining bounded envelope after two focused queries if needed. The query retains a 180-minute lookback for overlapping sessions. Mutation paths use their existing owner transaction, including review completion, corrections, topic changes, returning to automatic scheduling and Google event-deletion recovery. Preview uses a read-only snapshot across its queries. Manual actions keep the existing single interval and approval checks. Bulk preferences and Calendar availability sweeps retain a shared in-memory set because earlier moves affect later decisions in the same operation.

MCP statistics counts at most 201 indexed entries in each of the topic and pending-schedule queries. It fetches those rows when the corresponding totals are available. When a total is already unknown, it joins the rows needed for review samples and any complete schedule totals. History range, sample limit, filters, grouping, ratings, topic names and coverage fields are preserved. Profile and weak-topic tools still fetch the samples they use for ranking.

| Alternative                                      | Trade-offs                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep one broad conflict read                     | One query round trip and simple transaction code. Document transfer, interval parsing and transaction read footprint scale with every review in the 30-day envelope.                                                                                                                         |
| Focused day reads with a fallback                | A common placement uses one query, with at most three serial queries per attempt in dense calendars. Low document return and less interval parsing in sparse cases. Dense clusters can still trigger a broad envelope and transaction retries. Existing writes, storage and indexes suffice. |
| Maintain a busy-slot or day-occupancy projection | Can make common availability checks cheaper. Every save, correction, bulk reflow and Google move would need atomic projection maintenance, with additional writes, storage, repair and migration. The slot grid would also need exact handling of duration and local-time boundaries.        |
| Add timestamp or state indexes                   | The pending/status and start-time index already supports the narrowed range. A second timestamp could exclude some lookback rows, at the cost of backfilling and indexing every write and measuring two-range index-entry usage.                                                             |
| Bounded MCP counts and joins                     | Two aggregate operations for unscoped statistics, plus a dependent fetch for complete collections. The largest collections stop returning unused documents. Small collections may pay an extra round trip. Writes and storage stay at their existing levels.                                 |
| Precompute analytics                             | Review-level counters might serve some reports faster. Corrections, tags, archived state, timezones, filters, bucketing and coverage make faithful maintenance substantially more complex. Each extra per-review write would need to earn back its storage, rebuild and operational cost.    |

The isolated scheduler compared 240 deterministic cases against Phase 1 across UTC, New York, Lord Howe and Kathmandu. All start times, modes and reasons matched, including recovery, manual warnings and dense overlap. The focused loader used one query in 185 cases, two in five and three in 50. Median time for one 240-case in-memory batch was 1,091 → 933 ms, with overlapping ranges. This measures the pure scheduler without Firestore latency. The `scheduleWithConflicts` query-count unit tests enforce one range for an isolated optimal day and a cap of three for dense calendars.

| Operation, 500 active topics and 10,000 reviews | Phase 1 report reads | Paired Phase 1 rerun reads |         Phase 2 reads | Writes before → after |
| ----------------------------------------------- | -------------------: | -------------------------: | --------------------: | --------------------: |
| Create topic                                    |                  514 |                        514 |                    15 |                 6 → 6 |
| Correct rating                                  |                  513 |                        513 |                    13 |                 9 → 9 |
| Concurrent completion with one duplicate        |                  369 |                        372 |                   263 |                 9 → 9 |
| MCP statistics handler                          |                  768 |                        768 | 303 plus 2 aggregates |                 0 → 0 |
| Manual review move                              |                   10 |                         10 |                    10 |                 4 → 4 |

These are returned Firestore documents, point reads and the minimum for empty queries in one synthetic run per size. Aggregations are separate. Billing for index entries needs production query telemetry. At 10 and 100 topics, MCP statistics still returned 63 and 404 documents respectively, with two additional bounded aggregates. In the dense fixture, single local timings were 376 → 228 ms for creation, 254 → 248 ms for correction, 169 → 138 ms for MCP statistics and 3,211 → 464 ms for concurrent completion. Contention and emulator retry variation make these timings descriptive. The existing response sizes and write counts were unchanged on these routes.

An aggregate that scans up to 1,000 index entries is billed as one read under published pricing. Query Explain can confirm the number of entries a deployed query actually scans. [Firestore pricing](https://cloud.google.com/firestore/pricing)

## Google Calendar

The worker checks whether a periodic job has a saved sync cursor, a successful event-list sync from the last 24 hours and zero event mappings. For that case it skips the incremental event list. A current mapping always retains its normal event processing. The watch-triggered list, initial cursor, user-initiated resync, the daily health check and `410` recovery all run as before. The independent primary-calendar free/busy check still runs for pending automatic reviews, and can queue conflict repairs. For users with no such reviews, it already exits before calling Google.

The worker uses a per-connection lease and generation checks. The webhook validates the channel and message sequence and queues inbound work. The watch requests a six-day expiration and starts renewal inside the final day. Healthy watches use an hourly fallback by default, plus jitter. Unwatched connections use a five-minute fallback, plus jitter. The app's watch is on the dedicated calendar, so notifications do not cover the user's separate primary calendar. Extending or removing the primary free/busy fallback would delay external-conflict recovery. Full outbound repair still publishes pending changes, while stable event IDs and content hashes prevent redundant event writes. OAuth refresh remains demand-driven. Failed operations retain bounded exponential backoff, Google `Retry-After` handling, an expired-lease recovery path and explicit resync.

| Synthetic periodic job with a recent cursor | Calendar calls | Firestore reads | Firestore writes |
| ------------------------------------------- | -------------: | --------------: | ---------------: |
| No mappings or reviews                      |          1 → 0 |         12 → 11 |            5 → 4 |
| No mappings, automatic reviews pending      |          2 → 1 |         14 → 13 |            5 → 4 |
| Mapped automatic reviews                    |          2 → 2 |         14 → 15 |            5 → 5 |

A failure that exhausts its ten attempts still requires the existing user-initiated outbound Resync to publish work again. Renewing a watch can briefly overlap notifications from the previous channel, which the webhook validation rejects after the channel changes. Live measurements of those rejected deliveries would determine whether it is worth adding a Google channel-stop request during each renewal.

The Phase 1 estimate of 21,092 Calendar API requests per day per 1,000 normal active accounts remains the conservative estimate for the same fully mapped workload. Under its assumptions, each eligible connected account with healthy watches avoids about 25 scheduled event-list requests a day, and each unwatched one avoids about 287. For example, 50 eligible watched connections in that model would avoid approximately 1,250 daily requests. Actual savings depend on which accounts have mappings, the watch health mix, the number of notifications and renewals, retries and external activity. The optimization adds one bounded Firestore existence read to recent-cursor periodic jobs, including mapped accounts. It can eliminate the cursor write on skipped passes and creates no storage or infrastructure requirement.

The dispatcher can enqueue up to 250 due connections per minute and separately recover up to 100 retries and 100 expired leases. Nominal capacity at exact five-minute or hourly intervals is about 1,250 or 15,000 connected accounts respectively. Jitter shortens intervals, bursts increase queue age, and function concurrency, retry volume and real Calendar latency reduce practical headroom. Calendar REST imposes per-project and per-user sliding-minute quotas, with 10,000 and 600 as the published defaults. Calendar API daily volume alone cannot establish minute headroom. Beginning April 1, 2027, the published Scaled Tier rate for this REST usage is $0.25 per 1,000 successful requests above 1 million successful requests per day. The actual quota and tier for the deployment were unavailable locally. [Calendar REST quotas](https://developers.google.com/workspace/calendar/api/guides/quotas) · [Workspace API pricing](https://developers.google.com/workspace/guides/quota-pricing)

## Startup and bundle sizes

The build emits a low-priority script preload for the existing Firebase Auth chunk on viewports at least 900 CSS pixels wide with a fine pointer. It leaves initialization in the existing effect. Route-level workspace and legal splitting, Firebase preferences loading and account cache isolation remain in place. Because Firebase Hosting serves a common HTML document, eligible desktop legal views may also download the deferred Auth chunk. They still do not initialize it. The public static entry imports neither Auth nor workspace JavaScript.

| Public metric, five runs per profile      | Phase 1 | Phase 2 |
| ----------------------------------------- | ------: | ------: |
| Desktop LCP, median ms                    |     256 |     168 |
| Desktop Google control enabled, median ms |     410 |     229 |
| Desktop renderer script CPU, median ms    |      75 |      55 |
| Mobile LCP, median ms                     |   1,348 |   1,416 |
| Mobile Google control enabled, median ms  |   2,052 |   2,119 |
| Requested JavaScript, gzip bytes          | 124,237 | 124,236 |
| Public Blind Spot API requests            |       0 |       0 |

The Phase 1 desktop readiness range was 315–482 ms. The final build recorded 226–308 ms, and an earlier five-sample run with the same preload recorded 259–498 ms. Mobile runs used 4× CPU throttling, 150 ms network latency and 1.6 Mbps downstream. Their LCP ranges of 1,172–1,516 and 1,376–1,560 ms overlap. Mobile JavaScript transfer changed by one byte and the preload added 81 bytes of total transfer. The mobile timing difference needs a production or longer lab sample before attribution.

Current production-build gzip measurements are 94,001 bytes for the public static JavaScript, 30,235 bytes for Auth and 189,245 bytes for the returning workspace static graph including the shell. The Functions entry is 1,885 raw bytes. Five fresh alternating imports of the two Functions builds had median entry discovery of 2,985 → 2,443 ms and RSS of 110.0 → 112.0 MB. Import timing is noisy and does not measure the first HTTP invocation, container launch or live Cloud Run memory utilization.

## Authenticated workspace

The Chromium benchmark uses built Hosting assets and the actual Functions, Auth and Firestore emulators. Three fresh browser contexts per profile time the synthetic credential exchange plus first usable Today view, a returning reload and the primary workspace actions. Mobile uses the same throttling as the public benchmark. The first sample in each process includes emulator startup. The reload measures a persisted login against a fresh document, with one Auth account lookup, one application profile request and one dashboard request. The runner also checks that a second account sees an empty library after the first account logs out.

The traces exposed an independent tags request inside the topic editor while its parent already loaded tags through React Query. The editor now uses the account-scoped cached tag suggestions. The workspace fetches on first use, invalidates the cache after topic writes and lets the user enter their own tags. The Firebase browser regression checks for one tag request up to the first submission while exercising notes and links. History is still optional for the review flow and is mounted only from topic details.

| Median interaction time, ms                           | Desktop Phase 1 | Desktop Phase 2 | Mobile Phase 1 | Mobile Phase 2 |
| ----------------------------------------------------- | --------------: | --------------: | -------------: | -------------: |
| Synthetic credential to usable Today                  |           1,007 |           1,037 |          4,333 |          4,347 |
| Returning Today                                       |             997 |             960 |          3,298 |          3,335 |
| Create topic with notes and a link                    |           4,259 |           1,101 |          4,658 |          4,126 |
| Navigate to the Topics list                           |             292 |             139 |            355 |            381 |
| Edit and see the updated title                        |           4,711 |           4,091 |          3,954 |          3,893 |
| Open review and see notes and link                    |             456 |             363 |            561 |            646 |
| Complete a review                                     |           1,148 |             234 |            288 |            346 |
| Open Calendar and see the toolbar                     |           2,483 |             982 |          1,035 |          1,058 |
| Open Settings and reach Calendar and Connect controls |             474 |             433 |            589 |            609 |
| Connect management readiness within Settings          |              92 |              63 |            133 |            141 |
| Switch language and persist it                        |             208 |             203 |            436 |            453 |

Across all six runs per build, creating a topic used three → two tag requests and editing used two → one, including the refresh after a write. Three repeated Today–Topics navigation cycles made zero network requests, and the signed-out observation after logout made zero application API requests. Every account switch showed the second account's empty library. The magnitude of the timing differences varies across samples because these interactions include emulator latency, Chromium input and rendering, and cache refreshes. The request counts are the reproducible resource improvement. Connect readiness is measured within the Settings step.

## Workspace idle verification

The two Chrome profiles ran concurrently for 361 seconds against the demo Firebase emulators. Both profiles made zero application API and Auth network requests, with no browser exceptions. Browser-driven Firestore activity was therefore zero during the observation window. This excludes scheduled backend maintenance. Signed-out JavaScript heap was 3.89 → 4.02 MB and signed-in heap was 7.90 → 6.48 MB. Measured renderer task time during the window was 328 ms signed out and 363 ms signed in, including the benchmark probes. Both ended with one local interval and no pending timeouts.

The Chromium DOM listener counter grew by about 150 per minute in both profiles after initial garbage collection, even as DOM nodes stabilized at 330 signed out and 194 signed in. Firebase Auth's IndexedDB persistence runs one local request every 800 ms and registers success and error listeners for each operation, consistent with that rate. The app retains this local persistence to synchronize sign-in and sign-out across tabs. [Firebase Auth IndexedDB persistence](https://github.com/firebase/firebase-js-sdk/blob/main/packages/auth/src/platform_browser/persistence/indexed_db.ts) · [Chromium DOM counters](https://chromedevtools.github.io/devtools-protocol/tot/Memory/)

In the 90-second follow-up, forced garbage collection reduced the reported listener counts from 357 → 187 signed out and 348 → 178 signed in. The heap declined in both profiles. Chromium's freeze and resume test recorded zero requests in either profile. The six-minute tab-switch observation reported `visible` in both automated tabs, so native background-tab visibility remains unverified. Neither run reached the ordinary one-hour Firebase ID token expiry. Process-wide browser RSS and real mobile suspension were outside the lab measurements.

## Advisories and release verification

The root npm audit fell from 18 to 14 moderate findings and returned zero high or critical findings. The production-only audit returned zero. Removing the unused `drizzle-kit` dropped its older esbuild dev-server path. The existing PostgreSQL migration uses `drizzle-orm` directly. The Firebase CLI was updated within its existing major release. Remaining advisories are development CLI transitives for archive/path handling, telemetry serialization and UUID handling. The CLI handles repository-controlled files and local emulator workloads here. There is no path from normal signed-in API traffic into the CLI. Deliberately running the development CLI on untrusted inputs still changes that exposure. npm's automatic forced fix requires incompatible major changes, so those findings remain open. [OpenTelemetry core](https://github.com/advisories/GHSA-8988-4f7v-96qf) · [Glob](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) · [Minimatch](https://github.com/advisories/GHSA-g3hv-75wg-m249) · [UUID](https://github.com/advisories/GHSA-w5hq-g745-h8pq)

The integration suites use Firebase Auth and Firestore emulators, a fake Google Calendar transport and MCP clients. They cover synthetic Google credentials and popup error handling, OAuth redirects and PKCE, every registered MCP tool, Gemini write confirmation and persistent approval, connection replacement and revocation, token refresh and recovery, concurrent completion and idempotency, Calendar event move and deletion recovery, and the new periodic-skip and MCP coverage cases. These results establish simulated behavior. Google OAuth popup completion, provider listings, live notification delivery, service quotas and production telemetry require the owner's test account and deployment.

## Reproduce in PowerShell

Use Node 24, Java 21 and Chromium installed with `npx playwright install chromium`. The commands below use Firebase demo identities only. Set a different test Firestore port if the default is busy. Use a clean checkout of the baseline and copy the Phase 2 benchmark scripts into it to compare builds. Run only one suite using ports 5000, 5001 and 9099 at a time.

```powershell
$env:VITE_BACKEND = 'firebase'
$env:VITE_USE_FIREBASE_EMULATORS = 'true'
$env:VITE_FIREBASE_PROJECT_ID = 'demo-blind-spot-interval'
$env:VITE_FIREBASE_API_KEY = 'demo-api-key'
$env:VITE_FIREBASE_AUTH_DOMAIN = 'demo-blind-spot-interval.firebaseapp.com'
$env:VITE_FIREBASE_APP_ID = '1:000000000000:web:demo'
$env:BLINDSPOT_TEST_FIRESTORE_PORT = '18080'
npm ci
npm run build
node scripts/check-performance-budgets.mjs
node scripts/benchmark-browser.mjs apps/web/dist
node scripts/benchmark-firebase.mjs --budgets
node --import tsx scripts/benchmark-scheduler.ts
node scripts/benchmark-functions-startup.mjs
$env:APP_ORIGIN = 'http://localhost:5000'
$env:BLIND_SPOT_CONNECT_ENABLED = 'true'
$env:BLIND_SPOT_CONNECT_ORIGIN = 'http://localhost:5000'
$env:BLINDSPOT_BENCH_REPETITIONS = '3'
$env:BLINDSPOT_BENCH_IDLE_MS = '360000'
node scripts/emulators.mjs emulators:exec --headless --only auth,firestore,functions,hosting 'node scripts/benchmark-workspace.mjs'
```

For the Phase 1 Firestore comparison, run `benchmark-firebase.mjs` from the baseline checkout without flags. Its historical `--baseline` flag compares against a pre-Phase 1 dashboard and is unnecessary here. Pass the path to the baseline scheduler source to `benchmark-scheduler.ts` for the 240-case differential. Pass the baseline and current `functions/lib/index.js` paths to `benchmark-functions-startup.mjs` for paired cold process imports. Set `BLINDSPOT_BENCH_IDLE_ONLY` to `true` to run only the idle test and set the duration to `3600000` for a one-hour run. The returning-session runner checks one profile and one dashboard request, bounded re-fetches on cached navigation and logout cleanup. CI enforces the static entry graph, compressed public and workspace ceilings and Functions entry size. The Firestore fixture enforces operation-count ceilings. Wall times, API timings, renderer heap, memory, CPU and sustained session request logs are observational because these vary with workload and hardware.

## Owner deployment and rollback

Confirm the reviewed main commit and its release checks first. Record the live Hosting and API revisions separately in case the two were previously deployed from different commits. If production has yet to receive Phase 1, verify the cumulative index, rules and backfill prerequisites in the [Phase 1 deployment procedure](PERFORMANCE_STABILITY.md). Load the existing **public** production Firebase configuration in this terminal. Functions secrets stay in Secret Manager.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$approved = Read-Host 'Enter the reviewed full main commit SHA'
git switch main
git pull --ff-only
$release = (git rev-parse HEAD).Trim()
if ($release -ne $approved) { throw 'Local main does not match the reviewed release' }
$project = 'blind-spot-interval'
$site = "https://$project.web.app"
$api = "https://europe-west1-$project.cloudfunctions.net/api"
$hostingBefore = (Invoke-RestMethod "$site/build-info.json").commit
$apiBefore = (Invoke-RestMethod "$api/health").commit
git cat-file -e "$hostingBefore^{commit}"
git cat-file -e "$apiBefore^{commit}"
$env:VITE_BACKEND = 'firebase'
$env:VITE_USE_FIREBASE_EMULATORS = 'false'
$env:VITE_FIREBASE_PROJECT_ID = $project
foreach ($name in 'VITE_FIREBASE_API_KEY','VITE_FIREBASE_AUTH_DOMAIN','VITE_FIREBASE_APP_ID') {
    if (-not [Environment]::GetEnvironmentVariable($name)) { throw "Missing public Firebase build setting $name" }
}
$env:GITHUB_SHA = $release
npm ci
npm run build
node scripts/check-performance-budgets.mjs
npx --no-install firebase deploy --project $project --only 'functions:syncJob,functions:reconcileCalendar'
npx --no-install firebase deploy --project $project --only 'functions:api'
npx --no-install firebase deploy --project $project --config .firebase.hosting.json --only 'hosting'
if ((Invoke-RestMethod "$site/build-info.json").commit -ne $release) { throw 'Hosting SHA mismatch' }
if ((Invoke-RestMethod "$api/health").commit -ne $release) { throw 'API SHA mismatch' }
(Invoke-WebRequest "$site/" -Method Head).Headers['Cache-Control']
```

Use an authorized test account for live smoke checks. Sign in, reload the workspace, create and edit a topic, check its materials, complete and correct a review, and verify the resulting schedule. Confirm Calendar connect, move, delete recovery and resync with a dedicated calendar. Connect Gemini through its normal consent flow and test a read, a manual or persistent approved write, and revocation. Check hashed asset caching, public HTML revalidation and private authenticated responses. Watch API errors and latency, oldest Calendar job, expired leases, 429 and 410 rates, quotas, Firestore volumes and billing.

For immediate Hosting mitigation use Firebase Console → Hosting → Release history → Roll back, selecting the release whose build metadata matches `$hostingBefore`. To rebuild the previously recorded Hosting and Functions revisions, run the following from the deployment checkout in the same PowerShell session. Restore whichever component is affected. The Functions commands below assume that the three named Functions were previously deployed together. If the Calendar workers came from a different release, use the recorded worker SHA in a separate worktree for those two targets. Existing Firestore data, grants, indexes and rules are retained.

```powershell
$rollbackId = [guid]::NewGuid().ToString('N')
$hostingTree = Join-Path $env:TEMP "blindspot-hosting-$rollbackId"
$apiTree = Join-Path $env:TEMP "blindspot-functions-$rollbackId"
git worktree add --detach $hostingTree $hostingBefore
git worktree add --detach $apiTree $apiBefore
Push-Location -LiteralPath $hostingTree
try {
    $env:GITHUB_SHA = $hostingBefore
    npm ci
    npm run build
    $config = if (Test-Path .firebase.hosting.json) { '.firebase.hosting.json' } else { 'firebase.json' }
    npx --no-install firebase deploy --project $project --config $config --only 'hosting'
} finally { Pop-Location }
Push-Location -LiteralPath $apiTree
try {
    $env:GITHUB_SHA = $apiBefore
    npm ci
    npm run functions:build
    npx --no-install firebase deploy --project $project --only 'functions:api,functions:syncJob,functions:reconcileCalendar'
} finally { Pop-Location }
if ((Invoke-RestMethod "$site/build-info.json").commit -ne $hostingBefore) { throw 'Hosting rollback SHA mismatch' }
if ((Invoke-RestMethod "$api/health").commit -ne $apiBefore) { throw 'API rollback SHA mismatch' }
```
