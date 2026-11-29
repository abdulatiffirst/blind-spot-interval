import { DateTime } from "luxon";
import type { Preferences } from "../../shared/src/index.ts";
export type Busy = { start: string; end: string; external?: boolean };
export const maxReviewDurationMinutes = 180;
const searchDays = 30;
const minute = 60_000;

function searchPeriod(
  ideal: Date,
  now: Date,
  p: Preferences,
  recovery?: boolean,
) {
  const target = DateTime.fromJSDate(ideal, { zone: p.timezone }).startOf(
    "day",
  );
  const earliest = recovery ? target : target.minus({ days: p.daysBefore });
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
export function schedule(input: {
  ideal: Date;
  now: Date;
  duration: number;
  preferences: Preferences;
  busy: Busy[];
  recovery?: boolean;
  manual?: Date;
  importance?: number;
  risk?: number;
}) {
  const { ideal, now, duration, preferences: p, busy } = input;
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
  if (input.manual) {
    const chosen = DateTime.fromJSDate(input.manual, { zone: p.timezone });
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
      start: input.manual.toISOString(),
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
  const { target, base } = searchPeriod(ideal, now, p, input.recovery);
  const intervals = mergedIntervals(busy);
  const step = 5 * minute;
  const length = duration * minute;
  const idealSlot = Math.ceil(ideal.getTime() / step) * step;
  const urgency = (input.risk ?? 0) + (input.importance ?? 3) / 5;
  const [h, m] = p.studyStart.split(":").map(Number);
  const [eh, em] = p.studyEnd.split(":").map(Number);
  let best: { start: number; score: number; outside: boolean } | undefined;
  for (let day = 0; day < searchDays; day++) {
    const date = base.plus({ days: day });
    const delta = date.diff(target, "days").days;
    const outside = delta > p.daysAfter;
    const dayScore =
      Math.abs(delta) * 10000 + Math.max(0, delta) * urgency * 100;
    if (best && (outside === best.outside ? dayScore > best.score : outside))
      continue;
    const start = date.set({ hour: h, minute: m }).toMillis();
    const end = date.set({ hour: eh, minute: em }).toMillis();
    const first =
      start + Math.max(0, Math.ceil((now.getTime() - start) / step)) * step;
    for (let at = first; at + length <= end; at += step) {
      if (overlaps(intervals, at, at + length)) continue;
      const slot =
        delta === 0 ? null : DateTime.fromMillis(at, { zone: p.timezone });
      const score =
        dayScore +
        (slot
          ? slot.hour * 60 + slot.minute
          : Math.abs(at - idealSlot) / minute);
      if (
        !best ||
        (outside === best.outside
          ? score < best.score || (score === best.score && at < best.start)
          : !outside)
      )
        best = { start: at, score, outside };
    }
  }
  return best
    ? {
        start: new Date(best.start).toISOString(),
        mode: "automatic",
        reason: best.outside
          ? "No availability within your scheduling window; moved to the nearest free day."
          : null,
      }
    : {
        start: null,
        mode: "automatic",
        reason: "No free slot in the 30-day search horizon.",
      };
}
