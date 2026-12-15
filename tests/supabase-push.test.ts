import { describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import {
  nextSummary,
  quietAt,
  trustedPushEndpoint,
} from "../apps/api/src/push.ts";
import { pushDefaults } from "../packages/shared/src/push.ts";

describe("Supabase Web Push scheduling", () => {
  it("accepts only trusted HTTPS push endpoints", () => {
    expect(
      trustedPushEndpoint("https://fcm.googleapis.com/fcm/send/example"),
    ).toBe(true);
    expect(
      trustedPushEndpoint(
        "https://updates.push.services.mozilla.org/wpush/v2/example",
      ),
    ).toBe(true);
    expect(trustedPushEndpoint("http://fcm.googleapis.com/fcm/send/example")).toBe(
      false,
    );
    expect(trustedPushEndpoint("https://example.com/push")).toBe(false);
    expect(trustedPushEndpoint("https://127.0.0.1/push")).toBe(false);
    expect(trustedPushEndpoint("https://fcm.googleapis.com:8443/fcm/send/x")).toBe(false);
    expect(
      trustedPushEndpoint("https://user:password@fcm.googleapis.com/fcm/send/x"),
    ).toBe(false);
  });

  it("handles quiet hours that cross midnight", () => {
    const prefs = {
      ...pushDefaults,
      quietStart: "22:00",
      quietEnd: "08:00",
    };
    expect(
      quietAt(
        DateTime.fromISO("2026-12-16T23:30:00", { zone: "Asia/Tashkent" }),
        prefs,
      ),
    ).toBe(true);
    expect(
      quietAt(
        DateTime.fromISO("2026-12-16T07:30:00", { zone: "Asia/Tashkent" }),
        prefs,
      ),
    ).toBe(true);
    expect(
      quietAt(
        DateTime.fromISO("2026-12-16T12:00:00", { zone: "Asia/Tashkent" }),
        prefs,
      ),
    ).toBe(false);
  });


  it("treats equal quiet-hour boundaries as no quiet period", () => {
    const prefs = {
      ...pushDefaults,
      quietStart: "00:00",
      quietEnd: "00:00",
    };
    expect(
      quietAt(
        DateTime.fromISO("2026-12-16T02:00:00", { zone: "Asia/Tashkent" }),
        prefs,
      ),
    ).toBe(false);
  });

  it("schedules the summary at the next local wall-clock time", () => {
    const before = DateTime.fromISO("2026-12-16T03:30:00Z").toMillis();
    const today = DateTime.fromISO("2026-12-16T04:00:00Z").toMillis();
    const after = DateTime.fromISO("2026-12-16T04:30:00Z").toMillis();
    const tomorrow = DateTime.fromISO("2026-12-17T04:00:00Z").toMillis();
    expect(nextSummary(before, "Asia/Tashkent", "09:00")).toBe(today);
    expect(nextSummary(after, "Asia/Tashkent", "09:00")).toBe(tomorrow);
  });
});
