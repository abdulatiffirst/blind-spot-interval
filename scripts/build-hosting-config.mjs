import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const config = JSON.parse(readFileSync(new URL("firebase.json", root), "utf8"));
const build = JSON.parse(
  readFileSync(new URL("apps/web/dist/build-info.json", root), "utf8"),
);
const worker = readFileSync(new URL("apps/web/public/sw.js", root), "utf8");
writeFileSync(
  new URL("apps/web/dist/sw.js", root),
  "// Release " + build.commit + "\n" + worker,
);
const assets = readdirSync(new URL("apps/web/dist/assets/", root), {
  withFileTypes: true,
})
  .filter(
    (entry) =>
      entry.isFile() && /^[\w.-]+-[\w-]{8}\.[a-z0-9]+$/i.test(entry.name),
  )
  .map((entry) => entry.name.replaceAll(".", "\\."))
  .sort();
if (!assets.length)
  throw new Error("The Hosting build contains no hashed assets");

// Match this release's files so a missing asset cannot inherit immutable caching.
config.hosting.headers.push({
  regex: "^/assets/(" + assets.join("|") + ")$",
  headers: [
    { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
  ],
});
writeFileSync(
  new URL(".firebase.hosting.json", root),
  JSON.stringify(config, null, 2) + "\n",
);
