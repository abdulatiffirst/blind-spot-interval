import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";

const origin = "http://localhost:5000";
const production = "https://blind-spot-interval.web.app";
const pages = ["/", "/privacy", "/terms", "/support"];

it.skipIf(process.env.BLIND_SPOT_CONNECT_ENABLED !== "true")(
  "serves static crawler files and preserves SPA and API rewrites",
  async () => {
    const robots = await fetch(origin + "/robots.txt");
    expect(robots.status).toBe(200);
    expect(robots.headers.get("content-type")).toMatch(/^text\/plain\b/);
    const directives = await robots.text();
    expect(directives).toMatch(/^User-agent: \*$/m);
    expect(directives).toContain("Disallow: /api/");
    expect(directives).toContain("Disallow: /*?");
    expect(directives).toContain("Sitemap: " + production + "/sitemap.xml");
    expect(directives).not.toMatch(/<!doctype html/i);

    const sitemap = await fetch(origin + "/sitemap.xml");
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers.get("content-type")).toMatch(
      /^(application|text)\/xml\b/,
    );
    const xml = await sitemap.text();
    expect(xml).toContain(
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    );
    expect(xml).toMatch(/<\/urlset>\s*$/);
    expect(
      [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]),
    ).toEqual(pages.map((path) => production + path));
    expect(xml).not.toMatch(/<!doctype html/i);

    for (const path of [
      ...pages,
      "/privacy/",
      "/?section=Settings",
      "/?review=existing-topic",
      "/connect/authorize",
      "/connect/confirm",
    ]) {
      const page = await fetch(origin + path);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-type")).toMatch(/^text\/html\b/);
      expect(page.headers.get("x-frame-options")).toBe("DENY");
      expect(page.headers.get("permissions-policy")).toContain("camera=()");
      expect(page.headers.get("cache-control")).toBe("no-cache");
      const html = await page.text();
      expect(html).toContain('<div id="root"></div>');
      const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)![1];
      const hash = createHash("sha256").update(inlineScript).digest("base64");
      expect(page.headers.get("content-security-policy-report-only")).toContain(
        "'sha256-" + hash + "'",
      );
      if (path === "/") {
        const assetUrl = html.match(
          /<script type="module"[^>]+src="([^"]+)"/,
        )?.[1];
        expect(assetUrl).toMatch(/^\/assets\/.+-[^.]+\.js$/);
        const asset = await fetch(origin + assetUrl);
        expect(asset.status).toBe(200);
        expect(asset.headers.get("cache-control")).toBe(
          "public, max-age=31536000, immutable",
        );
        await asset.body?.cancel();
      }
    }
    const privateApi = await fetch(origin + "/api/v1/me");
    expect(privateApi.status).toBe(401);
    expect(privateApi.headers.get("cache-control")).toBe("no-store");

    for (const path of [
      "/assets/missing-00000000.js",
      "/assets/missing-00000000.css",
      "/assets/nested/missing-00000000.woff2",
      "/unknown-page",
      "/connect/unknown",
    ]) {
      const missing = await fetch(origin + path);
      expect(missing.status, path).toBe(404);
      expect(missing.headers.get("cache-control") ?? "").not.toContain(
        "immutable",
      );
      expect(await missing.text()).not.toContain('<div id="root"></div>');
    }
  },
);

it.skipIf(process.env.BLIND_SPOT_CONNECT_ENABLED !== "true")(
  "serves the Google connected-apps verification bytes directly",
  async () => {
    const file = "apps/web/dist/google-connected-apps-verification.json";
    const fixture = '{"verification":"emulator-only"}\n';
    let created = false;
    try {
      try {
        await writeFile(file, fixture, { flag: "wx" });
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const response = await fetch(
        origin + "/.well-known/google-connected-apps",
        {
          redirect: "manual",
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(
        /^application\/json\b/,
      );
      expect(await response.text()).toBe(await readFile(file, "utf8"));
    } finally {
      if (created) await unlink(file);
    }
  },
);
