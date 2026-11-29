import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import {
  schedule,
  scheduleWithConflicts,
  type Busy,
} from "../packages/calendar-scheduler/src/index.ts";
import { defaults } from "../packages/shared/src/index.ts";

const baseline = process.argv[2]
  ? ((await import(pathToFileURL(resolve(process.argv[2])).href))
      .schedule as typeof schedule)
  : schedule;
const zones = [
  "UTC",
  "America/New_York",
  "Australia/Lord_Howe",
  "Asia/Kathmandu",
];
const minute = 60_000;
let state = 730241;
function next(max: number) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
  return state % max;
}

const cases = Array.from({ length: 240 }, (_, index) => {
  const now =
    Date.parse(index % 2 ? "2026-10-25T06:15:00Z" : "2026-03-07T16:15:00Z") +
    next(7 * 1440) * minute;
  const ideal = now + (next(6 * 1440) - 1440) * minute;
  const busy: Busy[] = Array.from(
    { length: [0, 10, 100, 500][index % 4] },
    () => {
      const start = now + (next(10 * 1440) - 60) * minute;
      return {
        start: new Date(start).toISOString(),
        end: new Date(start + (5 + next(176)) * minute).toISOString(),
        external: next(5) === 0,
      };
    },
  );
  return {
    now: new Date(now),
    ideal: new Date(ideal),
    duration: 5 + next(176),
    importance: 1 + next(5),
    recovery: index % 3 === 0,
    manual: index % 11 === 0 ? new Date(ideal + 91 * minute) : undefined,
    preferences: {
      ...defaults,
      timezone: zones[Math.floor(index / 4) % zones.length],
      daysBefore: index % 8,
      daysAfter: next(15),
    },
    busy,
  };
});

const rangeRequests = Array.from({ length: 4 }, () => 0);
for (const [index, input] of cases.entries()) {
  const internal = input.busy.filter((row) => !row.external);
  const external = input.busy.filter((row) => row.external);
  const ordered = { ...input, busy: [...internal, ...external] };
  let requests = 0;
  const actual = await scheduleWithConflicts(
    { ...input, busy: external },
    async ({ start, end }) => {
      requests++;
      return internal.filter(
        (row) => Date.parse(row.start) < end && Date.parse(row.end) > start,
      );
    },
  );
  const expected = JSON.stringify(baseline(ordered));
  if (
    JSON.stringify(actual) !== expected ||
    JSON.stringify(schedule(ordered)) !== expected ||
    requests > 3
  )
    throw new Error(
      `Scheduling regression in case ${index} (${requests} conflict queries)`,
    );
  rangeRequests[requests]++;
}

function run(place: typeof schedule) {
  const started = performance.now();
  for (const input of cases) place(input);
  return Math.round((performance.now() - started) * 10) / 10;
}
run(baseline);
run(schedule);
const cpuSamples = Array.from({ length: 7 }, (_, round) => {
  if (round % 2 === 0)
    return { baseline: run(baseline), current: run(schedule) };
  const current = run(schedule);
  return { baseline: run(baseline), current };
});
console.log(
  JSON.stringify({ cases: cases.length, rangeRequests, suiteMs: cpuSamples }),
);
