import { z } from "zod";
import { HarnessId } from "./harness.ts";

export const ScheduleSpec = z.object({
  title: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1),
  target: z.union([
    z.object({ sessionId: z.string().min(1) }),
    z.object({ projectId: z.string().min(1), harness: HarnessId }),
  ]),
  timezone: z.string().refine(value => {
    try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; }
    catch { return false; }
  }, "Choose a valid time zone"),
  at: z.number().int().positive().max(8.64e15),
  intervalMinutes: z.number().int().safe().positive().max(525_600).nullable(),
});
export type ScheduleSpec = z.infer<typeof ScheduleSpec>;

export const Schedule = ScheduleSpec.extend({
  id: z.string(), nextDue: z.number().nullable(), paused: z.boolean(),
});
export type Schedule = z.infer<typeof Schedule>;

export const ScheduledRun = z.object({
  scheduleId: z.string(), due: z.number(),
  state: z.enum(["running", "completed", "failed", "interrupted", "missed", "skipped"]),
  sessionId: z.string().nullable(), turnId: z.string().nullable(), detail: z.string().nullable(),
});
export type ScheduledRun = z.infer<typeof ScheduledRun>;

export const NativeSchedule = z.object({
  id: z.string(), schedule: z.string(), recurring: z.boolean(), prompt: z.string(),
});
export type NativeSchedule = z.infer<typeof NativeSchedule>;

const ref = z.object({ id: z.string() });
const ok = z.object({ ok: z.literal(true) });
export const ScheduleMethods = {
  "schedules.list": {
    params: z.object({}), result: z.object({
      schedules: z.array(Schedule),
      native: z.array(NativeSchedule.extend({ sessionId: z.string() })),
    }),
  },
  "schedules.save": { params: z.object({ id: z.string().uuid(), create: z.boolean().optional(), spec: ScheduleSpec }), result: Schedule },
  "schedules.pause": { params: ref.extend({ paused: z.boolean() }), result: Schedule },
  "schedules.delete": { params: ref, result: ok },
  "schedules.history": { params: ref.extend({ before: z.number().optional() }), result: z.array(ScheduledRun) },
};
