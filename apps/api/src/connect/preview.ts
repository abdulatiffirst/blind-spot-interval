import { z } from "zod";
import { coldStart } from "../../../../packages/memory-engine/src/index.ts";
import { schedule } from "../../../../packages/calendar-scheduler/src/index.ts";
import { previewInput } from "../../../../packages/shared/src/index.ts";
import * as service from "../service.ts";
import * as google from "../google.ts";

export async function preview(uid: string, input: z.infer<typeof previewInput>) {
  const now = new Date();
  const preferences = await service.preferences(uid);
  const ideal = coldStart(now, input.knowledge ?? null, preferences.timezone);
  let external;
  try {
    external = await google.primaryBusy(
      uid,
      input.scheduledAt,
      input.duration,
    );
  } catch {
    service.fail(409, "Google Calendar availability could not be verified. Try again later.");
  }
  const [busy, completedToday] = await Promise.all([
    service.availability(uid),
    input.scheduledAt
      ? Promise.resolve(0)
      : service.completedReviewsToday(uid, preferences, now),
  ]);
  const choice = schedule({
    ideal,
    now,
    duration: input.duration,
    preferences,
    busy: [...busy, ...external],
    manual: input.scheduledAt ? new Date(input.scheduledAt) : undefined,
    importance: input.importance ?? 3,
    completedToday,
  });
  return {
    timezone: preferences.timezone,
    scheduledAt: choice.start,
    mode: choice.mode,
    warning: choice.reason,
    warnings: choice.reason ? [choice.reason] : [],
  };
}
