# Performance and stability release

Baseline `0bbaa897ca1165b7c01decc9d90c23118489985b` on `main`. The comparison uses the dedicated `performance-stability-v1` branch. Public Hosting and regional API metadata established the deployed revisions during the original investigation. The most recent Hosting rollout was newer than the Functions rollout and included review materials and crawler fixes. The Firebase and PostgreSQL Actions workflows on the baseline both completed successfully. [Firebase validation](https://github.com/abdulatiffirst/blind-spot-interval/actions/runs/45957658787) · [Legacy CI](https://github.com/abdulatiffirst/blind-spot-interval/actions/runs/45957658788)

## Changes

| Evidence | Change | Compatibility and trade-off |
| --- | --- | --- |
| The public shell loaded the workspace, query client, date library, legal copy, and Firebase Auth before it rendered. Root development settings could also put development React in a production build. | Render the public shell independently. Restore Firebase identity in the background using one observer. Load the workspace on an authenticated session, the legal copy on its routes, and the consent interface on its existing URLs. Force production mode in the web build. | Existing Firebase persistence restores returning sessions. Signed-out visitors can read and navigate before the sign-in control becomes ready. Returning users get the workspace after the identity and workspace modules load. |
| Scheduling a manual move read 510 Firestore documents in a 500-topic fixture. The candidate loop repeatedly parsed busy timestamps and allocated and sorted every available slot. Competing requests could both read a dense conflict window before one committed. | Query pending intervals only inside the affected window, including the maximum supported duration before its start. Retrieve the current pending review by ID where required. Merge busy intervals once and retain the lowest-scoring slot. Sequence overlapping web completions for one review within a process. | Uses the existing schedule-status and scheduled-time index and UTC timestamps. Firestore protects correctness across processes. MCP approvals, scoring, local-day windows, half-open intervals, and recovery retain their existing behavior. |
| Loading the Functions entry point constructed the API and MCP handlers even for scheduler and Firestore-triggered jobs. | Bundle separate handler graphs. Load HTTP and worker modules on their first use and load the Connect router for Connect traffic. Reuse initialized modules for warm invocations. | Firebase exports, regions, secret bindings, resource allocations, and timeout settings keep their existing values. First use of a deferred module pays its initialization cost. The Admin SDK selects the default app explicitly if Firebase has already opened a named app. |
| Calendar previews read the connected account twice. Targeted outbound work could open an owner transaction when an unrelated primary event was the only external busy item. | Read the connection once for the preview and check whether a targeted schedule requires placement before opening the owner transaction. Add bounded jitter to retry timing. | OAuth refresh writes and worker updates retain their generation checks. The existing lease, durable jobs, reconciliation frequency, scheduling fallback, and Retry-After handling preserve recovery. |
| Windows failed to spawn npm in the Connect runner and Hosting header globs were normalized to backslashes. Fixed test ports also collided with an existing demo emulator. | Run npm through its Node entry point. Normalize URL globs with POSIX paths in the Windows emulator runner. Allow an explicitly selected loopback Firestore test port while enforcing the demo project and local Auth. | CI defaults stay on their existing ports. The web build generates an immutable cache rule for the hashed assets in that release. HTML revalidates, missing assets get a 404 response, and private API responses retain their no-store policy. |

## How to reproduce

Use Node 24, Java 21, the repository lockfiles, and Chromium. Run one emulator suite or browser benchmark at a time. A PowerShell session with public demo build settings isolates local Vite configuration from the comparison.

```powershell
$env:VITE_BACKEND = 'firebase'
$env:VITE_USE_FIREBASE_EMULATORS = 'true'
$env:VITE_FIREBASE_PROJECT_ID = 'demo-blind-spot-interval'
$env:VITE_FIREBASE_API_KEY = 'demo-api-key'
$env:VITE_FIREBASE_AUTH_DOMAIN = 'demo-blind-spot-interval.firebaseapp.com'
$env:VITE_FIREBASE_APP_ID = '1:000000000000:web:demo'
$env:NODE_ENV = 'production'
npm run build
node scripts/benchmark-browser.mjs apps/web/dist
node scripts/benchmark-firebase.mjs
node scripts/estimate-performance-cost.mjs --stability --json
```

For the comparison, build the tagged baseline in a separate checkout with the same Vite settings and pass that output directory to the same browser script. Run the Firestore benchmark on both revisions with its default fixture, which measures the existing Firebase baseline. Its `--baseline` switch is reserved for the older pre-optimization architecture comparison. The browser harness runs five cold contexts per profile with gzip served over loopback. The mobile profile uses a Pixel 5 viewport, 4× CPU slowdown, 150 ms latency, and 1.6 Mbit/s download. The idle sample spans two seconds after network quiet. Browser heap is JavaScript heap from Chromium, while backend RSS includes the Node process and synthetic setup but excludes the emulator JVM. The benchmark blocks non-loopback browser requests and uses synthetic Calendar responses.

The Firestore fixture compares 10, 100, and 500 active topics with 100, 1,000, and 10,000 historical reviews. Schedule fixtures are generally near the current date, so automatic placement may still read most pending reviews in the dense fixture. Reported reads count emulator document results, empty query minimums, and separate aggregate operations. Index-entry billing, live network paths, production cold and warm latency, billing, and quota utilization require Cloud Monitoring or billing data. Local latency is a single sample per database fixture and useful for direction only. Volatile tail percentiles and real-user INP are unmeasured.

The archived-topics browser test was holding the obsolete `limit=100` request pattern. The current client sends `archived=true` before `limit=30`. The test now holds the actual archived request by its parsed path and query, which makes the existing loading and empty-state assertions independent of backend latency.

## Browser and regression measurements

Controlled production-mode builds loaded 176.31 kB gzip of initial JavaScript at `391bffe`, 194.03 kB at `0828a05`, and 194.91 kB at the baseline. The frontend dependencies stayed the same across those revisions. The intervening UI, translations, legal pages, and shared workspace code explain the bundle growth. The current release separates the route graphs while preserving the added features. Production p95 and the exact causes of individual user reports require field data.

The HTML entry and its static preloads now total **94.80 kB gzip**, down from **194.91 kB** in the same Vite build. The settled signed-out browser also fetches the 30 kB Auth module to preserve existing sessions. The table uses the median of five samples per condition. Values in parentheses are the observed range.

| Metric | Desktop before → after | Mobile before → after | Method |
| --- | --- | --- | --- |
| First Contentful Paint | 172 → 304 ms | 1,932 → 1,400 ms | Chromium paint timeline |
| Largest Contentful Paint | 284 (260–464) → 304 (252–544) ms | 2,300 (2,040–2,488) → 1,400 (1,356–1,440) ms | Chromium LCP observer |
| Google control visible | 290 → 450 ms | 2,415 → 1,547 ms | Playwright visibility |
| Google control ready | 313 → 525 ms | 2,508 → 2,155 ms | Playwright enabled state |
| Main-thread long-task blocking | 0 → 0 ms | 210 → 59 ms | Long-task duration above 50 ms |
| Cumulative Layout Shift | 0 → 0 | 0 → 0 | Paint observer, cold landing |
| Settled gzip JavaScript | 193.3 → 124.2 kB | 193.3 → 124.2 kB | Resource Timing encoded body size |
| Total transferred | 306.3 → 237.5 kB | 306.3 → 237.5 kB | Resource Timing, including headers and navigation |
| Requests including document | 12 → 13 | 13 → 14 | Cold navigation, includes intercepted SDK request on mobile |
| Renderer script CPU | 94 → 105 ms | 427 → 206 ms | Chromium CDP ScriptDuration |
| Renderer JavaScript heap | 5.46 → 4.29 MB | 5.53 → 4.34 MB | Chromium CDP JSHeapUsedSize |
| Idle requests in two seconds | 0 → 0 | 0 → 0 | Resource Timing following network quiet |
| Idle renderer task time | 15.6 → 22.0 ms | 17.1 → 4.1 ms | Chromium CDP TaskDuration delta |

The desktop loopback run shows a later interactive control and more variation after splitting. Firebase Auth has a separate network dependency and the control waits for it, while the public page can render independently. The previous desktop FCP can record the loading shell. Mobile content and interaction readiness improved under the constrained profile despite the extra request. The measured scope is a signed-out Chromium landing. Lighthouse score, Speed Index, INP, full-tab memory, physical device battery use, long-session heap growth, and authenticated workspace timing are unmeasured. The Chrome workspace suite verifies functionality, including restoration and loading recovery. Background refetch in Connect is scoped to a pending setup flow.

## Functions startup and scheduling

Five alternating fresh Node 24 processes imported each built Functions entry point with a demo project. Median entry import time was 2.94 → 2.66 seconds, with broad overlapping ranges. Median process RSS at that point was 138.8 → 110.5 MB. The entry file shrank from 4.44 MB to 1.9 kB. Most code moved into on-demand chunks, which are still part of the deployment artifact. This probe measures export discovery and module initialization. It stops before the first HTTP, MCP, or worker invocation.

The optimized scheduler matched the baseline's selected time, mode and warning in 36 deterministic cases across UTC, Tashkent, New York and Lord Howe, including clock changes, busy overlaps, manual placement and recovery.

| Operation, 500 topics and 10,000 historical reviews | Reads before → after | Writes before → after | Elapsed before → after | Node CPU before → after | Calendar calls before → after |
| --- | --- | --- | --- | --- | --- |
| Dashboard | 13 + 2 aggregates → 13 + 2 aggregates | 1 → 1 | 945 → 684 ms | 47 → 47 ms | 0 → 0 |
| First page of topics | 65 + 1 aggregate → 65 + 1 aggregate | 1 → 1 | 156 → 87 ms | 15 → 47 ms | 0 → 0 |
| Create a topic | 514 → 514 | 6 → 6 | 2,058 → 345 ms | 1,422 → 125 ms | 0 → 0 |
| Two overlapping completions | 522 → 369 | 9 → 9 | 3,679 → 3,099 ms | 1,031 → 141 ms | 0 → 0 |
| Correct latest rating | 512 → 513 | 9 → 9 | 1,166 → 299 ms | 828 → 94 ms | 0 → 0 |
| Topic history | 24 → 24 | 1 → 1 | 172 → 163 ms | 16 → 31 ms | 0 → 0 |
| MCP statistics handler | 768 → 768 | 0 → 0 | 228 → 228 ms | 157 → 172 ms | 0 → 0 |
| Manual review move | 510 → 10 | 4 → 4 | 302 → 206 ms | 62 → 47 ms | 0 → 0 |
| Idle Calendar reconciliation query | 3 → 3 | 0 → 0 | 26 → 16 ms | 16 → 0 ms | 0 → 0 |
| Connected fallback job | 14 → 14 | 5 → 5 | 294 → 267 ms | 46 → 31 ms | 2 → 2 |

The manual move used 10 reads in all three optimized fixtures. The completion pair used 23, 22, and 369 reads at 10, 100, and 500 topics, down from 32, 123, and 522. It still committed one review and one successor. The process-level guard avoids duplicate placement in a single instance. Cross-instance concurrency still relies on Firestore. The extra read in rating correction loads the pending successor directly. That lookup finds a manual successor even if its scheduled time falls outside the recalculated range. Topic and history reads are unchanged, and the small CPU increases on those paths are single-sample variations. The periodic Calendar fixture keeps two requests and its existing recovery frequency. [Raw browser, database, and startup samples](performance-stability-benchmarks.json)

## Feature inventory and verification

| Surface | Existing behavior included in scope | Local verification |
| --- | --- | --- |
| Public site | Landing demo and notes, FAQ, legal routes, localized feedback, dark/light appearance, English and Russian, crawlers and SPA deep links | Playwright landing and legal flows, Hosting rewrite and header assertions, cold and throttled browser benchmark |
| Accounts and sessions | Firebase Google provider, first login and preferences, returning identity, logout, profile recovery, account switching boundaries, account deletion and retry | Auth emulator, API token and provider checks, revocation and deletion tests, browser first-use and reload journeys. Real Google consent and device storage policies need owner acceptance. |
| Topic library | Creation, editing, tags, filtering and sort, notes and links, importance, initial knowledge, archive and restore, paged list and review history | Firebase API and Chromium workflows, portable input and URL tests, large-library conflict regression |
| Reviews | Today queue and progress, upcoming and calendar views, own-time-zone and DST handling, manual moves and return to automatic, FSRS-7 across ratings, recovery, material visibility and history correction | Scheduler and memory suites, Firestore API races and idempotency, Chromium deep link, materials, early completion, retry, and mobile controls |
| Settings | Language, date windows, retention, study time and timezone, connected app controls and preferences | Firebase integration and Chromium flows. Mixed large preference reflow still uses an atomic transaction. |
| Calendar integration | Separate OAuth consent, reconnect and disconnect, free/busy, move/deletion reconciliation, watch renewal, incremental cursor, event recreation, durable retries, account deletion handoff | Firebase emulator and mocked Calendar transport. Live quotas, Calendar consent and webhook delivery need owner acceptance. |
| Connect | Provider setup, discovery, DCR, PKCE, scoped reads, due reviews, history, analytics and focus tools, topic creation, completion, rescheduling, manual approval, optional auto-approval, receipts, reconnect, refresh rotation, replacement and revocation | Official SDK protocol tests, Firestore-backed integration, and Chromium consent flows. Edit and archive are workspace operations. Live ChatGPT, Claude and Gemini remain unverified. |
| Security and privacy | Owner-isolated Firestore paths, server-only mutations and grants, request validation, no public caching of private data, rate limits, and token revocation | Existing Firestore rules and cross-user tests, OAuth lifecycle tests, Hosting headers and dependency audit. Both runtime locks report zero advisories. The development dependency tree reports 18 moderate advisories and zero high or critical. |
| Legacy rollback and migration | Fastify/PostgreSQL app and worker, read-only export and validated emulator-only imports | Synthetic import tests and the PostgreSQL Actions job. The local laptop has no configured disposable PostgreSQL server. |

Windows validation passed lint, type checking, the deployment build, 61 unit tests, 47 Firebase integration tests, 27 Connect-enabled integration tests, and four Connect browser cases. The broad Chromium run passed 43 cases and exposed the archived-topics interceptor issue. The corrected archive test passed on both desktop and mobile. The final Hosting cases passed with the generated configuration, including hashed assets, missing assets, private API headers, and the Google verification fixture. GitHub Actions runs the clean-checkout Firebase and PostgreSQL suites for the pull request head.

## Operating budgets

Signed-out browsing needs no Blind Spot API call. Firebase signed-in restore fetches the profile and preferences together, then the dashboard. First-time onboarding adds the preference write. Opening Topics loads one page and its filter data. Opening a review retrieves the selected topic and materials, with history loaded only when requested. Completing or moving a review uses one mutation request followed by active-view refresh. The mutation transaction keeps the owner revision, target records, connection state, conflict range, and any durable synchronization job consistent. A language change writes once for a signed-in account. Logout clears the account query cache and Firebase session.

Calendar previews use at most one free/busy call when connected, plus a server-side token refresh if needed. The periodic connected fixture uses one incremental event read and one primary free/busy request. A single tick queries due connections, eligible retries, stale leases, and due deletions. Every tick also invokes the scheduled function. MCP discovery and tools are separate from web startup. Read scopes, access-token/grant verification, rate limits, and user approval continue to require their existing database operations. Local statistics fixtures measure the handler without OAuth and protocol overhead. The model adds those costs separately.

| Operation | Request and resource budget |
| --- | --- |
| Landing | 0 app API requests. Cold signed-out transfer and renderer processing are in the browser measurements. |
| Sign in | Firebase Auth provider round trip, followed by the app's profile/preferences request and dashboard request. Initial setup adds one preferences save. Provider latency is unmeasured. |
| Open dashboard | 1 app request. The fixture reads 13 documents plus two aggregate queries and writes one distributed rate-limit record. |
| Open topic list | 1 paged list request plus a tags request when its account cache is stale. Search and locale-sensitive sort can read wider candidate sets. |
| Create topic | One mutation, debounced previews as inputs change, and refresh of the active view. Connected accounts check primary free/busy and enqueue sync when required. |
| Edit topic | One mutation and active-view refresh. The scheduling transaction reads possible conflicts and preserves unrelated content. |
| Open review | One selected-topic/material request. The detail view loads history separately when opened. |
| Complete review | One mutation and active-view refresh. Duplicate replays reuse committed history and the current successor. |
| Reschedule | One mutation and active-view refresh. The chosen interval determines which pending reviews can conflict. |
| View review history | One paged request per page. The targeted query reads the selected topic's history. |
| View analytics | One Connect tool invocation after OAuth. Statistics, weak topics, and study profile share the existing bounded analysis queries. |
| Connect Google Calendar | Start request and callback, then OAuth exchange, any calendar initialization, and durable reconciliation. Actual Google latency depends on consent and token state. |
| Synchronize Calendar | One worker invocation per eligible job, with additional watch or event requests as required. The unchanged fallback fixture makes two Calendar requests. |
| Connect an MCP client | Discovery, registration when required, authorization and browser consent, and token exchange. Counts vary across providers and refresh state. |
| MCP read | One tool call plus provider session setup or refresh when needed. Fair-use controls and the read scope remain checked per request. |
| MCP write | A tool call, approval when required, and receipt lookup through retries or provider polling. The transaction rechecks the active grant before committing. |
| Switch language | 0 app requests while signed out. One preference save when signed in. |
| Stay idle for an hour | The two-second browser samples recorded zero requests after network quiet. Hour-long browser behavior is unmeasured. Firebase session maintenance and a pending Connect setup can still make requests. |
| Log out | The Firebase client clears the local auth state and account cache, with zero Blind Spot REST requests. The legacy cookie session uses its own logout endpoint. |

The scheduled query can pick up to 250 due connections, 100 eligible retries, and 100 expired leases per minute. The dispatch ceiling is roughly 1,250 unwatched connections at a five-minute interval or 15,000 watched connections at an hourly interval under perfectly even load. Jitter, worker time, active changes, retries, and quota limits reduce those practical ceilings. Track the oldest due item and actual drain rate. A dense automatic scheduling window and wide settings reflows remain workload-dependent.

## Financial scenarios

The **estimated** monthly costs model this application in isolation. The calculation uses the measured operation counts, one cold landing per active account, fixed assumptions for Cloud Run execution time, and the same Calendar/watch mix in both revisions. A normal account makes 25 dashboard visits, eight paged topic visits, 28 review completions, and 12 MCP analytics calls per month. A quarter have Calendar connected. Only 5% of connected normal accounts use the five-minute unwatched fallback in the model. Retained data and connected services make inactive accounts incur expenses even with zero browser visits.

| Population, normal workload | Before USD/month | After USD/month | Saving USD/month | After USD per active account | Expected Calendar REST requests/day |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 0.06 | 0.06 | 0.00 | 0.0056 | 211 |
| 100 | 0.31 | 0.13 | 0.18 | 0.0013 | 2,109 |
| 1,000 | 15.27 | 13.45 | 1.82 | 0.0134 | 21,092 |
| 10,000 | 225.22 | 206.97 | 18.25 | 0.0207 | 210,917 |
| 100,000 | 2,339.78 | 2,157.32 | 182.46 | 0.0216 | 2,109,167 |

At 1,000 accounts, the modeled inactive case stays at $5.28. Light use goes from $1.58 to $1.53, normal use from $15.27 to $13.45, and heavy use from $153.97 to $139.36. For the normal workload, modeled Firestore reads fall from 16.8 million to 13.8 million. Calendar-heavy accounts and large libraries remain the main cost risks. The 100,000-account scenario exceeds the modeled dispatcher capacity and forecasts demand, with projected April 2027 Scaled Tier Calendar pricing bringing the optimized total to approximately $10,476 per month at that demand. Actual quota, billing-account allowances, regional SKU rates, concurrency, paid identity features, and uneven daily activity can all change the result.

Pricing sources were checked on November 29, 2026. The worksheet models Firestore requests and storage, Cloud Run requests and execution, Hosting transfer, Scheduler, Eventarc transport, logging, repository image storage, and secret versions. It uses the existing regional rate assumptions and separate allowances. Production invoice totals, share of the billing-account free tiers, index entries scanned, actual execution resources, and other workloads on the same account are unmeasured. [Firestore pricing](https://cloud.google.com/firestore/pricing) · [Cloud Run pricing](https://cloud.google.com/run/pricing) · [Firebase Hosting pricing](https://firebase.google.com/docs/hosting/usage-quotas-pricing) · [Cloud Scheduler pricing](https://cloud.google.com/scheduler/pricing) · [Secret Manager pricing](https://cloud.google.com/secret-manager/pricing) · [Google Calendar quotas](https://developers.google.com/workspace/calendar/api/guides/quotas) · [Workspace pricing](https://developers.google.com/workspace/guides/quota-pricing) · [Cost model](../scripts/estimate-performance-cost.mjs)

## Owner-operated release and rollback

Confirm that the reviewed commit passed both GitHub Actions workflows. Capture the current Hosting release and the live Functions revisions. In Firebase Console, confirm the existing composite indexes are enabled. The schema and index specifications are unchanged in this release. If the Calendar reconciliation backfill from the earlier rollout was skipped, use the existing read-only report before continuing. Run it with already-authorized Application Default Credentials. [Index and backfill procedure](PERFORMANCE_OPTIMIZATION.md)

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
git switch main
git pull --ff-only
$release = (git rev-parse HEAD).Trim()
$project = 'blind-spot-interval'
npx --no-install firebase firestore:indexes --project $project --database '(default)' --pretty
node --import tsx scripts/backfill-performance.ts "--project=$project" --only=calendars
```

If the report finds missing timestamps, review and run the additive calendar backfill from the rollout procedure and confirm its dry run is clear. Load the existing **public** production Vite configuration into this PowerShell session. Keep Functions secrets in their existing Secret Manager configuration.

```powershell
$env:VITE_BACKEND = 'firebase'
$env:VITE_USE_FIREBASE_EMULATORS = 'false'
$env:VITE_FIREBASE_PROJECT_ID = $project
foreach ($name in 'VITE_FIREBASE_API_KEY','VITE_FIREBASE_AUTH_DOMAIN','VITE_FIREBASE_APP_ID') {
    if (-not [Environment]::GetEnvironmentVariable($name)) { throw "Missing public Firebase build setting $name" }
}
npm ci
npm run build
npx --no-install firebase deploy --project $project --only 'functions:syncJob,functions:reconcileCalendar'
npx --no-install firebase deploy --project $project --only 'firestore:rules'
npx --no-install firebase deploy --project $project --only 'functions:api'
npx --no-install firebase deploy --project $project --config .firebase.hosting.json --only 'hosting'
$site = "https://$project.web.app"
$function = "https://europe-west1-$project.cloudfunctions.net/api"
if ((Invoke-RestMethod "$site/build-info.json").commit -ne $release) { throw 'Hosting SHA mismatch' }
if ((Invoke-RestMethod "$function/health").commit -ne $release) { throw 'API SHA mismatch' }
Invoke-WebRequest "$site/robots.txt" -Method Head | Select-Object -ExpandProperty Headers
Invoke-WebRequest "$site/sitemap.xml" -Method Head | Select-Object -ExpandProperty Headers
```

Immediately verify real Google sign-in and returning sessions with a dedicated account, both interface languages, topic creation and editing, review materials and completion, the next slot, Calendar move and delete recovery, and approved MCP read and write flows. Verify root/legal/Connect HTML revalidates, assets are immutable, and authenticated API responses remain private. The optional Google Connected Apps listing requires serving its official verification challenge at the existing well-known route.

Over the following hours and days compare p50/p95/p99 API and worker request latency, request volume, 401/403/429/5xx rates, Eventarc delays, oldest eligible Calendar and deletion work, Google quota and Retry-After rates, Firestore reads and writes, egress, and daily billing by SKU. Compare matched traffic windows before attributing differences to the release.

For rollback use Firebase Hosting release history to restore the previous Hosting version and redeploy the affected named Functions from a clean checkout of the known-good backend revision with its matching public configuration. If both sides changed together, restore the verified pair. Retain the existing indexes, OAuth grants and user data. Check their build metadata, then retest sign-in, one review completion, Calendar retries, and Connect consent before restoring broader traffic.
