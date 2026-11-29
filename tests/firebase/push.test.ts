import { generateVAPIDKeys } from "web-push";
import { DateTime } from "luxon";
import { afterEach, expect, it, vi } from "vitest";
import { db } from "../../functions/src/store.ts";
import {
  deliverPush,
  nextSummary,
  projectReview,
  quietAt,
  trustedPushEndpoint,
} from "../../functions/src/push.ts";
import { pushDefaults } from "../../packages/shared/src/push.ts";

let uid: string;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (uid) await db.recursiveDelete(db.collection("users").doc(uid));
});

it("only accepts credential-free HTTPS endpoints on known push services", () => {
  expect(trustedPushEndpoint("https://fcm.googleapis.com/fcm/send/test")).toBe(
    true,
  );
  expect(trustedPushEndpoint("https://web.push.apple.com/Q")).toBe(true);
  for (const url of [
    "https://fcm.googleapis.com.attacker.invalid/token",
    "https://fcm.googleapis.com@127.0.0.1/token",
    "https://fcm.googleapis.com:9876/token",
    "http://fcm.googleapis.com/token",
    "https://[::1]/token",
  ])
    expect(trustedPushEndpoint(url)).toBe(false);
});

it("uses local quiet hours and recomputes local summary time across DST", () => {
  expect(quietAt(DateTime.fromISO("2026-11-29T23:00:00"), pushDefaults)).toBe(
    true,
  );
  expect(quietAt(DateTime.fromISO("2026-11-29T08:00:00"), pushDefaults)).toBe(
    false,
  );
  const next = nextSummary(
    Date.parse("2026-03-07T16:00:00Z"),
    "America/New_York",
    "09:00",
  );
  expect(new Date(next).toISOString()).toBe("2026-03-08T13:00:00.000Z");
});

it("sends a reminder once per device and checks current reviews before sending", async () => {
  vi.stubEnv(
    "WEB_PUSH_VAPID",
    JSON.stringify({
      ...generateVAPIDKeys(),
      subject: "mailto:test@example.invalid",
    }),
  );
  uid = crypto.randomUUID();
  const owner = db.collection("users").doc(uid);
  const scheduled_at = new Date(Date.now() - 1000).toISOString();
  await owner.set({ revision: 0 });
  await owner
    .collection("pushSettings")
    .doc("default")
    .set({
      deviceCount: 2,
      preferences: { ...pushDefaults, quietStart: "00:00", quietEnd: "00:00" },
    });
  await owner
    .collection("topics")
    .doc("topic")
    .set({ status: "active", title: "Private topic title" });
  for (const id of ["device1", "device2"])
    await owner
      .collection("pushDevices")
      .doc(id)
      .set({
        binding: id,
        badge: id === "device1",
        subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/" + id },
      });
  for (const id of ["ready", "completed", "rescheduled"]) {
    await owner
      .collection("reviewSchedules")
      .doc(id)
      .set({ topic_id: "topic", status: "pending", scheduled_at });
    await Promise.all([projectReview(uid, id), projectReview(uid, id)]);
  }
  await owner
    .collection("reviewSchedules")
    .doc("completed")
    .update({ status: "completed" });
  await owner
    .collection("reviewSchedules")
    .doc("rescheduled")
    .update({ scheduled_at: new Date(Date.now() + 3600000).toISOString() });
  const send = vi.fn(async (_subscription: unknown, _payload: unknown) => {});
  await Promise.all([deliverPush(send), deliverPush(send)]);
  await deliverPush(send);
  expect(send).toHaveBeenCalledTimes(2);
  const payloads = send.mock.calls.map(([, payload]) => payload);
  expect(payloads).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        binding: "device1",
        badgeCount: 1,
        path: "/?review=topic&schedule=ready",
        body: "A review is ready.",
      }),
      expect.objectContaining({ binding: "device2" }),
    ]),
  );
});

it("combines daily and overdue counts and removes expired subscriptions", async () => {
  vi.stubEnv(
    "WEB_PUSH_VAPID",
    JSON.stringify({
      ...generateVAPIDKeys(),
      subject: "mailto:test@example.invalid",
    }),
  );
  uid = crypto.randomUUID();
  const owner = db.collection("users").doc(uid);
  const now = DateTime.utc();
  await owner.set({ revision: 0 });
  await owner
    .collection("pushSettings")
    .doc("default")
    .set({
      deviceCount: 1,
      preferences: {
        ...pushDefaults,
        summary: true,
        overdue: true,
        summaryTime: now.toFormat("HH:mm"),
        quietStart: "00:00",
        quietEnd: "00:00",
      },
    });
  await owner
    .collection("pushDevices")
    .doc("expired")
    .set({ binding: "expired", subscription: {} });
  await owner
    .collection("reviewSchedules")
    .doc("today")
    .set({ status: "pending", scheduled_at: now.toISO(), duration: 15 });
  await owner
    .collection("reviewSchedules")
    .doc("overdue")
    .set({
      status: "pending",
      scheduled_at: now.minus({ days: 1 }).toISO(),
      duration: 20,
    });
  await owner
    .collection("pushQueue")
    .doc("daily")
    .set({ kind: "daily", dueAt: now.toMillis(), nextAt: now.toMillis() });
  const send = vi.fn(async (_subscription: unknown, _payload: unknown) => {
    throw Object.assign(new Error(), { statusCode: 410 });
  });
  await deliverPush(send);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    {},
    expect.objectContaining({ body: "Today: 1 · 15 min · Overdue: 1" }),
  );
  expect(
    (await owner.collection("pushDevices").doc("expired").get()).exists,
  ).toBe(false);
});
