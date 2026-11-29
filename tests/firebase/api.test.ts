import {
  processDeletion,
  requestDeletion,
} from "../../functions/src/account-deletion.ts";
import { reconcileCalendar } from "../../functions/src/index.ts";
import { encrypt } from "../../apps/api/src/security.ts";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { db, auth, deletionRef } from "../../functions/src/store.ts";
import { defaults } from "../../packages/shared/src/index.ts";
const base =
  "http://127.0.0.1:5001/demo-blind-spot-interval/europe-west1/api/api/v1";
const users: { uid: string; token: string }[] = [];
let topic: any;
async function googleUser() {
  const payload = {
    sub: crypto.randomUUID(),
    email: crypto.randomUUID() + "@example.invalid",
    email_verified: true,
    name: "Firebase Test Learner",
    iss: "https://accounts.google.com",
    aud: "demo-client",
  };
  const idToken =
    Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    ) +
    "." +
    Buffer.from(JSON.stringify(payload)).toString("base64url") +
    ".";
  const r = await fetch(
    "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-api-key",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        postBody: new URLSearchParams({
          id_token: idToken,
          providerId: "google.com",
        }).toString(),
        requestUri: "http://localhost:5174",
        returnSecureToken: true,
        returnIdpCredential: true,
      }),
    },
  );
  const data = await r.json();
  if (!r.ok) throw new Error(JSON.stringify(data));
  return { uid: data.localId, token: data.idToken };
}
async function request(
  path: string,
  method = "GET",
  body?: unknown,
  user = users[0],
  extra: Record<string, string> = {},
) {
  const r = await fetch(base + path, {
    method,
    headers: {
      authorization: `Bearer ${user?.token ?? "invalid"}`,
      origin: "http://localhost:5174",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extra,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, data: await r.json() };
}
beforeAll(async () => {
  for (let i = 0; i < 2; i++) {
    const u = await googleUser();
    users.push(u);
    const me = await request("/me", "GET", undefined, u);
    expect(me.status).toBe(200);
    expect(me.data.user).toMatchObject({
      id: u.uid,
      email: expect.stringMatching(/@example\.invalid$/),
      display_name: "Firebase Test Learner",
    });
    expect(
      (await db.doc(`users/${u.uid}/preferences/default`).get()).data(),
    ).toEqual(defaults);
  }
});
afterAll(async () => {
  for (const u of users) {
    await db.recursiveDelete(db.collection("users").doc(u.uid));
    const jobs = await db
      .collection("syncJobs")
      .where("uid", "==", u.uid)
      .get();
    for (const j of jobs.docs) await j.ref.delete();
    await auth.deleteUser(u.uid);
  }
});
describe("Firebase Auth → Functions v2 → real Firestore emulator", () => {
  it("protects notification settings and returns validation errors through the API", async () => {
    const device = "/notifications/" + crypto.randomUUID();
    expect((await fetch(base + device)).status).toBe(401);
    const status = await request(device);
    expect(status.status).toBe(200);
    expect(status.data).toMatchObject({
      enabled: false,
      endpoint: null,
      publicKey: null,
    });
    expect((await request("/notifications/invalid")).status).toBe(400);
    expect(
      (
        await request("/notification-preferences", "PATCH", {
          summaryTime: "25:00",
        })
      ).status,
    ).toBe(400);
  });

  it("saves a daily cap, moves existing overflow and serializes new bookings", async () => {
    const owner = await googleUser();
    users.push(owner);
    expect((await request("/me", "GET", undefined, owner)).status).toBe(200);
    const create = async (title: string) => {
      const response = await request("/topics", "POST", { title }, owner);
      expect(response.status).toBe(201);
      return response.data;
    };
    const first = await create("First review");
    const second = await create("Second review");
    const date = (value: string) => value.slice(0, 10);
    const dayAfter = (value: string, days: number) =>
      date(new Date(Date.parse(value) + days * 86_400_000).toISOString());
    const day = first.schedule.scheduled_at;
    expect(date(second.schedule.scheduled_at)).toBe(date(day));
    expect(
      (
        await request(
          "/preferences",
          "PATCH",
          { ...defaults, maxReviewsPerDay: 1 },
          owner,
        )
      ).data,
    ).toMatchObject({ maxReviewsPerDay: 1 });
    const firstSaved = await request(
      "/topics/" + first.id,
      "GET",
      undefined,
      owner,
    );
    const secondSaved = await request(
      "/topics/" + second.id,
      "GET",
      undefined,
      owner,
    );
    expect(firstSaved.data.schedule.scheduled_at).toBe(day);
    expect(date(secondSaved.data.schedule.scheduled_at)).toBe(dayAfter(day, 1));
    expect(secondSaved.data.schedule.ideal_due_at).toBe(
      second.schedule.ideal_due_at,
    );

    const preview = await request("/schedule/preview", "GET", undefined, owner);
    expect(date(preview.data.start)).toBe(dayAfter(day, 2));
    const concurrent = await Promise.all([
      create("Third review"),
      create("Fourth review"),
    ]);
    expect(concurrent.map((t) => date(t.schedule.scheduled_at)).sort()).toEqual(
      [dayAfter(day, 2), dayAfter(day, 3)],
    );

    const { maxReviewsPerDay: _cap, ...oldPreferences } = defaults;
    expect(
      (await request("/preferences", "PATCH", oldPreferences, owner)).data,
    ).toMatchObject({ maxReviewsPerDay: 1 });
    expect(
      (
        await request(
          "/preferences",
          "PATCH",
          { ...defaults, maxReviewsPerDay: 1.5 },
          owner,
        )
      ).status,
    ).toBe(400);
  });

  it("previews boundary overlaps in large libraries", async () => {
    const owner = await googleUser();
    users.push(owner);
    expect((await request("/me", "GET", undefined, owner)).status).toBe(200);
    const schedules = db
      .collection("users")
      .doc(owner.uid)
      .collection("reviewSchedules");
    const target = new Date(Date.now() + 2 * 86_400_000);
    target.setUTCHours(9, 15, 0, 0);
    const writer = db.bulkWriter();
    for (let i = 0; i < 1001; i++) {
      writer.set(schedules.doc("distant-" + i), {
        status: "pending",
        scheduled_at: new Date(
          target.getTime() + 60 * 86_400_000 + i * 60_000,
        ).toISOString(),
        duration: 15,
      });
    }
    await writer.close();
    const overlap = schedules.doc("boundary");
    const earliest = target.getTime() - 180 * 60_000;
    await overlap.set({
      status: "pending",
      scheduled_at: new Date(earliest + 1).toISOString(),
      duration: 180,
    });
    const path =
      "/schedule/preview?duration=15&scheduledAt=" +
      encodeURIComponent(target.toISOString());
    const conflict = await request(path, "GET", undefined, owner);
    expect(conflict.status).toBe(200);
    expect(conflict.data.reason).toBe("Manual time overlaps another review.");
    await overlap.update({ scheduled_at: new Date(earliest).toISOString() });
    const touching = await request(path, "GET", undefined, owner);
    expect(touching.status).toBe(200);
    expect(touching.data.reason).toBeNull();
  });

  it("rejects missing, invalid, and disabled-account tokens in /me", async () => {
    const missing = await fetch(base + "/me");
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "Sign in to continue" });
    const invalid = await request("/me", "GET", undefined, {
      uid: "unused",
      token: "invalid",
    });
    expect(invalid).toEqual({
      status: 401,
      data: { error: "Session expired or invalid" },
    });
    const disabled = await googleUser();
    try {
      await auth.updateUser(disabled.uid, { disabled: true });
      expect(await request("/me", "GET", undefined, disabled)).toEqual(invalid);
      expect((await db.doc(`users/${disabled.uid}`).get()).exists).toBe(false);
    } finally {
      await auth.deleteUser(disabled.uid);
    }
  });

  it("rejects a valid Firebase token from a non-Google provider", async () => {
    const signUp = await fetch(
      "http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ returnSecureToken: true }),
      },
    );
    expect(signUp.ok).toBe(true);
    const { localId: uid, idToken: token } = await signUp.json();
    try {
      expect(await request("/me", "GET", undefined, { uid, token })).toEqual({
        status: 403,
        data: { error: "Use Google Sign-In" },
      });
      expect((await db.doc(`users/${uid}`).get()).exists).toBe(false);
    } finally {
      await auth.deleteUser(uid);
    }
  });

  it("rejects unauthenticated requests and invalid input", async () => {
    const r = await fetch(base + "/topics");
    expect(r.status).toBe(401);
    expect(
      (await request("/topics", "POST", { title: "", duration: 0 })).status,
    ).toBe(400);
    expect(
      (
        await request("/preferences", "PATCH", {
          ...defaults,
          timezone: "Invalid/Zone",
        })
      ).status,
    ).toBe(400);
  });
  it("completes onboarding with editable timezone and hours", async () => {
    const r = await request("/preferences", "PATCH", {
      ...defaults,
      timezone: "Asia/Tashkent",
      onboarded: true,
    });
    expect(r.status).toBe(200);
    expect((await request("/preferences")).data.studyStart).toBe("09:00");
  });
  it("creates Logarithms with knowledge 3, importance 5, materials and a real schedule", async () => {
    const r = await request(
      "/topics",
      "POST",
      {
        title: "Logarithms",
        initialKnowledge: 3,
        importance: 5,
        tags: ["Math", "math"],
        materials: [
          "Recall logarithm properties",
          "https://example.com",
          "Apply the change-of-base formula",
        ],
      },
      users[0],
      { "idempotency-key": "logarithms" },
    );
    expect(r.status, JSON.stringify(r.data)).toBe(201);
    topic = r.data;
    expect(topic.initial_knowledge).toBe(3);
    expect(topic.importance).toBe(5);
    expect(topic.target_retention).toBe(0.95);
    expect(topic.memory.card).toBeNull();
    expect(topic.schedule.scheduled_at).toBeTruthy();
    expect(topic.materials.map((m: any) => m.text)).toEqual([
      "Recall logarithm properties",
      "https://example.com",
      "Apply the change-of-base formula",
    ]);
    expect(topic.tags).toHaveLength(1);
  });
  it("deduplicates topic creation by key and isolates owners", async () => {
    const duplicate = await request(
      "/topics",
      "POST",
      { title: "ignored duplicate" },
      users[0],
      { "idempotency-key": "logarithms" },
    );
    expect(duplicate.data.id).toBe(topic.id);
    expect(
      (await request("/topics/" + topic.id, "GET", undefined, users[1])).status,
    ).toBe(404);
    expect(
      (
        await request(
          "/topics/" + topic.id,
          "PATCH",
          { title: "stolen" },
          users[1],
        )
      ).status,
    ).toBe(404);
    expect((await request("/topics")).data.total).toBe(1);
  });
  it("preserves nullable optional ratings", async () => {
    const r = await request("/topics", "POST", {
      title: "No optional ratings",
    });
    expect(r.data.initial_knowledge).toBeNull();
    expect(r.data.importance).toBeNull();
    expect(r.data.target_retention).toBe(0.9);
    expect(r.data.memory.review_count).toBe(0);
  });
  it("serializes concurrent creates to avoid internal double booking", async () => {
    const result = await Promise.all([
      request("/topics", "POST", { title: "Concurrent A" }),
      request("/topics", "POST", { title: "Concurrent B" }),
    ]);
    expect(result.map((r) => r.status)).toEqual([201, 201]);
    expect(result[0].data.schedule.scheduled_at).not.toBe(
      result[1].data.schedule.scheduled_at,
    );
  });
  it("manual changes preserve FSRS state and survive topic edits", async () => {
    const at = new Date(Date.now() + 3 * 86400000).toISOString();
    expect(
      (
        await request("/reviews/" + topic.schedule.id + "/schedule", "PATCH", {
          scheduledAt: at,
        })
      ).status,
    ).toBe(200);
    await request("/topics/" + topic.id, "PATCH", {
      title: "Logarithms",
      duration: 20,
      materials: ["Changed first", "Changed second"],
    });
    const t = (await request("/topics/" + topic.id)).data;
    expect(t.memory.card).toBeNull();
    expect(t.schedule.mode).toBe("manual");
    expect(t.schedule.scheduled_at).toBe(at);
    expect(t.materials[0].text).toBe("Changed first");
    expect(
      (await request("/reviews/" + topic.schedule.id + "/reset-auto", "POST"))
        .status,
    ).toBe(200);
  });
  it("completes rating 4 exactly once under concurrent submissions and queues sync atomically", async () => {
    const result = await Promise.all([
      request("/reviews/" + topic.schedule.id + "/complete", "POST", {
        rating: 4,
      }),
      request("/reviews/" + topic.schedule.id + "/complete", "POST", {
        rating: 4,
      }),
    ]);
    expect(result.map((r) => r.status)).toEqual([200, 200]);
    expect(result.map((r) => r.data.duplicate).sort()).toEqual([false, true]);
    const t = (await request("/topics/" + topic.id)).data;
    for (const r of result) expect(r.data.next.id).toBe(t.schedule.id);
    expect(t.memory.review_count).toBe(1);
    expect(t.memory.card.reps).toBe(1);
    expect(t.memory.card.stabilityFast).toBeGreaterThan(0);
    expect(t.schedule.id).not.toBe(topic.schedule.id);
    const history = (await request("/topics/" + topic.id + "/history")).data;
    expect(history).toHaveLength(1);
    expect(history[0].original_rating).toBe(4);
    expect(history[0].mapped_rating).toBe(3);
    expect(history[0].completed_at).toBe(t.memory.last_review_at);
    expect(
      (await db.collection("syncJobs").where("uid", "==", users[0].uid).get())
        .empty,
    ).toBe(true);
  });
  it("corrects latest review with an audit record without adding a fake repetition", async () => {
    const r = await request(
      "/reviews/" + topic.schedule.id + "/correct",
      "POST",
      { rating: 2 },
    );
    expect(r.status, JSON.stringify(r.data)).toBe(200);
    const t = (await request("/topics/" + topic.id)).data;
    expect(t.memory.review_count).toBe(1);
    expect(t.schedule.recovery).toBe(true);
    const again = await request(
      "/reviews/" + topic.schedule.id + "/correct",
      "POST",
      { rating: 2 },
    );
    expect(again.data.next.id).toBe(t.schedule.id);
    expect(
      (await db.collection(`users/${users[0].uid}/reviewCorrections`).get())
        .size,
    ).toBe(1);
  });
  it("archives and restores history and memory", async () => {
    const before = (await request("/topics/" + topic.id)).data;
    expect(
      (await request("/topics/" + topic.id + "/archive", "POST")).status,
    ).toBe(200);
    expect((await request("/topics/" + topic.id)).data.schedule).toBeNull();
    expect(
      (await request("/topics/" + topic.id + "/restore", "POST")).status,
    ).toBe(200);
    const after = (await request("/topics/" + topic.id)).data;
    expect(after.memory).toEqual(before.memory);
    expect(after.schedule.recovery).toBe(true);
    expect(after.schedule.ideal_due_at).toBe(before.schedule.ideal_due_at);
    expect(
      (await request("/topics/" + topic.id + "/history")).data,
    ).toHaveLength(1);
  });
  it("exposes internal calendar and protects private credentials", async () => {
    expect((await request("/reviews/upcoming")).data.length).toBeGreaterThan(0);
    expect((await request("/calendar/status")).data.connected).toBe(false);
    expect(
      (await request("/calendar/status")).data.encrypted_tokens,
    ).toBeUndefined();
    expect((await request("/topics?sort=title&q=Logarithms")).data.total).toBe(
      1,
    );
  });
});

it("preserves untouched fields during material and title updates", async () => {
  const r = await request("/topics", "POST", {
    title: "Audit",
    tags: ["audit"],
    materials: ["old"],
    importance: 5,
    duration: 35,
  });
  const path = "/topics/" + r.data.id;
  expect(
    (await request(path + "/materials", "PUT", { materials: ["new"] })).status,
  ).toBe(200);
  const updated = await request(path, "PATCH", { title: "Renamed" });
  expect(updated.data).toMatchObject({
    importance: 5,
    duration: 35,
    tags: ["audit"],
    materials: [{ text: "new" }],
  });
  for (const endpoint of [
    "/reviews/today",
    "/tags",
    "/reviews/progress",
    "/schedule/preview?duration=20",
  ]) {
    expect((await request(endpoint)).status).toBe(200);
  }
  expect((await request("/schedule/preview?duration=1")).status).toBe(400);
  expect(
    (await request(path + "/materials", "PUT", { materials: 123 })).status,
  ).toBe(400);
  expect((await request("/calendar/resync", "POST")).status).toBe(200);
  expect((await request("/calendar/disconnect", "POST")).status).toBe(200);
  expect((await request("/auth/logout", "POST")).status).toBe(200);
});

it("serves health, validates callback and webhook inputs, and enforces the per-user request limit", async () => {
  expect((await fetch(base.replace(/\/api\/v1$/, "/health"))).status).toBe(200);
  expect((await fetch(base + "/calendar/callback")).status).toBe(400);
  expect(
    (await fetch(base + "/webhooks/google-calendar", { method: "POST" }))
      .status,
  ).toBe(403);
  expect(
    (
      await request("/calendar/connect", "GET", undefined, users[0], {
        origin: "https://untrusted.invalid",
      })
    ).status,
  ).toBe(403);
  expect((await request("/unimplemented")).status).toBe(404);
  expect((await request("/topics/invalid.id")).status).toBe(400);
  const { digest } = await import("../../functions/src/domain.ts");
  const minute = Math.floor(Date.now() / 60000);
  const buckets = [minute, minute + 1].map((m) =>
    db.collection("rateLimits").doc(digest(users[1].uid + ":" + m)),
  );
  try {
    for (const bucket of buckets) await bucket.set({ count: 180 });
    expect((await request("/me", "GET", undefined, users[1])).status).toBe(429);
    expect((await request("/me")).status).toBe(200);
  } finally {
    for (const bucket of buckets) await bucket.delete();
  }
});

it("rejects a previously valid Google session after revocation", async () => {
  const subject = await googleUser();
  try {
    const decoded = await auth.verifyIdToken(subject.token, true);
    // Firebase compares auth_time and validSince in whole seconds.
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.max(0, (decoded.auth_time + 1) * 1000 - Date.now() + 50),
      ),
    );
    await auth.revokeRefreshTokens(subject.uid);
    expect((await request("/me", "GET", undefined, subject)).status).toBe(401);
  } finally {
    await auth.deleteUser(subject.uid);
  }
});

it("begins OAuth over HTTP with a browser-bound HttpOnly state cookie", async () => {
  const { createApp } = await import("../../functions/src/http.ts");
  const { vi } = await import("vitest");
  vi.stubEnv("GOOGLE_CLIENT_ID", "emulator-test");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "emulator-test");
  vi.stubEnv("TOKEN_ENCRYPTION_KEY", "a".repeat(64));
  const server = createApp().listen(0, "127.0.0.1");
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("Expected local TCP listener");
    const response = await fetch(
      "http://127.0.0.1:" + address.port + "/api/v1/calendar/connect",
      { headers: { authorization: "Bearer " + users[0].token } },
    );
    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie") ?? "";
    const url = new URL((await response.json()).url);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(
      cookie.includes("__session=" + url.searchParams.get("state")) &&
        cookie.includes("HttpOnly"),
    ).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("honors a preview, rejects a stale slot atomically, and preserves manual overrides", async () => {
  const user = users[1];
  const preview = await request(
    "/schedule/preview?knowledge=3&importance=4&duration=40",
    "GET",
    undefined,
    user,
  );
  expect(preview.data).toMatchObject({
    mode: "automatic",
    retention: 0.93,
    start: expect.any(String),
  });
  const input = {
    title: "Preview contract",
    duration: 40,
    initialKnowledge: 3,
    importance: 4,
    expectedStart: preview.data.start,
  };
  const first = await request("/topics", "POST", input, user);
  expect(first.data.schedule).toMatchObject({
    scheduled_at: preview.data.start,
    mode: "automatic",
  });
  const stale = await request("/topics", "POST", input, user);
  expect(stale.status).toBe(409);
  const manual = await request(
    "/schedule/preview?duration=40&scheduledAt=" +
      encodeURIComponent(input.expectedStart),
    "GET",
    undefined,
    user,
  );
  expect(manual.data).toMatchObject({
    start: input.expectedStart,
    mode: "manual",
    reason: "Manual time overlaps another review.",
  });
  const saved = await request(
    "/topics",
    "POST",
    { ...input, scheduledAt: manual.data.start },
    user,
  );
  expect(saved.data.schedule).toMatchObject({
    scheduled_at: manual.data.start,
    mode: "manual",
  });
});

it("pages Firebase topics and history without losing ties or matching substrings", async () => {
  const user = await googleUser();
  try {
    expect((await request("/me", "GET", undefined, user)).status).toBe(200);
    const date = new Date().toISOString();
    const batch = db.batch();
    for (const [topicId, title, importance] of [
      ["first", "Основы анализа", null],
      ["second", "Продвинутый анализ", 4],
      ["third", "Геометрия", null],
    ] as const) {
      batch.create(db.doc(`users/${user.uid}/topics/${topicId}`), {
        title,
        importance,
        status: "active",
        tags: ["Math"],
        nextReviewAt: "9999-01-01",
        importanceOrder: importance ?? 3,
      });
    }
    for (const reviewId of ["one", "two", "three"]) {
      batch.create(db.doc(`users/${user.uid}/reviewHistory/${reviewId}`), {
        topic_id: "first",
        completed_at: date,
        original_rating: 4,
      });
    }
    await batch.commit();
    const path = "/topics?sort=importance&limit=1&tag=Math";
    const first = await request(path, "GET", undefined, user);
    expect(first.data).toMatchObject({ total: 3, items: [{ id: "second" }] });
    const second = await request(
      path + "&cursor=" + first.data.nextCursor,
      "GET",
      undefined,
      user,
    );
    expect(second.data.items).toMatchObject([{ id: "first" }]);
    const search = await request(
      "/topics?q=" + encodeURIComponent("АНАЛИЗ"),
      "GET",
      undefined,
      user,
    );
    expect(search.data.items.map((item: { id: string }) => item.id)).toEqual([
      "first",
      "second",
    ]);
    const history = await request(
      "/topics/first/history?limit=2",
      "GET",
      undefined,
      user,
    );
    expect(history.data.items.map((item: { id: string }) => item.id)).toEqual([
      "one",
      "three",
    ]);
    const remaining = await request(
      "/topics/first/history?limit=2&cursor=" + history.data.nextCursor,
      "GET",
      undefined,
      user,
    );
    expect(remaining.data).toMatchObject({
      items: [{ id: "two" }],
      nextCursor: null,
    });
    const isolated = await request(
      "/topics/first/history?limit=2",
      "GET",
      undefined,
      users[1],
    );
    expect(isolated.status).toBe(404);
  } finally {
    await db.recursiveDelete(db.collection("users").doc(user.uid));
    await auth.deleteUser(user.uid);
  }
});

it("blocks writes immediately and retries account deletion without deleting other users", async () => {
  const user = await googleUser();
  const other = users[1];
  const job = deletionRef(user.uid);
  const now = Date.now();
  const root = db.doc("users/" + user.uid);
  const nested = root
    .collection("topics")
    .doc("demo")
    .collection("materials")
    .doc("note");
  const connection = db.doc("calendarConnections/" + user.uid);
  const rows = [
    db.collection("syncJobs").doc(),
    db.collection("oauthStates").doc(),
    db.collection("mcpEphemeral").doc(),
    db.collection("mcpActions").doc(),
  ];
  const grant = db.doc("mcpAccounts/" + user.uid);
  const oldKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
  try {
    expect((await request("/me", "GET", undefined, user)).status).toBe(200);
    await nested.set({ text: "Fixture" });
    await grant.set({ grants: {} });
    await Promise.all(
      rows.map((ref) => ref.set({ uid: user.uid, status: "done" })),
    );
    await connection.set({
      connected: true,
      encrypted_tokens: encrypt({ refresh_token: "calendar-test-token" }),
    });
    await expect(
      requestDeletion(user.uid, Math.floor((now - 600_000) / 1000)),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      (await request("/account/delete", "POST", { confirm: false }, user))
        .status,
    ).toBe(400);
    const results = await Promise.all([
      request("/account/delete", "POST", { confirm: true }, user),
      request("/account/delete", "POST", { confirm: true }, user),
    ]);
    for (const result of results)
      expect(result).toEqual({
        status: 202,
        data: { state: "deletion_requested" },
      });
    expect(
      (
        await request(
          "/preferences/language",
          "PATCH",
          { language: "ru" },
          user,
        )
      ).status,
    ).toBe(410);
    expect((await grant.get()).exists).toBe(false);
    expect((await connection.get()).get("connected")).toBe(false);

    const failure: typeof fetch = async () =>
      new Response(null, { status: 503 });
    await processDeletion(job, failure);
    expect((await job.get()).get("attempts")).toBe(1);
    expect((await connection.get()).exists).toBe(true);
    expect((await auth.getUser(user.uid)).uid).toBe(user.uid);

    await job.update({ nextAttemptAt: Date.now() });
    let revocations = 0;
    const revoke: typeof fetch = async (url, options) => {
      revocations++;
      expect(String(url)).toBe("https://oauth2.googleapis.com/revoke");
      expect(String(options?.body)).toBe("token=calendar-test-token");
      return new Response(JSON.stringify({ error: "invalid_token" }), {
        status: 400,
      });
    };
    await Promise.all([
      processDeletion(job, revoke),
      processDeletion(job, revoke),
    ]);
    expect(revocations).toBe(1);
    expect((await job.get()).data()).toEqual({ completed: true });
    for (const ref of [root, nested, connection, ...rows])
      expect((await ref.get()).exists).toBe(false);
    await expect(auth.getUser(user.uid)).rejects.toMatchObject({
      code: "auth/user-not-found",
    });
    expect((await request("/me", "GET", undefined, other)).status).toBe(200);
  } finally {
    if (oldKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = oldKey;
    await Promise.all([
      db.recursiveDelete(root),
      db.recursiveDelete(job),
      ...[connection, grant, ...rows].map((ref) => ref.delete()),
    ]);
    await auth.deleteUser(user.uid).catch(() => {});
  }
});

it("runs account deletion and Calendar reconciliation in the existing scheduled function", async () => {
  const user = await googleUser();
  const deletion = deletionRef(user.uid);
  const root = db.doc("users/" + user.uid);
  const calendarUid = crypto.randomUUID();
  const calendarJob = db.collection("syncJobs").doc();
  const calendar = db.doc("calendarConnections/" + calendarUid);
  const dueAt = Date.now() - 1000;
  try {
    expect((await request("/me", "GET", undefined, user)).status).toBe(200);
    expect(
      (await request("/account/delete", "POST", { confirm: true }, user))
        .status,
    ).toBe(202);
    await calendarJob.create({
      uid: calendarUid,
      type: "reconcile",
      status: "running",
      generation: 1,
      leaseUntil: Date.now() + 600_000,
    });
    await calendar.create({
      uid: calendarUid,
      connected: true,
      generation: 1,
      nextReconcileAt: dueAt,
      reconcileJobId: calendarJob.id,
    });

    await reconcileCalendar.run({ scheduleTime: new Date().toISOString() });

    expect((await deletion.get()).data()).toEqual({ completed: true });
    expect((await root.get()).exists).toBe(false);
    await expect(auth.getUser(user.uid)).rejects.toMatchObject({
      code: "auth/user-not-found",
    });
    expect((await calendar.get()).data()).toMatchObject({
      connected: true,
      reconcileJobId: calendarJob.id,
    });
    expect((await calendar.get()).get("nextReconcileAt")).toBeGreaterThan(
      dueAt,
    );
    expect((await calendarJob.get()).get("status")).toBe("running");
  } finally {
    await Promise.all([
      db.recursiveDelete(root),
      db.recursiveDelete(deletion),
      calendar.delete(),
      calendarJob.delete(),
    ]);
    await auth.deleteUser(user.uid).catch((error) => {
      if (error.code !== "auth/user-not-found") throw error;
    });
  }
});
