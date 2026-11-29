import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const paths = process.argv.slice(2);
if (!paths.length) paths.push("functions/lib/index.js");
const probe = `
  const started = performance.now();
  const api = await import(process.argv[1]);
  if (!api.api || !api.syncJob || !api.reconcileCalendar) throw new Error('Missing Firebase exports');
  console.log(JSON.stringify({ms: Math.round(performance.now() - started), rssBytes: process.memoryUsage().rss}));
`;
const series = paths.map((path) => ({ path, samples: [] }));
for (let sample = 0; sample < 5; sample++) {
  const ordered = sample % 2 ? [...series].reverse() : series;
  for (const result of ordered) {
    const output = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        probe,
        pathToFileURL(resolve(result.path)).href,
      ],
      {
        env: {
          ...process.env,
          GCLOUD_PROJECT: "demo-blind-spot-interval",
          GOOGLE_CLOUD_PROJECT: "demo-blind-spot-interval",
        },
        encoding: "utf8",
      },
    );
    result.samples.push(JSON.parse(output));
  }
}
console.log(JSON.stringify(series));
