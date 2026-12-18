import { createHash, randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import type { TransactionSql } from "postgres";
import { sql } from "../../../packages/database/src/index.ts";
import {
  pushDefaults,
  pushPreferences,
  type PushPreferences,
} from "../../../packages/shared/src/push.ts";
import { fail } from "./service.ts";

const minute = 60_000;
const grace = 10 * minute;
const deviceIdSchema = z.uuid();
const trustedHost =
  /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.org|[^.]+\.push\.apple\.com|web\.push\.apple\.com|[^.]+\.notify\.windows\.net)$/i;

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
    .refine((value) => Buffer.from(value, "base64url").length === bytes);
const subscriptionSchema = z.strictObject({
  endpoint: z.string().max(2048).refine(trustedPushEndpoint),
  keys: z.strictObject({
    p256dh: key(65).refine((value) => value.startsWith("B")),
    auth: key(16),
  }),
});
type Subscription = z.infer<typeof subscriptionSchema>;
const vapidSchema = z.strictObject({
  subject: z
    .string()
    .refine(
      (value) => value.startsWith("mailto:") || value.startsWith("https://"),
    ),
  publicKey: key(65),
  privateKey: key(32),
});
type Vapid = z.infer<typeof vapidSchema>;
type Tx = TransactionSql;
type Db = typeof sql | Tx;
type PushPayload = {
  kind: "review" | "advance" | "daily";
  reviewId?: string;
  scheduled?: number;
  dueAt: number;
  attempted?: string[];
  lastSentDay?: string | null;
};
type NotificationPayload = {
  title: string;
  body: string;
  path: string;
  tag: string;
  binding: string;
  badgeCount?: number;
};

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
function vapid(): Vapid | null {
  try {
    return vapidSchema.parse(JSON.parse(process.env.WEB_PUSH_VAPID ?? ""));
  } catch {
    return null;
  }
}
function preferences(value: unknown): PushPreferences {
  const source =
    value && typeof value === "object" && !Array.isArray(value)
      ? value
      : {};
  const parsed = pushPreferences.safeParse({
    ...pushDefaults,
    ...(source as Record<string, unknown>),
  });
  return parsed.success ? parsed.data : pushDefaults;
}
function zoneOrUtc(zone: string | null | undefined) {
  const candidate = zone || "UTC";
  return DateTime.now().setZone(candidate).isValid ? candidate : "UTC";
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
  const local = DateTime.fromMillis(now, { zone: zoneOrUtc(zone) });
  const [hour, minuteOfHour] = time.split(":").map(Number);
  let next = local.startOf("day").set({ hour, minute: minuteOfHour });
  if (next.toMillis() <= now)
    next = local
      .startOf("day")
      .plus({ days: 1 })
      .set({ hour, minute: minuteOfHour });
  return next.toMillis();
}
async function send(subscription: Subscription, data: NotificationPayload) {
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
const storedSubscriptionSchema = z.object({
  endpoint: z.string().refine(trustedPushEndpoint),
  p256dh: key(65).refine((value) => value.startsWith("B")),
  auth_secret: key(16),
});
function asSubscription(device: unknown): Subscription {
  const row = storedSubscriptionSchema.parse(device);
  return {
    endpoint: row.endpoint,
    keys: { p256dh: row.p256dh, auth: row.auth_secret },
  };
}
async function profileSettings(tx: Db, userId: string) {
  const [profile] = await tx`
    SELECT settings->>'timezone' AS timezone,
           settings->>'language' AS language
      FROM user_preferences
     WHERE user_id=${userId}
  `;
  return {
    timezone: zoneOrUtc(profile?.timezone),
    language: profile?.language === "ru" ? "ru" : "en",
  };
}
async function scheduleDaily(
  tx: Db,
  userId: string,
  prefs: PushPreferences,
  timezone: string,
  deviceCount: number,
) {
  if (!deviceCount || (!prefs.summary && !prefs.overdue)) {
    await tx`
      UPDATE push_queue
         SET status='cancelled', lease_token=NULL, lease_expires_at=NULL
       WHERE user_id=${userId}
         AND idempotency_key=${"daily:" + userId}
         AND status IN ('pending','running')
    `;
    return;
  }
  const dueAt = nextSummary(Date.now(), timezone, prefs.summaryTime);
  const payload: PushPayload = {
    kind: "daily",
    dueAt,
    lastSentDay: null,
  };
  await tx`
    INSERT INTO push_queue(
      user_id,payload,status,attempts,retry_at,idempotency_key,expires_at
    )
    VALUES(
      ${userId},${tx.json(payload)},'pending',0,
      to_timestamp(${dueAt}::double precision / 1000),
      ${"daily:" + userId},
      to_timestamp(${dueAt}::double precision / 1000) + interval '1 day'
    )
    ON CONFLICT(idempotency_key) DO UPDATE
      SET payload=EXCLUDED.payload,
          status='pending',
          attempts=0,
          retry_at=EXCLUDED.retry_at,
          lease_token=NULL,
          lease_expires_at=NULL,
          error=NULL,
          expires_at=EXCLUDED.expires_at
      WHERE push_queue.status <> 'running'
  `;
}
async function activeDeviceCount(tx: Db, userId: string) {
  const [row] = await tx`
    SELECT count(*)::int AS count
      FROM push_devices
     WHERE user_id=${userId} AND disabled_at IS NULL
  `;
  return Number(row?.count ?? 0);
}
async function removeDevice(
  userId: string,
  id: string,
  expectedBinding?: string,
) {
  await sql.begin(async (tx) => {
    await tx`
      DELETE FROM push_devices
       WHERE id=${id}
         AND user_id=${userId}
         AND (${expectedBinding ?? null}::uuid IS NULL OR binding=${expectedBinding ?? null}::uuid)
    `;
    const count = await activeDeviceCount(tx, userId);
    await tx`
      UPDATE push_settings
         SET enabled=${count > 0},updated_at=now()
       WHERE user_id=${userId}
    `;
    if (!count)
      await tx`
        UPDATE push_queue
           SET status='cancelled',lease_token=NULL,lease_expires_at=NULL
         WHERE user_id=${userId} AND status='pending'
      `;
  });
}

export function registerPushRoutes(app: FastifyInstance) {
  app.get<{ Params: { device: string } }>(
    "/api/v1/notifications/:device",
    async (req) => {
      const id = deviceIdSchema.parse(req.params.device);
      const [settings] = await sql`
        SELECT preferences FROM push_settings WHERE user_id=${req.userId}
      `;
      const [device] = await sql`
        SELECT endpoint,badge
          FROM push_devices
         WHERE id=${id} AND user_id=${req.userId} AND disabled_at IS NULL
      `;
      return {
        publicKey: vapid()?.publicKey ?? null,
        preferences: preferences(settings?.preferences),
        enabled: !!device,
        endpoint: device?.endpoint ?? null,
        badge: device?.badge === true,
      };
    },
  );

  app.put<{ Params: { device: string } }>(
    "/api/v1/notifications/:device",
    async (req) => {
      if (!vapid()) fail(503, "Push notifications unavailable");
      const id = deviceIdSchema.parse(req.params.device);
      const { subscription, binding, badge } = z
        .strictObject({
          subscription: subscriptionSchema,
          binding: z.uuid(),
          badge: z.boolean().default(false),
        })
        .parse(req.body);
      try {
        await sql.begin(async (tx) => {
          const [byId] = await tx`
            SELECT id,user_id FROM push_devices WHERE id=${id} FOR UPDATE
          `;
          const [byEndpoint] = await tx`
            SELECT id,user_id FROM push_devices
             WHERE endpoint=${subscription.endpoint} FOR UPDATE
          `;
          if (byId && byId.user_id !== req.userId)
            fail(403, "This notification device belongs to another account");
          if (byEndpoint && byEndpoint.user_id !== req.userId)
            fail(409, "This push subscription is already registered");
          if (byId && byEndpoint && byId.id !== byEndpoint.id)
            fail(409, "This push subscription is already registered");
          if (byEndpoint && byEndpoint.id !== id) {
            await tx`UPDATE push_queue SET device_id=NULL WHERE device_id=${byEndpoint.id}`;
            await tx`
              UPDATE push_devices
                 SET id=${id},p256dh=${subscription.keys.p256dh},
                     auth_secret=${subscription.keys.auth},binding=${binding},
                     badge=${badge},disabled_at=NULL,last_seen_at=now()
               WHERE id=${byEndpoint.id} AND user_id=${req.userId}
            `;
          } else if (byId) {
            await tx`
              UPDATE push_devices
                 SET endpoint=${subscription.endpoint},
                     p256dh=${subscription.keys.p256dh},
                     auth_secret=${subscription.keys.auth},
                     binding=${binding},badge=${badge},
                     disabled_at=NULL,last_seen_at=now()
               WHERE id=${id} AND user_id=${req.userId}
            `;
          } else {
            const count = await activeDeviceCount(tx, req.userId);
            if (count >= 10) fail(409, "Device limit reached");
            await tx`
              INSERT INTO push_devices(
                id,user_id,endpoint,p256dh,auth_secret,binding,badge,last_seen_at
              )
              VALUES(
                ${id},${req.userId},${subscription.endpoint},
                ${subscription.keys.p256dh},${subscription.keys.auth},
                ${binding},${badge},now()
              )
            `;
          }
          await tx`
            INSERT INTO push_settings(user_id,enabled,preferences)
            VALUES(${req.userId},true,${tx.json(pushDefaults)})
            ON CONFLICT(user_id) DO UPDATE
              SET enabled=true,updated_at=now()
          `;
          const [settings] = await tx`
            SELECT preferences FROM push_settings WHERE user_id=${req.userId}
          `;
          const prefs = preferences(settings?.preferences);
          const profile = await profileSettings(tx, req.userId);
          await tx`SELECT private.project_review_push(${req.userId},NULL)`;
          await scheduleDaily(
            tx,
            req.userId,
            prefs,
            profile.timezone,
            await activeDeviceCount(tx, req.userId),
          );
        });
      } catch (error) {
        if ((error as { code?: string })?.code === "23505")
          fail(409, "This push subscription is already registered");
        throw error;
      }
      return { enabled: true };
    },
  );

  app.delete<{ Params: { device: string } }>(
    "/api/v1/notifications/:device",
    async (req) => {
      await removeDevice(
        req.userId,
        deviceIdSchema.parse(req.params.device),
      );
      return { enabled: false };
    },
  );

  app.patch("/api/v1/notification-preferences", async (req) => {
    const prefs = pushPreferences.parse(req.body);
    await sql.begin(async (tx) => {
      const count = await activeDeviceCount(tx, req.userId);
      await tx`
        INSERT INTO push_settings(user_id,enabled,preferences)
        VALUES(${req.userId},${count > 0},${tx.json(prefs)})
        ON CONFLICT(user_id) DO UPDATE
          SET enabled=EXCLUDED.enabled,
              preferences=EXCLUDED.preferences,
              updated_at=now()
      `;
      const profile = await profileSettings(tx, req.userId);
      await tx`SELECT private.project_review_push(${req.userId},NULL)`;
      await scheduleDaily(tx, req.userId, prefs, profile.timezone, count);
    });
    return prefs;
  });

  app.post<{ Params: { device: string } }>(
    "/api/v1/notifications/:device/test",
    async (req) => {
      if (!vapid()) fail(503, "Push notifications unavailable");
      const id = deviceIdSchema.parse(req.params.device);
      const [device] = await sql`
        SELECT id,endpoint,p256dh,auth_secret,binding
          FROM push_devices
         WHERE id=${id} AND user_id=${req.userId} AND disabled_at IS NULL
      `;
      if (!device) fail(409, "Enable notifications on this device first");
      const [allowed] = await sql`
        UPDATE push_settings
           SET last_test_at=now(),updated_at=now()
         WHERE user_id=${req.userId}
           AND (last_test_at IS NULL OR last_test_at < now()-interval '1 minute')
        RETURNING user_id
      `;
      if (!allowed) fail(429, "Wait one minute before sending another test");
      const profile = await profileSettings(sql, req.userId);
      try {
        await send(asSubscription(device), {
          binding: device.binding,
          title: "Blind Spot Interval",
          body:
            profile.language === "ru"
              ? "Тестовое уведомление"
              : "Test notification",
          path: "/?section=Settings",
          tag: "test-" + randomUUID(),
        });
      } catch (error) {
        if ([404, 410].includes(statusCode(error) ?? 0)) {
          await removeDevice(req.userId, id, device.binding);
          fail(410, "Enable notifications on this device first");
        }
        fail(503, "Push delivery is temporarily unavailable");
      }
      return { sent: true };
    },
  );
}

export async function syncPushTimezone(userId: string, tx: Db = sql) {
  if (!vapid()) return;
  const [settings] = await tx`
    SELECT enabled,preferences FROM push_settings WHERE user_id=${userId}
  `;
  if (!settings?.enabled) return;
  const profile = await profileSettings(tx, userId);
  await scheduleDaily(
    tx,
    userId,
    preferences(settings.preferences),
    profile.timezone,
    await activeDeviceCount(tx, userId),
  );
}

async function claimPushJob() {
  const token = randomUUID();
  const [job] = await sql`
    UPDATE push_queue
       SET status='running',
           attempts=attempts+1,
           lease_token=${token},
           lease_expires_at=now()+interval '2 minutes'
     WHERE id=(
       SELECT id
         FROM push_queue
        WHERE (
          (status='pending' AND retry_at<=now())
          OR (status='running' AND lease_expires_at<now())
        )
          AND (expires_at IS NULL OR expires_at>now())
        ORDER BY retry_at,created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
     )
     RETURNING *
  `;
  return job ? { job, token } : null;
}
async function completeJob(
  job: any,
  token: string,
  status: "sent" | "cancelled",
) {
  await sql`
    UPDATE push_queue
       SET status=${status},lease_token=NULL,lease_expires_at=NULL,error=NULL
     WHERE id=${job.id} AND status='running' AND lease_token=${token}
  `;
}
async function rescheduleJob(
  job: any,
  token: string,
  payload: PushPayload,
  dueAt: number,
) {
  await sql`
    UPDATE push_queue
       SET status='pending',
           payload=${sql.json(payload)},
           retry_at=to_timestamp(${dueAt}::double precision / 1000),
           expires_at=to_timestamp(${dueAt}::double precision / 1000)+interval '1 day',
           lease_token=NULL,
           lease_expires_at=NULL,
           error=NULL
     WHERE id=${job.id} AND status='running' AND lease_token=${token}
  `;
}
async function retryJob(job: any, token: string, message: string) {
  const delay = Math.min(3_600_000, 1000 * 2 ** Math.min(job.attempts, 12));
  const terminal = job.attempts >= 10;
  await sql`
    UPDATE push_queue
       SET status=${terminal ? "failed" : "pending"},
           retry_at=now()+${delay}::double precision * interval '1 millisecond',
           lease_token=NULL,
           lease_expires_at=NULL,
           error=${message.slice(0, 300)}
     WHERE id=${job.id} AND status='running' AND lease_token=${token}
  `;
}
async function dispatch(job: any, token: string) {
  const payload = job.payload as PushPayload;
  if (!Number.isFinite(payload.dueAt)) {
    await completeJob(job, token, "cancelled");
    return;
  }
  const now = Date.now();
  const [settings] = await sql`
    SELECT ps.enabled,ps.preferences,
           up.settings->>'timezone' AS timezone,
           up.settings->>'language' AS language,
           EXISTS(
             SELECT 1 FROM account_deletions d
              WHERE d.user_id=ps.user_id
                AND d.status IN ('pending','running','retry')
           ) AS deleting
      FROM push_settings ps
      LEFT JOIN user_preferences up ON up.user_id=ps.user_id
     WHERE ps.user_id=${job.user_id}
  `;
  if (!settings || !settings.enabled || settings.deleting) {
    await completeJob(job, token, "cancelled");
    return;
  }
  const prefs = preferences(settings.preferences);
  const timezone = zoneOrUtc(settings.timezone);
  const local = DateTime.fromMillis(now, { zone: timezone });
  const ru = settings.language === "ru";
  const devices = await sql`
    SELECT id,endpoint,p256dh,auth_secret,binding,badge
      FROM push_devices
     WHERE user_id=${job.user_id} AND disabled_at IS NULL
     ORDER BY created_at
     LIMIT 10
  `;
  if (!devices.length) {
    await completeJob(job, token, "cancelled");
    return;
  }

  let title = ru ? "Время повторить" : "Time to review";
  let body = ru ? "У вас запланировано повторение." : "A review is ready.";
  let path = "/?section=Today";
  let nextDaily: number | undefined;
  if (payload.kind === "daily") {
    if (!prefs.summary && !prefs.overdue) {
      await completeJob(job, token, "cancelled");
      return;
    }
    nextDaily = nextSummary(now, timezone, prefs.summaryTime);
    if (nextDaily <= now + minute)
      nextDaily = nextSummary(now + minute, timezone, prefs.summaryTime);
    if (
      payload.lastSentDay === local.toISODate() ||
      local.toFormat("HH:mm") < prefs.summaryTime ||
      now - payload.dueAt > grace ||
      quietAt(local, prefs)
    ) {
      await rescheduleJob(
        job,
        token,
        { ...payload, dueAt: nextDaily },
        nextDaily,
      );
      return;
    }
    const start = local.startOf("day");
    const from = start.toUTC().toJSDate();
    const until = start.plus({ days: 1 }).toUTC().toJSDate();
    const [summary, overdue] = await Promise.all([
      prefs.summary
        ? sql`
            SELECT count(*)::int AS count,
                   COALESCE(sum(s.duration),0)::int AS duration
              FROM review_schedules s
              JOIN topics t ON t.id=s.topic_id
             WHERE t.user_id=${job.user_id}
               AND s.status='pending'
               AND s.scheduled_at>=${from}
               AND s.scheduled_at<${until}
          `
        : Promise.resolve([{ count: 0, duration: 0 }]),
      prefs.overdue
        ? sql`
            SELECT count(*)::int AS count
              FROM review_schedules s
              JOIN topics t ON t.id=s.topic_id
             WHERE t.user_id=${job.user_id}
               AND s.status='pending'
               AND s.scheduled_at IS NOT NULL
               AND s.scheduled_at<${from}
          `
        : Promise.resolve([{ count: 0 }]),
    ]);
    const count = Number(summary[0]?.count ?? 0);
    const duration = Number(summary[0]?.duration ?? 0);
    const late = Number(overdue[0]?.count ?? 0);
    if (!count && !late) {
      await rescheduleJob(
        job,
        token,
        { ...payload, dueAt: nextDaily },
        nextDaily,
      );
      return;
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
  } else if (payload.kind === "review" || payload.kind === "advance") {
    if (
      !payload.reviewId ||
      !Number.isFinite(payload.scheduled) ||
      now - payload.dueAt > grace ||
      quietAt(local, prefs)
    ) {
      await completeJob(job, token, "cancelled");
      return;
    }
    const [review] = await sql`
      SELECT s.id,s.topic_id,s.status,s.scheduled_at,s.duration,
             t.title,t.status AS topic_status
        FROM review_schedules s
        JOIN topics t ON t.id=s.topic_id
       WHERE s.id=${payload.reviewId} AND t.user_id=${job.user_id}
    `;
    const scheduled = review?.scheduled_at
      ? new Date(review.scheduled_at).getTime()
      : NaN;
    const expectedDue =
      payload.kind === "review"
        ? scheduled
        : scheduled - prefs.advance * minute;
    if (
      !review ||
      review.status !== "pending" ||
      review.topic_status !== "active" ||
      scheduled !== payload.scheduled ||
      expectedDue !== payload.dueAt ||
      (payload.kind === "advance" && scheduled <= now)
    ) {
      await completeJob(job, token, "cancelled");
      return;
    }
    if (payload.kind === "advance") {
      title = ru ? "Скоро повторение" : "Review coming up";
      body = ru
        ? `Через ${prefs.advance} мин.`
        : `Starts in ${prefs.advance} min`;
    }
    if (prefs.showTitles) {
      body = [
        String(review.title).slice(0, 100),
        review.duration ? `${review.duration} ${ru ? "мин." : "min"}` : "",
        body,
      ]
        .filter(Boolean)
        .join(" · ");
    }
    path =
      "/?" +
      new URLSearchParams({
        review: review.topic_id,
        schedule: review.id,
      });
  } else {
    await completeJob(job, token, "cancelled");
    return;
  }

  const attempted = new Set(
    Array.isArray(payload.attempted) ? payload.attempted : [],
  );
  const pending = devices.filter(
    (device: any) => !attempted.has(`${device.id}:${device.binding}`),
  );
  if (!pending.length) {
    if (payload.kind === "daily" && nextDaily) {
      await rescheduleJob(
        job,
        token,
        { ...payload, dueAt: nextDaily },
        nextDaily,
      );
    } else {
      await completeJob(job, token, "sent");
    }
    return;
  }
  let badgeCount: number | undefined;
  if (pending.some((device: any) => device.badge === true)) {
    const [badge] = await sql`
      SELECT count(*)::int AS count
        FROM review_schedules s
        JOIN topics t ON t.id=s.topic_id
       WHERE t.user_id=${job.user_id}
         AND s.status='pending'
         AND s.scheduled_at IS NOT NULL
         AND s.scheduled_at<=now()
    `;
    badgeCount = Number(badge?.count ?? 0);
  }

  const retry = new Set<string>();
  const attemptedAfter = new Set(attempted);
  await Promise.all(
    pending.map(async (device: any) => {
      const bindingKey = `${device.id}:${device.binding}`;
      try {
        await send(asSubscription(device), {
          binding: device.binding,
          title,
          body,
          path,
          tag: job.id + "-" + payload.dueAt,
          ...(device.badge === true && badgeCount !== undefined
            ? { badgeCount }
            : {}),
        });
        attemptedAfter.add(bindingKey);
      } catch (error) {
        const status = statusCode(error);
        if (status === 404 || status === 410) {
          await removeDevice(job.user_id, device.id, device.binding).catch(
            () => {},
          );
          attemptedAfter.add(bindingKey);
        } else if (status === 429 || status === 503) {
          retry.add(bindingKey);
        } else {
          attemptedAfter.add(bindingKey);
        }
      }
    }),
  );

  if (payload.kind === "daily" && nextDaily) {
    await rescheduleJob(
      job,
      token,
      {
        ...payload,
        dueAt: nextDaily,
        lastSentDay: local.toISODate(),
        attempted: [],
      },
      nextDaily,
    );
    return;
  }
  const attempts = Number(job.attempts ?? 1);
  const retryAt = now + attempts * minute;
  const shouldRetry =
    retry.size > 0 && attempts <= 2 && retryAt < payload.dueAt + grace;
  if (shouldRetry) {
    for (const key of retry) attemptedAfter.delete(key);
    await rescheduleJob(
      job,
      token,
      {
        ...payload,
        attempted: [...attemptedAfter],
      },
      retryAt,
    );
  } else {
    await completeJob(job, token, "sent");
  }
}

export async function deliverPush(batchSize = 30) {
  if (!vapid()) return { processed: 0, failed: 0 };
  const started = Date.now();
  let processed = 0;
  let failed = 0;
  for (
    let index = 0;
    index < batchSize && Date.now() - started < 45_000;
    index++
  ) {
    const claim = await claimPushJob();
    if (!claim) break;
    try {
      await dispatch(claim.job, claim.token);
      processed++;
    } catch (error) {
      const message =
        error instanceof Error
          ? `${error.name.slice(0, 80)}: Push dispatch failed`
          : "Push dispatch failed";
      await retryJob(claim.job, claim.token, message);
      failed++;
      console.error("Push job failed", {
        id: claim.job.id,
        attempt: claim.job.attempts,
        message,
      });
    }
  }
  return { processed, failed };
}
