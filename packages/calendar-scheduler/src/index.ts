import { DateTime } from "luxon";
import type { Preferences } from "../../shared/src/index.ts";
export type Busy = { start: string; end: string; external?: boolean };
export const maxReviewDurationMinutes = 180;
const searchDays = 30;
const minute = 60_000;
const dailyLimitReason =
  "Daily review limit reached. The review moved to the next day with room.";

function searchPeriod(
  ideal: Date,
  now: Date,
  p: Preferences,
  recovery?: boolean,
  deferAfter?: Date,
) {
  const target = DateTime.fromJSDate(ideal, { zone: p.timezone }).startOf(
    "day",
  );
  let earliest = recovery ? target : target.minus({ days: p.daysBefore });
  if (deferAfter) {
    const nextDay = DateTime.fromJSDate(deferAfter, { zone: p.timezone })
      .startOf("day")
      .plus({ days: 1 });
    if (nextDay > earliest) earliest = nextDay;
  }
  const today = DateTime.fromJSDate(now, { zone: p.timezone }).startOf("day");
  return { target, base: earliest > today ? earliest : today };
}

export function placementBounds(
  ideal: Date,
  now: Date,
  p: Preferences,
  duration: number,
  options: { manual?: Date; recovery?: boolean },
) {
  if (options.manual)
    return {
      start: options.manual.getTime(),
      end: options.manual.getTime() + duration * minute,
    };
  const { base } = searchPeriod(ideal, now, p, options.recovery);
  return {
    start: Math.max(base.toMillis(), now.getTime()),
    end: base.plus({ days: searchDays }).toMillis(),
  };
}

function mergedIntervals(busy: Busy[]) {
  const intervals = busy
    .map(({ start, end }) => ({
      start: Date.parse(start),
      end: Date.parse(end),
    }))
    .filter(
      ({ start, end }) =>
        Number.isFinite(start) && Number.isFinite(end) && end >= start,
    )
    .sort((a, b) => a.start - b.start);
  const merged: typeof intervals = [];
  for (const interval of intervals) {
    const last = merged.at(-1);
    if (last && interval.start <= last.end)
      last.end = Math.max(last.end, interval.end);
    else merged.push(interval);
  }
  return merged;
}

function overlaps(
  intervals: ReturnType<typeof mergedIntervals>,
  start: number,
  end: number,
) {
  let first = 0;
  let last = intervals.length;
  while (first < last) {
    const middle = (first + last) >>> 1;
    if (intervals[middle].end <= start) first = middle + 1;
    else last = middle;
  }
  return first < intervals.length && intervals[first].start < end;
}
type ScheduleInput = {
  ideal: Date;
  now: Date;
  duration: number;
  preferences: Preferences;
  busy: Busy[];
  recovery?: boolean;
  manual?: Date;
  importance?: number;
  risk?: number;
  completedToday?: number;
  deferAfter?: Date;
};
type Bounds = { start: number; end: number };
type RankedDay = {
  date: DateTime;
  outside: boolean;
  score: number;
  target: boolean;
};
type SearchDay = Bounds & RankedDay;
type Candidate = { start: number; score: number; outside: boolean };
const step = 5 * minute;

function localReviewDay(at: string, timezone: string) {
  return DateTime.fromISO(at, { zone: timezone }).toISODate();
}

function dailyReviewCounts(
  timezone: string,
  now: Date,
  completedToday: number,
) {
  const today = DateTime.fromJSDate(now, { zone: timezone }).toISODate()!;
  return new Map([[today, completedToday]]);
}

function fullReviewDays(input: ScheduleInput, busy: Busy[]) {
  const { maxReviewsPerDay: limit, timezone } = input.preferences;
  if (!limit) return () => false;
  const counts = dailyReviewCounts(
    timezone,
    input.now,
    input.completedToday ?? 0,
  );
  for (const entry of busy) {
    if (entry.external) continue;
    const day = localReviewDay(entry.start, timezone);
    if (day) counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return (day: DateTime) => (counts.get(day.toISODate()!) ?? 0) >= limit;
}

export function reviewsOverDailyLimit(
  sessions: { id: string; scheduled_at: string | null; mode: string }[],
  preferences: Preferences,
  now: Date,
  completedToday: number,
) {
  const overflow = new Set<string>();
  const { maxReviewsPerDay: limit, timezone } = preferences;
  if (!limit) return overflow;
  const counts = dailyReviewCounts(timezone, now, completedToday);
  const today = DateTime.fromJSDate(now, { zone: timezone }).toISODate()!;
  const assigned = sessions
    .filter((s): s is typeof s & { scheduled_at: string } => !!s.scheduled_at)
    .sort(
      (a, b) =>
        Number(a.mode === "automatic") - Number(b.mode === "automatic") ||
        a.scheduled_at.localeCompare(b.scheduled_at) ||
        a.id.localeCompare(b.id),
    );
  for (const session of assigned) {
    const day = localReviewDay(session.scheduled_at, timezone);
    if (!day || day < today) continue;
    const count = counts.get(day) ?? 0;
    if (count >= limit && session.mode === "automatic")
      overflow.add(session.id);
    else counts.set(day, count + 1);
  }
  return overflow;
}

function validate(input: ScheduleInput) {
  const { ideal, now, duration, preferences: p } = input;
  if (
    !Number.isInteger(duration) ||
    duration < 5 ||
    duration > maxReviewDurationMinutes
  )
    throw new Error("Duration must be 5–180 whole minutes");
  if (
    !Number.isFinite(ideal.getTime()) ||
    !Number.isFinite(now.getTime()) ||
    !DateTime.now().setZone(p.timezone).isValid
  )
    throw new Error("Invalid scheduling date or timezone");
  if (
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.studyStart) ||
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.studyEnd) ||
    p.studyStart >= p.studyEnd
  )
    throw new Error("Invalid study hours");
  if (
    !Number.isInteger(p.daysBefore) ||
    !Number.isInteger(p.daysAfter) ||
    p.daysBefore < 0 ||
    p.daysBefore > 7 ||
    p.daysAfter < 0 ||
    p.daysAfter > 14
  )
    throw new Error("Invalid scheduling window");
  if (input.manual && !Number.isFinite(input.manual.getTime()))
    throw new Error("Invalid manual date");
}

function manualChoice(input: ScheduleInput, manual: Date) {
  const { duration, preferences: p, busy } = input;
  const chosen = DateTime.fromJSDate(manual, { zone: p.timezone });
  const start = chosen.toMillis(),
    end = chosen.plus({ minutes: duration }).toMillis();
  const conflict = busy.find(
    (b) => start < Date.parse(b.end) && end > Date.parse(b.start),
  );
  const localEnd = chosen.plus({ minutes: duration });
  const outside =
    chosen.toFormat("HH:mm") < p.studyStart ||
    localEnd.toFormat("HH:mm") > p.studyEnd ||
    !chosen.hasSame(localEnd, "day");
  return {
    start: manual.toISOString(),
    mode: "manual",
    reason: conflict
      ? conflict.external
        ? "Manual time overlaps another event."
        : "Manual time overlaps another review."
      : outside
        ? "Manual time is outside your preferred study hours."
        : null,
  };
}

function searchDaysFor(input: ScheduleInput) {
  const { ideal, now, preferences: p } = input;
  const { target, base } = searchPeriod(
    ideal,
    now,
    p,
    input.recovery,
    input.deferAfter,
  );
  const urgency = (input.risk ?? 0) + (input.importance ?? 3) / 5;
  const days: RankedDay[] = [];
  for (let day = 0; day < searchDays; day++) {
    const date = base.plus({ days: day });
    const delta = date.diff(target, "days").days;
    const outside = delta > p.daysAfter;
    const score = Math.abs(delta) * 10000 + Math.max(0, delta) * urgency * 100;
    days.push({ date, score, outside, target: delta === 0 });
  }
  return days;
}

function studyHours(input: ScheduleInput) {
  const [hour, minuteOfHour] = input.preferences.studyStart
    .split(":")
    .map(Number);
  const [endHour, endMinute] = input.preferences.studyEnd
    .split(":")
    .map(Number);
  return (day: RankedDay): SearchDay => {
    const open = day.date.set({ hour, minute: minuteOfHour }).toMillis();
    const end = day.date.set({ hour: endHour, minute: endMinute }).toMillis();
    const start =
      open + Math.max(0, Math.ceil((input.now.getTime() - open) / step)) * step;
    return { ...day, start, end };
  };
}

function canImprove(day: RankedDay, best?: Candidate) {
  return (
    !best ||
    (day.outside === best.outside ? !(day.score > best.score) : !day.outside)
  );
}

function hasOpenSlot(
  day: SearchDay,
  duration: number,
  intervals: ReturnType<typeof mergedIntervals>,
) {
  for (let at = day.start; at + duration <= day.end; at += step) {
    if (!overlaps(intervals, at, at + duration)) return true;
  }
  return false;
}

function bestOnDay(
  day: SearchDay,
  input: ScheduleInput,
  intervals: ReturnType<typeof mergedIntervals>,
  best?: Candidate,
) {
  const length = input.duration * minute;
  const idealSlot = Math.ceil(input.ideal.getTime() / step) * step;
  for (let at = day.start; at + length <= day.end; at += step) {
    if (overlaps(intervals, at, at + length)) continue;
    const slot = day.target
      ? null
      : DateTime.fromMillis(at, { zone: input.preferences.timezone });
    const score =
      day.score +
      (slot ? slot.hour * 60 + slot.minute : Math.abs(at - idealSlot) / minute);
    if (
      !best ||
      (day.outside === best.outside
        ? score < best.score || (score === best.score && at < best.start)
        : !day.outside)
    )
      best = { start: at, score, outside: day.outside };
  }
  return best;
}

function automaticChoice(best: Candidate | undefined, deferred: boolean) {
  return best
    ? {
        start: new Date(best.start).toISOString(),
        mode: "automatic",
        reason: deferred
          ? dailyLimitReason
          : best.outside
            ? "No availability within your scheduling window; moved to the nearest free day."
            : null,
      }
    : {
        start: null,
        mode: "automatic",
        reason: "No free slot in the 30-day search horizon.",
      };
}

export function schedule(
  input: ScheduleInput,
): ReturnType<typeof automaticChoice> {
  validate(input);
  if (input.manual) return manualChoice(input, input.manual);
  const intervals = mergedIntervals(input.busy);
  const study = studyHours(input);
  const full = fullReviewDays(input, input.busy);
  const external = input.preferences.maxReviewsPerDay
    ? mergedIntervals(input.busy.filter((entry) => entry.external))
    : [];
  const days = searchDaysFor(input);
  const target = days.find((day) => day.target)?.date;
  const fullTarget = target && full(target) ? target : undefined;
  let best: Candidate | undefined;
  let skippedFullDay = false;
  for (const day of days) {
    if (fullTarget && day.date < fullTarget) continue;
    if (full(day.date)) {
      skippedFullDay ||=
        day.target ||
        hasOpenSlot(study(day), input.duration * minute, external);
      continue;
    }
    if (canImprove(day, best))
      best = bestOnDay(study(day), input, intervals, best);
  }
  // A backlog that fills the search window can still spill into later days.
  if (!best && skippedFullDay)
    return schedule({ ...input, deferAfter: days.at(-1)!.date.toJSDate() });
  return automaticChoice(best, !!fullTarget || !!input.deferAfter);
}

export async function scheduleWithConflicts(
  input: ScheduleInput,
  load: (bounds: Bounds) => Promise<Busy[]>,
): Promise<ReturnType<typeof schedule>> {
  validate(input);
  if (input.manual) {
    const bounds = placementBounds(
      input.ideal,
      input.now,
      input.preferences,
      input.duration,
      input,
    );
    return manualChoice(
      { ...input, busy: [...(await load(bounds)), ...input.busy] },
      input.manual,
    );
  }

  // The per-day score is a lower bound. A later day can still win when
  // bounds tie, so finish all candidates that can improve the best slot.
  const calendarDays = searchDaysFor(input);
  const days = [...calendarDays].sort(
    (a, b) => Number(a.outside) - Number(b.outside) || a.score - b.score,
  );
  const external = mergedIntervals(input.busy);
  const study = studyHours(input);
  const duration = input.duration * minute;
  const dailyLimit = input.preferences.maxReviewsPerDay;
  const boundsFor = (day: SearchDay) =>
    dailyLimit
      ? {
          start: day.date.toMillis(),
          end: day.date.plus({ days: 1 }).toMillis(),
        }
      : day;
  const available = (day: SearchDay) => hasOpenSlot(day, duration, external);
  let best: Candidate | undefined;
  let focusedReads = 0;
  let fullTarget: DateTime | undefined;
  let skippedFullDay = false;
  for (const [index, ranked] of days.entries()) {
    if (fullTarget && ranked.date < fullTarget) continue;
    if (!canImprove(ranked, best)) break;
    const day = study(ranked);
    if (!(dailyLimit && day.target) && !available(day)) continue;
    // A densely booked library should use at most three range queries.
    const remaining =
      focusedReads === 2
        ? [
            day,
            ...days
              .slice(index + 1)
              .filter(
                (item) =>
                  canImprove(item, best) &&
                  (!fullTarget || item.date > fullTarget),
              )
              .map(study)
              .filter(available),
          ]
        : [day];
    const ranges = remaining.map(boundsFor);
    const bounds = {
      start: Math.min(...ranges.map((range) => range.start)),
      end: Math.max(...ranges.map((range) => range.end)),
    };
    const busy = [...(await load(bounds)), ...input.busy];
    const intervals = mergedIntervals(busy);
    const full = fullReviewDays(input, busy);
    for (const item of remaining) {
      if (full(item.date)) {
        skippedFullDay = true;
        if (item.target) fullTarget = item.date;
        continue;
      }
      if (canImprove(item, best))
        best = bestOnDay(item, input, intervals, best);
    }
    if (focusedReads === 2) break;
    focusedReads++;
  }
  if (!best && skippedFullDay)
    return scheduleWithConflicts(
      { ...input, deferAfter: calendarDays.at(-1)!.date.toJSDate() },
      load,
    );
  return automaticChoice(best, !!fullTarget || !!input.deferAfter);
}
