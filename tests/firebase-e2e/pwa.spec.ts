import { expect, test } from "@playwright/test";

test("offers installation instructions and caches only the public offline fallback", async ({
  page,
  context,
}) => {
  await page.goto("/");
  const install = page.getByRole("button", { name: "Install app" });
  await expect(install).toBeVisible();
  await install.click();
  await expect(install).toHaveAttribute("aria-expanded", "true");
  await page.getByRole("button", { name: "Dismiss", exact: true }).click();
  await page.reload();
  await expect(install).toHaveCount(0);

  const manifest = await page.request.get("/app.webmanifest");
  expect(await manifest.json()).toMatchObject({
    display: "standalone",
    scope: "/",
    start_url: "/",
  });
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const cached = await page.evaluate(async () => {
    const cache = await caches.open("blind-spot-offline-1");
    return (await cache.keys()).map((request) => new URL(request.url).pathname);
  });
  expect(cached).toEqual(["/offline.html"]);
  await context.setOffline(true);
  await page.goto("/?review=offline");
  await expect(
    page.getByText("You’re offline.", { exact: false }),
  ).toBeVisible();
  await context.setOffline(false);
  await page.getByRole("link", { name: /Try again/ }).click();
  await expect(
    page.getByRole("button", { name: /Continue with Google/ }).first(),
  ).toBeVisible();
});

test("shows alerts only for the active device binding", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
    await (
      await caches.open("blind-spot-push-binding")
    ).put("/push-binding", new Response("active"));
  });
  await expect.poll(() => context.serviceWorkers().length).toBe(1);
  const push = () =>
    context.serviceWorkers()[0].evaluate(async () => {
      const scope = globalThis as unknown as {
        registration: ServiceWorkerRegistration;
        dispatchEvent(event: Event): boolean;
      };
      const notices: unknown[] = [];
      scope.registration.showNotification = async (_title, options) => {
        notices.push(options?.data);
      };
      let done: Promise<unknown> | undefined;
      const event = new Event("push");
      Object.defineProperties(event, {
        data: {
          value: {
            json: () => ({
              binding: "active",
              title: "Review",
              path: "/?review=abc&schedule=xyz",
            }),
          },
        },
        waitUntil: {
          value: (promise: Promise<unknown>) => {
            done = promise;
          },
        },
      });
      scope.dispatchEvent(event);
      if (!done) throw new Error("The worker did not handle the push event");
      await done;
      return notices;
    });
  expect(await push()).toEqual([
    { binding: "active", path: "/?review=abc&schedule=xyz" },
  ]);
  await page.evaluate(() => caches.delete("blind-spot-push-binding"));
  expect(await push()).toEqual([]);
});
