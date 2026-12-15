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
export const topicHistoryInput = historyInput.extend({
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
  const from = start ? DateTime.fromISO(start, { zone: timezone }).startOf("day") : undefined;
  const to = end
    ? DateTime.fromISO(end, { zone: timezone }).startOf("day").plus({ days: 1 })
    : DateTime.now().setZone(timezone).startOf("day").plus({ days: 1 });
  if ((from && !from.isValid) || !to.isValid || (from && to <= from))
    fail(400, "Invalid date range");
  if (from && to.diff(from, "days").days > 366)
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
  void _materials;
  void _untrusted;
  return { topic: info, ...records };
}


const analysisLimit = 200;
type AnalysisInput = z.infer<typeof statsInput>;
type Analysis = Awaited<ReturnType<typeof analysis>>;

function matchesTags(topic: any, first?: string, second?: string) {
  const names = (topic.tags ?? []).map((v: string) => v.toLocaleLowerCase());
  return (!first || names.includes(first.toLocaleLowerCase())) &&
    (!second || names.includes(second.toLocaleLowerCase()));
}
function analysisDates(timezone: string, start?: string, end?: string, now = DateTime.now().setZone(timezone)) {
  const to = end
    ? DateTime.fromISO(end, { zone: timezone }).startOf("day").plus({ days: 1 })
    : now.startOf("day").plus({ days: 1 });
  const from = start
    ? DateTime.fromISO(start, { zone: timezone }).startOf("day")
    : to.minus({ days: 30 });
  if (!from.isValid || !to.isValid || from >= to || to.diff(from, "days").days > 366)
    fail(400, "Select a valid range of at most 366 days");
  return { from, to };
}
async function sampleRows(query: any, totalsOnly = false): Promise<{ items: any[]; complete: boolean }> {
  if (totalsOnly) {
    const rows = Array.from(await query) as any[];
    return rows.length > analysisLimit
      ? { items: [] as any[], complete: false }
      : { items: rows, complete: true };
  }
  const rows = Array.from(await query) as any[];
  return { items: rows.slice(0, analysisLimit), complete: rows.length <= analysisLimit };
}
async function analysis(p: Principal, input: Omit<AnalysisInput, "groupBy"> & { limit?: number }, totalsOnly = false) {
  const uid = p.uid;
  const pref = await service.preferences(uid);
  const now = DateTime.now().setZone(pref.timezone);
  const { from, to } = analysisDates(pref.timezone, input.start, input.end, now);
  let selected: any[] | null = null;
  if (input.topicId) {
    selected = Array.from(await sql`
      select t.*,
        coalesce((select json_agg(g.name order by g.name)
          from topic_tags tt join tags g on g.id=tt.tag_id where tt.topic_id=t.id),'[]'::json) as tags
      from topics t where t.user_id=${uid} and t.id=${input.topicId} limit 1
    `);
    if (!selected.length) fail(404, "Topic not found");
  }
  const topicQuery = selected
    ? Promise.resolve(selected)
    : sql`
        select t.*,
          coalesce((select json_agg(g.name order by g.name)
            from topic_tags tt join tags g on g.id=tt.tag_id where tt.topic_id=t.id),'[]'::json) as tags
        from topics t where t.user_id=${uid}
        order by t.created_at desc,t.id desc limit ${analysisLimit + 1}
      `;
  const historyQuery = sql`
    select l.id,l.topic_id,l.completed_at,l.original_rating,l.corrected_at,l.fsrs_log,l.new_state,
      t.title,s.scheduled_at,s.duration as scheduled_duration
    from review_logs l join topics t on t.id=l.topic_id
    left join review_schedules s on s.id=l.schedule_id
    where t.user_id=${uid}
      and l.completed_at>=${from.toUTC().toJSDate()}
      and l.completed_at<${to.toUTC().toJSDate()}
      and (${input.topicId ?? null}::text is null or l.topic_id=${input.topicId ?? null})
    order by l.completed_at desc,l.id desc limit ${analysisLimit + 1}
  `;
  const scheduleQuery = sql`
    select s.id,s.topic_id,s.scheduled_at,s.duration,s.status,s.mode,s.adjustment_reason
    from review_schedules s join topics t on t.id=s.topic_id
    where t.user_id=${uid} and s.status='pending' and s.scheduled_at is not null
      and (${input.topicId ?? null}::text is null or s.topic_id=${input.topicId ?? null})
    order by s.scheduled_at,s.id limit ${analysisLimit + 1}
  `;
  const [topicSample, historySample, scheduleSample] = await Promise.all([
    sampleRows(topicQuery, totalsOnly),
    sampleRows(historyQuery),
    sampleRows(scheduleQuery, totalsOnly),
  ]);
  const joined = new Map<string, any>(topicSample.items.map((t: any) => [t.id, t]));
  const missing = [...historySample.items, ...scheduleSample.items]
    .map((r: any) => r.topic_id)
    .filter((id: string) => !joined.has(id));
  if (missing.length) {
    const extra = await sql`
      select t.*,
        coalesce((select json_agg(g.name order by g.name)
          from topic_tags tt join tags g on g.id=tt.tag_id where tt.topic_id=t.id),'[]'::json) as tags
      from topics t where t.user_id=${uid} and t.id=any(${sql.array([...new Set(missing)], 1009)}::text[])
    `;
    for (const row of extra) joined.set(row.id, row);
  }
  const filter = (t: any) => matchesTags(t, input.tag, input.subject);
  const included = (row: any) => {
    const t = joined.get(row.topic_id);
    return t && filter(t);
  };
  const reviews = historySample.items
    .filter(included)
    .filter((r: any) => Number.isInteger(r.original_rating) && r.original_rating >= 1 && r.original_rating <= 5);
  const waiting = scheduleSample.items
    .filter(included)
    .filter((r: any) => joined.get(r.topic_id)?.status === "active");
  const byTopic = new Map<string, any[]>();
  for (const review of reviews) {
    if (!byTopic.has(review.topic_id)) byTopic.set(review.topic_id, []);
    byTopic.get(review.topic_id)!.push(review);
  }
  return {
    pref,
    now,
    from,
    to,
    topics: topicSample.items.filter(filter),
    joined,
    reviews,
    waiting,
    byTopic,
    coverage: {
      topicsComplete: topicSample.complete,
      historyComplete: historySample.complete,
      scheduleComplete: scheduleSample.complete,
      scanLimitPerCollection: analysisLimit,
      sampledReviews: reviews.length,
      oldestSampledCompletion: reviews.at(-1)?.completed_at
        ? new Date(reviews.at(-1)!.completed_at).toISOString()
        : null,
      latestSampledCompletion: reviews[0]?.completed_at
        ? new Date(reviews[0].completed_at).toISOString()
        : null,
    },
  };
}
export function prioritize(topicRow: any, recent: any[], pendingReview: any, now: DateTime) {
  const ratings = recent.slice(0, 5).map((r) => r.original_rating as number);
  const low = ratings.filter((v) => v <= 2).length;
  const declining = ratings.length >= 3 && ratings[0] <= ratings[ratings.length - 1] - 2;
  const overdue = !!pendingReview?.scheduled_at && Date.parse(pendingReview.scheduled_at) < now.toMillis();
  const inactive = !!recent[0] && now.toMillis() - Date.parse(recent[0].completed_at) >= 30 * 86400_000;
  const knowledgeScore = (ratings[0] <= 2 ? 4 : 0) + (low >= 2 ? 3 : 0) + (declining ? 2 : 0);
  return {
    topicId: topicRow.id,
    title: topicRow.title,
    latestRating: ratings[0] ?? null,
    recentRatings: ratings,
    reviewedInPeriod: recent.length,
    nextReview: scheduleSummary(pendingReview),
    dataSufficiency: ratings.length >= 3 ? "three_or_more" : ratings.length ? "limited" : "unreviewed_in_sample",
    knowledgeReasons: [
      ...(ratings[0] <= 2 ? ["latest_rating_at_most_2"] : []),
      ...(low >= 2 ? ["at_least_two_low_ratings_in_last_five"] : []),
      ...(declining ? ["rating_declined_by_two_or_more"] : []),
    ],
    schedulingReasons: [
      ...(overdue ? ["review_overdue"] : []),
      ...(inactive ? ["last_observed_review_at_least_30_days_ago"] : []),
    ],
    priority: knowledgeScore + (overdue ? 2 : 0) + (inactive ? 1 : 0) +
      (knowledgeScore && (topicRow.importance ?? 0) >= 4 ? 1 : 0),
  };
}
async function weakRows(uid: string, a: Analysis, limit: number) {
  const schedules = new Map(a.waiting.map((s: any) => [s.topic_id, s]));
  const ranked = [...a.joined.values()]
    .filter((t: any) => t.status === "active" && (a.byTopic.has(t.id) || schedules.has(t.id)))
    .map((t: any) => prioritize(t, a.byTopic.get(t.id) ?? [], schedules.get(t.id), a.now))
    .filter((item: any) => item.priority > 0)
    .sort((x: any, y: any) => y.priority - x.priority || x.topicId.localeCompare(y.topicId))
    .slice(0, limit);
  const ids = ranked.map((r: any) => r.topicId);
  const memory = ids.length
    ? await sql`select topic_id,review_count from memory_states where topic_id=any(${sql.array(ids, 1009)}::text[])`
    : [];
  const counts = new Map(memory.map((m: any) => [m.topic_id, m.review_count]));
  return ranked.map((row: any) => ({ ...row, reviewCount: counts.get(row.topicId) ?? null }));
}
const rangeSummary = (a: Analysis) => ({
  timezone: a.pref.timezone,
  start: a.from.toISODate(),
  end: a.to.minus({ days: 1 }).toISODate(),
  coverage: a.coverage,
});
function summarize(a: Analysis, group: AnalysisInput["groupBy"]) {
  const ratings = [0, 0, 0, 0, 0];
  const buckets: Record<string, number> = {};
  const days = new Set<string>();
  for (const r of a.reviews) {
    ratings[r.original_rating - 1]++;
    const local = DateTime.fromJSDate(new Date(r.completed_at), { zone: a.pref.timezone });
    days.add(local.toISODate()!);
    const bucket = local.startOf(group).toISODate()!;
    buckets[bucket] = (buckets[bucket] ?? 0) + 1;
  }
  const changes = [...a.byTopic.values()]
    .filter((r: any[]) => r.length >= 2)
    .map((r: any[]) => r[0].original_rating - r[r.length - 1].original_rating);
  const count = a.reviews.length;
  const elapsedDays = Math.max(0, Math.min(
    a.to.diff(a.from, "days").days,
    a.now.startOf("day").plus({ days: 1 }).diff(a.from, "days").days,
  ));
  const overdue = a.waiting.filter((r: any) => new Date(r.scheduled_at).getTime() < a.now.toMillis()).length;
  return {
    ...rangeSummary(a),
    totalTopics: a.coverage.topicsComplete ? a.topics.length : null,
    activeTopics: a.coverage.topicsComplete ? a.topics.filter((t: any) => t.status === "active").length : null,
    archivedTopics: a.coverage.topicsComplete ? a.topics.filter((t: any) => t.status === "archived").length : null,
    completedReviews: a.coverage.historyComplete ? count : null,
    upcomingReviews: a.coverage.scheduleComplete ? a.waiting.length - overdue : null,
    overdueReviews: a.coverage.scheduleComplete ? overdue : null,
    sampleAverageRating: count ? ratings.reduce((sum, n, i) => sum + n * (i + 1), 0) / count : null,
    sampleRatingDistribution: ratings,
    sampleMeanRatingChange: changes.length ? changes.reduce((x, y) => x + y, 0) / changes.length : null,
    changeDenominatorTopics: changes.length,
    sampleMostReviewed: [...a.byTopic.entries()]
      .map(([topicId, rows]: [string, any[]]) => ({
        topicId,
        title: a.joined.get(topicId)?.title,
        count: rows.length,
      }))
      .sort((x, y) => y.count - x.count || x.topicId.localeCompare(y.topicId))
      .slice(0, 10),
    sampleCompletionsByBucket: buckets,
    groupBy: group,
    completionRate: null,
    activeReviewDays: a.coverage.historyComplete ? days.size : null,
    elapsedDays,
    reviewConsistency: elapsedDays && a.coverage.historyComplete ? days.size / elapsedDays : null,
  };
}
export async function stats(p: Principal, input: AnalysisInput) {
  return summarize(await analysis(p, input, true), input.groupBy);
}
export async function weak(p: Principal, input: z.infer<typeof weakInput>) {
  const a = await analysis(p, input);
  return {
    ...rangeSummary(a),
    items: await weakRows(p.uid, a, input.limit),
    ranking: "Award 4 points for a latest rating of 2 or below, 3 for repeated low ratings, 2 for a decline, 2 for an overdue review, 1 for inactivity, and 1 for high importance with knowledge evidence.",
  };
}
export async function profile(p: Principal) {
  const a = await analysis(p, {});
  const metrics = summarize(a, "week");
  const { timezone, studyStart, studyEnd, duration, daysBefore, daysAfter } = a.pref;
  return {
    ...rangeSummary(a),
    totalTopics: metrics.totalTopics,
    activeTags: [...new Set(a.topics.filter((t: any) => t.status === "active").flatMap((t: any) => t.tags as string[]))].slice(0, 20),
    recentActivity: a.reviews.slice(0, 8).map((r: any) => historySummary(r)),
    upcoming: a.waiting
      .filter((r: any) => new Date(r.scheduled_at).getTime() >= a.now.toMillis())
      .slice(0, 8)
      .map((r: any) => ({ ...scheduleSummary(r)!, title: a.joined.get(r.topic_id)?.title })),
    strongest: [...a.byTopic.entries()]
      .filter(([topicId, rows]: [string, any[]]) =>
        a.joined.get(topicId)?.status === "active" && rows.length >= 2 && rows[0].original_rating >= 4)
      .map(([topicId, rows]: [string, any[]]) => ({
        topicId,
        title: a.joined.get(topicId)?.title,
        latestRating: rows[0].original_rating,
        reviewedInPeriod: rows.length,
      }))
      .sort((x, y) => y.latestRating - x.latestRating || y.reviewedInPeriod - x.reviewedInPeriod || x.topicId.localeCompare(y.topicId))
      .slice(0, 8),
    priorities: await weakRows(p.uid, a, 8),
    sampleMeanRatingChange: metrics.sampleMeanRatingChange,
    reviewConsistency: metrics.reviewConsistency,
    activeReviewDays: metrics.activeReviewDays,
    elapsedDays: metrics.elapsedDays,
    preferences: { timezone, studyStart, studyEnd, duration, daysBefore, daysAfter },
  };
}
