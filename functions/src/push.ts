import { createHash, randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { AggregateField } from "firebase-admin/firestore";
import { z } from "zod";
import type { Express, RequestHandler } from "express";
import {
  pushDefaults,
  pushPreferences,
  type PushPreferences,
} from "../../packages/shared/src/push.ts";
import {
  collection,
  db,
  deletionRef,
  fail,
  mutate,
  pendingSchedules,
} from "./store.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const grace = 10 * minute;
const prefsRef = (uid: string) =>
  collection(uid, "pushSettings").doc("default");
const devices = (uid: string) => collection(uid, "pushDevices");
const queue = (uid: string) => collection(uid, "pushQueue");
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const deviceId = z.uuid();
const trustedHost =
  /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[^.]+\.push\.apple\.com|web\.push\.apple\.com|[^.]+\.notify\.windows\.com)$/i;

export function trustedPushEndpoint(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      trustedHost.test(url.hostname) &&
      url.pathname !== "/"
    );
  } catch {
    return false;
  }
}

const key = (bytes: number) =>
  z
    .string()
    .regex(/^[\w-]+$/)
    .max(128)
    .refine((s) => Buffer.from(s, "base64url").length === bytes);
const subscriptionSchema = z.strictObject({
  endpoint: z.string().max(2048).refine(trustedPushEndpoint),
  keys: z.strictObject({
    p256dh: key(65).refine((s) => s.startsWith("B")),
    auth: key(16),
  }),
});
type Subscription = z.infer<typeof subscriptionSchema>;
const vapidSchema = z.object({
  subject: z
    .string()
    .refine(
      (value) => value.startsWith("mailto:") || value.startsWith("https://"),
    ),
  publicKey: key(65),
  privateKey: key(32),
});
function vapid() {
  try {
    return vapidSchema.parse(JSON.parse(process.env.WEB_PUSH_VAPID ?? ""));
  } catch {
    return null;
  }
}

export function quietAt(local: DateTime, prefs: PushPreferences) {
  const time = local.toFormat("HH:mm");
  const { quietStart: start, quietEnd: end } = prefs;
  if (start === end) return false;
  return start < end
    ? time >= start && time < end
    : time >= start || time < end;
}

export function nextSummary(now: number, zone: string, time: string) {
  const local = DateTime.fromMillis(now, { zone });
  const [hour, minute] = time.split(":").map(Number);
  let next = local.startOf("day").set({ hour, minute });
  if (next.toMillis() <= now)
    next = local.startOf("day").plus({ days: 1 }).set({ hour, minute });
  return next.toMillis();
}

function deadlines(scheduled: number, prefs: PushPreferences) {
  return [
    ...(prefs.atReview ? [{ kind: "review", dueAt: scheduled }] : []),
    ...(prefs.advance
      ? [{ kind: "advance", dueAt: scheduled - prefs.advance * minute }]
      : []),
  ];
}

export async function projectReview(uid: string, id: string) {
  if (!vapid()) return;
  await db.runTransaction(async (tx) => {
    const [settings, schedule] = await Promise.all([
      tx.get(prefsRef(uid)),
      tx.get(collection(uid, "reviewSchedules").doc(id)),
    ]);
    if (
      !(settings.get("deviceCount") > 0) ||
      schedule.get("status") !== "pending"
    )
      return;
    const scheduled = Date.parse(schedule.get("scheduled_at"));
    if (!Number.isFinite(scheduled)) return;
    const options = deadlines(scheduled, settings.get("preferences")).filter(
      ({ dueAt }) => dueAt >= Date.now() - grace,
    );
    const jobs = options.map(({ kind, dueAt }) =>
      queue(uid).doc(digest(id + ":" + kind + ":" + dueAt)),
    );
    if (!jobs.length) return;
    const snapshots = await tx.getAll(...jobs);
    for (const [index, { kind, dueAt }] of options.entries()) {
      if (snapshots[index].exists) continue;
      tx.create(jobs[index], {
        kind,
        dueAt,
        nextAt: dueAt,
        review: id,
        scheduled,
        expiresAt: new Date(dueAt + day),
      });
    }
  });
}

function seed(tx: FirebaseFirestore.Transaction, uid: string) {
  tx.set(queue(uid).doc("seed"), {
    kind: "seed",
    generation: randomUUID(),
    nextAt: Date.now(),
    expiresAt: new Date(Date.now() + day),
  });
}

async function seedPage(
  ref: FirebaseFirestore.DocumentReference,
  uid: string,
  now: number,
) {
  const pageSize = 64;
  const row = await db.runTransaction(async (tx) => {
    const [job, settings, deletion] = await tx.getAll(
      ref,
      prefsRef(uid),
      deletionRef(uid),
    );
    const data = job.data();
    if (data?.kind !== "seed" || data.nextAt > now) return null;
    if (
      deletion.exists ||
      !settings.get("deviceCount") ||
      (data.failures ?? 0) >= 3
    ) {
      tx.delete(ref);
      return null;
    }
    tx.update(ref, {
      nextAt: now + 5 * minute,
      failures: (data.failures ?? 0) + 1,
    });
    return data;
  });
  if (!row) return;
  let query = pendingSchedules(collection(uid, "reviewSchedules"))
    .where("scheduled_at", ">=", new Date(now - grace).toISOString())
    .orderBy("scheduled_at")
    .orderBy("__name__")
    .limit(pageSize);
  if (row.cursor) query = query.startAfter(...row.cursor);
  const page = await query.get();
  for (let i = 0; i < page.docs.length; i += 8)
    await Promise.all(
      page.docs.slice(i, i + 8).map((doc) => projectReview(uid, doc.id)),
    );
  const last = page.docs.at(-1);
  await db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data();
    if (current?.generation !== row.generation) return;
    if (last && page.size === pageSize)
      tx.update(ref, {
        cursor: [last.get("scheduled_at"), last.id],
        nextAt: now + minute,
        failures: 0,
      });
    else tx.delete(ref);
  });
}

function dailyJob(
  tx: FirebaseFirestore.Transaction,
  uid: string,
  preferences: PushPreferences,
  count: number,
  zone: string,
) {
  const ref = queue(uid).doc("daily");
  if (count && (preferences.summary || preferences.overdue)) {
    const dueAt = nextSummary(Date.now(), zone, preferences.summaryTime);
    tx.set(ref, { kind: "daily", dueAt, nextAt: dueAt }, { merge: true });
  }
}

type Payload = {
  title: string;
  body: string;
  path: string;
  tag: string;
  binding: string;
  badgeCount?: number;
};
async function send(subscription: Subscription, data: Payload) {
  const config = vapid();
  if (!config) fail(503, "Push notifications unavailable");
  const { sendNotification } = await import("web-push");
  await sendNotification(subscription, JSON.stringify(data), {
    vapidDetails: config,
    TTL: 300,
    timeout: 8_000,
    topic: digest(data.tag).slice(0, 32),
  });
}

function statusCode(error: unknown) {
  return (error as { statusCode?: number } | null)?.statusCode;
}

async function remove(uid: string, id: string, expectedBinding?: string) {
  return mutate(uid, async (tx) => {
    const [settings, device] = await tx.getAll(
      prefsRef(uid),
      devices(uid).doc(id),
    );
    if (
      !device.exists ||
      (expectedBinding && device.get("binding") !== expectedBinding)
    )
      return;
    const count = Math.max(0, (settings.get("deviceCount") ?? 1) - 1);
    tx.delete(device.ref);
    tx.update(settings.ref, { deviceCount: count });
    if (
      !count &&
      (settings.get("preferences.summary") ||
        settings.get("preferences.overdue"))
    )
      tx.set(queue(uid).doc("daily"), { nextAt: null }, { merge: true });
  });
}

export function mountPush(
  app: Express,
  safe: (handler: RequestHandler) => RequestHandler,
) {
  app.get(
    "/api/v1/notifications/:device",
    safe(async (req, res) => {
      const uid = res.locals.uid;
      const id = deviceId.parse(req.params.device);
      const [settings, device] = await db.getAll(
        prefsRef(uid),
        devices(uid).doc(id),
      );
      res.json({
        publicKey: vapid()?.publicKey ?? null,
        preferences: settings.get("preferences") ?? pushDefaults,
        enabled: device.exists,
        endpoint: device.get("subscription.endpoint") ?? null,
        badge: device.get("badge") === true,
      });
    }),
  );
  app.put(
    "/api/v1/notifications/:device",
    safe(async (req, res) => {
      if (!vapid()) fail(503, "Push notifications unavailable");
      const { subscription, binding, badge } = z
        .strictObject({
          subscription: subscriptionSchema,
          binding: z.uuid(),
          badge: z.boolean().default(false),
        })
        .parse(req.body);
      const id = deviceId.parse(req.params.device);
      const uid = res.locals.uid;
      await mutate(uid, async (tx, read) => {
        const [settings, device, profile] = await Promise.all([
          tx.get(prefsRef(uid)),
          tx.get(devices(uid).doc(id)),
          read("preferences", "default"),
        ]);
        const count = settings.get("deviceCount") ?? 0;
        if (!device.exists && count >= 10) fail(409, "Device limit reached");
        const preferences = settings.get("preferences") ?? pushDefaults;
        tx.set(device.ref, { subscription, binding, badge });
        if (!device.exists) {
          tx.set(
            settings.ref,
            { preferences, deviceCount: count + 1 },
            { merge: true },
          );
          if (!count) {
            dailyJob(tx, uid, preferences, 1, profile?.timezone ?? "UTC");
            seed(tx, uid);
          }
        }
      });
      res.json({ enabled: true });
    }),
  );
  app.delete(
    "/api/v1/notifications/:device",
    safe(async (req, res) => {
      await remove(res.locals.uid, deviceId.parse(req.params.device));
      res.json({ enabled: false });
    }),
  );
  app.patch(
    "/api/v1/notification-preferences",
    safe(async (req, res) => {
      const preferences = pushPreferences.parse(req.body);
      const uid = res.locals.uid;
      await mutate(uid, async (tx, read) => {
        const [settings, profile] = await Promise.all([
          tx.get(prefsRef(uid)),
          read("preferences", "default"),
        ]);
        const count = settings.get("deviceCount") ?? 0;
        tx.set(
          settings.ref,
          { preferences, deviceCount: count },
          { merge: true },
        );
        dailyJob(tx, uid, preferences, count, profile?.timezone ?? "UTC");
        if (
          count &&
          (preferences.atReview !== settings.get("preferences.atReview") ||
            preferences.advance !== settings.get("preferences.advance"))
        )
          seed(tx, uid);
      });
      res.json(preferences);
    }),
  );
  app.post(
    "/api/v1/notifications/:device/test",
    safe(async (req, res) => {
      const uid = res.locals.uid;
      const id = deviceId.parse(req.params.device);
      const ref = devices(uid).doc(id);
      const { device, ru } = await mutate(uid, async (tx, read) => {
        const [[device, settings], p] = await Promise.all([
          tx.getAll(ref, prefsRef(uid)),
          read("preferences", "default"),
        ]);
        if (!device.exists)
          fail(409, "Enable notifications on this device first");
        const now = Date.now();
        if ((settings.get("lastTest") ?? 0) + minute > now)
          fail(429, "Wait one minute before sending another test");
        tx.set(settings.ref, { lastTest: now }, { merge: true });
        return { device, ru: p?.language === "ru" };
      });
      try {
        await send(device.get("subscription"), {
          binding: device.get("binding"),
          title: "Blind Spot Interval",
          body: ru ? "Тестовое уведомление" : "Test notification",
          path: "/?section=Settings",
          tag: "test-" + randomUUID(),
        });
      } catch (error) {
        if ([404, 410].includes(statusCode(error) ?? 0)) {
          await remove(uid, id, device.get("binding"));
          fail(410, "Enable notifications on this device first");
        }
        fail(503, "Push delivery is temporarily unavailable");
      }
      res.json({ sent: true });
    }),
  );
}

async function dispatch(
  ref: FirebaseFirestore.DocumentReference,
  transport: typeof send,
) {
  const uid = ref.parent.parent!.id;
  const now = Date.now();
  if (ref.id === "seed") return seedPage(ref, uid, now);
  const claim = await db.runTransaction(async (tx) => {
    const [job, settings, profile, deleted] = await tx.getAll(
      ref,
      prefsRef(uid),
      collection(uid, "preferences").doc("default"),
      deletionRef(uid),
    );
    const row = job.data();
    if (!row || !(row.nextAt <= now)) return null;
    const finish = (next?: number) =>
      tx.update(ref, next ? { dueAt: next, nextAt: next } : { nextAt: null });
    if (deleted.exists || !settings.get("deviceCount")) {
      finish();
      return null;
    }
    const prefs: PushPreferences = settings.get("preferences");
    const zone = profile.get("timezone") ?? "UTC";
    const local = DateTime.fromMillis(now, { zone });
    const ru = profile.get("language") === "ru";
    let title = ru ? "Время повторить" : "Time to review";
    let body = ru ? "У вас запланировано повторение." : "A review is ready.";
    let path = "/?section=Today";
    let nextDaily: number | undefined;
    if (row.kind === "daily") {
      if (!prefs.summary && !prefs.overdue) {
        finish();
        return null;
      }
      nextDaily = nextSummary(now, zone, prefs.summaryTime);
      if (nextDaily <= now + minute)
        nextDaily = nextSummary(now + minute, zone, prefs.summaryTime);
      if (
        row.lastSentDay === local.toISODate() ||
        local.toFormat("HH:mm") < prefs.summaryTime ||
        now - row.dueAt > grace ||
        quietAt(local, prefs)
      ) {
        finish(nextDaily);
        return null;
      }
      const query = pendingSchedules(collection(uid, "reviewSchedules"));
      const start = local.startOf("day");
      const from = start.toUTC().toISO()!;
      const until = start.plus({ days: 1 }).toUTC().toISO()!;
      const [summary, overdue] = await Promise.all([
        prefs.summary
          ? tx.get(
              query
                .where("scheduled_at", ">=", from)
                .where("scheduled_at", "<", until)
                .aggregate({
                  count: AggregateField.count(),
                  duration: AggregateField.sum("duration"),
                }),
            )
          : null,
        prefs.overdue
          ? tx.get(
              query
                .where("scheduled_at", ">", "")
                .where("scheduled_at", "<", from)
                .count(),
            )
          : null,
      ]);
      const { count = 0, duration = 0 } = summary?.data() ?? {};
      const late = overdue?.data().count ?? 0;
      if (!count && !late) {
        finish(nextDaily);
        return null;
      }
      title = ru ? "Повторения на сегодня" : "Review summary";
      body = [
        ...(count
          ? [
              ru
                ? `Сегодня: ${count} · ${duration} мин.`
                : `Today: ${count} · ${duration} min`,
            ]
          : []),
        ...(late ? [ru ? `Просрочено: ${late}` : `Overdue: ${late}`] : []),
      ].join(" · ");
    } else {
      if (now - row.dueAt > grace || quietAt(local, prefs)) {
        finish();
        return null;
      }
      const review = await tx.get(
        collection(uid, "reviewSchedules").doc(row.review),
      );
      const scheduled = Date.parse(review.get("scheduled_at"));
      if (
        review.get("status") !== "pending" ||
        scheduled !== row.scheduled ||
        !deadlines(scheduled, prefs).some(
          (d) => d.kind === row.kind && d.dueAt === row.dueAt,
        )
      ) {
        finish();
        return null;
      }
      const topic = await tx.get(
        collection(uid, "topics").doc(review.get("topic_id")),
      );
      if (topic.get("status") !== "active") {
        finish();
        return null;
      }
      if (row.kind === "advance" && scheduled <= now) {
        finish();
        return null;
      }
      if (row.kind === "advance") {
        title = ru ? "Скоро повторение" : "Review coming up";
        body = ru
          ? `Через ${prefs.advance} мин.`
          : `Starts in ${prefs.advance} min`;
      }
      if (prefs.showTitles) {
        const length = review.get("duration");
        body = [
          String(topic.get("title")).slice(0, 100),
          length ? `${length} ${ru ? "мин." : "min"}` : "",
          body,
        ]
          .filter(Boolean)
          .join(" · ");
      }
      path =
        "/?" + new URLSearchParams({ review: topic.id, schedule: review.id });
    }
    const deviceRows = (await tx.get(devices(uid).limit(10))).docs;
    const pending = deviceRows.filter(
      (device) => !(row.attempted ?? []).includes(device.id),
    );
    if (row.kind === "daily")
      tx.update(ref, {
        dueAt: nextDaily,
        nextAt: nextDaily,
        lastSentDay: local.toISODate(),
      });
    else if (!pending.length) finish();
    else
      tx.update(ref, {
        attempted: [
          ...new Set([
            ...(row.attempted ?? []),
            ...pending.map((device) => device.id),
          ]),
        ],
        nextAt: now + 2 * minute,
      });
    return { row, pending, title, body, path };
  });
  if (!claim) return;
  const { row, pending, title, body, path } = claim;
  const badgeCount = pending.some((device) => device.get("badge") === true)
    ? await pendingSchedules(collection(uid, "reviewSchedules"))
        .where("scheduled_at", ">", "")
        .where("scheduled_at", "<=", new Date().toISOString())
        .count()
        .get()
        .then((snapshot) => snapshot.data().count)
        .catch(() => undefined)
    : undefined;
  if (row.review) {
    const latest = await collection(uid, "reviewSchedules")
      .doc(row.review)
      .get();
    if (
      latest.get("status") !== "pending" ||
      Date.parse(latest.get("scheduled_at")) !== row.scheduled
    )
      return;
  }
  const retry = new Set<string>();
  await Promise.all(
    pending.map(async (device) => {
      const fresh = await device.ref.get();
      const binding = device.get("binding");
      if (
        !fresh.exists ||
        fresh.get("binding") !== binding ||
        (await deletionRef(uid).get()).exists
      )
        return;
      try {
        await transport(fresh.get("subscription"), {
          title,
          body,
          path,
          tag: ref.id + "-" + row.dueAt,
          binding,
          ...(fresh.get("badge") === true && badgeCount !== undefined
            ? { badgeCount }
            : {}),
        });
      } catch (error) {
        const status = statusCode(error);
        if (status === 404 || status === 410) {
          await remove(uid, device.id, binding).catch(() => {});
        } else if (status === 429 || status === 503) retry.add(device.id);
      }
    }),
  );
  if (row.kind === "daily" || !pending.length) return;
  await db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data();
    if (current?.dueAt !== row.dueAt || current?.nextAt == null) return;
    const attempts = (current.retries ?? 0) + 1;
    const retryAt = Date.now() + attempts * minute;
    const shouldRetry =
      retry.size > 0 && attempts <= 2 && retryAt < row.dueAt + grace;
    tx.update(ref, {
      nextAt: shouldRetry ? retryAt : null,
      retries: attempts,
      attempted: (current.attempted as string[]).filter(
        (id) => !shouldRetry || !retry.has(id),
      ),
    });
  });
}

export async function deliverPush(transport = send) {
  if (!vapid()) return;
  const started = Date.now();
  for (let page = 0; page < 10 && Date.now() - started < 45_000; page++) {
    const due = await db
      .collectionGroup("pushQueue")
      .where("nextAt", ">=", 0)
      .where("nextAt", "<=", Date.now())
      .limit(120)
      .get();
    let failures = 0;
    for (let i = 0; i < due.docs.length; i += 12) {
      const results = await Promise.allSettled(
        due.docs.slice(i, i + 12).map(({ ref }) => dispatch(ref, transport)),
      );
      failures += results.filter(({ status }) => status === "rejected").length;
    }
    if (failures) console.warn("Review push dispatch failures", { failures });
    if (due.size < 120 || failures) break;
  }
}

export async function syncPushTimezone(uid: string) {
  if (!vapid()) return;
  await db.runTransaction(async (tx) => {
    const [settings, profile] = await tx.getAll(
      prefsRef(uid),
      collection(uid, "preferences").doc("default"),
    );
    if (settings.get("deviceCount") > 0)
      dailyJob(
        tx,
        uid,
        settings.get("preferences"),
        settings.get("deviceCount"),
        profile.get("timezone") ?? "UTC",
      );
  });
}
