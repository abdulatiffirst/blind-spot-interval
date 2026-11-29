# Blind Spot Interval performance phase 2

The baseline is Phase 1 merge `ce1e5cd29ee6658dce8d16e50ad65ac3a7ec589a`. The first [performance report](PERFORMANCE_STABILITY.md) and [measurements](performance-stability-benchmarks.json) remain the reference for the public shell, caching, lazy Functions entry point, concurrency and the original resource model.

## Firestore scheduling and MCP

Automatic placement orders eligible study days by the lower bound of the existing score. It reads busy reviews for a day, stops once no unread day can win, and uses one remaining bounded envelope after two focused queries if needed. The query retains a 180-minute lookback for overlapping sessions. Mutation paths use their existing owner transaction, including review completion, corrections, topic changes, returning to automatic scheduling and Google event-deletion recovery. Preview uses a read-only snapshot across its queries. Manual actions keep the existing single interval and approval checks. Bulk preferences and Calendar availability sweeps retain a shared in-memory set because earlier moves affect later decisions in the same operation.

MCP statistics counts at most 201 indexed entries in each of the topic and pending-schedule queries. It fetches those rows when the corresponding totals are available. When a total is already unknown, it joins the rows needed for review samples and any complete schedule totals. History range, sample limit, filters, grouping, ratings, topic names and coverage fields are preserved. Profile and weak-topic tools still fetch the samples they use for ranking.

| Alternative | Trade-offs |
| --- | --- |
| Keep one broad conflict read | One query round trip and simple transaction code. Document transfer, interval parsing and transaction read footprint scale with every review in the 30-day envelope. |
| Focused day reads with a fallback | A common placement uses one query, with at most three serial queries per attempt in dense calendars. Low document return and less interval parsing in sparse cases. Dense clusters can still trigger a broad envelope and transaction retries. Existing writes, storage and indexes suffice. |
| Maintain a busy-slot or day-occupancy projection | Can make common availability checks cheaper. Every save, correction, bulk reflow and Google move would need atomic projection maintenance, with additional writes, storage, repair and migration. The slot grid would also need exact handling of duration and local-time boundaries. |
| Add timestamp or state indexes | The pending/status and start-time index already supports the narrowed range. A second timestamp could exclude some lookback rows, at the cost of backfilling and indexing every write and measuring two-range index-entry usage. |
| Bounded MCP counts and joins | Two aggregate operations for unscoped statistics, plus a dependent fetch for complete collections. The largest collections stop returning unused documents. Small collections may pay an extra round trip. Writes and storage stay at their existing levels. |
| Precompute analytics | Review-level counters might serve some reports faster. Corrections, tags, archived state, timezones, filters, bucketing and coverage make faithful maintenance substantially more complex. Each extra per-review write would need to earn back its storage, rebuild and operational cost. |

The isolated scheduler compared 240 deterministic cases against Phase 1 across UTC, New York, Lord Howe and Kathmandu. All start times, modes and reasons matched, including recovery, manual warnings and dense overlap. The focused loader used one query in 185 cases, two in five and three in 50. Median time for one 240-case in-memory batch was 1,091 → 933 ms, with overlapping ranges. This measures the pure scheduler without Firestore latency. The `scheduleWithConflicts` query-count unit tests enforce one range for an isolated optimal day and a cap of three for dense calendars.

## Google Calendar

The worker checks whether a periodic job has a saved sync cursor, a successful event-list sync from the last 24 hours and zero event mappings. For that case it skips the incremental event list. A current mapping always retains its normal event processing. The watch-triggered list, initial cursor, user-initiated resync, the daily health check and `410` recovery all run as before. The independent primary-calendar free/busy check still runs for pending automatic reviews, and can queue conflict repairs. For users with no such reviews, it already exits before calling Google.

The worker uses a per-connection lease and generation checks. The webhook validates the channel and message sequence and queues inbound work. The watch requests a six-day expiration and starts renewal inside the final day. Healthy watches use an hourly fallback by default, plus jitter. Unwatched connections use a five-minute fallback, plus jitter. The app's watch is on the dedicated calendar, so notifications do not cover the user's separate primary calendar. Extending or removing the primary free/busy fallback would delay external-conflict recovery. Full outbound repair still publishes pending changes, while stable event IDs and content hashes prevent redundant event writes. OAuth refresh remains demand-driven. Failed operations retain bounded exponential backoff, Google `Retry-After` handling, an expired-lease recovery path and explicit resync.

The Phase 1 estimate of 21,092 Calendar API requests per day per 1,000 normal active accounts remains the conservative estimate for the same fully mapped workload. Under its assumptions, each eligible connected account with healthy watches avoids about 25 scheduled event-list requests a day, and each unwatched one avoids about 287. For example, 50 eligible watched connections in that model would avoid approximately 1,250 daily requests. Actual savings depend on which accounts have mappings, the watch health mix, the number of notifications and renewals, retries and external activity. The optimization adds one bounded Firestore existence read to recent-cursor periodic jobs, including mapped accounts. It can eliminate the cursor write on skipped passes and creates no storage or infrastructure requirement.

The dispatcher can enqueue up to 250 due connections per minute and separately recover up to 100 retries and 100 expired leases. Nominal capacity at exact five-minute or hourly intervals is about 1,250 or 15,000 connected accounts respectively. Jitter shortens intervals, bursts increase queue age, and function concurrency, retry volume and real Calendar latency reduce practical headroom. Calendar REST imposes per-project and per-user sliding-minute quotas, with 10,000 and 600 as the published defaults. Calendar API daily volume alone cannot establish minute headroom. Beginning April 1, 2027, the published Scaled Tier rate for this REST usage is $0.25 per 1,000 successful requests above 1 million successful requests per day. The actual quota and tier for the deployment were unavailable locally. [Calendar REST quotas](https://developers.google.com/workspace/calendar/api/guides/quotas) · [Workspace API pricing](https://developers.google.com/workspace/guides/quota-pricing)

## Startup and bundle sizes

The build emits a low-priority script preload for the existing Firebase Auth chunk on viewports at least 900 CSS pixels wide with a fine pointer. It leaves initialization in the existing effect. Route-level workspace and legal splitting, Firebase preferences loading and account cache isolation remain in place. Because Firebase Hosting serves a common HTML document, eligible desktop legal views may also download the deferred Auth chunk. They still do not initialize it. The public static entry imports neither Auth nor workspace JavaScript.

| Public metric, five runs per profile | Phase 1 | Phase 2 |
| --- | ---: | ---: |
| Desktop LCP, median ms | 256 | 212 |
| Desktop Google control enabled, median ms | 410 | 297 |
| Desktop renderer script CPU, median ms | 75 | 65 |
| Mobile LCP, median ms | 1,348 | 1,468 |
| Mobile Google control enabled, median ms | 2,052 | 2,174 |
| Requested JavaScript, gzip bytes | 124,237 | 124,237 |
| Public Blind Spot API requests | 0 | 0 |

The desktop readiness ranges overlap, 315–482 and 259–498 ms. Mobile runs used 4× CPU throttling, 150 ms network latency and 1.6 Mbps downstream. Their LCP ranges of 1,172–1,516 and 1,136–1,524 ms overlap. The desktop preload is gated by media, mobile JavaScript transfer is identical and HTML transfer increased by 81 bytes. The mobile timing difference needs a production or longer lab sample before attribution.

Current production-build gzip measurements are 94,002 bytes for the public static JavaScript, 30,235 bytes for Auth and 189,251 bytes for the returning workspace static graph including the shell. The Functions entry is 1,885 raw bytes. Five fresh alternating imports of the two Functions builds had median entry discovery of 2,985 → 2,443 ms and RSS of 110.0 → 112.0 MB. Import timing is noisy and does not measure the first HTTP invocation, container launch or live Cloud Run memory utilization.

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

Pass the path to the baseline scheduler source to `benchmark-scheduler.ts` for the 240-case differential. Pass the baseline and current `functions/lib/index.js` paths to `benchmark-functions-startup.mjs` for paired cold process imports. Pass `3600000` for a one-hour idle test. The returning-session test asserts one profile and one dashboard request. CI enforces the static entry graph, compressed public and workspace ceilings and Functions entry size. The Firestore fixture enforces operation-count ceilings. Wall times, API timings, renderer heap, memory, CPU and sustained session request logs are observational because these vary with workload and hardware.

## Owner deployment and rollback

Confirm the reviewed main commit and its release checks first. Record the live Hosting and API revisions separately in case the two were previously deployed from different commits. If production has yet to receive Phase 1, verify the cumulative index, rules and backfill prerequisites in the [Phase 1 deployment procedure](PERFORMANCE_STABILITY.md). Load the existing **public** production Firebase configuration in this terminal. Functions secrets stay in Secret Manager.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
git switch main
git pull --ff-only
$release = (git rev-parse HEAD).Trim()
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

For immediate Hosting mitigation use Firebase Console → Hosting → Release history → Roll back, selecting the release whose build metadata matches `$hostingBefore`. To rebuild the previously recorded Hosting and Functions revisions, run the following from the deployment checkout in the same PowerShell session. Restore whichever component is affected, or both if needed. Existing Firestore data, grants, indexes and rules are retained.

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
