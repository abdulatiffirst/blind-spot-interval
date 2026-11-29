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
