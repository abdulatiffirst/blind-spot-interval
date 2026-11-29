import { z } from "zod";

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const advanceOptions = [0, 5, 10, 15, 30, 60] as const;
export const pushPreferences = z.strictObject({
  atReview: z.boolean(),
  advance: z.union(advanceOptions.map((value) => z.literal(value))),
  overdue: z.boolean(),
  summary: z.boolean(),
  summaryTime: time,
  quietStart: time,
  quietEnd: time,
  showTitles: z.boolean(),
});
export type PushPreferences = z.infer<typeof pushPreferences>;
export const pushDefaults: PushPreferences = {
  atReview: true,
  advance: 0,
  overdue: false,
  summary: false,
  summaryTime: "09:00",
  quietStart: "22:00",
  quietEnd: "08:00",
  showTitles: false,
};
