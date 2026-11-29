import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";

const dist = new URL("../apps/web/dist/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL(".vite/manifest.json", dist)));
const auth = Object.keys(manifest).find(
  (key) => manifest[key].name === "firebase",
);
const workspace = "src/Workspace.tsx";

function staticFiles(entries) {
  const seen = new Set(),
    files = new Set();
  for (const key of entries) {
    if (seen.has(key)) continue;
    const entry = manifest[key];
    if (!entry) throw new Error(`Missing Vite manifest entry ${key}`);
    seen.add(key);
    files.add(entry.file);
    for (const dependency of entry.imports ?? []) entries.push(dependency);
  }
  return files;
}

function check(name, bytes, kib) {
  console.log(`${name}: ${bytes} bytes (budget ${kib * 1024})`);
  if (bytes > kib * 1024) process.exitCode = 1;
}

const gzipFiles = (files) =>
  [...files].reduce(
    (sum, file) => sum + gzipSync(readFileSync(new URL(file, dist))).length,
    0,
  );
const shell = staticFiles(["index.html"]);
if (shell.has(manifest[workspace]?.file) || shell.has(manifest[auth]?.file))
  throw new Error(
    "Public startup statically imports workspace or Firebase Auth",
  );
check("public startup JavaScript, gzip", gzipFiles(shell), 105);
if (auth)
  check(
    "deferred authentication JavaScript, gzip",
    gzipFiles([manifest[auth].file]),
    38,
  );
check(
  "returning workspace startup JavaScript, gzip",
  gzipFiles(staticFiles(["index.html", workspace])),
  225,
);
check(
  "Functions entry JavaScript, raw",
  statSync(new URL("../functions/lib/index.js", import.meta.url)).size,
  8,
);
