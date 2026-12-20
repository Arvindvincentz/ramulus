import { z } from "zod";
import { ExecutorId, Id, PermissionMode } from "./model.ts";

const Hour = z.number().int().min(0).max(23);
const Minute = z.number().int().min(0).max(59);
const Revision = z.number().int().positive();
const Instant = z.number().int().nonnegative();

export const ScheduleCadence = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("hourly"), minute: Minute }),
  z.object({ kind: z.literal("daily"), hour: Hour, minute: Minute }),
  z.object({ kind: z.literal("weekdays"), hour: Hour, minute: Minute }),
  z.object({ kind: z.literal("weekly"), weekday: z.number().int().min(0).max(6), hour: Hour, minute: Minute }),
]);
export type ScheduleCadence = z.infer<typeof ScheduleCadence>;

export const ScheduleForecastInput = z.object({
  timeZone: z.string().trim().min(1).max(100),
  cadence: ScheduleCadence,
});
export type ScheduleForecastInput = z.infer<typeof ScheduleForecastInput>;

export const ScheduleForecast = z.object({
  computedAt: Instant,
  timeZone: z.string(),
  upcoming: z.tuple([Instant, Instant, Instant]),
});
export type ScheduleForecast = z.infer<typeof ScheduleForecast>;

export const ScheduleTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent"), agentId: Id, text: z.string().trim().min(1).max(100_000) }),
  z.object({
    kind: z.literal("new"),
    executor: ExecutorId,
    model: z.string().nullable(),
    effort: z.string().nullable(),
    serviceTier: z.string().trim().min(1).max(64).nullable().optional(),
    permissionMode: PermissionMode,
    text: z.string().trim().min(1).max(100_000),
  }),
  z.object({
    kind: z.literal("companion_trigger"),
    companionId: Id,
    triggerId: Id,
  }),
]);
export type ScheduleTarget = z.infer<typeof ScheduleTarget>;

export const ScheduleSpec = ScheduleForecastInput.extend({
  title: z.string().trim().min(1).max(120),
  missedPolicy: z.enum(["skip", "catchup"]),
  target: ScheduleTarget,
});
export type ScheduleSpec = z.infer<typeof ScheduleSpec>;

export const Schedule = ScheduleSpec.extend({
  id: Id,
  workspaceId: Id.nullable(),
  companionId: Id.nullable().optional(),
  triggerId: Id.nullable().optional(),
  revision: Revision,
  enabled: z.boolean(),
  executionAuthorized: z.boolean(),
  calendarVersion: z.literal(1),
  nextAt: Instant.nullable(),
  createdAt: Instant,
  updatedAt: Instant,
  deletedAt: Instant.nullable(),
});
export type Schedule = z.infer<typeof Schedule>;

export const WorkRunStatus = z.enum([
  "queued",
  "held",
  "starting",
  "running",
  "stopping",
  "completed",
  "failed",
  "interrupted",
  "rejected",
  "skipped",
  "unknown",
  "cancelled",
]);
export type WorkRunStatus = z.infer<typeof WorkRunStatus>;

export const WorkRun = z.object({
  id: Id,
  workspaceId: Id.nullable(),
  companionId: Id.nullable().optional(),
  triggerId: Id.nullable().optional(),
  scheduleId: Id.nullable(),
  scheduleRevision: Revision.nullable(),
  trigger: z.enum(["interactive", "automatic", "manual"]),
  commandId: Id.nullable(),
  agentId: Id.nullable(),
  turnId: Id.nullable(),
  status: WorkRunStatus,
  revision: Revision,
  createdAt: Instant,
  scheduledAt: Instant.nullable(),
  scheduledLocalTime: z.string().nullable(),
  timeZone: z.string().nullable(),
  utcOffsetMinutes: z.number().int().nullable(),
  /** Inclusive end of a compacted range of missed occurrences. */
  missedThroughAt: Instant.nullable(),
  admittedAt: Instant.nullable(),
  dispatchAt: Instant.nullable(),
  startedAt: Instant.nullable(),
  endedAt: Instant.nullable(),
  releasedAt: Instant.nullable(),
  reason: z.string().nullable(),
  /** Display title fixed at submission. */
  title: z.string(),
});
export type WorkRun = z.infer<typeof WorkRun>;

export function isWorkRunPending(run: WorkRun): boolean {
  return (
    run.status === "queued" ||
    run.status === "held" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "stopping" ||
    (run.status === "unknown" && run.releasedAt === null)
  );
}
