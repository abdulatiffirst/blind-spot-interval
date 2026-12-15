import { z } from "zod";
import { coldStart } from "../../../../packages/memory-engine/src/index.ts";
import { schedule, type Busy } from "../../../../packages/calendar-scheduler/src/index.ts";
import * as service from "../service.ts";
import * as google from "../google.ts";

export const previewInput = z.strictObject({
  knowledge: z.number().int().min(1).max(5).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  duration: z.number().int().min(5).max(180).default(15),
});

export async function preview(uid: string, input: z.infer<typeof previewInput>) {
  const now = new Date();
  const preferences = await service.preferences(uid);
  const ideal = coldStart(now, input.knowledge ?? null, preferences.timezone);
  let external: Busy[];
  try {
    external = await google.primaryBusy(uid, undefined, input.duration);
  } catch {
    service.fail(409, "Google Calendar availability could not be verified. Try again later.");
  }
  const [busy, completedToday] = await Promise.all([
    service.availability(uid),
    service.completedReviewsToday(uid, preferences, now),
  ]);
  const choice = schedule({
    ideal,
    now,
    duration: input.duration,
    preferences,
    busy: [...busy, ...external],
    importance: input.importance ?? 3,
    completedToday,
  });
  return {
    ideal: ideal.toISOString(),
    retention: preferences.retention[(input.importance ?? 3) - 1],
    start: choice.start,
    mode: choice.mode,
    reason: choice.reason,
  };
}
