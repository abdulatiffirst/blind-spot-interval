import { it, expect } from "vitest";
import {
  schedule,
  scheduleWithConflicts,
  type Busy,
} from "../packages/calendar-scheduler/src/index.ts";
import { defaults } from "../packages/shared/src/index.ts";
const base = {
  ideal: new Date("2026-05-02T16:17:00Z"),
  now: new Date("2026-05-01T08:00:00Z"),
  duration: 15,
  preferences: defaults,
  busy: [],
};
it("preserves a precise FSRS ideal time by rounding up to a five-minute slot", () =>
  expect(schedule(base).start).toBe("2026-05-02T16:20:00.000Z"));
it.each([0, -5, 4, 181, NaN, Infinity])(
  "rejects invalid duration %s before generating candidates",
  (duration) => expect(() => schedule({ ...base, duration })).toThrow(),
);
it("honors the inclusive zero-day window before considering fallback days", () => {
  const r = schedule({
    ...base,
    preferences: { ...defaults, daysBefore: 0, daysAfter: 0 },
  });
  expect(r.start).toBe("2026-05-02T16:20:00.000Z");
  expect(r.reason).toBeNull();
});
it("recovery never chooses a time on the preceding day", () => {
  const r = schedule({
    ...base,
    recovery: true,
    busy: [{ start: "2026-05-02T00:00:00Z", end: "2026-05-03T00:00:00Z" }],
  });
  expect(r.start).toBe("2026-05-03T09:00:00.000Z");
});
it("invalid timezone and ideal dates are rejected", () => {
  expect(() => schedule({ ...base, ideal: new Date(NaN) })).toThrow();
  expect(() =>
    schedule({
      ...base,
      preferences: { ...defaults, timezone: "Invalid/Zone" },
    }),
  ).toThrow();
});

it("keeps a recovery review inside custom hours across the autumn clock change", () => {
  const result = schedule({
    ...base,
    now: new Date("2026-10-31T20:00:00Z"),
    ideal: new Date("2026-11-01T04:00:00Z"),
    recovery: true,
    preferences: {
      ...defaults,
      timezone: "America/New_York",
      studyStart: "09:30",
      studyEnd: "10:00",
    },
  });
  expect(result.start).toBe("2026-11-01T14:30:00.000Z");
});

it("keeps the second occurrence of a slot available after the autumn clock change", () => {
  const result = schedule({
    ...base,
    now: new Date("2026-11-01T04:00:00Z"),
    ideal: new Date("2026-11-01T06:07:00Z"),
    preferences: {
      ...defaults,
      timezone: "America/New_York",
      studyStart: "00:55",
      studyEnd: "02:20",
    },
    busy: [
      { start: "2026-11-01T04:55:00Z", end: "2026-11-01T05:20:00Z" },
      { start: "2026-11-01T05:20:00Z", end: "2026-11-01T06:04:00Z" },
      { start: "2026-11-01T05:40:00Z", end: "2026-11-01T05:45:00Z" },
    ],
  });
  expect(result.start).toBe("2026-11-01T06:10:00.000Z");
});

function trackRanges(busy: Busy[]) {
  const ranges: { start: number; end: number }[] = [];
  return {
    ranges,
    load: async (range: (typeof ranges)[number]) => {
      ranges.push(range);
      return busy.filter(
        (row) =>
          Date.parse(row.start) < range.end &&
          Date.parse(row.end) > range.start,
      );
    },
  };
}

it("stops after the optimal review day without reading distant conflicts", async () => {
  const { load, ranges } = trackRanges([
    { start: "2026-05-18T10:00:00Z", end: "2026-05-18T10:15:00Z" },
  ]);
  expect(await scheduleWithConflicts(base, load)).toEqual(schedule(base));
  expect(ranges).toEqual([
    {
      start: Date.parse("2026-05-02T09:00:00Z"),
      end: Date.parse("2026-05-02T21:00:00Z"),
    },
  ]);
});

it.each(["UTC", "America/New_York", "Australia/Lord_Howe", "Asia/Kathmandu"])(
  "matches the full-range search through dense conflicts in %s",
  async (timezone) => {
    const booked = [
      { start: "2026-10-22T00:00:00Z", end: "2026-11-08T09:24:00Z" },
    ];
    const external = [
      {
        start: "2026-11-08T08:00:00Z",
        end: "2026-11-08T12:00:00Z",
        external: true,
      },
    ];
    const input = {
      ...base,
      now: new Date("2026-10-23T21:07:00Z"),
      ideal: new Date("2026-11-01T06:47:00Z"),
      preferences: { ...defaults, timezone, daysBefore: 4, daysAfter: 3 },
      busy: external,
    };
    const { load, ranges } = trackRanges(booked);
    expect(await scheduleWithConflicts(input, load)).toEqual(
      schedule({ ...input, busy: [...booked, ...external] }),
    );
    expect(ranges).toHaveLength(3);
  },
);

it("keeps internal conflict warnings ahead of external conflicts for manual moves", async () => {
  const internal = {
    start: "2026-05-02T16:10:00Z",
    end: "2026-05-02T16:30:00Z",
  };
  const { load, ranges } = trackRanges([internal]);
  const result = await scheduleWithConflicts(
    {
      ...base,
      manual: base.ideal,
      busy: [{ ...internal, external: true }],
    },
    load,
  );
  expect(result.reason).toBe("Manual time overlaps another review.");
  expect(ranges).toHaveLength(1);
});

it("skips full local days in order, including reviews outside study hours", async () => {
  const input = {
    ...base,
    now: new Date("2026-05-01T01:00:00Z"),
    preferences: {
      ...defaults,
      timezone: "Asia/Tashkent",
      maxReviewsPerDay: 1,
    },
    busy: [
      {
        start: "2026-05-04T05:00:00Z",
        end: "2026-05-04T05:15:00Z",
        external: true,
      },
    ],
  };
  const booked = [
    { start: "2026-05-01T20:00:00Z", end: "2026-05-01T20:15:00Z" },
    { start: "2026-05-02T20:00:00Z", end: "2026-05-02T20:15:00Z" },
  ];
  const { load, ranges } = trackRanges(booked);
  const result = schedule({ ...input, busy: [...booked, ...input.busy] });
  expect(result.start).toBe("2026-05-04T04:00:00.000Z");
  expect(result.reason).toMatch(/Daily review limit reached/);
  expect(await scheduleWithConflicts(input, load)).toEqual(result);
  expect(ranges).toHaveLength(3);
  expect(ranges[0].start).toBe(Date.parse("2026-05-01T19:00:00Z"));
});

it("counts today's completed reviews and preserves explicit manual placement", async () => {
  const input = {
    ...base,
    now: new Date("2026-05-02T09:00:00Z"),
    preferences: { ...defaults, maxReviewsPerDay: 1, daysAfter: 0 },
    completedToday: 1,
  };
  const { load } = trackRanges([]);
  expect(schedule(input).start).toBe("2026-05-03T09:00:00.000Z");
  expect(await scheduleWithConflicts(input, load)).toEqual(schedule(input));
  expect(schedule({ ...input, manual: input.ideal }).start).toBe(
    input.ideal.toISOString(),
  );
});

it("places overflow after a backlog that fills the usual search window", async () => {
  const input = {
    ...base,
    preferences: { ...defaults, maxReviewsPerDay: 1 },
  };
  const booked = Array.from({ length: 35 }, (_, day) => {
    const at = Date.parse("2026-05-02T09:00:00Z") + day * 86_400_000;
    return {
      start: new Date(at).toISOString(),
      end: new Date(at + 900_000).toISOString(),
    };
  });
  const { load } = trackRanges(booked);
  const result = schedule({ ...input, busy: booked });
  expect(result.start).toBe("2026-06-06T09:00:00.000Z");
  expect(await scheduleWithConflicts(input, load)).toEqual(result);
});
