# Mobile PWA v2

The candidate branches from production release `524fad6`. It keeps the React, Vite and Firebase stack and the existing FSRS scheduler, review and topic flows, Calendar sync, MCP permissions, Google sign-in, languages and themes. The existing daily review limit and push settings remain available. Dark is the default theme.

## Implemented behavior

- The existing mobile navigation retains section scroll positions and responds to browser back and forward. A review opened in the workspace gets a history entry and a restorable link. Launcher shortcuts open Today, Calendar, the new-topic form or the next actionable review after Firebase confirms the session.
- Review dialogs keep their materials, offer a compact rating grid on phones, and allow an optional screen wake lock. The lock releases on backgrounding or review close. Opening a previously read topic from the in-memory query cache keeps its materials available during a connection interruption. The offline banner shows the dashboard's last sync. The public offline screen still supports a cold launch.
- A new-topic draft survives reloads within its original tab. Only the authenticated owner can restore it. Sign-out clears the draft. An attempted save also retains its idempotency key so retrying the same draft after an interrupted request can return the original topic. The server confirms every save and review rating.
- The Today indicator and supported icon badges use pending reviews whose scheduled time has arrived. The open workspace advances its display at the next due time without a server poll. Devices that advertise icon badging can receive an updated count on an existing reminder. The sender uses the same pending schedule index and groups the count across eligible devices.
- App, resource and private topic links use the system share sheet when available, with clipboard and selectable-text fallbacks. Sharing a private topic link shares its address. The recipient must already have access. The topic editor can read user-selected clipboard content after a button press, and normal paste remains available.
- Settings can activate a waiting service worker after explicit confirmation. Only the requesting tab reloads, and the app checks the route and dialogs again before reloading. Ordinary deployments still activate automatically after all app windows have closed. Public versioned assets continue to use Hosting caching and the worker caches only the offline screen.

## Compatibility

**F** means the platform provides the capability. **P** means support varies by version, OS, permissions or installed state. **U** means the capability is unavailable in that context. **V** marks behavior that still needs physical-device verification. The entries describe expected platform support, with Chromium emulation covered by automated tests.

| Capability                 | iPhone Safari tab       | Installed iPhone       | iPadOS                   | Android Chrome tab / installed | Samsung Internet | Desktop Chrome    | Desktop Edge      | Desktop Safari             | Desktop Firefox    |
| -------------------------- | ----------------------- | ---------------------- | ------------------------ | ------------------------------ | ---------------- | ----------------- | ----------------- | -------------------------- | ------------------ |
| Install                    | F · V via Share         | F · V                  | F · V via Share          | F · V via prompt or menu       | P · V via menu   | F via menu        | F via menu        | P Add to Dock on macOS 14+ | P Windows web apps |
| Standalone window          | U                       | F · V                  | F · V installed          | U tab / F · V installed        | P · V            | F installed       | F installed       | F as web app               | P Windows          |
| Push reminders             | U                       | F · V on 16.4+         | F · V installed on 16.4+ | F · V with permission          | P · V            | F with permission | F with permission | F with permission          | F with permission  |
| Numeric app badge          | U                       | F · V with permission  | F · V installed          | U · V Android may show a dot   | U · V            | P installed by OS | P installed by OS | P OS notification badge    | U                  |
| Manifest shortcuts         | U                       | U                      | U                        | U tab / P · V installed        | P · V            | P by OS           | P by OS           | U                          | U                  |
| System share               | F · V                   | F · V                  | F · V                    | F · V                          | P · V            | P by OS           | P by OS           | F                          | P by OS            |
| Receive system shares      | U                       | U                      | U                        | P · V installed                | P · V            | P by OS           | P by OS           | U                          | U                  |
| Screen wake lock           | P · V                   | P · V on 18.4+         | P · V on 18.4+ installed | F · V during visible review    | P · V            | F                 | F                 | P                          | P                  |
| Offline storage            | P · V eviction          | P · V eviction         | P · V eviction           | P · V eviction                 | P · V            | F                 | F                 | F                          | F                  |
| Background Sync API        | U                       | U                      | U                        | P · V                          | P · V            | P                 | P                 | U                          | U                  |
| Vibration API              | U                       | U                      | U                        | P · V                          | P · V            | P hardware        | P hardware        | U                          | P hardware         |
| Existing Firebase sessions | P · V popup and storage | P · V isolated storage | P · V isolated storage   | F · V                          | P · V            | F                 | F                 | P · V in web app           | F                  |
| Startup visuals            | P branded loader        | P · V platform splash  | P · V platform splash    | P · V installed splash         | P · V            | P by OS           | P by OS           | P by OS                    | P by OS            |
| Authenticated deep links   | F · V                   | F · V                  | F · V                    | F · V                          | F · V            | F                 | F                 | F                          | F                  |

The app uses capability checks for sharing, wake locks, clipboard and icon badging. Android launchers may add their own notification dot, while the Today navigation badge supplies a number in the app. Installation uses the platform's splash behavior and the existing branded loading screen. This release uses paste for incoming content. A system Share Target receiver needs authenticated, private staging of incoming content across a new app launch. Offline mutations, native widgets, Live Activities, background JS timers, custom gestures, vibration and fullscreen are deferred. These would add platform-specific behavior without a reliable cross-browser path. [PWA installation](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable) · [Apple push and badges](https://webkit.org/blog/13878/) · [Apple wake locks](https://webkit.org/blog/16574/webkit-features-in-safari-18-4/) · [Chromium badges](https://developer.chrome.com/docs/capabilities/web-apis/badging-api) · [Web Share Target](https://developer.chrome.com/docs/capabilities/web-apis/web-share-target) · [Safari Add to Dock](https://support.apple.com/en-gb/104996) · [Firefox on Windows](https://support.mozilla.org/ml/kb/web-apps-firefox-windows)

## Performance and Firebase costs

Representative local Chromium medians across five samples per build, before and after this release. The mobile profile uses 4× CPU throttling, 150 ms latency and a 1.6 Mbps download rate.

| Metric                   | Desktop before → after | Mobile before → after |
| ------------------------ | ---------------------: | --------------------: |
| LCP                      |           168 → 220 ms |      1,420 → 1,520 ms |
| Sign-in button usable    |           238 → 308 ms |      2,134 → 2,293 ms |
| Theme-toggle interaction |             16 → 24 ms |            56 → 56 ms |
| CLS                      |        0.0046 → 0.0046 |       0.0032 → 0.0032 |
| Resource requests        |                13 → 13 |               14 → 14 |
| Transferred JavaScript   |    127,256 → 128,419 B |   127,256 → 128,419 B |
| JavaScript heap          |         4.46 → 4.46 MB |        4.54 → 4.56 MB |

The startup budgets pass. Signed-out startup made zero application API requests in both runs. Theme toggle is a synthetic interaction. Field INP, mobile battery drain, production signed-in startup and physical screen-reader behavior remain unmeasured.

There is no additional scheduler, recurring backend poll, Firestore index or background notification job. Count reads occur only if an existing send includes a badge-capable device. Using the baseline estimates in [PWA v1](PWA_NOTIFICATIONS.md), 30 scheduled reviews per active user per month, 30% push opt-in and two thirds badge capability yield six extra aggregate reads per user per month. The model uses one billed read per aggregate on up to 1,000 index entries and $0.06 per 100,000 reads. Device capability adds an existing device update once when a previously registered device first refreshes. Optional alerts, larger queues and shared free tiers can change actual costs.

| Monthly active users | Badge reads | Estimated increment before free tiers | Prior reminder estimate |
| -------------------: | ----------: | ------------------------------------: | ----------------------: |
|                  100 |         600 |                              $0.00036 |                   $0.06 |
|                1,000 |       6,000 |                               $0.0036 |                   $0.41 |
|               10,000 |      60,000 |                                $0.036 |                   $3.91 |
|              100,000 |     600,000 |                                 $0.36 |                  $38.81 |

## Security and manual acceptance

The draft contains study input in tab storage. A reload still requires Firebase authentication and owner matching before display. Explicit sign-out clears the draft and badges. Topic reads can be reused from the current session's memory cache and are removed when the session changes. The service worker gets no private topic reads or writes. An icon count is the last confirmed value while a device is inactive. The next foreground dashboard refresh or ordinary reminder corrects it. The app sends no silent push just to clear another device.

On an iPhone or iPad, open the release in Safari, install with Share and Add to Home Screen, and launch from the icon. Sign in, close and reopen the app, and confirm the workspace opens directly. Enable notifications, test with the screen locked, tap a review reminder, then complete a review and check badge clearing. Repeat with two accounts and with notifications denied. Test Wake Lock, VoiceOver, Dynamic Type, portrait and landscape, theme and language changes. Turn on airplane mode during an active review, read its materials, write a new topic draft and reconnect before submitting. Put a new build on staging while editing, then confirm the update from Settings once the draft is safe. Use an Android device to check launcher shortcuts, keyboard interaction, TalkBack, the native share sheet and launcher notification dots.

## Owner-operated release and rollback

The existing production Web Push secret and Firestore indexes support this release. Keep the existing functions and VAPID configuration stable. Opening a fresh Firebase project requires the secret, indexes and initial trigger described in [the PWA setup guide](PWA_NOTIFICATIONS.md#owner-deployment). After the PR merges, run these commands from the repository root in PowerShell with the public web configuration set in the current shell.

```powershell
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$project = 'blind-spot-interval'
$site = "https://$project.web.app"
$api = "https://europe-west1-$project.cloudfunctions.net/api"
$previousWeb = (Invoke-RestMethod "$site/build-info.json").commit
$previousApi = (Invoke-RestMethod "$api/health").commit
git switch main
git pull --ff-only
$release = (git rev-parse HEAD).Trim()
$env:VITE_BACKEND = 'firebase'
$env:VITE_USE_FIREBASE_EMULATORS = 'false'
$env:VITE_FIREBASE_PROJECT_ID = $project
foreach ($name in 'VITE_FIREBASE_API_KEY','VITE_FIREBASE_AUTH_DOMAIN','VITE_FIREBASE_APP_ID') {
  if (-not [Environment]::GetEnvironmentVariable($name)) { throw "Set $name from the production Firebase web app configuration" }
}
npm ci
npm run build
node scripts/check-performance-budgets.mjs
node scripts/firebase-cli.mjs deploy --project $project --only 'functions:reconcileCalendar,functions:api'
if ((Invoke-RestMethod "$api/health").commit -ne $release) { throw 'API revision mismatch' }
node scripts/firebase-cli.mjs deploy --project $project --config .firebase.hosting.json --only hosting
node scripts/verify-firebase-hosting.mjs $site $release
```

Roll back the API and sender from the previous backend revision, and Hosting from the previous frontend revision. Both versions share the existing service worker URL, device subscriptions and Firestore schemas.

```powershell
$rollback = Join-Path ([IO.Path]::GetTempPath()) ("blind-spot-mobile-rollback-" + [guid]::NewGuid())
git worktree add --detach "$rollback-api" $previousApi
Push-Location "$rollback-api"
try {
  npm ci
  npm run functions:build
  node scripts/firebase-cli.mjs deploy --project $project --only 'functions:reconcileCalendar,functions:api'
} finally { Pop-Location }
git worktree add --detach "$rollback-web" $previousWeb
Push-Location "$rollback-web"
try {
  npm ci
  npm run build
  node scripts/firebase-cli.mjs deploy --project $project --config .firebase.hosting.json --only hosting
  node scripts/verify-firebase-hosting.mjs $site $previousWeb
} finally { Pop-Location }
if ((Invoke-RestMethod "$api/health").commit -ne $previousApi) { throw 'Rollback API verification failed' }
```
