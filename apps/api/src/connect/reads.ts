import { DateTime } from "luxon";
import { z } from "zod";
import { sql } from "../../../../packages/database/src/index.ts";
import { safeUrl } from "../../../../packages/shared/src/index.ts";
import * as service from "../service.ts";
import type { Principal } from "./oauth.ts";

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const tag = z.string().trim().min(1).max(40);
const date = z.iso.date();
export const page = {
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(2048).optional(),
};
const period = { start: date.optional(), end: date.optional() };
const status = z.enum(["active", "archived", "all"]);
export const topicsInput = z.strictObject({
  ...page,
  status: status.default("active"),
  search: z.string().trim().min(1).max(200).optional(),
  tags: z.array(tag).max(5).optional(),
  sort: z.enum(["created", "title", "importance"]).default("created"),
  initialKnowledge: z.number().int().min(1).max(5).optional(),
});
export const dueInput = z.strictObject({
  ...page,
  ...period,
  tag: tag.optional(),
  subject: tag.optional(),
  window: z.enum(["today", "tomorrow", "upcoming", "overdue", "range"]).default("today"),
});
const historyFilter = {
  topicId: id.optional(),
  tag: tag.optional(),
  subject: tag.optional(),
  status: status.default("all"),
  ...period,
  minRating: z.number().int().min(1).max(5).optional(),
  maxRating: z.number().int().min(1).max(5).optional(),
};
export const historyInput = z.strictObject({
  ...page,
  ...historyFilter,
  sort: z.enum(["newest", "oldest"]).default("newest"),
});
export const topicHistoryInput = z.strictObject({
  ...page,
  topicId: id,
  sort: z.enum(["newest", "oldest"]).default("oldest"),
});
export const statsInput = z.strictObject({
  ...period,
  topicId: id.optional(),
  tag: tag.optional(),
  subject: tag.optional(),
  groupBy: z.enum(["day", "week", "month"]).default("week"),
});
export const weakInput = statsInput.omit({ groupBy: true }).extend({
  limit: z.number().int().min(1).max(20).default(10),
});

function fail(statusCode: number, message: string): never {
  return service.fail(statusCode, message);
}
function fingerprint(input: unknown) {
  return JSON.stringify(input);
}
function offsetFrom(cursor: string | undefined, key: string) {
  if (!cursor) return 0;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (value.key !== key || !Number.isSafeInteger(value.offset) || value.offset < 0)
      fail(400, "Invalid page cursor");
    return value.offset as number;
  } catch {
    return fail(400, "Invalid page cursor");
  }
}
function nextCursor(offset: number, more: boolean, limit: number, key: string) {
  return more
    ? Buffer.from(JSON.stringify({ key, offset: offset + limit })).toString("base64url")
    : null;
}
function topicSummary(row: any) {
  return {
    id: row.id,
    title: row.title,
    tags: row.tags ?? [],
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    initialKnowledge: row.initial_knowledge ?? null,
    importance: row.importance ?? null,
    duration: row.duration,
    status: row.status,
  };
}
export function scheduleSummary(row: any) {
  return row
    ? {
        id: row.id,
        topicId: row.topic_id,
        scheduledAt: row.scheduled_at ? new Date(row.scheduled_at).toISOString() : null,
        duration: row.duration,
        status: row.status,
        mode: row.mode ?? null,
        warning: row.adjustment_reason ?? null,
      }
    : null;
}
function can(p: Principal, scope: string) {
  return p.scopes.includes(scope as any);
}
function tagPredicates(user: string, topicAlias: string, first?: string, second?: string) {
  return sql`(
    (${first ?? null}::text is null or exists(
      select 1 from topic_tags tx join tags tg on tg.id=tx.tag_id
      where tx.topic_id=${sql.unsafe(topicAlias + ".id")} and tg.user_id=${user} and tg.name=${first ?? ""}
    ))
    and
    (${second ?? null}::text is null or exists(
      select 1 from topic_tags tx join tags tg on tg.id=tx.tag_id
      where tx.topic_id=${sql.unsafe(topicAlias + ".id")} and tg.user_id=${user} and tg.name=${second ?? ""}
    ))
  )`;
}

export async function listTopics(p: Principal, input: z.infer<typeof topicsInput>) {
  const key = fingerprint({ ...input, cursor: undefined });
  const offset = offsetFrom(input.cursor, key);
  const statusFilter =
    input.status === "all" ? sql`true` : sql`t.status=${input.status}`;
  const order =
    input.sort === "title"
      ? sql`t.title asc,t.id asc`
      : input.sort === "importance"
        ? sql`t.importance desc nulls last,t.id desc`
        : sql`t.created_at desc,t.id desc`;
  const rows = await sql`
    select t.*,
      coalesce((select json_agg(g.name order by g.name)
        from topic_tags tt join tags g on g.id=tt.tag_id
        where tt.topic_id=t.id),'[]'::json) as tags
    from topics t
    where t.user_id=${p.uid} and ${statusFilter}
      and (${input.search ?? null}::text is null or position(lower(${input.search ?? ""}) in lower(t.title))>0)
      and (${input.initialKnowledge ?? null}::smallint is null or t.initial_knowledge=${input.initialKnowledge ?? null})
      and (
        ${sql.array(input.tags ?? [], 1009)}::text[] = '{}'::text[]
        or (select count(distinct g.name) from topic_tags tt join tags g on g.id=tt.tag_id
            where tt.topic_id=t.id and g.user_id=${p.uid} and g.name=any(${sql.array(input.tags ?? [], 1009)}::text[]))
           = ${input.tags?.length ?? 0}
      )
    order by ${order}
    limit ${input.limit + 1} offset ${offset}
  `;
  const more = rows.length > input.limit;
  return {
    items: rows.slice(0, input.limit).map(topicSummary),
    nextCursor: nextCursor(offset, more, input.limit, key),
  };
}

export async function topic(p: Principal, topicId: string) {
  const row = await service.details(p.uid, topicId);
  const latest = can(p, "reviews:history:read")
    ? (await sql`
        select original_rating,completed_at from review_logs
        where topic_id=${topicId} order by completed_at desc,id desc limit 1
      `)[0]
    : undefined;
  return {
    ...topicSummary(row),
    ...(can(p, "reviews:history:read")
      ? {
          reviewCount: row.memory?.review_count ?? 0,
          lastReviewAt: row.memory?.last_review_at
            ? new Date(row.memory.last_review_at).toISOString()
            : null,
          latestRating: latest?.original_rating ?? null,
        }
      : {}),
    ...(can(p, "reviews:read")
      ? { nextReview: scheduleSummary(row.schedule?.status === "pending" ? row.schedule : null) }
      : {}),
    contentIsUntrusted: true,
    materials: (row.materials ?? []).map((m: any) => ({
      text: m.text,
      url: safeUrl(m.text),
    })),
  };
}

export async function due(p: Principal, input: z.infer<typeof dueInput>) {
  const pref = await service.preferences(p.uid);
  const now = DateTime.now().setZone(pref.timezone);
  const today = now.startOf("day");
  let from: DateTime | undefined;
  let to: DateTime | undefined;
  if (input.window === "range") {
    if (!input.start || !input.end) fail(400, "Provide start and end dates for a date range");
    const start = DateTime.fromISO(input.start, { zone: pref.timezone }).startOf("day");
    const end = DateTime.fromISO(input.end, { zone: pref.timezone }).startOf("day");
    if (!start.isValid || !end.isValid || end < start || end.diff(start, "days").days > 365)
      fail(400, "Invalid date range");
    from = start;
    to = end.plus({ days: 1 });
  } else {
    if (input.start || input.end) fail(400, "Use the range window with start and end dates");
    if (input.window === "today") [from, to] = [today, today.plus({ days: 1 })];
    if (input.window === "tomorrow") [from, to] = [today.plus({ days: 1 }), today.plus({ days: 2 })];
    if (input.window === "upcoming") from = now;
    if (input.window === "overdue") to = now;
  }
  const key = fingerprint({ ...input, cursor: undefined, timezone: pref.timezone });
  const offset = offsetFrom(input.cursor, key);
  const rows = await sql`
    select s.*,t.title,
      case when ${can(p, "reviews:history:read")} then (
        select l.original_rating from review_logs l
        where l.topic_id=t.id order by l.completed_at desc,l.id desc limit 1
      ) else null end as last_rating
    from review_schedules s
    join topics t on t.id=s.topic_id
    where t.user_id=${p.uid} and t.status='active'
      and s.status='pending' and s.scheduled_at is not null
      and (${from?.toJSDate() ?? null}::timestamptz is null or s.scheduled_at>=${from?.toJSDate() ?? null})
      and (${to?.toJSDate() ?? null}::timestamptz is null or s.scheduled_at<${to?.toJSDate() ?? null})
      and ${tagPredicates(p.uid, "t", input.tag, input.subject)}
    order by s.scheduled_at asc,s.id asc
    limit ${input.limit + 1} offset ${offset}
  `;
  const more = rows.length > input.limit;
  return {
    timezone: pref.timezone,
    items: rows.slice(0, input.limit).map((row) => ({
      ...scheduleSummary(row),
      title: row.title,
      ...(can(p, "reviews:history:read") ? { lastRating: row.last_rating ?? null } : {}),
    })),
    nextCursor: nextCursor(offset, more, input.limit, key),
  };
}

function dateBounds(timezone: string, start?: string, end?: string) {
  if (!start && !end) return { from: undefined, to: undefined };
  const from = start ? DateTime.fromISO(start, { zone: timezone }).startOf("day") : undefined;
  const to = end ? DateTime.fromISO(end, { zone: timezone }).startOf("day").plus({ days: 1 }) : undefined;
  if ((from && !from.isValid) || (to && !to.isValid) || (from && to && to <= from))
    fail(400, "Invalid date range");
  if (from && to && to.diff(from, "days").days > 366)
    fail(400, "Date range cannot exceed 366 days");
  return { from, to };
}
function historySummary(row: any) {
  return {
    id: row.id,
    topicId: row.topic_id,
    title: row.title,
    completedAt: new Date(row.completed_at).toISOString(),
    rating: row.original_rating,
    scheduledAt: row.scheduled_at ? new Date(row.scheduled_at).toISOString() : null,
    scheduledDuration: row.scheduled_duration ?? null,
    intervalDays:
      row.fsrs_log?.scheduledDays ?? row.new_state?.scheduledDays ?? null,
    correctedAt: row.corrected_at ? new Date(row.corrected_at).toISOString() : null,
  };
}
export async function history(p: Principal, input: z.infer<typeof historyInput>) {
  const pref = await service.preferences(p.uid);
  if (input.minRating && input.maxRating && input.minRating > input.maxRating)
    fail(400, "Minimum rating exceeds maximum rating");
  const { from, to } = dateBounds(pref.timezone, input.start, input.end);
  const direction = input.sort === "oldest" ? sql`asc` : sql`desc`;
  const key = fingerprint({ ...input, cursor: undefined, timezone: pref.timezone });
  const offset = offsetFrom(input.cursor, key);
  const rows = await sql`
    select l.*,t.title,s.scheduled_at,s.duration as scheduled_duration
    from review_logs l
    join topics t on t.id=l.topic_id
    left join review_schedules s on s.id=l.schedule_id
    where t.user_id=${p.uid}
      and (${input.topicId ?? null}::text is null or l.topic_id=${input.topicId ?? null})
      and (${input.status === "all" ? null : input.status}::text is null or t.status=${input.status === "all" ? null : input.status})
      and (${input.minRating ?? null}::smallint is null or l.original_rating>=${input.minRating ?? null})
      and (${input.maxRating ?? null}::smallint is null or l.original_rating<=${input.maxRating ?? null})
      and (${from?.toJSDate() ?? null}::timestamptz is null or l.completed_at>=${from?.toJSDate() ?? null})
      and (${to?.toJSDate() ?? null}::timestamptz is null or l.completed_at<${to?.toJSDate() ?? null})
      and ${tagPredicates(p.uid, "t", input.tag, input.subject)}
    order by l.completed_at ${direction},l.id ${direction}
    limit ${input.limit + 1} offset ${offset}
  `;
  const more = rows.length > input.limit;
  return {
    timezone: pref.timezone,
    items: rows.slice(0, input.limit).map(historySummary),
    nextCursor: nextCursor(offset, more, input.limit, key),
  };
}
export async function topicHistory(p: Principal, input: z.infer<typeof topicHistoryInput>) {
  const [summary, records] = await Promise.all([
    topic(p, input.topicId),
    history(p, historyInput.parse(input)),
  ]);
  const { materials: _materials, contentIsUntrusted: _untrusted, ...info } = summary;
  return { topic: info, ...records };
}
