/* global document, location, window */
import {
  chromium,
  devices,
  expect as playwrightExpect,
} from "@playwright/test";
import { build } from "esbuild";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const project = "demo-blind-spot-interval";
const origin = "http://localhost:5000";
const localAuth = "http://127.0.0.1:9099";
const expect = playwrightExpect.configure({ timeout: 20_000 });
if (
  process.env.GCLOUD_PROJECT !== project ||
  process.env.GOOGLE_CLOUD_PROJECT !== project ||
  !/^(?:127\.0\.0\.1|localhost):\d+$/.test(
    process.env.FIRESTORE_EMULATOR_HOST ?? "",
  ) ||
  !/^(?:127\.0\.0\.1|localhost):9099$/.test(
    process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "",
  )
)
  throw new Error(
    "Run the workspace benchmark inside the demo Firebase emulators",
  );

const assets = new URL("../apps/web/dist/assets/", import.meta.url);
const authFile = (await readdir(assets)).find((file) =>
  /^firebase-[\w-]+\.js$/.test(file),
);
const authChunk =
  authFile && (await readFile(new URL(authFile, assets), "utf8"));
if (
  !authChunk?.includes(localAuth) ||
  !authChunk.includes(project) ||
  !authChunk.includes("demo-api-key")
)
  throw new Error(
    "Build the benchmark with Firebase emulator mode and the demo app configuration",
  );
const {
  outputFiles: [helper],
} = await build({
  stdin: {
    contents: `
      import { getApps, initializeApp } from "firebase/app";
      import { connectAuthEmulator, GoogleAuthProvider, getAuth, signInWithCredential } from "firebase/auth";
      let auth;
      export async function login(token) {
        if (!auth) {
          auth = getAuth(getApps()[0] ?? initializeApp({
            apiKey: "demo-api-key", projectId: "demo-blind-spot-interval",
            authDomain: "demo-blind-spot-interval.firebaseapp.com", appId: "1:000000000000:web:demo",
          }));
          connectAuthEmulator(auth, "http://127.0.0.1:9099", {disableWarnings: true});
        }
        await signInWithCredential(auth, GoogleAuthProvider.credential(token));
      }
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: "esm",
  write: false,
});

const idleMs = Number(process.env.BLINDSPOT_BENCH_IDLE_MS ?? 0);
const idleOnly = process.env.BLINDSPOT_BENCH_IDLE_ONLY === "true";
const repetitions = Number(process.env.BLINDSPOT_BENCH_REPETITIONS ?? 3);
if (
  !Number.isInteger(idleMs) ||
  idleMs < 0 ||
  idleMs > 3_600_000 ||
  !Number.isInteger(repetitions) ||
  repetitions < 1 ||
  repetitions > 12
)
  throw new Error("Use 0–3600000 idle milliseconds and 1–12 repetitions");
if (idleOnly && !idleMs)
  throw new Error("An idle-only run requires a positive idle duration");

const loginButton = (page) =>
  page.getByRole("button", { name: "Continue with Google" }).first();
const nav = (page, name) =>
  page.locator("aside nav").getByRole("link", { name, exact: true });
const rounded = (ms) => Math.round(ms * 10) / 10;
const ready = (page) =>
  expect(
    page.getByRole("heading", {
      name: /^(Today|What did you learn recently\?)$/,
    }),
  ).toBeVisible({
    timeout: 25_000,
  });
const assetsLoaded = (page) =>
  page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .filter(
        (entry) => entry.name.includes("/assets/") && /\.js$/.test(entry.name),
      )
      .map((entry) => ({
        file: new URL(entry.name).pathname.split("/").at(-1),
        bytes: entry.encodedBodySize,
      })),
  );

function watch(page) {
  const requests = [],
    failures = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/") || url.origin === localAuth)
      requests.push(`${request.method()} ${url.pathname}`);
  });
  page.on("pageerror", (error) => failures.push(error.message));
  return { requests, failures };
}

async function allowEmulators(context) {
  await context.route(
    (url) => ![origin, localAuth].includes(url.origin),
    (route) => route.abort(),
  );
  await context.route(origin + "/__benchmark__/credential.js", (route) =>
    route.fulfill({ contentType: "text/javascript", body: helper.text }),
  );
}

async function credential(page) {
  const sub = randomUUID();
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    sub,
    name: "Benchmark Learner",
    email: `${sub}@example.invalid`,
    email_verified: true,
    iss: "https://accounts.google.com",
    aud: "demo-client",
  };
  const token = `${encode({ alg: "none", typ: "JWT" })}.${encode(claims)}.`;
  await page.evaluate(async (token) => {
    if (location.origin !== "http://localhost:5000")
      throw new Error("Refusing to send credentials outside the demo emulator");
    const sdk = await import("/__benchmark__/credential.js");
    await sdk.login(token);
  }, token);
  await page.goto(origin, { waitUntil: "commit" });
  return claims.email;
}

async function prepareAuth(page) {
  await page.goto(origin);
  await expect(loginButton(page)).toBeEnabled({ timeout: 25_000 });
  await page.evaluate(() => import("/__benchmark__/credential.js"));
}

async function select(page, name) {
  await nav(page, name).click();
  await expect(
    page.getByRole("heading", { name, exact: true }).first(),
  ).toBeVisible();
}

async function flow(browser, mobile) {
  const context = await browser.newContext({
    ...(mobile ? devices["Pixel 5"] : devices["Desktop Chrome"]),
    timezoneId: "UTC",
  });
  try {
    await allowEmulators(context);
    const page = await context.newPage();
    if (mobile) {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      await cdp.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 150,
        downloadThroughput: 200000,
        uploadThroughput: 93750,
      });
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    }
    const { requests, failures } = watch(page);
    const steps = {};
    const measure = async (name, action) => {
      const count = requests.length,
        start = performance.now();
      await action();
      steps[name] = {
        ms: rounded(performance.now() - start),
        requests: requests.slice(count),
      };
    };
    await prepareAuth(page);
    await measure("credentialToUsableToday", async () => {
      await credential(page);
      await ready(page);
    });
    await measure("returningToday", async () => {
      await page.reload({ waitUntil: "commit" });
      await ready(page);
    });
    if (
      steps.returningToday.requests.filter(
        (value) => value === "GET /api/v1/me",
      ).length !== 1 ||
      steps.returningToday.requests.filter(
        (value) => value === "GET /api/v1/dashboard",
      ).length !== 1
    )
      throw new Error(
        "Returning sessions must request one profile and one dashboard",
      );
    const startupAssets = await assetsLoaded(page);
    await measure("createWithNotesAndLink", async () => {
      await page
        .getByRole("textbox", { name: "Topic name" })
        .fill("Benchmark recall");
      await page
        .getByRole("button", { name: "Add topic", exact: true })
        .click();
      const editor = page.getByRole("dialog");
      await editor
        .getByLabel("Material 1", { exact: true })
        .fill("Benchmark note");
      await editor.getByLabel("Material 1", { exact: true }).press("Enter");
      await editor
        .getByLabel("Material 2", { exact: true })
        .fill("[Benchmark link](https://example.invalid/learning)");
      const created = page.waitForResponse(
        (response) =>
          response.url().endsWith("/api/v1/topics") &&
          response.request().method() === "POST" &&
          response.ok(),
      );
      await editor
        .getByRole("button", { name: "Add topic", exact: true })
        .click();
      await created;
      await expect(editor).toBeHidden();
      await expect(
        page.getByRole("heading", { name: "Benchmark recall" }),
      ).toBeVisible();
    });
    await measure("topics", async () => {
      await nav(page, "Topics").click();
      await expect(
        page.getByRole("button", { name: /Benchmark recall/ }),
      ).toBeVisible();
    });
    await measure("edit", async () => {
      await page.getByRole("button", { name: /Benchmark recall/ }).click();
      await page.getByRole("button", { name: "Edit topic" }).click();
      await page
        .getByRole("textbox", { name: /Topic name/ })
        .fill("Benchmark recall edited");
      await page.getByRole("button", { name: "Save changes" }).click();
      await expect(page.getByRole("dialog")).toBeHidden();
      await expect(
        page.getByRole("button", { name: /Benchmark recall edited/ }),
      ).toBeVisible();
    });
    await page.getByRole("button", { name: /Benchmark recall edited/ }).click();
    await measure("reviewAndMaterials", async () => {
      await page.getByRole("button", { name: "Review now" }).click();
      const materials = page.getByRole("region", { name: "Study materials" });
      await expect(
        materials.getByText("Benchmark note", { exact: true }),
      ).toBeVisible();
      await expect(
        materials.getByRole("link", { name: "Benchmark link" }),
      ).toHaveAttribute("href", "https://example.invalid/learning");
    });
    await measure("completeReview", async () => {
      const completed = page.waitForResponse(
        (response) =>
          /\/reviews\/[^/]+\/complete$/.test(response.url()) && response.ok(),
      );
      await page.getByRole("button", { name: /4 Good recall/ }).click();
      await completed;
      await expect(page.getByRole("dialog")).toBeHidden();
    });
    await measure("calendar", async () => {
      await nav(page, "Calendar").click();
      await expect(page.locator(".calendar-toolbar")).toBeVisible();
      await expect(
        page.getByText("Your internal calendar is ready"),
      ).toBeVisible();
    });
    await measure("settings", async () => {
      const applications = page.waitForResponse(
        (response) =>
          response.url().endsWith("/connect/applications") && response.ok(),
      );
      await select(page, "Settings");
      await expect(
        page.getByText("Study preferences", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Google Calendar" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Connect Google Calendar" }),
      ).toBeVisible();
      await measure("connectManagementAfterSettings", async () => {
        await applications;
        await expect(
          page.getByText("Connected AI Applications", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Connect disabled", { exact: true }),
        ).toHaveCount(0);
      });
    });
    await measure("language", async () => {
      const saved = page.waitForResponse(
        (response) =>
          response.url().endsWith("/preferences/language") && response.ok(),
      );
      await page.getByRole("button", { name: "Русский" }).click();
      await saved;
      await expect(page.locator("html")).toHaveAttribute("lang", "ru");
    });
    const restoredLanguage = page.waitForResponse(
      (response) =>
        response.url().endsWith("/preferences/language") && response.ok(),
    );
    await page.getByRole("button", { name: "English" }).click();
    await restoredLanguage;
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    const repeat = requests.length;
    for (let i = 0; i < 3; i++) {
      await nav(page, "Topics").click();
      await expect(
        page.getByRole("button", { name: /Benchmark recall edited/ }),
      ).toBeVisible();
      await nav(page, "Today").click();
      await ready(page);
    }
    const repeatRequests = requests.slice(repeat);
    for (const path of ["GET /api/v1/topics", "GET /api/v1/dashboard"]) {
      if (repeatRequests.filter((request) => request === path).length > 1)
        throw new Error(`Cached navigation repeatedly fetched ${path}`);
    }
    await nav(page, "Settings").click();
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(loginButton(page)).toBeEnabled();
    const logoutStart = requests.length;
    await delay(400);
    const logoutRequests = requests.slice(logoutStart);
    if (logoutRequests.some((request) => request.includes(" /api/v1/")))
      throw new Error("Application API traffic continued after logout");
    const secondEmail = await credential(page);
    await ready(page);
    await nav(page, "Settings").click();
    await expect(
      page.locator(".settings-card").filter({ hasText: secondEmail }),
    ).toBeVisible();
    await nav(page, "Topics").click();
    await expect(
      page.getByRole("heading", { name: "No topics yet" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Benchmark recall edited/ }),
    ).toHaveCount(0);
    if (failures.length) throw new Error(failures.join("\n"));
    return {
      steps,
      startupAssets,
      repeatRequests,
      logoutRequests,
      switchedAccount: true,
    };
  } finally {
    await context.close();
  }
}

async function idle(browser) {
  const sessions = await Promise.all(
    [false, true].map(async (authenticated) => {
      const context = await browser.newContext();
      await allowEmulators(context);
      await context.addInitScript(() => {
        const active = new Map();
        const timeout = window.setTimeout.bind(window);
        const interval = window.setInterval.bind(window);
        const clearTimeout = window.clearTimeout.bind(window);
        const clearInterval = window.clearInterval.bind(window);
        window.setTimeout = (callback, ms, ...args) => {
          if (typeof callback !== "function")
            return timeout(callback, ms, ...args);
          const id = timeout(
            function (...values) {
              active.delete(id);
              callback.apply(this, values);
            },
            ms,
            ...args,
          );
          active.set(id, "timeout");
          return id;
        };
        window.setInterval = (callback, ms, ...args) => {
          const id = interval(callback, ms, ...args);
          active.set(id, "interval");
          return id;
        };
        window.clearTimeout = (id) => {
          active.delete(id);
          clearTimeout(id);
        };
        window.clearInterval = (id) => {
          active.delete(id);
          clearInterval(id);
        };
        window.benchmarkTimers = () =>
          Object.fromEntries(
            ["timeout", "interval"].map((kind) => [
              kind,
              [...active.values()].filter((value) => value === kind).length,
            ]),
          );
      });
      const page = await context.newPage();
      const { requests, failures } = watch(page);
      await prepareAuth(page);
      if (authenticated) {
        await credential(page);
        await ready(page);
      }
      const cdp = await context.newCDPSession(page);
      await cdp.send("Performance.enable");
      const snapshot = async () => {
        const { metrics } = await cdp.send("Performance.getMetrics");
        const { nodes, jsEventListeners } = await cdp.send(
          "Memory.getDOMCounters",
        );
        const memory = await cdp.send("Runtime.getHeapUsage");
        const counters = Object.fromEntries(
          metrics.map(({ name, value }) => [name, value]),
        );
        return {
          ...(await page.evaluate(() => ({
            visibility: document.visibilityState,
            timers: window.benchmarkTimers(),
          }))),
          heapUsedBytes: counters.JSHeapUsedSize,
          rendererMemory: memory,
          taskMs: rounded(counters.TaskDuration * 1000),
          scriptMs: rounded(counters.ScriptDuration * 1000),
          nodes,
          jsEventListeners,
        };
      };
      return {
        authenticated,
        context,
        page,
        requests,
        failures,
        snapshot,
        cdp,
      };
    }),
  );
  await delay(1200);
  sessions.forEach(({ requests }) => requests.splice(0));
  const series = [];
  const started = performance.now();
  for (let part = 0; part <= 6; part++) {
    await sessions[part % sessions.length].page.bringToFront();
    series.push({
      atMs: rounded(performance.now() - started),
      sessions: await Promise.all(sessions.map(({ snapshot }) => snapshot())),
    });
    if (part < 6) await delay(idleMs / 6);
  }
  await Promise.all(
    sessions.map(({ cdp }) => cdp.send("HeapProfiler.collectGarbage")),
  );
  const afterCollection = await Promise.all(
    sessions.map(({ snapshot }) => snapshot()),
  );
  const trafficBeforeFreeze = sessions.map(({ requests }) => requests.length);
  await Promise.all(
    sessions.map(({ cdp }) =>
      cdp.send("Page.setWebLifecycleState", { state: "frozen" }),
    ),
  );
  await delay(15_000);
  await Promise.all(
    sessions.map(({ cdp }) =>
      cdp.send("Page.setWebLifecycleState", { state: "active" }),
    ),
  );
  await delay(500);
  const freezeAndResumeRequests = sessions.map(({ requests }, index) =>
    requests.slice(trafficBeforeFreeze[index]),
  );
  const traffic = sessions.map(({ authenticated, requests, failures }) => ({
    authenticated,
    requests,
    failures,
  }));
  await Promise.all(sessions.map(({ context }) => context.close()));
  if (traffic.some(({ failures }) => failures.length))
    throw new Error(JSON.stringify(traffic));
  return { series, afterCollection, freezeAndResumeRequests, traffic };
}

const browser = await chromium.launch();
try {
  if (idleMs) console.log(JSON.stringify({ idle: await idle(browser) }));
  if (!idleOnly)
    for (const mobile of [false, true])
      for (let sample = 0; sample < repetitions; sample++)
        console.log(
          JSON.stringify({ mobile, sample, ...(await flow(browser, mobile)) }),
        );
} finally {
  await browser.close();
}
