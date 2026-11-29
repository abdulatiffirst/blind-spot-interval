import {
  test,
  expect,
  type Page,
  type Request,
  type Route,
} from "@playwright/test";
import { db, auth } from "../../functions/src/store.ts";
let uid: string;
async function signIn(page: Page, sub = crypto.randomUUID()) {
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Continue with Google" }).first(),
  ).toBeVisible();
  const token =
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    ) +
    "." +
    Buffer.from(
      JSON.stringify({
        sub,
        email: sub + "@example.invalid",
        email_verified: true,
        name: "Emulator Learner",
        iss: "https://accounts.google.com",
        aud: "demo-client",
      }),
    ).toString("base64url") +
    ".";
  uid = await page.evaluate(async (token) => {
    const appPath = "/src/firebase.ts",
      sdkPath = "/node_modules/.vite/deps/firebase_auth.js";
    const appModule = await import(/* @vite-ignore */ appPath);
    const sdk = await import(/* @vite-ignore */ sdkPath);
    const auth = appModule.firebaseAuth();
    if (auth.app.options.projectId !== "demo-blind-spot-interval")
      throw new Error(
        "Never inject emulator Google credentials into production",
      );
    const result = await sdk.signInWithCredential(
      auth,
      sdk.GoogleAuthProvider.credential(token),
    );
    return result.user.uid;
  }, token);
}
test.afterEach(async () => {
  if (uid) {
    await db.recursiveDelete(db.collection("users").doc(uid));
    await auth.deleteUser(uid);
    const jobs = await db.collection("syncJobs").where("uid", "==", uid).get();
    for (const job of jobs.docs) await job.ref.delete();
    uid = "";
  }
});

test("mobile-v2 opens the topic shortcut and restores a tab draft after going offline", async ({
  page,
  context,
}) => {
  await signIn(page);
  await page.goto("/?section=Topics&action=add");
  const dialog = page.getByRole("dialog");
  const title = dialog.getByRole("textbox", { name: /Topic name/ });
  await expect(title).toBeVisible();
  await title.fill("Local draft about integrals");
  const material = dialog.getByLabel("Material 1", { exact: true });
  await material.fill("https://example.org/" + "x".repeat(150));
  for (const width of [320, 360, 375, 390, 393, 414, 430, 768, 1050]) {
    await page.setViewportSize({ width, height: 500 });
    expect(
      await dialog.evaluate(
        (element) => element.scrollWidth <= element.clientWidth + 1,
      ),
    ).toBe(true);
    await expect(
      dialog.getByRole("button", { name: "Add topic", exact: true }),
    ).toBeInViewport();
  }
  await context.setOffline(true);
  await expect(
    dialog.getByRole("button", { name: "Add topic", exact: true }),
  ).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await context.setOffline(false);
  await page.reload();
  await page.getByRole("button", { name: "Add topic", exact: true }).click();
  await expect(title).toHaveValue("Local draft about integrals");
  await expect(material).toHaveValue("https://example.org/" + "x".repeat(150));
  await dialog.getByRole("button", { name: "Discard draft" }).click();
  await expect(title).toHaveValue("");
});

test("mobile-v2 uses native sharing on a direct button press", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", {
      value: async (value: ShareData) => {
        sessionStorage.setItem("share-test", JSON.stringify(value));
      },
    });
  });
  await signIn(page);
  await page.goto("/?section=Settings");
  await page.getByRole("button", { name: "Share Blind Spot Interval" }).click();
  expect(
    await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("share-test") ?? "{}"),
    ),
  ).toEqual({ url: new URL("/", page.url()).href });
});
test("reports failed Google popup initialization and allows a retry", async ({
  page,
}) => {
  await page.route("https://apis.google.com/js/api.js?*", (route) =>
    route.abort(),
  );
  let meRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/me") meRequests++;
  });
  await page.goto("/");
  const login = page
    .getByRole("button", { name: "Continue with Google" })
    .first();
  const error = page.getByRole("alert");
  const logo = login.locator('img[src="/google-g.png"]');
  await expect(logo).toBeVisible();
  expect(
    await logo.evaluate((img) =>
      (img as HTMLImageElement)
        .decode()
        .then(() => img.getBoundingClientRect().width),
    ),
  ).toBe(20);
  await logo.click();
  await expect(error).toHaveText("Google Sign-In did not complete. Try again.");
  await expect(login).toBeEnabled();
  await login.click();
  await expect(error).toHaveText("Google Sign-In did not complete. Try again.");
  await expect(login).toBeEnabled();
  expect(meRequests).toBe(0);
});

test("allows another sign-in attempt if the Google popup never settles", async ({
  page,
}) => {
  await page.clock.install();
  await page.route("https://apis.google.com/js/api.js?*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: "" }),
  );
  await page.goto("/");
  const login = page
    .getByRole("button", { name: "Continue with Google" })
    .first();
  await login.click();
  await expect(
    page.getByRole("button", { name: "Opening Google Sign-In…" }).first(),
  ).toBeDisabled();
  await page.clock.fastForward(120_000);
  await expect(page.getByRole("alert")).toHaveText(
    "Google Sign-In timed out. Close the sign-in window and try again.",
  );
  await expect(login).toBeEnabled();
});

test.use({ timezoneId: "Asia/Tashkent" });

test("loads the workspace with a Firebase token and restores it on reload", async ({
  page,
}) => {
  const meRequests: Request[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/me") {
      meRequests.push(request);
    }
  });
  await signIn(page);
  const onboarding = page.getByRole("dialog", {
    name: "Find your learning rhythm.",
  });
  await expect(page.locator("aside").getByRole("navigation")).toBeVisible();
  const saved = (await db.doc(`users/${uid}/preferences/default`).get()).data();
  expect(saved?.timezone).toBe(
    await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
  );
  expect(saved?.onboarded).toBe(true);
  await expect(onboarding).not.toBeVisible();
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Topics", exact: true })
    .click();
  const topicsUpdated = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/v1/topics" &&
      url.searchParams.get("archived") === "true"
    );
  });
  await page.getByLabel("Archived", { exact: true }).check();
  await topicsUpdated;
  expect(meRequests).toHaveLength(1);
  expect(
    /^Bearer \S+$/.test(
      (await meRequests[0].headerValue("authorization")) ?? "",
    ),
  ).toBe(true);

  const restoredProfile = page.waitForResponse(
    (res) => new URL(res.url()).pathname === "/api/v1/me",
  );
  await page.reload();
  expect((await restoredProfile).status()).toBe(200);
  expect((await (await restoredProfile).json()).preferences.onboarded).toBe(
    true,
  );
  await expect(page.locator("aside").getByRole("navigation")).toBeVisible();
  await expect(onboarding).not.toBeVisible();
  expect(meRequests).toHaveLength(2);
});

test("cancels a pending profile request when Firebase signs out", async ({
  page,
}) => {
  let holdRequest!: (route: Route) => void;
  const pending = new Promise<Route>((resolve) => {
    holdRequest = resolve;
  });
  await page.route((url) => url.pathname === "/api/v1/me", holdRequest, {
    times: 1,
  });
  await signIn(page);
  const route = await pending;
  const aborted = page.waitForEvent("requestfailed", {
    predicate: (request) => request === route.request(),
  });
  try {
    await page.evaluate(async () => {
      const appPath = "/src/firebase.ts";
      const { logout } = await import(/* @vite-ignore */ appPath);
      await logout();
    });
    await expect(
      page.getByRole("button", { name: "Continue with Google" }).first(),
    ).toBeVisible();
    await aborted;
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await route.abort().catch(() => {});
  }
});

for (const [status, message] of [
  [401, "Your session expired. Sign in with Google again."],
  [503, "Could not load your workspace. Try again."],
] as const) {
  test(`leaves the loading screen and recovers when /me returns ${status}`, async ({
    page,
  }) => {
    await page.route(
      (url) => url.pathname === "/api/v1/me",
      (route) =>
        route.fulfill({
          status,
          json: { error: "Profile unavailable" },
        }),
      { times: 1 },
    );
    await signIn(page);
    await expect(page.getByRole("alert")).toHaveText(message);
    await expect(page.locator("aside").getByRole("navigation")).toHaveCount(0);
    await page.getByRole("button", { name: "Retry loading workspace" }).click();
    await expect(page.locator("aside").getByRole("navigation")).toBeVisible();
  });
}

test("Google credential → first topic by name → first review date → review and calendar", async ({
  page,
}) => {
  await signIn(page);
  await page.getByRole("textbox", { name: "Topic name" }).fill("Logarithms");
  await page.getByRole("button", { name: "Add topic", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Add topic", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText(
    /Added\. First review: .+ · \d{2}:\d{2}/,
  );
  await page.getByRole("button", { name: "View topic" }).click();
  await page.getByRole("button", { name: /Review now/ }).click();
  const review = page.getByRole("dialog", { name: "Logarithms" });
  await expect(
    review.getByRole("heading", { name: "Study materials" }),
  ).toHaveCount(0);
  if (process.env.REVIEW_QA_SCREENSHOTS)
    await page.screenshot({
      path: test.info().outputPath("review-without-materials.png"),
    });
  await page.getByRole("button", { name: /4 Good recall/ }).click();
  await expect(page.getByRole("status")).toContainText("Next review");
  const tip = page
    .locator(".banner")
    .filter({ hasText: "Want reviews at different times?" });
  await expect(tip.getByRole("link", { name: "Settings" })).toBeVisible();
  await tip.getByRole("button", { name: "Dismiss" }).click();
  await expect(tip).toHaveCount(0);
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Calendar", exact: true })
    .click();
  await expect(page.getByText("Your internal calendar is ready")).toBeVisible();
  const pending = await db
    .collection(`users/${uid}/reviewSchedules`)
    .where("status", "==", "pending")
    .get();
  expect(pending.size).toBe(1);
  const nextAt = new Date(pending.docs[0].get("scheduled_at"));
  await expect(page.getByRole("button", { name: /Logarithms/ })).toBeVisible();
  const docs = await db.collection(`users/${uid}/reviewHistory`).get();
  expect(docs.size).toBe(1);
  expect(docs.docs[0].data().original_rating).toBe(4);
  const memory = await db.collection(`users/${uid}/memoryStates`).get();
  expect(memory.docs[0].data().card.reps).toBe(1);
  await page.getByRole("button", { name: /Logarithms/ }).click();
  await page
    .getByLabel("Review time")
    .fill(new Date(nextAt.getTime() + 86400000).toISOString().slice(0, 16));
  await page.getByRole("button", { name: "Save time" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Topics", exact: true })
    .click();
  const open = page.getByRole("button", { name: /Logarithms/ });
  await open.click();
  await expect(page.locator(".history-row")).toHaveCount(1);
  await page.getByRole("button", { name: "Reschedule", exact: true }).click();
  await page.getByRole("button", { name: "Return to automatic" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await open.click();
  await page.getByRole("button", { name: /Review now/ }).click();
  await page.getByRole("button", { name: /1 Forgot completely/ }).click();
  await expect(page.getByRole("status")).toContainText("Next review");
  let holdHistory!: (route: Route) => void;
  const historyRefresh = new Promise<Route>((resolve) => {
    holdHistory = resolve;
  });
  await page.route((url) => url.pathname.endsWith("/history"), holdHistory, {
    times: 1,
  });
  await open.click();
  const historyRoute = await historyRefresh;
  try {
    await expect(page.locator(".history-row")).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Correct rating" }),
    ).toHaveCount(0);
  } finally {
    await historyRoute.continue();
  }
  await expect(page.locator(".history-row")).toHaveCount(2);
  await expect(
    page.getByRole("button", { name: "Correct rating" }),
  ).toHaveCount(1);
  await page.getByRole("button", { name: "Correct rating" }).click();
  await page.getByRole("button", { name: "3 / 5" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  const corrected = await db.collection(`users/${uid}/reviewHistory`).get();
  expect(corrected.size).toBe(2);
  expect(
    corrected.docs.some(
      (d) => d.get("corrected_at") && d.get("original_rating") === 3,
    ),
  ).toBe(true);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
  ).toBe(false);
});
test("edit, archive, restore, keyboard dismissal and Firebase sign-out", async ({
  page,
  context,
}) => {
  const account = crypto.randomUUID();
  await signIn(page, account);
  await page
    .getByRole("textbox", { name: "Topic name" })
    .fill("Python functions");
  await page.getByRole("button", { name: "Add topic", exact: true }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Add topic", exact: true })
    .click();
  await expect(page.getByRole("status")).toContainText("First review:");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Topics", exact: true })
    .click();
  await page.getByRole("button", { name: /Python functions/ }).click();
  await page.getByRole("button", { name: "Edit topic" }).click();
  await page
    .getByRole("textbox", { name: /Topic name/ })
    .fill("Python closures");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByRole("button", { name: /Python closures/ }).click();
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("button", { name: "Confirm archive" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByLabel("Archived", { exact: true }).check();
  await page.getByRole("button", { name: /Python closures/ }).click();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await page.getByRole("button", { name: "Confirm restore" }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page.getByRole("button", { name: "Add topic", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "Add topic" });
  await expect(
    editor.getByRole("button", { name: "Close dialog" }),
  ).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Today", exact: true })
    .click();
  await expect(
    page
      .locator(".stats > div")
      .filter({ hasText: "Active topics" })
      .locator("strong"),
  ).toHaveText("01");
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Settings", exact: true })
    .click();
  const secondTab = await context.newPage();
  await secondTab.goto("/?section=Settings");
  await expect(
    secondTab.getByRole("button", { name: "Sign out", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(
    secondTab.getByRole("button", { name: "Continue with Google" }).first(),
  ).toBeVisible();
  await expect(
    secondTab.getByRole("button", { name: "Sign out", exact: true }),
  ).toHaveCount(0);
  await secondTab.close();
  const login = page
    .getByRole("button", { name: "Continue with Google" })
    .first();
  await expect(login).toBeVisible();
  await page.reload();
  await expect(login).toBeVisible();
  await expect(page.locator("aside").getByRole("navigation")).toHaveCount(0);
  await signIn(page, account);
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Topics", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: /Python closures/ }),
  ).toBeVisible();
});

test("month navigation works from January 1 and failed previews resolve visibly", async ({
  page,
}) => {
  await signIn(page);
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Calendar", exact: true })
    .click();
  await page.clock.setFixedTime(new Date("2027-01-01T12:00:00Z"));
  await page.getByRole("button", { name: "month", exact: true }).click();
  await page
    .locator(".calendar-toolbar")
    .getByRole("button", { name: "Today", exact: true })
    .click();
  await page.getByRole("button", { name: "Next period" }).click();
  await expect(page.locator(".calendar-toolbar strong")).toHaveText(
    "February 2027",
  );
  await page.getByRole("button", { name: "Previous period" }).click();
  await expect(page.locator(".calendar-toolbar strong")).toHaveText(
    "January 2027",
  );
  await page.route("**/schedule/preview?*", (route) =>
    route.fulfill({ status: 503, json: { error: "Unavailable" } }),
  );
  await page.getByRole("button", { name: "Add topic", exact: true }).click();
  await expect(page.getByText("Schedule preview unavailable")).toBeVisible();
});

test("numeric fields support direct editing, validation and fractional retention", async ({
  page,
}) => {
  await signIn(page);
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Settings", exact: true })
    .click();
  const setup = page.locator("form.settings-card");
  const minutes = setup.getByRole("textbox", { name: /Default duration/ });
  await expect(minutes).toBeVisible({ timeout: 40000 });
  await expect(minutes).toHaveAttribute("inputmode", "numeric");
  await minutes.fill("");
  await expect(minutes).toHaveValue("");
  const submit = setup.getByRole("button", { name: "Save preferences" });
  for (const invalid of ["", "4", "181", "8.5", "abc"]) {
    await minutes.fill(invalid);
    await submit.click();
    await expect(minutes).toHaveAttribute("aria-invalid", "true");
    await expect(minutes).toHaveValue(invalid);
  }
  await minutes.fill("005");
  await minutes.hover();
  await minutes.focus();
  await page.mouse.wheel(0, 120);
  await expect(minutes).toBeFocused();
  await expect(minutes).toHaveValue("005");
  await minutes.press("Tab");
  await expect(minutes).toHaveValue("5");
  await minutes.fill("180");
  const dailyLimit = setup.getByRole("textbox", {
    name: /Maximum number of reviews per day/,
  });
  await expect(dailyLimit).toHaveValue("0");
  await dailyLimit.fill("1.5");
  await submit.click();
  await expect(dailyLimit).toHaveAttribute("aria-invalid", "true");
  await dailyLimit.fill("3");
  await submit.click();
  await expect(
    page.getByRole("status").filter({ hasText: "Preferences saved" }),
  ).toBeVisible();
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Settings", exact: true })
    .click();
  await expect(page.getByLabel(/Default duration/)).toHaveValue("180");
  await expect(dailyLimit).toHaveValue("3");
  await page.getByText("Advanced memory preferences", { exact: true }).click();
  const retention = page.getByLabel(/Importance 1 retention/);
  await expect(retention).toHaveAttribute("inputmode", "decimal");
  await retention.fill("85,5");
  await retention.press("Enter");
  await expect
    .poll(
      async () =>
        (
          await db.collection(`users/${uid}/preferences`).doc("default").get()
        ).get("retention")[0],
    )
    .toBeCloseTo(0.855, 8);
});

test("optional topic details and manual date on a short viewport", async ({
  page,
}) => {
  await signIn(page);
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Topics", exact: true })
    .click();
  await page.getByRole("button", { name: "Add topic", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const name = dialog.getByRole("textbox", { name: /Topic name/ });
  await expect(name).toBeFocused();
  await name.fill("Chain rule");
  await page.setViewportSize({ width: 390, height: 390 });
  const submit = dialog.getByRole("button", { name: "Add topic", exact: true });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await dialog
    .locator(".level-choices")
    .first()
    .getByRole("button", { name: "3" })
    .click();
  await dialog
    .locator(".level-choices")
    .last()
    .getByRole("button", { name: "5" })
    .click();
  await dialog
    .getByLabel("Material 1", { exact: true })
    .fill("Differentiate the outer function first.");
  await dialog.getByRole("button", { name: "Change", exact: true }).click();
  await dialog.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(dialog.locator(".schedule-summary")).toContainText("Automatic");
  await dialog.getByRole("button", { name: "Change", exact: true }).click();
  await dialog.getByLabel(/Change date/).fill("2031-04-10T18:25");
  await expect(dialog.locator(".preview strong")).toContainText(
    /April 10.*18:25/,
  );
  await expect(dialog.locator(".schedule-summary")).toContainText(
    "95% recall goal",
  );
  await expect(submit).toBeInViewport({ ratio: 1 });
  await submit.click();
  await expect(page.getByRole("status")).toContainText("10 Apr · 18:25");
  await page.getByRole("button", { name: "View topic" }).click();
  await page.getByRole("button", { name: "Review now" }).click();
  await expect(
    dialog.getByRole("heading", { name: "Study materials" }),
  ).toBeVisible();
  await expect(
    dialog.getByText("Differentiate the outer function first."),
  ).toBeVisible();
});

test("Russian account preference, pending archived filter, empty state and cancel", async ({
  page,
}) => {
  await signIn(page);
  await expect(page.locator("aside").getByRole("navigation")).toBeVisible();
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/preferences/language") &&
      response.request().postDataJSON()?.language === "ru",
  );
  await page.getByRole("button", { name: "Русский" }).click();
  expect((await saved).ok()).toBe(true);
  await page.evaluate(() => localStorage.removeItem("bsi.language"));
  await page.reload();
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Темы", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Пока нет тем" }),
  ).toBeVisible();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) =>
      url.pathname === "/api/v1/topics" &&
      url.searchParams.get("archived") === "true",
    async (route) => {
      await hold;
      await route.continue();
    },
  );
  await page.getByRole("switch", { name: "Архивные" }).check();
  try {
    await expect(page.getByRole("status")).toHaveText("Загружаем темы…");
  } finally {
    release();
  }
  await expect(
    page.getByRole("heading", { name: "В архиве пока нет тем" }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Добавить тему", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/Название темы/).fill("Тест");
  await expect(dialog.locator(".schedule-summary")).toContainText(
    "Автоматически",
  );
  await dialog.getByRole("button", { name: "Отмена" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await db.collection(`users/${uid}/topics`).get()).empty).toBe(true);
});

test("account settings links to public policies and requires deletion confirmation", async ({
  page,
}) => {
  await signIn(page);
  await page
    .locator("aside nav")
    .getByRole("link", { name: "Settings", exact: true })
    .click();
  await expect(
    page.getByRole("link", { name: "Privacy Policy" }),
  ).toHaveAttribute("href", "/privacy");
  let deleteRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/account/delete")
      deleteRequests++;
  });
  await page
    .getByRole("button", { name: "Delete account", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Delete account" });
  await expect(dialog).toContainText("review history");
  await expect(dialog).toContainText("Calendar events may remain");
  await expect(
    dialog.getByRole("button", { name: "Confirm deletion with Google" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(deleteRequests).toBe(0);
});

test("keeps feedback and Settings actions usable with a Calendar sync error", async ({
  page,
}) => {
  await page.route("**/api/v1/dashboard", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({
      response,
      json: {
        ...data,
        calendar: {
          connected: true,
          error: "Google Calendar synchronization returned 400",
        },
      },
    });
  });
  await signIn(page);
  const nav = page.locator("aside nav");
  await nav.getByRole("link", { name: "Settings" }).click();
  await expect(nav.getByRole("link", { name: "Feedback" })).toHaveAttribute(
    "href",
    /1FAIpQLSfufB9hksgREvOqXahEO6Ufs5OTzNDDgwQYpagCkeOqAzwM_Q/,
  );
  await expect(page.getByRole("alert")).toContainText("400");
  for (const name of ["Resync", "Disconnect", "Sign out", "Delete account"]) {
    await expect(
      page
        .locator(".settings-secondary")
        .getByRole("button", { name, exact: true }),
    ).toBeVisible();
  }
  await page.getByRole("button", { name: "Русский" }).click();
  const feedback = nav.getByRole("link", { name: "Обратная связь" });
  await expect(feedback).toHaveAttribute(
    "href",
    /1FAIpQLScKvWlsFzutGVLaXLpzFrDYzdzsxy3Q47xGChvaFZV2Drg4Lw/,
  );
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(feedback).toBeInViewport({ ratio: 1 });
    expect(await page.locator("html").evaluate((el) => el.scrollWidth)).toBe(
      width,
    );
  }
});

test("shows topic materials during review and keeps the same schedule after reload", async ({
  page,
  isMobile,
  context,
}) => {
  const title = "Net Present Value (NPV)";
  const notes = [
    "Understand discounted cash flow.",
    "Explain the relationship between discount rates and present value.",
    "Practice calculating NPV.",
  ];
  const resource =
    "https://openstax.org/books/principles-finance/pages/16-2-net-present-value-npv-method";
  const resourceRequests: string[] = [];
  context.on("request", (request) => {
    if (request.url() === resource) resourceRequests.push(request.url());
  });
  const capture = (name: string) =>
    process.env.REVIEW_QA_SCREENSHOTS
      ? page.screenshot({ path: test.info().outputPath(name + ".png") })
      : Promise.resolve();
  await page.setViewportSize({
    width: isMobile ? 390 : 1366,
    height: isMobile ? 844 : 900,
  });
  await signIn(page);
  const tagRequests: Request[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/tags")
      tagRequests.push(request);
  });
  const tagsLoaded = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/v1/tags" && response.ok(),
  );
  await page.getByRole("textbox", { name: "Topic name" }).fill(title);
  await page.getByRole("button", { name: "Add topic", exact: true }).click();
  const editor = page.getByRole("dialog");
  const materials = [...notes, `[OpenStax NPV lesson](${resource})`];
  for (const [index, text] of materials.entries()) {
    const input = editor.getByLabel(`Material ${index + 1}`, { exact: true });
    await input.fill(text);
    if (index < materials.length - 1) await input.press("Enter");
  }
  await tagsLoaded;
  expect(tagRequests).toHaveLength(1);
  await editor.getByRole("button", { name: "Add topic", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("First review:");
  await page.getByRole("button", { name: "View topic" }).click();
  await page.getByRole("button", { name: "Review now" }).click();

  const review = page.getByRole("dialog", { name: title });
  const study = review.getByRole("region", { name: "Study materials" });
  const options = review.locator(".rating-options").getByRole("button");
  await expect(study.getByRole("listitem")).toHaveText(
    materials.slice(0, 3).concat("OpenStax NPV lesson"),
  );
  await expect(options).toHaveCount(5);
  const reviewUrl = page.url();
  const reviewParams = new URL(reviewUrl).searchParams;
  const topicId = reviewParams.get("review")!;
  const scheduleId = reviewParams.get("schedule")!;
  expect(topicId).toBeTruthy();
  expect(scheduleId).toBeTruthy();
  await capture("review-en");
  expect(resourceRequests).toHaveLength(0);

  await context.route(resource, (route) =>
    route.fulfill({ body: "OpenStax NPV lesson" }),
  );
  const opened = context.waitForEvent("page");
  const link = study.getByRole("link", { name: "OpenStax NPV lesson" });
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await link.focus();
  await expect(link).toBeFocused();
  await page.keyboard.press("Enter");
  const tab = await opened;
  await tab.waitForURL(resource);
  await tab.close();
  await expect(review).toBeVisible();
  expect(
    (await db.doc(`users/${uid}/reviewSchedules/${scheduleId}`).get()).get(
      "status",
    ),
  ).toBe("pending");
  expect((await db.collection(`users/${uid}/reviewHistory`).get()).size).toBe(
    0,
  );
  await page.reload();
  await expect(study.getByText(notes[2], { exact: true })).toBeVisible();
  await expect(page).toHaveURL(reviewUrl);

  await review.getByRole("button", { name: "Close dialog" }).click();
  await expect(page).not.toHaveURL(/review=/);
  const languageSaved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/preferences/language") && response.ok(),
  );
  await page.getByRole("button", { name: "Русский" }).click();
  await languageSaved;
  await page.goto(reviewUrl);
  const russian = review.getByRole("region", { name: "Учебные материалы" });
  await expect(russian).toBeVisible();
  await capture("review-ru");

  const updated = [
    "• Дисконтирование ∑\n• Ставка и стоимость",
    ...Array(8).fill("Практика расчёта NPV. ".repeat(12)),
    "https://openstax.org/" + "very-long-reference-".repeat(50),
  ];
  await db.doc(`users/${uid}/topicMaterials/${topicId}`).update({
    items: updated.map((text, position) => ({ text, position })),
  });
  await page.reload();
  await expect(russian.getByRole("listitem").first()).toHaveText(updated[0]);
  await expect(russian.getByRole("list")).toHaveCSS("white-space", "pre-wrap");
  await expect(russian.getByRole("link")).toHaveAttribute(
    "href",
    updated.at(-1)!,
  );
  for (const width of [320, 390, 430, 768, 1366, 1920]) {
    await page.setViewportSize({ width, height: 844 });
    const sizing = await russian.evaluate((region) => ({
      page: document.documentElement.scrollWidth,
      content: region.scrollWidth,
      viewport: region.clientWidth,
    }));
    expect(sizing.page).toBe(width);
    expect(sizing.content).toBe(sizing.viewport);
    await expect(options.last()).toBeInViewport();
    if (
      width === (isMobile ? 390 : 1366) &&
      process.env.REVIEW_QA_SCREENSHOTS
    ) {
      await capture("review-long-materials");
      await russian
        .getByRole("link")
        .evaluate((link) => link.scrollIntoView({ block: "start" }));
      await capture("review-long-url");
      await russian.evaluate((region) => {
        region.scrollTop = 0;
      });
    }
  }
  await page.route(
    "**/api/v1/reviews/" + scheduleId + "/complete",
    (route) => route.abort("internetdisconnected"),
    { times: 1 },
  );
  await options.nth(3).click();
  await expect(review.getByRole("alert")).toBeVisible();
  await expect(options.nth(3)).toBeEnabled();
  expect((await db.collection(`users/${uid}/reviewHistory`).get()).size).toBe(
    0,
  );
  await options.nth(3).click();
  await expect(review).toBeHidden();
  await expect(page.getByRole("status")).toContainText(/Следующее повторение/);
  const pending = await db
    .collection(`users/${uid}/reviewSchedules`)
    .where("status", "==", "pending")
    .get();
  expect(pending.size).toBe(1);
  expect(pending.docs[0].get("topic_id")).toBe(topicId);
  expect(pending.docs[0].id).not.toBe(scheduleId);
  expect(pending.docs[0].get("scheduled_at")).toBeTruthy();
  const history = await db.collection(`users/${uid}/reviewHistory`).get();
  expect(history.size).toBe(1);
  expect(history.docs[0].id).toBe(scheduleId);
  expect(history.docs[0].get("original_rating")).toBe(4);
  await page.goto(reviewUrl);
  await expect(review).toBeVisible();
  await expect(options).toHaveCount(0);
});
