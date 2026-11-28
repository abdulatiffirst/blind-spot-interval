import { expect, test } from "@playwright/test";

test("renders the landing before Firebase Auth finishes loading", async ({
  page,
}) => {
  let releaseAuth: () => void = () => {};
  const waitForAuth = new Promise<void>((resolve) => {
    releaseAuth = resolve;
  });
  await page.route(/\/src\/firebase\.ts(?:\?|$)/, async (route) => {
    await waitForAuth;
    await route.continue();
  });
  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Continue with Google" }).first(),
    ).toBeVisible();
  } finally {
    releaseAuth();
  }
});

test("landing explains the product and fits a phone", async ({
  page,
  isMobile,
}) => {
  const width = isMobile ? 390 : 1350;
  await page.setViewportSize({ width, height: isMobile ? 844 : 720 });
  await page.goto("/");
  await expect(page).toHaveTitle(
    "Blind Spot Interval: spaced review reminders for students",
  );
  const ctas = page.getByRole("button", {
    name: "Continue with Google and add a topic",
  });
  await expect(ctas).toHaveCount(2);
  await expect(ctas.first()).toBeInViewport({ ratio: 1 });
  await expect(ctas.first()).toBeEnabled();
  expect(await page.locator("html").evaluate((el) => el.scrollWidth)).toBe(
    width,
  );
  if (!isMobile) {
    const edges = await page.locator(".landing").evaluate((landing) => {
      const bounds = (selector: string) =>
        landing.querySelector(selector)!.getBoundingClientRect();
      return {
        logo: bounds("header .logo").left,
        heading: bounds("h1").left,
        toggle: bounds("header .icon-button").right,
        demo: bounds(".product-example").right,
      };
    });
    expect(edges.logo).toBe(edges.heading);
    expect(edges.toggle).toBe(edges.demo);
    expect(edges.logo).toBe(width - edges.demo);
  }
  await page.getByText("What is a topic?", { exact: true }).click();
  await expect(
    page.getByText("Something you studied", { exact: false }),
  ).toBeVisible();
});

test("switches languages, persists on reload and fits Russian text", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Русский" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
  await page.getByText("Что такое тема?", { exact: true }).click();
  await expect(page.getByText(/Это то, что вы изучили/)).toBeVisible();
  await page.getByRole("button", { name: /Совсем не помню/ }).click();
  await expect(page.getByRole("status")).toContainText("повторить");
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Запоминайте то, что изучаете." }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test("public legal pages work directly and persist language and theme", async ({
  page,
}) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", {
    name: "Privacy, terms and support",
  });
  await nav.getByRole("link", { name: "Privacy Policy" }).click();
  await expect(page).toHaveURL(/\/privacy$/);
  await expect(
    page.getByRole("heading", { name: "Privacy Policy" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Русский" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.locator("header .icon-button").click();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "ru");
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await expect(
    page.getByRole("heading", { name: "Политика конфиденциальности" }),
  ).toBeVisible();
  for (const [path, title] of [
    ["/terms", "Условия использования"],
    ["/support", "Центр поддержки"],
  ]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.locator("footer a[aria-current='page']")).toHaveText(
      title,
    );
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
  await page.getByRole("button", { name: "English" }).click();
  await expect(
    page.getByRole("heading", { name: "Support Center" }),
  ).toBeVisible();
});

test("shows the saved theme before React loads", async ({ page }) => {
  await page.route("**/src/main.tsx", (route) => route.abort());
  await page.goto("/");
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.evaluate(() => localStorage.setItem("theme", "light"));
  await page.reload();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
});

test("localizes assistant information and footer feedback", async ({
  page,
}) => {
  await page.goto("/");
  const section = page.getByRole("region", {
    name: "Connect your AI assistant",
  });
  for (const name of ["ChatGPT", "Claude", "Gemini"]) {
    const image = section.getByRole("img", { name });
    await expect(image).toBeVisible();
    expect(
      await image.evaluate(async (element) => {
        const logo = element as HTMLImageElement;
        await logo.decode();
        return logo.naturalWidth;
      }),
    ).toBeGreaterThan(0);
  }
  await expect(section.getByRole("link")).toHaveAttribute(
    "href",
    "/?section=Settings",
  );
  const feedback = page
    .locator("footer")
    .getByRole("link", { name: "Feedback" });
  await expect(feedback).toHaveAttribute(
    "href",
    "https://docs.google.com/forms/d/e/1FAIpQLSfufB9hksgREvOqXahEO6Ufs5OTzNDDgwQYpagCkeOqAzwM_Q/viewform?usp=dialog",
  );
  await expect(feedback).toHaveAttribute("target", "_blank");
  await expect(feedback).toHaveAttribute("rel", "noopener noreferrer");
  await page.getByRole("button", { name: "Русский" }).click();
  await expect(
    page.getByRole("region", { name: "Подключите своего ИИ-помощника" }),
  ).toContainText("Логарифмы");
  await expect(
    page.getByRole("link", { name: "Обратная связь" }),
  ).toHaveAttribute(
    "href",
    "https://docs.google.com/forms/d/e/1FAIpQLScKvWlsFzutGVLaXLpzFrDYzdzsxy3Q47xGChvaFZV2Drg4Lw/viewform?usp=dialog",
  );
  await expect(page.locator("header a[href*='forms']")).toHaveCount(0);
});
