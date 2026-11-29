/* global document, HTMLButtonElement, performance, PerformanceObserver, window */
import { chromium, devices } from "@playwright/test";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve, extname } from "node:path";
import { gzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";

if (!process.argv[2]) throw new Error("Pass the built Vite output directory");
const root = resolve(process.argv[2]);
const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};
const assets = new Map();
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    const path = resolve(
      root,
      "." + (url.pathname === "/" ? "/index.html" : url.pathname),
    );
    const within = relative(root, path);
    if (within.startsWith("..") || isAbsolute(within))
      throw new Error("Invalid path");
    if (!assets.has(path)) {
      const body = await readFile(path);
      const type = extname(path);
      const compress = [".html", ".js", ".css", ".svg"].includes(type);
      assets.set(path, {
        body: compress ? gzipSync(body) : body,
        type,
        compress,
      });
    }
    const { body, type, compress } = assets.get(path);
    response
      .writeHead(200, {
        "Content-Type": mime[type] ?? "application/octet-stream",
        "Content-Length": body.length,
        ...(compress ? { "Content-Encoding": "gzip" } : {}),
      })
      .end(body);
  } catch {
    response.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
let browser;
try {
  browser = await chromium.launch();
  for (const mobile of [false, true]) {
    const samples = [];
    for (let i = 0; i < 5; i++) {
      const context = await browser.newContext(
        mobile ? devices["Pixel 5"] : devices["Desktop Chrome"],
      );
      try {
        await context.route(
          (url) => url.origin !== origin,
          (route) => route.abort(),
        );
        const page = await context.newPage();
        const session = await context.newCDPSession(page);
        await session.send("Performance.enable");
        if (mobile) {
          await session.send("Network.enable");
          await session.send("Network.emulateNetworkConditions", {
            offline: false,
            latency: 150,
            downloadThroughput: 1_600_000 / 8,
            uploadThroughput: 750_000 / 8,
          });
          await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        }
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.addInitScript(() => {
          window.benchmark = { lcp: 0, cls: 0, blockingMs: 0 };
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries())
              window.benchmark.lcp = entry.startTime;
          }).observe({ type: "largest-contentful-paint", buffered: true });
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries())
              if (!entry.hadRecentInput) window.benchmark.cls += entry.value;
          }).observe({ type: "layout-shift", buffered: true });
          new PerformanceObserver((list) => {
            for (const entry of list.getEntries())
              window.benchmark.blockingMs += Math.max(0, entry.duration - 50);
          }).observe({ type: "longtask", buffered: true });
        });
        await page.goto(origin, { waitUntil: "domcontentloaded" });
        await page
          .getByRole("button", { name: "Continue with Google" })
          .first()
          .waitFor();
        const visibleMs = await page.evaluate(() => performance.now());
        await page.waitForFunction(() => {
          const button = document.querySelector(".landing button.primary");
          return button instanceof HTMLButtonElement && !button.disabled;
        });
        const usableMs = await page.evaluate(() => performance.now());
        await page.waitForLoadState("networkidle");
        const beforeIdle = await page.evaluate(
          () => performance.getEntriesByType("resource").length,
        );
        const initialTasks = Object.fromEntries(
          (await session.send("Performance.getMetrics")).metrics.map(
            ({ name, value }) => [name, value],
          ),
        );
        await delay(2_000);
        const metrics = Object.fromEntries(
          (await session.send("Performance.getMetrics")).metrics.map(
            ({ name, value }) => [name, value],
          ),
        );
        if (errors.length) throw new Error(errors.join("\n"));
        const data = await page.evaluate(() => {
          const resources = performance.getEntriesByType("resource");
          const javascript = resources.filter(({ name }) =>
            new URL(name).pathname.endsWith(".js"),
          );
          const navigation = performance.getEntriesByType("navigation")[0];
          return {
            ...window.benchmark,
            fcp:
              performance.getEntriesByName("first-contentful-paint")[0]
                ?.startTime ?? null,
            requests: resources.length + 1,
            apiRequests: resources.filter(({ name }) =>
              new URL(name).pathname.startsWith("/api/"),
            ).length,
            totalBytes: resources.reduce(
              (sum, row) => sum + row.transferSize,
              navigation.transferSize,
            ),
            jsBytes: javascript.reduce(
              (sum, row) => sum + row.encodedBodySize,
              0,
            ),
            jsDecodedBytes: javascript.reduce(
              (sum, row) => sum + row.decodedBodySize,
              0,
            ),
            js: javascript.map(({ name }) => new URL(name).pathname),
          };
        });
        samples.push({
          ...data,
          visibleMs,
          usableMs,
          idleRequests: data.requests - 1 - beforeIdle,
          initialTaskMs: initialTasks.TaskDuration * 1000,
          scriptMs: metrics.ScriptDuration * 1000,
          idleTaskMs: (metrics.TaskDuration - initialTasks.TaskDuration) * 1000,
          jsHeapBytes: metrics.JSHeapUsedSize,
        });
      } finally {
        await context.close();
      }
    }
    console.log(
      JSON.stringify({
        profile: mobile ? "mobile-4x-150ms-1.6Mbps" : "desktop-loopback",
        samples,
      }),
    );
  }
} finally {
  await browser?.close();
  server.close();
}
