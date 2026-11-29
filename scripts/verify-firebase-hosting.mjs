import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const [site, commit] = process.argv.slice(2);
if (!site || !/^[a-f0-9]{40}$/.test(commit ?? ""))
  throw new Error(
    "Usage: node scripts/verify-firebase-hosting.mjs ORIGIN COMMIT",
  );
const origin = new URL(site).origin;
const nonce = randomUUID();
const request = (path) =>
  globalThis.fetch(origin + path, {
    signal: globalThis.AbortSignal.timeout(20_000),
    redirect: "manual",
  });

const build = await request(`/build-info.json?check=${nonce}`);
assert.equal(build.status, 200, "Hosting build metadata must be available");
assert.equal((await build.json()).commit, commit, "Hosting revision mismatch");

const shellPaths = [
  "/",
  "/?section=Settings",
  "/?review=smoke",
  "/privacy",
  "/terms",
  "/support",
  "/connect/authorize",
  "/connect/confirm",
];
const shell = '<div id="root"></div>';
const pages = await Promise.all(
  shellPaths.map(async (path) => {
    const response = await request(path);
    assert.equal(response.status, 200, `${path} should serve the app`);
    assert.match(
      response.headers.get("cache-control") ?? "",
      /\bno-cache\b/,
      `${path} should revalidate`,
    );
    const html = await response.text();
    assert.ok(html.includes(shell), `${path} should contain the app shell`);
    return html;
  }),
);
const entry = pages[0].match(
  /<script type="module"[^>]+src="(\/assets\/[^"/]+\.js)"/,
)?.[1];
assert.ok(entry, "App entry asset is missing from the HTML");
const asset = await request(entry);
assert.equal(asset.status, 200, "App entry asset should be available");
assert.match(
  asset.headers.get("content-type") ?? "",
  /\b(?:java|ecma)script\b/,
  "App entry asset should be JavaScript",
);
assert.equal(
  asset.headers.get("cache-control"),
  "public, max-age=31536000, immutable",
);
await asset.body?.cancel();

await Promise.all(
  [
    `/assets/missing-${nonce}.js`,
    `/assets/nested/missing-${nonce}.css`,
    `/missing-page-${nonce}`,
  ].map(async (path) => {
    const response = await request(path);
    assert.equal(response.status, 404, `${path} should return 404`);
    assert.doesNotMatch(
      response.headers.get("cache-control") ?? "",
      /\bimmutable\b/,
      `${path} should never be immutable`,
    );
    assert.ok(
      !(await response.text()).includes(shell),
      `${path} should serve the error page`,
    );
  }),
);

const profile = await request("/api/v1/me");
assert.equal(
  profile.status,
  401,
  "Anonymous profile requests should require authentication",
);
assert.equal(profile.headers.get("cache-control"), "no-store");
await profile.body?.cancel();
console.log(`Verified Firebase Hosting ${commit} at ${origin}`);
