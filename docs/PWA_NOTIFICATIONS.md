# PWA and review notifications

Blind Spot Interval uses the same Vite client, Firebase Authentication, Firestore, Cloud Functions and Hosting for installed and browser sessions. On iPhone and iPad, open the installed Home Screen app before enabling notifications. On desktop and Android, the install action uses the browser prompt when available and shows manual instructions otherwise.

## Architecture and privacy

- The manifest and icons reuse the existing logo. The worker registers after page load, caches a public offline screen, and sends supported app navigations to Hosting first. Topic materials, OAuth, MCP and API responses require a connection. Offline changes stay in the open form and require an explicit online save. Installed sessions wait for Firebase identity before choosing the workspace or sign-in screen.
- The worker installs updates in the background and allows the browser to activate them after the last app window closes. Settings surfaces waiting updates. Public assets retain immutable versioned URLs. The manifest, worker and offline screen revalidate.
- Standards-based Web Push supports Apple Home Screen web apps from iOS and iPadOS 16.4. Firebase Cloud Messaging also supports compatible Safari versions. Direct Web Push uses the same worker and Push API across providers and avoids an extra client SDK and Firebase Installation registration. `web-push` provides server-side VAPID signing and payload encryption. [Apple Web Push](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers) · [Firebase browser support](https://firebase.google.com/docs/web/environments-js-sdk)
- `projectReviewPush` projects the current pending schedule into deterministic reminder documents. The existing minute worker queries an index of due documents and claims them transactionally. It validates review state and time, topic status, the current notification settings and the device binding before sending. Website, MCP and Google Calendar changes all use the same schedule collection. The first device and changes to reminder lead time enqueue paged backfill for existing reviews. Daily summary and overdue reminders share one eligible job per opted-in account.
- Private subscriptions and queue documents use subcollections under the owning account. The existing Firestore allowlist excludes them, and account deletion removes them through recursive account cleanup. The API authenticates the owner, accepts known HTTPS push-service endpoints, bounds device count and limits test sends to one per account per minute. Private VAPID material stays in Secret Manager. The browser binds pushes to a random local value that logout removes before Firebase sign-out, and it reconciles subscriptions on session restore and reconnection.
- A scheduled alert is claimed before submission to prevent parallel duplicate sends. Explicit 429 and 503 responses can retry twice when the reminder is still fresh. Ambiguous transport errors favor a missed alert over a duplicate. Summary retries are skipped. Expired subscription responses remove the device. Quiet hours suppress alerts, and equal start and end times disable quiet hours. Reminder payloads hide topic titles by default.

## Changed files

| Area                | Files                                                                                                                                                                            |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install and offline | `apps/web/index.html`, `apps/web/public/app.webmanifest`, `apps/web/public/app-*.png`, `offline.html`, `sw.js`, `firebase.json`, `scripts/build-hosting-config.mjs`              |
| App and settings    | `pwa.tsx`, `push-client.ts`, `NotificationSettings.tsx`, `main.tsx`, `Workspace.tsx`, `views/Landing.tsx`, `style.css` and the English and Russian catalogs under `apps/web/src` |
| Firebase            | `functions/src/push.ts`, `http.ts`, `index.ts`, `jobs.ts`, `firestore.indexes.json` and shared schemas under `packages/shared/src/push.ts`                                       |
| Tests               | `tests/firebase/push.test.ts`, `tests/firebase/api.test.ts`, `tests/firebase-e2e/pwa.spec.ts`                                                                                    |

The package manifests and lockfiles add server-side `web-push` and its development typings.

## Cost estimate

The table is incremental monthly USD before shared free tiers. It assumes 30 review schedules per active user, two schedule events per review, 30% opt-in, 1.2 devices per opted-in user, and one scheduled alert per eligible review. This models 186 Firestore reads, 27 writes, 9 TTL deletes, 60 trigger invocations, 8 active vCPU-seconds and 4 GiB-seconds per active user. The existing one-minute worker contributes at most 43,200 minimum-read units per month when idle and adds no Scheduler job. The estimate uses $0.06 per 100,000 reads, $0.18 per 100,000 writes, $0.02 per 100,000 deletes, $0.40 per million requests, $0.000024 per vCPU-second and $0.0000025 per GiB-second.

| Active users | Scheduled alert jobs | Estimated monthly USD |
| -----------: | -------------------: | --------------------: |
|          100 |                  900 |                 $0.06 |
|        1,000 |                9,000 |                 $0.41 |
|       10,000 |               90,000 |                 $3.91 |
|      100,000 |              900,000 |                $38.81 |

These are workload estimates. Compute allocation, index-entry reads, Eventarc transport, egress, storage, retries, additional devices, reschedules, daily summaries and advance alerts can raise actual charges. At 100,000 active users, check peak queue age on the existing worker and measure instance utilization before enabling the feature broadly. A push provider can deliver a previously accepted notification after a subsequent review mutation. The app checks current state before submission and uses a five-minute push TTL. [Firestore pricing](https://cloud.google.com/firestore/pricing?hl=en) · [Cloud Run pricing](https://cloud.google.com/run/pricing) · [Cloud Scheduler pricing](https://cloud.google.com/scheduler/pricing)

## Performance verification

Five local Chromium samples per profile used the repository’s browser benchmark, baseline `05f61f1`, and the PWA candidate. Timing and heap figures are medians.

| Metric                   | Desktop before | Desktop after | Mobile before | Mobile after |
| ------------------------ | -------------: | ------------: | ------------: | -----------: |
| Largest Contentful Paint |         304 ms |        220 ms |      1,440 ms |     1,412 ms |
| Sign-in button usable    |         376 ms |        305 ms |      2,213 ms |     1,901 ms |
| Cumulative Layout Shift  |         0.0046 |        0.0046 |        0.0032 |       0.0032 |
| Page resource requests   |             13 |            13 |            14 |           14 |
| Transferred JavaScript   |      124,486 B |     127,226 B |     124,486 B |    127,226 B |
| JavaScript heap          |        4.26 MB |       4.31 MB |       4.34 MB |      4.25 MB |

Local timings vary. This harness tracks the page’s resource entries, so service worker installation traffic is represented separately by the worker script and one public fallback fetch. Signed-out startup made zero application API requests in both runs. Field INP, signed-in production startup, and billed resource consumption require device or production measurements. The cost table models the additional Firebase operations.

## Owner deployment

Run from the repository root in PowerShell after the release commit and device acceptance have been approved. Use a separate Firebase staging project with a real web app and a separate VAPID pair for device testing. Reuse the same VAPID pair across deployments of each project. Set the three existing public production Vite settings in the current shell from the Firebase Console first.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$project = 'blind-spot-interval'
$site = "https://$project.web.app"
git switch main
git pull --ff-only
$release = (git rev-parse HEAD).Trim()
$previousHosting = (Invoke-RestMethod "$site/build-info.json").commit
$api = "https://europe-west1-$project.cloudfunctions.net/api"
$previousApi = (Invoke-RestMethod "$api/health").commit
Write-Output "Rollback revisions: Hosting $previousHosting and API $previousApi"
npm ci
$env:VITE_BACKEND = 'firebase'
$env:VITE_USE_FIREBASE_EMULATORS = 'false'
$env:VITE_FIREBASE_PROJECT_ID = $project
foreach ($key in 'VITE_FIREBASE_API_KEY','VITE_FIREBASE_AUTH_DOMAIN','VITE_FIREBASE_APP_ID') {
  if (-not [Environment]::GetEnvironmentVariable($key)) { throw "Set $key from the production web app configuration" }
}
npm run build
node scripts/check-performance-budgets.mjs

# Run this block once for a new project. Reuse the secret on future releases.
$pushSecret = Join-Path ([System.IO.Path]::GetTempPath()) ("blind-spot-vapid-" + [guid]::NewGuid() + ".json")
$env:BLIND_SPOT_PUSH_SUBJECT = 'https://blind-spot-interval.web.app'
try {
  node --input-type=module -e 'import {generateVAPIDKeys} from "web-push"; import {writeFileSync} from "node:fs"; writeFileSync(process.argv[1], JSON.stringify({subject:process.env.BLIND_SPOT_PUSH_SUBJECT,...generateVAPIDKeys()}), {flag:"wx"});' $pushSecret
  node scripts/firebase-cli.mjs functions:secrets:set WEB_PUSH_VAPID --project $project --data-file $pushSecret
} finally {
  if (Test-Path -LiteralPath $pushSecret) { Remove-Item -LiteralPath $pushSecret }
}

node scripts/firebase-cli.mjs deploy --project $project --only 'firestore:indexes,firestore:rules'
# Confirm the pushQueue.nextAt collection-group index is ready before deploying the workers.
node scripts/firebase-cli.mjs deploy --project $project --only 'functions:projectReviewPush,functions:reconcileCalendar'
node scripts/firebase-cli.mjs deploy --project $project --only 'functions:api'
if ((Invoke-RestMethod "$api/health").commit -ne $release) { throw 'API release mismatch' }
node scripts/firebase-cli.mjs deploy --project $project --config .firebase.hosting.json --only hosting
node scripts/verify-firebase-hosting.mjs $site $release
```

Keep the existing Firebase authorized domains, OAuth settings and Calendar secrets. If you supply the Google Connected Apps verification challenge for Hosting, place it in the built output as described in [the Connect publication procedure](CONNECT_PROVIDER_PUBLICATION.md). Use the same public origin for staging sign-in and push tests on each device.

## Physical-device acceptance

1. On iOS and iPadOS, open the staging site in Safari. Choose Share, Add to Home Screen and Add. Open the app from its icon and sign in with a dedicated staging Google account. Confirm the workspace returns after closing and reopening the app. Repeat on Android Chrome and desktop Chrome or Edge with their native installation prompt. Check cancellation and reopening instructions.
2. In Settings, enable notifications, send a test and lock the device or close the app. Confirm delivery and that tapping the test opens Settings. Repeat with macOS Safari, and test denial and revocation in browser or OS settings. Record OS, browser version and whether each app was installed.
3. Schedule an imminent review outside quiet hours. Confirm a reminder opens the correct review. Repeat after rescheduling, completing or archiving it. Move one review in Google Calendar and one through an approved MCP client. Check that the old time stays silent and the new time can send.
4. Enable two devices for the same account. Confirm each receives a single alert. Turn off one device, then sign out and switch accounts on that device. Verify the original account's notification and its topic title stay hidden. Check Russian and English, private and visible titles, advance reminders, summary, overdue and overnight quiet hours.
5. Disconnect the network after one successful load. Check the offline screen on relaunch and refresh after reconnecting. Publish a new staging build while editing a topic, verify the form stays open, then save, close every app window and reopen to verify the update.

## Rollback

Capture the currently deployed revisions before rollout. If push behaves incorrectly, first restore the previous API and scheduled worker from a clean checkout of the prior backend revision using the existing Firebase deployment procedure. Then remove the new projection trigger if it was absent from that release. Restore the previous Hosting bundle with a retired worker at the old worker URL so installed browsers can unregister the feature. This leaves subscriptions and user data available for troubleshooting and a later rollout.

```powershell
$rollback = Join-Path ([System.IO.Path]::GetTempPath()) ("blind-spot-rollback-" + [guid]::NewGuid())
git worktree add --detach $rollback $previousApi
Push-Location $rollback
try {
  npm ci
  npm run functions:build
  node scripts/firebase-cli.mjs deploy --project $project --only 'functions:reconcileCalendar,functions:api'
  node scripts/firebase-cli.mjs functions:delete projectReviewPush --region europe-west1 --project $project
} finally { Pop-Location }

$rollbackWeb = $rollback + '-web'
git worktree add --detach $rollbackWeb $previousHosting
Push-Location $rollbackWeb
try {
  npm ci
  npm run build
  @'
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  await caches.delete("blind-spot-push-binding");
  for (const name of await caches.keys()) {
    if (name.startsWith("blind-spot-offline-")) await caches.delete(name);
  }
  await self.registration.unregister();
})()));
'@ | Set-Content -Encoding utf8NoBOM apps/web/dist/sw.js
  node scripts/firebase-cli.mjs deploy --project $project --config .firebase.hosting.json --only hosting
  node scripts/verify-firebase-hosting.mjs $site $previousHosting
} finally { Pop-Location }
if ((Invoke-RestMethod "$api/health").commit -ne $previousApi) { throw 'Rollback API revision mismatch' }
```
