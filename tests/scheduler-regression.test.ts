import { it, expect } from "vitest";
import { schedule } from "../packages/calendar-scheduler/src/index.ts";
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
